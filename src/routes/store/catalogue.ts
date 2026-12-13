import { Router } from 'express';
import type { Knex } from 'knex';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../../config.js';
import { db } from '../../db/index.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { pageQuery, paginate } from '../../lib/pagination.js';
import { parse } from '../../lib/validate.js';
import { optionalCustomer } from '../../middleware/customerAuth.js';
import { effectivePrice } from '../../services/cart.js';
import { getSettings } from '../../services/settings.js';

export const storeCatalogueRouter = Router();

const formLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: config.isTest ? 1000 : 30, standardHeaders: true, legacyHeaders: false });

/** Columns the website may see. Stock is reduced to a status and a purchase limit. */
const publicBookColumns = [
  'b.id', 'b.title_ar', 'b.title_en', 'b.slug', 'b.price', 'b.sale_price', 'b.stock', 'b.low_stock_threshold', 'b.cover_url',
  'b.format', 'b.pages', 'b.isbn', 'b.created_at', 'b.author_id', 'b.category_id',
  'a.name_ar as author_name', 'a.name_en as author_name_en', 'a.slug as author_slug', 'c.name_ar as category_name', 'c.name_en as category_name_en', 'c.slug as category_slug', 'c.shelf_color',
];

const ratingCols = (k: Knex) => [
  k.raw("(select round(avg(r.rating),1) from reviews r where r.book_id = b.id and r.status = 'approved') as rating"),
  k.raw("(select count(*) from reviews r where r.book_id = b.id and r.status = 'approved') as review_count"),
];

type BookRow = Record<string, unknown> & { price: string; sale_price: string | null; stock: number; low_stock_threshold: number };

export function toPublicBook(b: BookRow) {
  const { stock, low_stock_threshold, ...rest } = b;
  return {
    ...rest,
    final_price: effectivePrice(b),
    on_sale: effectivePrice(b) !== b.price && b.sale_price !== null,
    stock_status: stock <= 0 ? 'out' : stock <= low_stock_threshold ? 'low' : 'in',
    max_quantity: Math.max(0, Math.min(stock, 20)),
    rating: b.rating === null || b.rating === undefined ? null : Number(b.rating),
    review_count: Number(b.review_count ?? 0),
  };
}

export function publishedBooks() {
  return db('books as b')
    .leftJoin('authors as a', 'a.id', 'b.author_id')
    .leftJoin('categories as c', 'c.id', 'b.category_id')
    .where('b.status', 'published')
    .select([...publicBookColumns, ...ratingCols(db)]);
}

const soldQty = db.raw(
  "(select coalesce(sum(i.quantity),0) from order_items i join orders o on o.id = i.order_id where i.book_id = b.id and o.status in ('paid','processing','shipped','delivered') and o.created_at >= now() - interval 90 day)",
);

const sorts = ['newest', 'bestsellers', 'price_asc', 'price_desc', 'title', 'rating'] as const;

function applySort(q: Knex.QueryBuilder, sort: (typeof sorts)[number]) {
  const price = db.raw('coalesce(nullif(least(coalesce(b.sale_price, b.price), b.price), 0), b.price)');
  switch (sort) {
    case 'bestsellers': return q.orderBy(soldQty as unknown as string, 'desc').orderBy('b.id', 'desc');
    case 'price_asc': return q.orderBy(price as unknown as string, 'asc');
    case 'price_desc': return q.orderBy(price as unknown as string, 'desc');
    case 'title': return q.orderBy('b.title_ar', 'asc');
    case 'rating': return q.orderByRaw("(select avg(r.rating) from reviews r where r.book_id = b.id and r.status = 'approved') desc").orderBy('b.id', 'desc');
    default: return q.orderBy('b.id', 'desc');
  }
}

/** Store settings the website needs (delivery fee, free shipping, governorates, contact links). */
storeCatalogueRouter.get('/settings', async (_req, res) => {
  const s = await getSettings();
  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    store_name: s.store_name, delivery_fee: s.delivery_fee, free_shipping_threshold: s.free_shipping_threshold,
    whatsapp_number: s.whatsapp_number, instagram_url: s.instagram_url, governorates: s.governorates,
    currency_rates: s.currency_rates ?? null,
  });
});

storeCatalogueRouter.get('/categories', async (_req, res) => {
  const rows = await db('categories as c')
    .select('c.id', 'c.name_ar', 'c.name_en', 'c.slug', 'c.shelf_color', 'c.banner_url',
      db.raw("(select count(*) from books b where b.category_id = c.id and b.status = 'published') as book_count"))
    .orderBy('c.sort_order').orderBy('c.id');
  res.json(rows.map((r) => ({ ...r, book_count: Number(r.book_count) })));
});

/** Home page: new arrivals, bestsellers, offers and a few books per shelf. */
storeCatalogueRouter.get('/home', async (_req, res) => {
  const [newArrivals, bestsellers, offers, categories] = await Promise.all([
    applySort(publishedBooks(), 'newest').limit(12),
    applySort(publishedBooks(), 'bestsellers').where('b.stock', '>', 0).limit(12),
    publishedBooks().whereNotNull('b.sale_price').whereRaw('b.sale_price > 0 and b.sale_price < b.price').orderBy('b.id', 'desc').limit(12),
    db('categories').orderBy('sort_order').orderBy('id').select('id', 'name_ar', 'name_en', 'slug', 'shelf_color', 'banner_url'),
  ]);
  const shelves = await Promise.all(
    categories.map(async (c) => ({ ...c, books: (await publishedBooks().where('b.category_id', c.id).orderBy('b.id', 'desc').limit(8)).map(toPublicBook) })),
  );
  // "Book of the week" for the hero: the newest in-stock book with a cover, falling back to the newest book.
  const featuredRow = (await publishedBooks().select('b.description').where('b.stock', '>', 0).whereNotNull('b.cover_url').orderBy('b.id', 'desc').first())
    ?? (await publishedBooks().select('b.description').orderBy('b.id', 'desc').first());
  // Quote banner: a poetry book with a description (its first line is shown as the quote).
  const spotlightRow = await publishedBooks().select('b.description').where('c.shelf_color', 'poetry').whereNotNull('b.description')
    .modify((q) => { if (featuredRow) q.whereNot('b.id', featuredRow.id); }).orderBy('b.id', 'desc').first();
  const withDescription = (b?: BookRow & { description?: string | null }) => (b ? { ...toPublicBook(b), description: b.description ?? null } : null);
  res.json({
    featured: withDescription(featuredRow),
    spotlight: withDescription(spotlightRow),
    new_arrivals: newArrivals.map(toPublicBook),
    bestsellers: bestsellers.map(toPublicBook),
    offers: offers.map(toPublicBook),
    shelves: shelves.filter((s) => s.books.length > 0),
  });
});

const listQuery = pageQuery.extend({
  search: z.string().trim().max(100).optional(),
  category: z.string().optional(),
  author: z.string().optional(),
  authors: z.string().optional(), // comma-separated author slugs (shelf filter)
  offers: z.coerce.boolean().optional(),
  in_stock: z.coerce.boolean().optional(),
  sort: z.enum(sorts).default('newest'),
});

storeCatalogueRouter.get('/books', async (req, res) => {
  const q = parse(listQuery, req.query);
  const query = publishedBooks();
  if (q.search) {
    const s = `%${q.search}%`;
    query.where((w) => w.where('b.title_ar', 'like', s).orWhere('b.title_en', 'like', s).orWhere('a.name_ar', 'like', s).orWhere('a.name_en', 'like', s).orWhere('b.isbn', q.search!.replace(/-/g, '')));
  }
  if (q.category) query.where('c.slug', q.category);
  if (q.author) query.where('a.slug', q.author);
  if (q.authors) query.whereIn('a.slug', q.authors.split(',').map((s) => s.trim()).filter(Boolean));
  if (q.offers) query.whereNotNull('b.sale_price').whereRaw('b.sale_price > 0 and b.sale_price < b.price');
  if (q.in_stock) query.where('b.stock', '>', 0);
  applySort(query, q.sort);
  const page = await paginate<BookRow>(query, q);
  res.json({ ...page, data: page.data.map(toPublicBook) });
});

/** Authors that have books on a shelf, for the shelf's author filter. */
storeCatalogueRouter.get('/categories/:slug/authors', async (req, res) => {
  const rows = await db('authors as a')
    .join('books as b', 'b.author_id', 'a.id')
    .join('categories as c', 'c.id', 'b.category_id')
    .where({ 'c.slug': req.params.slug, 'b.status': 'published' })
    .groupBy('a.id', 'a.name_ar', 'a.slug')
    .select('a.id', 'a.name_ar', 'a.slug', db.raw('count(*) as book_count'))
    .orderBy('a.name_ar');
  res.json(rows.map((r) => ({ ...r, book_count: Number(r.book_count) })));
});

storeCatalogueRouter.get('/books/:slug', optionalCustomer, async (req, res) => {
  const book = await publishedBooks().where('b.slug', req.params.slug).select('b.description').first();
  if (!book) throw notFound('Book');
  const [related, favourite] = await Promise.all([
    publishedBooks().where((w) => {
      if (book.author_id) w.where('b.author_id', book.author_id);
      if (book.category_id) w.orWhere('b.category_id', book.category_id);
    }).whereNot('b.id', book.id).orderBy('b.id', 'desc').limit(8),
    req.customer ? db('favourites').where({ customer_id: req.customer.id, book_id: book.id }).first('id') : null,
  ]);
  res.json({ ...toPublicBook(book), description: book.description, is_favourite: Boolean(favourite), related: related.map(toPublicBook) });
});

storeCatalogueRouter.get('/books/:slug/reviews', async (req, res) => {
  const q = parse(pageQuery, req.query);
  const book = await db('books').where({ slug: req.params.slug, status: 'published' }).first('id');
  if (!book) throw notFound('Book');
  const query = db('reviews').where({ book_id: book.id, status: 'approved' }).orderBy('id', 'desc').select('id', 'name', 'rating', 'body', 'created_at');
  const [page, dist] = await Promise.all([
    paginate(query, q),
    db('reviews').where({ book_id: book.id, status: 'approved' }).groupBy('rating').select('rating').count({ n: '*' }),
  ]);
  const breakdown: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const d of dist as { rating: number; n: number }[]) breakdown[d.rating] = Number(d.n);
  res.json({ ...page, breakdown });
});

storeCatalogueRouter.post('/books/:slug/reviews', formLimiter, optionalCustomer, async (req, res) => {
  const body = parse(z.object({
    rating: z.coerce.number().int().min(1).max(5),
    body: z.string().trim().max(3000).nullish(),
    name: z.string().trim().min(1).max(120).optional(),
  }), req.body);
  const book = await db('books').where({ slug: req.params.slug, status: 'published' }).first('id');
  if (!book) throw notFound('Book');
  const name = req.customer?.name || body.name;
  if (!name) throw fieldError('name', 'Name is required');
  const [id] = await db('reviews').insert({ book_id: book.id, customer_id: req.customer?.id ?? null, name, rating: body.rating, body: body.body || null });
  res.status(201).json(await db('reviews').where({ id }).first('id', 'name', 'rating', 'body', 'created_at'));
});

function fieldError(path: string, message: string) {
  return badRequest('validation_error', 'Some fields are invalid', [{ path, message }]);
}

/** "Notify me when it's back" for an out-of-stock book. Repeat requests are ignored. */
storeCatalogueRouter.post('/books/:slug/notify-me', formLimiter, async (req, res) => {
  const { email } = parse(z.object({ email: z.string().trim().toLowerCase().email() }), req.body);
  const book = await db('books').where({ slug: req.params.slug, status: 'published' }).first('id');
  if (!book) throw notFound('Book');
  const existing = await db('back_in_stock_requests').where({ book_id: book.id, email }).whereNull('notified_at').first('id');
  if (!existing) await db('back_in_stock_requests').insert({ book_id: book.id, email });
  res.status(201).json({ ok: true });
});

storeCatalogueRouter.get('/authors', async (req, res) => {
  const q = parse(pageQuery.extend({ search: z.string().trim().max(100).optional() }), req.query);
  const query = db('authors as a')
    .select('a.id', 'a.name_ar', 'a.name_en', 'a.slug', 'a.photo_url',
      db.raw("(select count(*) from books b where b.author_id = a.id and b.status = 'published') as book_count"))
    .whereExists(db('books as b').whereRaw('b.author_id = a.id').where('b.status', 'published'))
    .orderBy('a.name_ar');
  if (q.search) query.where((w) => w.where('a.name_ar', 'like', `%${q.search}%`).orWhere('a.name_en', 'like', `%${q.search}%`));
  res.json(await paginate(query, q));
});

storeCatalogueRouter.get('/authors/:slug', optionalCustomer, async (req, res) => {
  const author = await db('authors').where({ slug: req.params.slug }).first('id', 'name_ar', 'name_en', 'slug', 'bio', 'photo_url');
  if (!author) throw notFound('Author');
  const [books, followers, following, reviews] = await Promise.all([
    publishedBooks().where('b.author_id', author.id).orderBy('b.id', 'desc'),
    db('author_follows').where({ author_id: author.id }).count({ n: '*' }).first(),
    req.customer ? db('author_follows').where({ author_id: author.id, email: req.customer.email }).first('id') : null,
    db('reviews as r').join('books as b', 'b.id', 'r.book_id').where({ 'b.author_id': author.id, 'r.status': 'approved' })
      .orderBy('r.id', 'desc').limit(6).select('r.id', 'r.name', 'r.rating', 'r.body', 'r.created_at', 'b.title_ar as book_title', 'b.slug as book_slug'),
  ]);
  res.json({ ...author, books: books.map(toPublicBook), follower_count: Number(followers?.n ?? 0), is_following: Boolean(following), reviews });
});

/** Follow an author by email (guests) or as the logged-in customer. */
storeCatalogueRouter.post('/authors/:slug/follow', formLimiter, optionalCustomer, async (req, res) => {
  const body = parse(z.object({ email: z.string().trim().toLowerCase().email().optional() }), req.body ?? {});
  const email = req.customer?.email ?? body.email;
  if (!email) throw fieldError('email', 'Email is required');
  const author = await db('authors').where({ slug: req.params.slug }).first('id');
  if (!author) throw notFound('Author');
  await db('author_follows').insert({ author_id: author.id, email, customer_id: req.customer?.id ?? null }).onConflict(['author_id', 'email']).ignore();
  res.status(201).json({ ok: true });
});

/** Search-as-you-type: a few books and authors. */
storeCatalogueRouter.get('/search/suggest', async (req, res) => {
  const { q, scope } = parse(z.object({ q: z.string().trim().min(1).max(100), scope: z.enum(['all', 'books', 'authors']).default('all') }), req.query);
  const s = `%${q}%`;
  const [books, authors] = await Promise.all([
    scope === 'authors' ? [] : publishedBooks().where((w) => w.where('b.title_ar', 'like', s).orWhere('b.title_en', 'like', s).orWhere('b.isbn', q.replace(/-/g, ''))).orderBy('b.id', 'desc').limit(6),
    scope === 'books' ? [] : db('authors').where((w) => w.where('name_ar', 'like', s).orWhere('name_en', 'like', s)).limit(4).select('id', 'name_ar', 'slug', 'photo_url'),
  ]);
  res.json({ books: (books as BookRow[]).map(toPublicBook), authors });
});
