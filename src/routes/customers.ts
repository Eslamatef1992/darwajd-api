import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { notFound } from '../lib/errors.js';
import { pageQuery, paginate } from '../lib/pagination.js';
import { parse } from '../lib/validate.js';
import { requireRole } from '../middleware/auth.js';

export const customersRouter = Router();

customersRouter.get('/', requireRole('editor'), async (req, res) => {
  const q = parse(pageQuery.extend({ search: z.string().optional(), type: z.enum(['guest', 'registered']).optional() }), req.query);
  const query = db('customers as c')
    .select('c.id', 'c.name', 'c.email', 'c.phone', 'c.is_guest', 'c.created_at',
      db.raw("(select count(*) from orders o where o.customer_id = c.id and o.status not in ('cancelled','pending_payment','payment_failed')) as order_count"),
      db.raw("(select coalesce(round(sum((total - refunded_total) / fx_rate), 3),0) from orders o where o.customer_id = c.id and o.status not in ('cancelled','pending_payment','payment_failed')) as total_spent"))
    .orderBy('c.id', 'desc');
  if (q.search) query.where((w) => w.where('c.name', 'like', `%${q.search}%`).orWhere('c.email', 'like', `%${q.search}%`).orWhere('c.phone', 'like', `%${q.search}%`));
  if (q.type) query.where('c.is_guest', q.type === 'guest');
  res.json(await paginate(query, q));
});

customersRouter.get('/:id', requireRole('editor'), async (req, res) => {
  const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
  const customer = await db('customers').where({ id }).first('id', 'name', 'email', 'phone', 'is_guest', 'created_at');
  if (!customer) throw notFound('Customer');
  const [addresses, orders] = await Promise.all([
    db('addresses').where({ customer_id: id }),
    db('orders').where({ customer_id: id }).orderBy('id', 'desc').limit(50).select('id', 'number', 'channel', 'status', 'total', 'currency', 'created_at'),
  ]);
  res.json({ ...customer, addresses, orders });
});
