import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { logger } from '../lib/logger.js';
import { pageQuery, paginate } from '../lib/pagination.js';
import { parse } from '../lib/validate.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { applyTapCharge } from '../services/payments.js';

export const paymentsRouter = Router();

/**
 * Tap webhook (public). The body is only used for the charge id: the charge itself is fetched
 * from Tap with our secret key before anything changes, so a forged request cannot mark an order paid.
 */
paymentsRouter.post('/tap/webhook', async (req, res) => {
  const id = String(req.body?.id ?? req.query.tap_id ?? '');
  if (!/^chg_[A-Za-z0-9_]+$/.test(id)) return res.json({ ok: true }); // refunds and other events need nothing here
  try {
    await applyTapCharge(id);
  } catch (err) {
    logger.error({ err, id }, 'Tap webhook processing failed');
    return res.status(500).json({ ok: false });
  }
  res.json({ ok: true });
});

paymentsRouter.get('/', requireAuth, requireRole('editor'), async (req, res) => {
  const q = parse(
    pageQuery.extend({
      status: z.enum(['pending', 'captured', 'failed', 'refunded']).optional(),
      provider: z.enum(['tap', 'upayments', 'cash', 'card_terminal']).optional(),
      search: z.string().optional(),
    }),
    req.query,
  );
  const query = db('payments as p')
    .join('orders as o', 'o.id', 'p.order_id')
    .select('p.id', 'p.provider', 'p.method', 'p.amount', 'p.status', 'p.track_id', 'p.payment_id', 'p.reference', 'p.created_at', 'o.id as order_id', 'o.number as order_number', 'o.channel', 'o.customer_name', 'o.currency')
    .orderBy('p.id', 'desc');
  if (q.status) query.where('p.status', q.status);
  if (q.provider) query.where('p.provider', q.provider);
  if (q.search) query.where((w) => w.where('o.number', 'like', `%${q.search}%`).orWhere('p.track_id', q.search!).orWhere('p.payment_id', q.search!).orWhere('p.reference', q.search!));
  res.json(await paginate(query, q));
});

/** Re-check a payment with Tap (for "pending" payments that never got a webhook). */
paymentsRouter.post('/:id/recheck', requireAuth, requireRole('editor'), async (req, res) => {
  const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
  const p = await db('payments').where({ id, provider: 'tap' }).first();
  if (!p?.track_id) return res.status(400).json({ error: { code: 'no_track_id', message: 'No Tap charge id stored for this payment' } });
  res.json(await applyTapCharge(p.track_id));
});
