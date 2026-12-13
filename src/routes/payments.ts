import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { logger } from '../lib/logger.js';
import { pageQuery, paginate } from '../lib/pagination.js';
import { parse } from '../lib/validate.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { applyUPaymentsStatus } from '../services/payments.js';

export const paymentsRouter = Router();

/**
 * UPayments webhook (public). The payload is not signed, so it is only used as a hint:
 * the real status is fetched from UPayments by track_id before anything changes.
 */
paymentsRouter.post('/upayments/webhook', async (req, res) => {
  const trackId = String(req.body?.track_id ?? req.query.track_id ?? '');
  if (!trackId) return res.status(400).json({ ok: false });
  try {
    await applyUPaymentsStatus(trackId);
  } catch (err) {
    logger.error({ err, trackId }, 'UPayments webhook processing failed');
    return res.status(500).json({ ok: false });
  }
  res.json({ ok: true });
});

paymentsRouter.get('/', requireAuth, requireRole('editor'), async (req, res) => {
  const q = parse(
    pageQuery.extend({
      status: z.enum(['pending', 'captured', 'failed', 'refunded']).optional(),
      provider: z.enum(['upayments', 'cash', 'card_terminal']).optional(),
      search: z.string().optional(),
    }),
    req.query,
  );
  const query = db('payments as p')
    .join('orders as o', 'o.id', 'p.order_id')
    .select('p.id', 'p.provider', 'p.method', 'p.amount', 'p.status', 'p.track_id', 'p.payment_id', 'p.reference', 'p.created_at', 'o.id as order_id', 'o.number as order_number', 'o.channel', 'o.customer_name')
    .orderBy('p.id', 'desc');
  if (q.status) query.where('p.status', q.status);
  if (q.provider) query.where('p.provider', q.provider);
  if (q.search) query.where((w) => w.where('o.number', 'like', `%${q.search}%`).orWhere('p.track_id', q.search!).orWhere('p.payment_id', q.search!).orWhere('p.reference', q.search!));
  res.json(await paginate(query, q));
});

/** Re-check a payment with UPayments (for "pending" payments that never got a webhook). */
paymentsRouter.post('/:id/recheck', requireAuth, requireRole('editor'), async (req, res) => {
  const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
  const p = await db('payments').where({ id, provider: 'upayments' }).first();
  if (!p?.track_id) return res.status(400).json({ error: { code: 'no_track_id', message: 'No UPayments track id stored for this payment yet' } });
  res.json(await applyUPaymentsStatus(p.track_id));
});
