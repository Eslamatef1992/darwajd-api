import { reqLang, type Lang } from '../../lib/lang.js';
import { Router } from 'express';
import crypto from 'node:crypto';
import type { Knex } from 'knex';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../../config.js';
import { db } from '../../db/index.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { pageQuery, paginate } from '../../lib/pagination.js';
import { parse } from '../../lib/validate.js';
import { optionalCustomer, requireCustomer } from '../../middleware/customerAuth.js';
import { audienceCoupon, couponOffer, effectivePrice } from '../../services/cart.js';
import { sendEmail } from '../../services/mailgun.js';
import { commonFee, getSettings } from '../../services/settings.js';

export const storeCatalogueRouter = Router();

const formLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: config.isTest ? 1000 : 30, standardHeaders: true, legacyHeaders: false });

/** Columns the website may see. Stock is reduced to a status and a purchase limit. */
const publicBookColumns = [
  'b.id', 'b.title_ar', 'b.title_en', 'b.slug', 'b.price', 'b.sale_price', 'b.stock', 'b.low_stock_threshold', 'b.cover_url',
  'b.format', 'b.pages', 'b.isbn', 'b.created_at', 'b.published_year', 'b.author_id', 'b.category_id',
  'b.is_bestseller', 'b.is_new_arrival', 'b.is_offer', 'b.price_sar', 'b.price_aed', 'b.price_qar', 'b.price_bhd', 'b.price_omr',
  'b.sale_price_sar', 'b.sale_price_aed', 'b.sale_price_qar', 'b.sale_price_bhd', 'b.sale_price_omr',
  'a.name_ar as author_name', 'a.name_en as author_name_en', 'a.slug as author_slug', 'c.name_ar as category_name', 'c.name_en as category_name_en', 'c.slug as category_slug', 'c.shelf_color',
];

const ratingCols = (k: Knex) => [
  k.raw("(select round(avg(r.rating),1) from reviews r where r.book_id = b.id and r.status = 'approved') as rating"),
  k.raw("(select count(*) from reviews r where r.book_id = b.id and r.status = 'approved') as review_count"),
];

const PAID = ['paid', 'processing', 'shipped', 'delivered'];
/** True when the review's customer bought the book (web or POS order that was paid). */
const verifiedCol = (k: Knex) => k.raw(
  `exists(select 1 from orders o join order_items oi on oi.order_id = o.id where o.customer_id = r.customer_id and oi.book_id = r.book_id and o.status in (${PAID.map(() => '?').join(',')})) as verified`, PAID);
const reviewCols = (k: Knex) => ['r.id', 'r.name', 'r.rating', 'r.body', 'r.created_at', 'r.helpful_count', verifiedCol(k)];
const toReview = (r: Record<string, unknown>) => ({ ...r, verified: Boolean(Number(r.verified)) });

type BookRow = Record<string, unknown> & { price: string; sale_price: string | null; stock: number; low_stock_threshold: number };

const currencyCols = { SAR: 'price_sar', AED: 'price_aed', QAR: 'price_qar', BHD: 'price_bhd', OMR: 'price_omr' } as const;

export function toPublicBook(b: BookRow) {
  const { stock, low_stock_threshold, is_bestseller, is_new_arrival, is_offer, ...rest } = b;
  for (const col of Object.values(currencyCols)) { delete rest[col]; delete rest[`sale_${col}`]; }
  // Regular and sale price in each GCC currency the admin set; the website converts the rest with the currency rates.
  const country_prices: Record<string, string> = {};
  const country_sale_prices: Record<string, string> = {};
  for (const [cur, col] of Object.entries(currencyCols)) {
    if (b[col] === null || b[col] === undefined) continue;
    country_prices[cur] = String(b[col]);
    const sale = b[`sale_${col}`];
    if (sale !== null && sale !== undefined && Number(sale) > 0 && Number(sale) < Number(b[col])) country_sale_prices[cur] = String(sale);
  }
  return {
    ...rest,
    country_prices,
    country_sale_prices,
    is_bestseller: Boolean(is_bestseller),
    is_new_arrival: Boolean(is_new_arrival),
    is_offer: Boolean(is_offer),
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
  const [s, reviewerCoupon] = await Promise.all([getSettings(), audienceCoupon('reviewers')]);
  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    store_name: s.store_name, delivery_fee: commonFee(s) ?? s.delivery_fee, free_shipping_threshold: s.free_shipping_threshold,
    whatsapp_number: s.whatsapp_number, instagram_url: s.instagram_url, governorates: s.governorates,
    currency_rates: s.currency_rates ?? null,
    // True when fees differ by address, so the cart says the fee depends on the area.
    delivery_by_area: commonFee(s) === null,
    // The admin's "Reviewers" coupon offer (without its code), so the site can say what a review earns.
    review_reward: reviewerCoupon ? couponOffer(reviewerCoupon) : null,
  });
});

storeCatalogueRouter.get('/categories', async (_req, res) => {
  const rows = await db('categories as c')
    .select('c.id', 'c.name_ar', 'c.name_en', 'c.slug', 'c.shelf_color', 'c.banner_url',
      db.raw("(select count(*) from books b where b.category_id = c.id and b.status = 'published') as book_count"))
    .orderBy('c.sort_order').orderBy('c.id');
  res.json(rows.map((r) => ({ ...r, book_count: Number(r.book_count) })));
});

type Flag = 'bestseller' | 'new' | 'offer';
const flagCol: Record<Flag, string> = { bestseller: 'b.is_bestseller', new: 'b.is_new_arrival', offer: 'b.is_offer' };

/** True once the admin has ticked the toggle on at least one published book; until then sections fill themselves. */
async function flagInUse(flag: Flag) {
  return !!(await db('books as b').where('b.status', 'published').where(flagCol[flag], true).first('b.id'));
}

/** Books for a section: the ones the admin ticked, or (before any are ticked) newest / best selling / on sale. */
function sectionQuery(flag: Flag, useFlag: boolean) {
  const q = publishedBooks();
  if (useFlag) return q.where(flagCol[flag], true).orderBy('b.id', 'desc');
  if (flag === 'bestseller') return applySort(q, 'bestsellers').where('b.stock', '>', 0);
  if (flag === 'offer') return q.whereNotNull('b.sale_price').whereRaw('b.sale_price > 0 and b.sale_price < b.price').orderBy('b.id', 'desc');
  return applySort(q, 'newest');
}

type BannerRow = Record<string, unknown> & { id: number; book_id: number | null; placement: string };

/** Admin-managed banners, each with its book (if any) in website form. */
async function activeBanners(placement: 'hero' | 'quote') {
  const rows: BannerRow[] = await db('banners').where({ placement, active: true }).orderBy('sort_order').orderBy('id');
  const ids = rows.map((r) => r.book_id).filter((v): v is number => !!v);
  const books = ids.length ? await publishedBooks().select('b.description').whereIn('b.id', ids) : [];
  return rows
    .map((r) => {
      const book = books.find((x) => x.id === r.book_id);
      return {
        id: r.id, eyebrow_ar: r.eyebrow_ar, eyebrow_en: r.eyebrow_en, title_ar: r.title_ar, title_en: r.title_en,
        text_ar: r.text_ar, text_en: r.text_en, image_url: r.image_url, button_ar: r.button_ar, button_en: r.button_en, link_url: r.link_url,
        book: book ? { ...toPublicBook(book), description: book.description ?? null } : null,
      };
    })
    // A banner for a book that was unpublished is skipped rather than shown empty.
    .filter((bn) => bn.book || (!rows.find((r) => r.id === bn.id)!.book_id && bn.title_ar));
}

/** Home page: admin banners, new arrivals, bestsellers, offers and a few books per shelf. */
storeCatalogueRouter.get('/home', async (_req, res) => {
  const [useNew, useBest, useOffer] = await Promise.all([flagInUse('new'), flagInUse('bestseller'), flagInUse('offer')]);
  const [newArrivals, bestsellers, offers, categories, hero, quote] = await Promise.all([
    sectionQuery('new', useNew).limit(12),
    sectionQuery('bestseller', useBest).limit(12),
    sectionQuery('offer', useOffer).limit(12),
    db('categories').orderBy('sort_order').orderBy('id').select('id', 'name_ar', 'name_en', 'slug', 'shelf_color', 'banner_url'),
    activeBanners('hero'),
    activeBanners('quote'),
  ]);
  const shelves = await Promise.all(
    categories.map(async (c) => ({ ...c, books: (await publishedBooks().where('b.category_id', c.id).orderBy('b.id', 'desc').limit(8)).map(toPublicBook) })),
  );
  res.json({
    // The hero and quote band come only from Admin > Banners; publishing a book no longer changes them.
    hero_banners: hero,
    quote_banner: quote[0] ?? null,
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
  flag: z.enum(['bestseller', 'new', 'offer']).optional(), // Best selling / New arrival / Offers pages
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
  if (q.flag) {
    if (await flagInUse(q.flag)) query.where(flagCol[q.flag], true);
    else if (q.flag === 'offer') query.whereNotNull('b.sale_price').whereRaw('b.sale_price > 0 and b.sale_price < b.price');
  }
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

/** Extra fields only the book details page needs. */
const detailCols = ['b.sample_page_1_url', 'b.sample_page_2_url', 'b.quote_ar', 'b.quote_en', 'b.quote_image_url', 'b.publisher', 'b.edition', 'b.dimensions', 'b.language', 'b.tags'];
const splitTags = (v: string | null) => (v ? v.split(/[,،]/).map((s) => s.trim()).filter(Boolean) : []);

storeCatalogueRouter.get('/books/:slug', optionalCustomer, async (req, res) => {
  const book = await publishedBooks().where('b.slug', req.params.slug).select(['b.description', ...detailCols]).first();
  if (!book) throw notFound('Book');
  const [related, favourite] = await Promise.all([
    publishedBooks().where((w) => {
      if (book.author_id) w.where('b.author_id', book.author_id);
      if (book.category_id) w.orWhere('b.category_id', book.category_id);
    }).whereNot('b.id', book.id).orderBy('b.id', 'desc').limit(8),
    req.customer ? db('favourites').where({ customer_id: req.customer.id, book_id: book.id }).first('id') : null,
  ]);
  const extras = Object.fromEntries(detailCols.map((c) => { const k = c.slice(2); const v = book[k]; delete book[k]; return [k, v ?? null]; }));
  res.json({ ...toPublicBook(book), description: book.description, ...extras, tags: splitTags(extras.tags as string | null), is_favourite: Boolean(favourite), related: related.map(toPublicBook) });
});

storeCatalogueRouter.get('/books/:slug/reviews', async (req, res) => {
  const q = parse(pageQuery.extend({ sort: z.enum(['newest', 'highest', 'lowest', 'helpful']).default('newest') }), req.query);
  const book = await db('books').where({ slug: req.params.slug, status: 'published' }).first('id');
  if (!book) throw notFound('Book');
  const query = db('reviews as r').where({ 'r.book_id': book.id, 'r.status': 'approved' }).select(reviewCols(db));
  if (q.sort === 'highest') query.orderBy('r.rating', 'desc');
  if (q.sort === 'lowest') query.orderBy('r.rating', 'asc');
  if (q.sort === 'helpful') query.orderBy('r.helpful_count', 'desc');
  query.orderBy('r.id', 'desc');
  const [page, dist] = await Promise.all([
    paginate(query, q),
    db('reviews').where({ book_id: book.id, status: 'approved' }).groupBy('rating').select('rating').count({ n: '*' }),
  ]);
  const breakdown: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const d of dist as { rating: number; n: number }[]) breakdown[d.rating] = Number(d.n);
  res.json({ ...page, data: (page.data as Record<string, unknown>[]).map(toReview), breakdown });
});

// Any signed-in customer can review; buying the book is not required (it only earns the 5% reward).
storeCatalogueRouter.post('/books/:slug/reviews', formLimiter, requireCustomer, async (req, res) => {
  const body = parse(z.object({
    rating: z.coerce.number().int().min(1).max(5),
    body: z.string().trim().max(3000).nullish()
      .refine((v) => !v || v.split(/\s+/).filter(Boolean).length >= 10, 'Write at least 10 words'),
    name: z.string().trim().min(1).max(120).optional(),
  }), req.body);
  const book = await db('books').where({ slug: req.params.slug, status: 'published' }).first('id');
  if (!book) throw notFound('Book');
  const name = body.name || req.customer?.name;
  if (!name) throw fieldError('name', 'Name is required');
  const [id] = await db('reviews').insert({ book_id: book.id, customer_id: req.customer?.id ?? null, name, rating: body.rating, body: body.body || null });
  const review = toReview(await db('reviews as r').where('r.id', id).first(reviewCols(db)));
  res.status(201).json({ ...review, reward: req.customer ? await reviewReward(req.customer, book.id, id, review.verified, reqLang(req)) : null });
});

/**
 * The thank-you coupon for a review. An active "Reviewers" coupon from the admin wins: it is emailed
 * once per customer (not per review). Without one, a verified buyer's first review of a book gets
 * the built-in single-use 5% code.
 */
async function reviewReward(customer: { id: number; name: string | null; email: string }, bookId: number, reviewId: number, verified: boolean, lang: Lang) {
  const c = await audienceCoupon('reviewers');
  if (c) {
    const inserted = await db('coupon_grants').insert({ coupon_id: c.id, customer_id: customer.id, review_id: reviewId }).onConflict(['coupon_id', 'customer_id']).ignore();
    if (!inserted[0]) return null; // Already received this coupon.
    const book = await db('books').where({ id: bookId }).first('title_ar', 'title_en');
    await sendEmail(customer.email, 'review-reward', { name: customer.name, book_title: book?.title_ar, book_title_en: book?.title_en, coupon: { code: c.code, ...couponOffer(c) } }, lang);
    return { code: c.code, ...couponOffer(c) };
  }
  if (!verified) return null;
  const earlier = await db('reviews').where({ book_id: bookId, customer_id: customer.id }).whereNot({ id: reviewId }).first('id');
  if (earlier) return null;
  const code = `WAJD5-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  await db('coupons').insert({ code, type: 'percent', value: '5.000', min_order: '0.000', usage_limit: 1, ends_at: new Date(Date.now() + 90 * 864e5) });
  return { code, type: 'percent' as const, value: '5.000', min_order: '0.000', tiers: null, ends_at: null };
}

/** "Was this review helpful? Yes". Anonymous; the rate limit keeps it honest enough. */
storeCatalogueRouter.post('/reviews/:id/helpful', formLimiter, async (req, res) => {
  const id = Number(req.params.id);
  const n = await db('reviews').where({ id, status: 'approved' }).increment('helpful_count', 1);
  if (!n) throw notFound('Review');
  res.json(await db('reviews').where({ id }).first('id', 'helpful_count'));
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
  if (!existing) await db('back_in_stock_requests').insert({ book_id: book.id, email, lang: reqLang(req) });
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
  const author = await db('authors').where({ slug: req.params.slug })
    .first('id', 'name_ar', 'name_en', 'slug', 'bio', 'bio_en', 'photo_url', 'upcoming_title_ar', 'upcoming_title_en', 'upcoming_note', 'upcoming_cover_url');
  if (!author) throw notFound('Author');
  const authorReviews = () => db('reviews as r').join('books as b', 'b.id', 'r.book_id').where({ 'b.author_id': author.id, 'r.status': 'approved' });
  const [books, followers, following, reviews, stats, recent] = await Promise.all([
    publishedBooks().where('b.author_id', author.id).orderBy('b.id', 'desc'),
    db('author_follows').where({ author_id: author.id }).count({ n: '*' }).first(),
    req.customer ? db('author_follows').where({ author_id: author.id, email: req.customer.email }).first('id') : null,
    authorReviews().orderBy('r.id', 'desc').limit(6).select([...reviewCols(db), 'b.title_ar as book_title', 'b.title_en as book_title_en', 'b.slug as book_slug']),
    authorReviews().first(db.raw('round(avg(r.rating),1) as rating'), db.raw('count(*) as review_count')),
    // Initials of the latest followers for the avatar stack.
    db('author_follows as f').leftJoin('customers as cu', 'cu.id', 'f.customer_id').where('f.author_id', author.id).orderBy('f.id', 'desc').limit(3).select('cu.name', 'f.email'),
  ]);
  const s = stats as { rating: string | null; review_count: number } | undefined;
  res.json({
    ...author, books: books.map(toPublicBook), follower_count: Number(followers?.n ?? 0), is_following: Boolean(following),
    reviews: reviews.map(toReview), rating: s?.rating ? Number(s.rating) : null, review_count: Number(s?.review_count ?? 0),
    follower_initials: (recent as { name: string | null; email: string }[]).map((f) => (f.name || f.email).trim()[0]?.toUpperCase() ?? ''),
  });
});

/** Follow an author by email (guests) or as the logged-in customer. */
storeCatalogueRouter.post('/authors/:slug/follow', formLimiter, optionalCustomer, async (req, res) => {
  const body = parse(z.object({
    email: z.string().trim().toLowerCase().email().optional(),
    wants_new: z.boolean().default(true),
    wants_offers: z.boolean().default(true),
  }), req.body ?? {});
  const email = req.customer?.email ?? body.email;
  if (!email) throw fieldError('email', 'Email is required');
  const author = await db('authors').where({ slug: req.params.slug }).first('id');
  if (!author) throw notFound('Author');
  await db('author_follows').insert({ author_id: author.id, email, customer_id: req.customer?.id ?? null, wants_new: body.wants_new, wants_offers: body.wants_offers })
    .onConflict(['author_id', 'email']).merge(['wants_new', 'wants_offers']);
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
