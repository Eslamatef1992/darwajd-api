import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { badRequest, notFound } from '../lib/errors.js';
import { fromFils, toFils } from '../lib/money.js';
import { pageQuery, paginate } from '../lib/pagination.js';
import { uniqueSlug } from '../lib/slug.js';
import { parse } from '../lib/validate.js';
import { requireRole } from '../middleware/auth.js';
import { config } from '../config.js';
import { sendEmail } from '../services/mailgun.js';
import { asLang } from '../lib/lang.js';
import { moveStock } from '../services/stock.js';

export const catalogueRouter = Router();
const editors = requireRole('editor');

const moneyStr = z
  .union([z.string(), z.number()])
  .transform((v) => fromFils(toFils(v)))
  .refine((v) => toFils(v) >= 0, 'Must be zero or more');
const idParam = z.object({ id: z.coerce.number().int().positive() });
const optionalText = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);

/* ---------- Authors ---------- */

const authorBody = z.object({
  name_ar: z.string().trim().min(1).max(160),
  name_en: optionalText(160),
  bio: z.string().max(20000).nullish(),
  bio_en: z.string().max(20000).nullish(),
  photo_url: optionalText(255),
  // "Coming soon" card on the author page.
  upcoming_title_ar: optionalText(255),
  upcoming_title_en: optionalText(255),
  upcoming_note: optionalText(60),
  upcoming_cover_url: optionalText(255),
});

catalogueRouter.get('/authors', editors, async (req, res) => {
  const q = parse(pageQuery.extend({ search: z.string().optional() }), req.query);
  const query = db('authors as a')
    .select('a.*', db.raw('(select count(*) from books b where b.author_id = a.id) as book_count'))
    .orderBy('a.name_ar');
  if (q.search) query.where((w) => w.where('a.name_ar', 'like', `%${q.search}%`).orWhere('a.name_en', 'like', `%${q.search}%`));
  res.json(await paginate(query, q));
});

catalogueRouter.get('/authors/:id', editors, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const author = await db('authors').where({ id }).first();
  if (!author) throw notFound('Author');
  res.json(author);
});

catalogueRouter.post('/authors', editors, async (req, res) => {
  const body = parse(authorBody, req.body);
  const slug = await uniqueSlug(body.name_en || body.name_ar, async (s) => !!(await db('authors').where({ slug: s }).first()));
  const [id] = await db('authors').insert({ ...body, slug });
  res.status(201).json(await db('authors').where({ id }).first());
});

catalogueRouter.put('/authors/:id', editors, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(authorBody, req.body);
  const n = await db('authors').where({ id }).update({ ...body, updated_at: db.fn.now() });
  if (!n) throw notFound('Author');
  res.json(await db('authors').where({ id }).first());
});

catalogueRouter.delete('/authors/:id', requireRole(), async (req, res) => {
  const { id } = parse(idParam, req.params);
  if (!(await db('authors').where({ id }).del())) throw notFound('Author');
  res.status(204).end();
});

/* ---------- Categories (shelves) ---------- */

const shelfColors = ['novels', 'poetry', 'self_development', 'english'] as const;
const categoryBody = z.object({
  name_ar: z.string().trim().min(1).max(120),
  name_en: optionalText(120),
  shelf_color: z.enum(shelfColors).default('novels'),
  banner_url: optionalText(255),
  sort_order: z.coerce.number().int().default(0),
});

catalogueRouter.get('/categories', requireRole('editor', 'sales'), async (_req, res) => {
  const rows = await db('categories as c')
    .select('c.*', db.raw('(select count(*) from books b where b.category_id = c.id) as book_count'))
    .orderBy(['c.sort_order', 'c.id']);
  res.json({ data: rows });
});

catalogueRouter.post('/categories', editors, async (req, res) => {
  const body = parse(categoryBody, req.body);
  const slug = await uniqueSlug(body.name_en || body.name_ar, async (s) => !!(await db('categories').where({ slug: s }).first()));
  const [id] = await db('categories').insert({ ...body, slug });
  res.status(201).json(await db('categories').where({ id }).first());
});

catalogueRouter.put('/categories/:id', editors, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(categoryBody, req.body);
  if (!(await db('categories').where({ id }).update({ ...body, updated_at: db.fn.now() }))) throw notFound('Category');
  res.json(await db('categories').where({ id }).first());
});

catalogueRouter.delete('/categories/:id', requireRole(), async (req, res) => {
  const { id } = parse(idParam, req.params);
  if (!(await db('categories').where({ id }).del())) throw notFound('Category');
  res.status(204).end();
});

/* ---------- Books ---------- */

// Empty or zero means "use the KWD price converted with the currency rates".
const countryPrice = z.preprocess((v) => (v === '' || v === undefined ? null : v), moneyStr.nullable()).transform((v) => (v && toFils(v) > 0 ? v : null)).optional();

const bookBody = z.object({
  title_ar: z.string().trim().min(1).max(255),
  title_en: optionalText(255),
  author_id: z.coerce.number().int().positive().nullish(),
  category_id: z.coerce.number().int().positive().nullish(),
  isbn: z.preprocess((v) => (v === '' ? null : v), z.string().trim().regex(/^[0-9Xx-]{10,17}$/, 'ISBN must be 10 or 13 digits').nullish()).transform((v) => v || null),
  price: moneyStr,
  // Empty or zero means "no sale price".
  sale_price: z.preprocess((v) => (v === '' || v === undefined ? null : v), moneyStr.nullable()).transform((v) => (v && toFils(v) > 0 ? v : null)),
  low_stock_threshold: z.coerce.number().int().min(0).default(5),
  cover_url: optionalText(255),
  format: optionalText(40),
  pages: z.coerce.number().int().positive().nullish(),
  published_year: z.preprocess((v) => (v === '' ? null : v), z.coerce.number().int().min(1900).max(2100).nullish()),
  description: z.string().max(20000).nullish(),
  // Book page extras: two sample pages, the quote banner, and the edition card.
  sample_page_1_url: optionalText(255),
  sample_page_2_url: optionalText(255),
  quote_ar: z.string().trim().max(1000).nullish().transform((v) => v || null),
  quote_en: z.string().trim().max(1000).nullish().transform((v) => v || null),
  quote_image_url: optionalText(255),
  publisher: optionalText(120),
  edition: optionalText(80),
  dimensions: optionalText(40),
  language: optionalText(40),
  tags: optionalText(255),
  status: z.enum(['draft', 'published']).default('draft'),
  is_bestseller: z.coerce.boolean().default(false),
  is_new_arrival: z.coerce.boolean().default(false),
  is_offer: z.coerce.boolean().default(false),
  price_sar: countryPrice,
  price_aed: countryPrice,
  price_qar: countryPrice,
  price_bhd: countryPrice,
  price_omr: countryPrice,
  sale_price_sar: countryPrice,
  sale_price_aed: countryPrice,
  sale_price_qar: countryPrice,
  sale_price_bhd: countryPrice,
  sale_price_omr: countryPrice,
});

/** Per-country prices are set by the admin (super admin) only; other roles keep what is stored. */
const countryPriceKeys = ['price_sar', 'price_aed', 'price_qar', 'price_bhd', 'price_omr', 'sale_price_sar', 'sale_price_aed', 'sale_price_qar', 'sale_price_bhd', 'sale_price_omr'] as const;
const currencies = ['sar', 'aed', 'qar', 'bhd', 'omr'] as const;

/** A country sale price needs that country's regular price and must be below it. */
function checkCountrySales(body: Record<string, unknown>) {
  const details = [];
  for (const c of currencies) {
    const sale = body[`sale_price_${c}`] as string | null | undefined;
    if (!sale) continue;
    const price = body[`price_${c}`] as string | null | undefined;
    if (!price) details.push({ path: `sale_price_${c}`, message: 'Enter the regular price for this country first' });
    else if (toFils(sale) >= toFils(price)) details.push({ path: `sale_price_${c}`, message: 'Sale price must be lower than the price' });
  }
  if (details.length) throw badRequest('validation_error', 'Check the country prices', details);
}
function withoutCountryPrices<T extends Record<string, unknown>>(body: T, role: string | undefined): T {
  if (role === 'admin') return body;
  const out = { ...body };
  for (const k of countryPriceKeys) delete out[k];
  return out;
}

const bookSelect = [
  'b.*',
  'a.name_ar as author_name',
  'c.name_ar as category_name',
  'c.shelf_color',
];

catalogueRouter.get('/books', requireRole('editor', 'sales'), async (req, res) => {
  const q = parse(
    pageQuery.extend({
      search: z.string().optional(),
      status: z.enum(['draft', 'published']).optional(),
      category_id: z.coerce.number().int().optional(),
      author_id: z.coerce.number().int().optional(),
      stock: z.enum(['low', 'out', 'in']).optional(),
      sort: z.enum(['newest', 'title', 'stock', 'price']).default('newest'),
    }),
    req.query,
  );
  const query = db('books as b')
    .leftJoin('authors as a', 'a.id', 'b.author_id')
    .leftJoin('categories as c', 'c.id', 'b.category_id')
    .select(bookSelect);
  if (q.search) {
    const s = `%${q.search}%`;
    query.where((w) => w.where('b.title_ar', 'like', s).orWhere('b.title_en', 'like', s).orWhere('b.isbn', q.search!.replace(/-/g, '')).orWhere('a.name_ar', 'like', s));
  }
  if (q.status) query.where('b.status', q.status);
  if (q.category_id) query.where('b.category_id', q.category_id);
  if (q.author_id) query.where('b.author_id', q.author_id);
  if (q.stock === 'out') query.where('b.stock', '<=', 0);
  if (q.stock === 'low') query.where('b.stock', '>', 0).whereRaw('b.stock <= b.low_stock_threshold');
  if (q.stock === 'in') query.where('b.stock', '>', 0);
  const order = { newest: ['b.id', 'desc'], title: ['b.title_ar', 'asc'], stock: ['b.stock', 'asc'], price: ['b.price', 'asc'] } as const;
  query.orderBy(order[q.sort][0], order[q.sort][1]);
  res.json(await paginate(query, q));
});

/** Barcode scan lookup for the POS. */
catalogueRouter.get('/books/by-isbn/:isbn', requireRole('editor', 'sales'), async (req, res) => {
  const isbn = String(req.params.isbn).replace(/-/g, '');
  const book = await db('books as b')
    .leftJoin('authors as a', 'a.id', 'b.author_id')
    .leftJoin('categories as c', 'c.id', 'b.category_id')
    .whereRaw("replace(b.isbn, '-', '') = ?", [isbn])
    .first(bookSelect);
  if (!book) throw notFound('Book');
  res.json(book);
});

catalogueRouter.get('/books/:id', requireRole('editor', 'sales'), async (req, res) => {
  const { id } = parse(idParam, req.params);
  const book = await db('books as b')
    .leftJoin('authors as a', 'a.id', 'b.author_id')
    .leftJoin('categories as c', 'c.id', 'b.category_id')
    .where('b.id', id)
    .first(bookSelect);
  if (!book) throw notFound('Book');
  res.json(book);
});

catalogueRouter.post('/books', editors, async (req, res) => {
  const body = parse(bookBody.extend({ stock: z.coerce.number().int().min(0).default(0) }), req.body);
  const { stock, ...rest } = withoutCountryPrices(body, req.user!.role);
  if (req.user!.role === 'admin') checkCountrySales(rest);
  const slug = await uniqueSlug(body.title_en || body.title_ar, async (s) => !!(await db('books').where({ slug: s }).first()));
  const id = await db.transaction(async (trx) => {
    const [newId] = await trx('books').insert({ ...rest, slug, stock: 0 });
    if (stock > 0) await moveStock(trx, { bookId: newId, change: stock, reason: 'restock', note: 'Opening stock', adminUserId: req.user!.id });
    return newId;
  });
  res.status(201).json(await db('books').where({ id }).first());
});

catalogueRouter.put('/books/:id', editors, async (req, res) => {
  const { id } = parse(idParam, req.params);
  // Stock is never set directly here; use the stock adjustment endpoint so history stays complete.
  const body = withoutCountryPrices(parse(bookBody, req.body), req.user!.role);
  if (req.user!.role === 'admin') checkCountrySales(body);
  if (!(await db('books').where({ id }).update({ ...body, updated_at: db.fn.now() }))) throw notFound('Book');
  res.json(await db('books').where({ id }).first());
});

catalogueRouter.delete('/books/:id', requireRole(), async (req, res) => {
  const { id } = parse(idParam, req.params);
  const sold = await db('order_items').where({ book_id: id }).first('id');
  if (sold) {
    // Books with sales history are unpublished rather than deleted, so reports stay correct.
    await db('books').where({ id }).update({ status: 'draft' });
    return res.json({ archived: true });
  }
  if (!(await db('books').where({ id }).del())) throw notFound('Book');
  res.status(204).end();
});

/* ---------- Inventory ---------- */

catalogueRouter.post('/books/:id/stock', editors, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(
    z.object({
      change: z.coerce.number().int().refine((n) => n !== 0, 'Change cannot be zero'),
      reason: z.enum(['adjustment', 'restock', 'damaged']),
      note: z.string().max(255).nullish(),
    }),
    req.body,
  );
  const result = await db.transaction((trx) =>
    moveStock(trx, { bookId: id, change: body.change, reason: body.reason, note: body.note, adminUserId: req.user!.id }),
  );
  res.json({ stock: result.stockAfter });
  if (result.wasZero && result.stockAfter > 0) void notifyBackInStock(id);
});

catalogueRouter.get('/books/:id/stock-movements', editors, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const q = parse(pageQuery, req.query);
  const query = db('stock_movements as m')
    .leftJoin('admin_users as u', 'u.id', 'm.admin_user_id')
    .leftJoin('orders as o', 'o.id', 'm.order_id')
    .where('m.book_id', id)
    .select('m.*', 'u.name as admin_name', 'o.number as order_number')
    .orderBy('m.id', 'desc');
  res.json(await paginate(query, q));
});

/**
 * Back-in-stock emails. The notify-me table belongs to the storefront; when it exists
 * (back_in_stock_requests: book_id, email, notified_at) this sends the Mailgun template.
 */
async function notifyBackInStock(bookId: number) {
  try {
    if (!(await db.schema.hasTable('back_in_stock_requests'))) return;
    const book = await db('books as b').leftJoin('authors as a', 'a.id', 'b.author_id').where('b.id', bookId).first('b.*', 'a.name_ar as author_name', 'a.name_en as author_name_en');
    const waiting = await db('back_in_stock_requests').where({ book_id: bookId }).whereNull('notified_at');
    for (const r of waiting) {
      await sendEmail(r.email, 'back-in-stock', {
        book_title: book.title_ar,
        book_title_en: book.title_en,
        author_name: book.author_name,
        author_name_en: book.author_name_en,
        cover_url: book.cover_url,
        book_url: `${config.webUrl.replace(/\/$/, '')}/books/${book.slug}`,
      }, asLang(r.lang));
      await db('back_in_stock_requests').where({ id: r.id }).update({ notified_at: db.fn.now() });
    }
  } catch {
    /* logged by mail service; never block stock updates */
  }
}
