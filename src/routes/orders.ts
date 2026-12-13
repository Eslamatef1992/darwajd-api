import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { fromFils, toFils } from '../lib/money.js';
import { pageQuery, paginate } from '../lib/pagination.js';
import { parse } from '../lib/validate.js';
import { requireRole } from '../middleware/auth.js';
import { sendTemplate } from '../services/mailgun.js';
import { addEvent, allowedTransitions, getOrderDetail, type OrderStatus } from '../services/orders.js';
import { moveStock } from '../services/stock.js';
import { createRefund, getPaymentStatus } from '../services/upayments.js';

export const ordersRouter = Router();
const staff = requireRole('editor');
const idParam = z.object({ id: z.coerce.number().int().positive() });

const statuses = ['pending_payment', 'payment_failed', 'paid', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded'] as const;

const listQuery = pageQuery.extend({
  search: z.string().optional(),
  status: z.enum(statuses).optional(),
  channel: z.enum(['web', 'pos']).optional(),
  payment_method: z.string().optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
});

function listOrdersQuery(q: z.infer<typeof listQuery>) {
  const query = db('orders as o')
    .select(
      'o.id', 'o.number', 'o.channel', 'o.status', 'o.payment_status', 'o.payment_method', 'o.total',
      'o.customer_name', 'o.customer_phone', 'o.created_at',
      db.raw('(select coalesce(sum(quantity),0) from order_items i where i.order_id = o.id) as item_count'),
    )
    .orderBy('o.id', 'desc');
  if (q.search) {
    const s = q.search.trim();
    query.where((w) => w.where('o.number', 'like', `%${s}%`).orWhere('o.customer_phone', 'like', `%${s}%`).orWhere('o.customer_name', 'like', `%${s}%`));
  }
  if (q.status) query.where('o.status', q.status);
  if (q.channel) query.where('o.channel', q.channel);
  if (q.payment_method) query.where('o.payment_method', q.payment_method);
  if (q.from) query.where('o.created_at', '>=', `${q.from} 00:00:00`);
  if (q.to) query.where('o.created_at', '<=', `${q.to} 23:59:59`);
  return query;
}

ordersRouter.get('/', staff, async (req, res) => {
  const q = parse(listQuery, req.query);
  res.json(await paginate(listOrdersQuery(q), q));
});

ordersRouter.get('/counts', staff, async (_req, res) => {
  const rows = await db('orders').select('status').count({ n: '*' }).groupBy('status');
  res.json(Object.fromEntries((rows as { status: string; n: number }[]).map((r) => [r.status, Number(r.n)])));
});

/** CSV export with the same filters as the list (UTF-8 with BOM so Excel shows Arabic). */
ordersRouter.get('/export.csv', staff, async (req, res) => {
  const q = parse(listQuery, req.query);
  const rows = await listOrdersQuery(q).limit(10000);
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const header = ['number', 'channel', 'status', 'payment_status', 'payment_method', 'total_kwd', 'customer_name', 'customer_phone', 'items', 'created_at'];
  const lines = rows.map((r: Record<string, unknown>) =>
    [r.number, r.channel, r.status, r.payment_status, r.payment_method, r.total, r.customer_name, r.customer_phone, r.item_count, new Date(r.created_at as string).toISOString()].map(esc).join(','),
  );
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="orders.csv"');
  res.send('﻿' + [header.join(','), ...lines].join('\n'));
});

ordersRouter.get('/:id', staff, async (req, res) => {
  const { id } = parse(idParam, req.params);
  res.json(await getOrderDetail(id));
});

/** Items are put back on the shelf only while they are still reserved by this order. */
const holdsStock = (s: OrderStatus) => ['pending_payment', 'paid', 'processing'].includes(s);

ordersRouter.post('/:id/status', staff, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(z.object({ status: z.enum(statuses), note: z.string().max(500).nullish() }), req.body);
  const order = await db.transaction(async (trx) => {
    const o = await trx('orders').where({ id }).forUpdate().first();
    if (!o) throw notFound('Order');
    if (o.channel === 'pos') throw badRequest('pos_order', 'POS sales are changed from the POS (void or return)');
    if (!allowedTransitions[o.status as OrderStatus].includes(body.status)) {
      throw conflict('invalid_transition', `Cannot change an order from ${o.status} to ${body.status}`);
    }
    if (body.status === 'cancelled' && holdsStock(o.status)) {
      const items = await trx('order_items').where({ order_id: id }).whereNotNull('book_id');
      for (const i of items) {
        await moveStock(trx, { bookId: i.book_id, change: i.quantity, reason: 'order_cancel', orderId: id, adminUserId: req.user!.id });
      }
    }
    await trx('orders').where({ id }).update({ status: body.status, updated_at: trx.fn.now() });
    await addEvent(trx, { orderId: id, type: 'status', from: o.status, to: body.status, note: body.note, adminUserId: req.user!.id });
    return o;
  });

  if (body.status === 'shipped' && order.customer_email) {
    const items = await db('order_items').where({ order_id: id });
    const a = typeof order.shipping_address === 'string' ? JSON.parse(order.shipping_address) : order.shipping_address;
    await sendTemplate(order.customer_email, `طلبك ${order.number} في الطريق`, 'order-shipped', {
      customer_name: order.customer_name ?? '',
      order_number: order.number,
      delivery_window: 'خلال ١-٢ يوم عمل',
      items_summary: items.map((i) => `${i.title} × ${i.quantity}`).join('، '),
      address_line: a ? [a.governorate, a.area, `قطعة ${a.block}`, `شارع ${a.street}`, `منزل ${a.house}`].filter(Boolean).join('، ') : '',
      order_url: `${config.webUrl}/account/orders/${order.number}`,
    });
  }
  res.json(await getOrderDetail(id));
});

ordersRouter.post('/:id/notes', staff, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const { note } = parse(z.object({ note: z.string().trim().min(1).max(500) }), req.body);
  if (!(await db('orders').where({ id }).first('id'))) throw notFound('Order');
  await addEvent(db, { orderId: id, type: 'note', note, adminUserId: req.user!.id });
  res.json(await getOrderDetail(id));
});

/**
 * Refund a web order paid through UPayments. Full or partial; a full refund marks the order refunded.
 * restock puts all items back in stock (use when the books came back).
 */
ordersRouter.post('/:id/refund', requireRole(), async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(
    z.object({ amount: z.union([z.string(), z.number()]), reason: z.string().max(255).nullish(), restock: z.boolean().default(false) }),
    req.body,
  );
  const order = await db('orders').where({ id }).first();
  if (!order) throw notFound('Order');
  if (order.channel !== 'web') throw badRequest('pos_order', 'POS sales are refunded from POS returns');
  const amount = toFils(body.amount);
  const refundable = toFils(order.total) - toFils(order.refunded_total);
  if (amount <= 0 || amount > refundable) throw badRequest('invalid_amount', `Refund must be between 0.001 and ${fromFils(refundable)} KWD`);
  const payment = await db('payments').where({ order_id: id, provider: 'upayments', status: 'captured' }).orderBy('id', 'desc').first();
  if (!payment) throw badRequest('no_captured_payment', 'This order has no captured online payment to refund');

  let refundOrderId = payment.refund_order_id as string | null;
  if (!refundOrderId && payment.track_id) {
    const status = await getPaymentStatus(payment.track_id);
    refundOrderId = status.refund_order_id ?? null;
    if (refundOrderId) await db('payments').where({ id: payment.id }).update({ refund_order_id: refundOrderId });
  }
  if (!refundOrderId) throw badRequest('missing_refund_id', 'UPayments did not return a refund order id for this payment');

  const result = await createRefund({
    refundOrderId,
    amount: fromFils(amount),
    reference: `${order.number}-R${Date.now()}`,
    customerName: order.customer_name ?? undefined,
    customerEmail: order.customer_email ?? undefined,
    customerMobile: order.customer_phone ?? undefined,
  });

  await db.transaction(async (trx) => {
    const newRefunded = toFils(order.refunded_total) + amount;
    const full = newRefunded >= toFils(order.total);
    await trx('refunds').insert({
      order_id: id, method: 'upayments', amount: fromFils(amount), reason: body.reason ?? null,
      status: 'done', provider_ref: result.refundOrderId ?? result.refundArn ?? null, raw: JSON.stringify(result), admin_user_id: req.user!.id,
    });
    await trx('orders').where({ id }).update({
      refunded_total: fromFils(newRefunded),
      payment_status: full ? 'refunded' : 'partially_refunded',
      ...(full ? { status: 'refunded' } : {}),
      updated_at: trx.fn.now(),
    });
    if (full) await trx('payments').where({ id: payment.id }).update({ status: 'refunded' });
    if (body.restock) {
      const items = await trx('order_items').where({ order_id: id }).whereNotNull('book_id');
      for (const i of items) {
        const qty = i.quantity - i.returned_quantity;
        if (qty <= 0) continue;
        await moveStock(trx, { bookId: i.book_id, change: qty, reason: 'order_cancel', note: 'Refund', orderId: id, adminUserId: req.user!.id });
        await trx('order_items').where({ id: i.id }).update({ returned_quantity: i.quantity });
      }
    }
    await addEvent(trx, { orderId: id, type: 'refund', from: order.status, to: full ? 'refunded' : order.status, note: `${fromFils(amount)} د.ك عبر UPayments${body.reason ? ` — ${body.reason}` : ''}`, adminUserId: req.user!.id });
  });
  res.json(await getOrderDetail(id));
});
