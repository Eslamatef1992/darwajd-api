import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { pageQuery, paginate } from '../../lib/pagination.js';
import { parse } from '../../lib/validate.js';
import { requireCustomer } from '../../middleware/customerAuth.js';
import { addEvent } from '../../services/orders.js';
import { moveStock } from '../../services/stock.js';
import { publishedBooks, toPublicBook } from './catalogue.js';

/** Logged-in customer area: orders, addresses, favourites, followed authors and reviews. */
export const accountRouter = Router();
accountRouter.use(requireCustomer);

const idParam = z.object({ id: z.coerce.number().int().positive() });
const visibleStatuses = ['pending_payment', 'payment_failed', 'paid', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded'];

/** Orders tab: "current" = not finished yet, "completed" = delivered, "cancelled" = cancelled or refunded. */
accountRouter.get('/orders', async (req, res) => {
  const q = parse(pageQuery.extend({ tab: z.enum(['current', 'completed', 'cancelled']).optional() }), req.query);
  const query = db('orders as o')
    .where('o.customer_id', req.customer!.id)
    .where('o.channel', 'web')
    .whereIn('o.status', visibleStatuses)
    .select('o.id', 'o.number', 'o.invoice_number', 'o.status', 'o.payment_status', 'o.payment_method', 'o.total', 'o.created_at',
      db.raw('(select coalesce(sum(quantity),0) from order_items i where i.order_id = o.id) as item_count'),
      db.raw('(select b.cover_url from order_items i join books b on b.id = i.book_id where i.order_id = o.id order by i.id limit 1) as cover_url'))
    .orderBy('o.id', 'desc');
  if (q.tab === 'current') query.whereIn('o.status', ['pending_payment', 'payment_failed', 'paid', 'processing', 'shipped']);
  if (q.tab === 'completed') query.where('o.status', 'delivered');
  if (q.tab === 'cancelled') query.whereIn('o.status', ['cancelled', 'refunded']);
  const counts = await db('orders').where({ customer_id: req.customer!.id, channel: 'web' }).select('status').count({ n: '*' }).groupBy('status');
  const by = Object.fromEntries((counts as { status: string; n: number }[]).map((c) => [c.status, Number(c.n)]));
  const sum = (...s: string[]) => s.reduce((a, k) => a + (by[k] ?? 0), 0);
  res.json({
    ...(await paginate(query, q)),
    counts: { current: sum('pending_payment', 'payment_failed', 'paid', 'processing', 'shipped'), completed: sum('delivered'), cancelled: sum('cancelled', 'refunded') },
  });
});

export async function publicOrder(orderId: number) {
  const o = await db('orders').where({ id: orderId }).first();
  const items = await db('order_items as i').leftJoin('books as b', 'b.id', 'i.book_id').where('i.order_id', orderId)
    .select('i.id', 'i.book_id', 'i.title', 'i.unit_price', 'i.quantity', 'i.line_total', 'b.cover_url', 'b.slug');
  const events = await db('order_events').where({ order_id: orderId }).whereIn('type', ['status', 'payment']).orderBy('id').select('to_status', 'created_at');
  return {
    number: o.number, invoice_number: o.invoice_number, status: o.status, payment_status: o.payment_status, payment_method: o.payment_method,
    subtotal: o.subtotal, discount: o.discount, delivery_fee: o.delivery_fee, total: o.total, refunded_total: o.refunded_total, coupon_code: o.coupon_code,
    customer_name: o.customer_name, customer_phone: o.customer_phone, customer_email: o.customer_email,
    shipping_address: typeof o.shipping_address === 'string' ? JSON.parse(o.shipping_address) : o.shipping_address,
    notes: o.notes, created_at: o.created_at, items, timeline: events,
    can_cancel: ['pending_payment', 'payment_failed'].includes(o.status),
    can_retry_payment: ['pending_payment', 'payment_failed'].includes(o.status),
  };
}

accountRouter.get('/orders/:number', async (req, res) => {
  const o = await db('orders').where({ number: req.params.number, customer_id: req.customer!.id }).first('id');
  if (!o) throw notFound('Order');
  res.json(await publicOrder(o.id));
});

/** Customers can cancel only orders that have not been paid yet. Paid orders are cancelled by staff (refund). */
accountRouter.post('/orders/:number/cancel', async (req, res) => {
  const id = await db.transaction(async (trx) => {
    const o = await trx('orders').where({ number: req.params.number, customer_id: req.customer!.id }).forUpdate().first();
    if (!o) throw notFound('Order');
    if (!['pending_payment', 'payment_failed'].includes(o.status)) throw badRequest('not_cancellable', 'This order can no longer be cancelled here. Please contact us.');
    if (o.status === 'pending_payment') {
      const items = await trx('order_items').where({ order_id: o.id }).whereNotNull('book_id');
      for (const i of items) await moveStock(trx, { bookId: i.book_id, change: i.quantity, reason: 'order_cancel', note: 'Cancelled by customer', orderId: o.id });
    }
    await trx('orders').where({ id: o.id }).update({ status: 'cancelled', updated_at: trx.fn.now() });
    await addEvent(trx, { orderId: o.id, type: 'status', from: o.status, to: 'cancelled', note: 'Cancelled by customer' });
    return o.id as number;
  });
  res.json(await publicOrder(id));
});

/* ---------- Addresses ---------- */

export const addressBody = z.object({
  label: z.string().trim().max(60).nullish(),
  governorate: z.string().trim().min(1).max(60),
  area: z.string().trim().min(1).max(80),
  block: z.string().trim().min(1).max(20),
  street: z.string().trim().min(1).max(120),
  avenue: z.string().trim().max(60).nullish(),
  house: z.string().trim().min(1).max(40),
  floor: z.string().trim().max(20).nullish(),
  flat: z.string().trim().max(20).nullish(),
  notes: z.string().trim().max(255).nullish(),
});

accountRouter.get('/addresses', async (req, res) => {
  res.json(await db('addresses').where({ customer_id: req.customer!.id }).orderBy('is_default', 'desc').orderBy('id', 'desc'));
});

accountRouter.post('/addresses', async (req, res) => {
  const body = parse(addressBody.extend({ is_default: z.boolean().default(false) }), req.body);
  const cid = req.customer!.id;
  const id = await db.transaction(async (trx) => {
    const count = await trx('addresses').where({ customer_id: cid }).count({ n: '*' }).first();
    const isDefault = body.is_default || Number(count?.n ?? 0) === 0;
    if (isDefault) await trx('addresses').where({ customer_id: cid }).update({ is_default: false });
    const [newId] = await trx('addresses').insert({ ...body, customer_id: cid, is_default: isDefault });
    return newId;
  });
  res.status(201).json(await db('addresses').where({ id }).first());
});

accountRouter.put('/addresses/:id', async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(addressBody.extend({ is_default: z.boolean().default(false) }), req.body);
  const cid = req.customer!.id;
  await db.transaction(async (trx) => {
    const a = await trx('addresses').where({ id, customer_id: cid }).first();
    if (!a) throw notFound('Address');
    if (body.is_default) await trx('addresses').where({ customer_id: cid }).update({ is_default: false });
    await trx('addresses').where({ id }).update({ ...body, is_default: body.is_default || a.is_default, updated_at: trx.fn.now() });
  });
  res.json(await db('addresses').where({ id }).first());
});

accountRouter.delete('/addresses/:id', async (req, res) => {
  const { id } = parse(idParam, req.params);
  const cid = req.customer!.id;
  const a = await db('addresses').where({ id, customer_id: cid }).first();
  if (!a) throw notFound('Address');
  await db('addresses').where({ id }).delete();
  if (a.is_default) {
    const next = await db('addresses').where({ customer_id: cid }).orderBy('id', 'desc').first('id');
    if (next) await db('addresses').where({ id: next.id }).update({ is_default: true });
  }
  res.json({ ok: true });
});

/* ---------- Favourites ---------- */

accountRouter.get('/favourites', async (req, res) => {
  const rows = await publishedBooks().join('favourites as f', 'f.book_id', 'b.id').where('f.customer_id', req.customer!.id).orderBy('f.id', 'desc');
  res.json(rows.map(toPublicBook));
});

accountRouter.put('/favourites/:bookId', async (req, res) => {
  const { bookId } = parse(z.object({ bookId: z.coerce.number().int().positive() }), req.params);
  if (!(await db('books').where({ id: bookId }).first('id'))) throw notFound('Book');
  await db('favourites').insert({ customer_id: req.customer!.id, book_id: bookId }).onConflict(['customer_id', 'book_id']).ignore();
  res.json({ ok: true });
});

accountRouter.delete('/favourites/:bookId', async (req, res) => {
  const { bookId } = parse(z.object({ bookId: z.coerce.number().int().positive() }), req.params);
  await db('favourites').where({ customer_id: req.customer!.id, book_id: bookId }).delete();
  res.json({ ok: true });
});

/* ---------- Followed authors ---------- */

accountRouter.get('/follows', async (req, res) => {
  const rows = await db('author_follows as f').join('authors as a', 'a.id', 'f.author_id')
    .where('f.email', req.customer!.email)
    .select('a.id', 'a.name_ar', 'a.slug', 'a.photo_url', 'f.created_at',
      db.raw("(select count(*) from books b where b.author_id = a.id and b.status = 'published') as book_count"))
    .orderBy('f.id', 'desc');
  res.json(rows.map((r) => ({ ...r, book_count: Number(r.book_count) })));
});

accountRouter.delete('/follows/:authorId', async (req, res) => {
  const { authorId } = parse(z.object({ authorId: z.coerce.number().int().positive() }), req.params);
  await db('author_follows').where({ author_id: authorId, email: req.customer!.email }).delete();
  res.json({ ok: true });
});

/* ---------- My reviews ---------- */

accountRouter.get('/reviews', async (req, res) => {
  res.json(await db('reviews as r').join('books as b', 'b.id', 'r.book_id').where('r.customer_id', req.customer!.id)
    .orderBy('r.id', 'desc')
    .select('r.id', 'r.rating', 'r.body', 'r.status', 'r.created_at', 'b.title_ar as book_title', 'b.slug as book_slug', 'b.cover_url'));
});

accountRouter.delete('/reviews/:id', async (req, res) => {
  const { id } = parse(idParam, req.params);
  const n = await db('reviews').where({ id, customer_id: req.customer!.id }).delete();
  if (!n) throw notFound('Review');
  res.json({ ok: true });
});
