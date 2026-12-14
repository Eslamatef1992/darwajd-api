import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { notFound } from '../lib/errors.js';
import { pageQuery, paginate } from '../lib/pagination.js';
import { parse } from '../lib/validate.js';
import { requireRole } from '../middleware/auth.js';

/** Admin views of what customers send from the website: reviews, contact messages, notify-me requests. */
export const inboxRouter = Router();
const staff = requireRole('editor');
const idParam = z.object({ id: z.coerce.number().int().positive() });

inboxRouter.get('/reviews', staff, async (req, res) => {
  const q = parse(pageQuery.extend({
    status: z.enum(['approved', 'hidden']).optional(),
    rating: z.coerce.number().int().min(1).max(5).optional(),
    search: z.string().trim().max(100).optional(),
    book_id: z.coerce.number().int().positive().optional(),
  }), req.query);
  const query = db('reviews as r').join('books as b', 'b.id', 'r.book_id').leftJoin('customers as c', 'c.id', 'r.customer_id')
    .select('r.*', 'b.title_ar as book_title', 'b.title_en as book_title_en', 'b.slug as book_slug', 'c.email as customer_email', 'c.name as customer_name')
    .orderBy('r.id', 'desc');
  if (q.status) query.where('r.status', q.status);
  if (q.rating) query.where('r.rating', q.rating);
  if (q.book_id) query.where('r.book_id', q.book_id);
  if (q.search) {
    const like = `%${q.search}%`;
    query.where((w) => w.where('b.title_ar', 'like', like).orWhere('b.title_en', 'like', like).orWhere('r.name', 'like', like)
      .orWhere('c.email', 'like', like).orWhere('r.body', 'like', like));
  }
  res.json(await paginate(query, q));
});

/** Deleting is for the admin role only; editors can hide a review instead. Book ratings are computed live, so they update at once. */
inboxRouter.delete('/reviews/:id', requireRole('admin'), async (req, res) => {
  const { id } = parse(idParam, req.params);
  if (!(await db('reviews').where({ id }).del())) throw notFound('Review');
  res.status(204).end();
});

inboxRouter.patch('/reviews/:id', staff, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const { status } = parse(z.object({ status: z.enum(['approved', 'hidden']) }), req.body);
  if (!(await db('reviews').where({ id }).update({ status, updated_at: db.fn.now() }))) throw notFound('Review');
  res.json(await db('reviews').where({ id }).first());
});

inboxRouter.get('/contact-messages', staff, async (req, res) => {
  const q = parse(pageQuery.extend({ status: z.enum(['new', 'handled']).optional(), type: z.enum(['request', 'publish', 'other']).optional() }), req.query);
  const query = db('contact_messages').orderBy('id', 'desc');
  if (q.status) query.where('status', q.status);
  if (q.type) query.where('type', q.type);
  res.json(await paginate(query, q));
});

inboxRouter.patch('/contact-messages/:id', staff, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const { status } = parse(z.object({ status: z.enum(['new', 'handled']) }), req.body);
  if (!(await db('contact_messages').where({ id }).update({ status }))) throw notFound('Message');
  res.json(await db('contact_messages').where({ id }).first());
});

/** Books with people waiting for a back-in-stock email (sent automatically when stock goes above zero). */
inboxRouter.get('/back-in-stock', staff, async (_req, res) => {
  const rows = await db('back_in_stock_requests as r').join('books as b', 'b.id', 'r.book_id').whereNull('r.notified_at')
    .groupBy('b.id', 'b.title_ar', 'b.stock').select('b.id as book_id', 'b.title_ar', 'b.stock', db.raw('count(*) as waiting'))
    .orderBy('waiting', 'desc');
  res.json(rows.map((r) => ({ ...r, waiting: Number(r.waiting) })));
});
