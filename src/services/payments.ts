import { config } from '../config.js';
import { db } from '../db/index.js';
import { badRequest, notFound } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { sendTemplate } from './mailgun.js';
import { addEvent, assignNumbers } from './orders.js';
import { moveStock } from './stock.js';
import { createCharge, getPaymentStatus, mapResult, type UPaymentsSource } from './upayments.js';

const methodLabels: Record<string, string> = {
  knet: 'كي نت', cc: 'بطاقة ائتمان', 'apple-pay': 'Apple Pay', 'google-pay': 'Google Pay', 'samsung-pay': 'Samsung Pay',
};

/**
 * Start an online payment for a web order (called by the storefront checkout).
 * Returns the UPayments link to redirect the customer to.
 */
export async function startUPaymentsCharge(orderId: number, source?: UPaymentsSource, language: 'ar' | 'en' = 'ar') {
  const order = await db('orders').where({ id: orderId }).first();
  if (!order) throw notFound('Order');
  if (!['pending_payment', 'payment_failed'].includes(order.status)) throw badRequest('not_payable', 'This order is not awaiting payment');
  const items = await db('order_items').where({ order_id: orderId });
  const { link } = await createCharge({
    orderId: order.number,
    description: `Dar Wajd order ${order.number}`,
    amount: order.total,
    language,
    source,
    customer: { uniqueId: order.customer_id ? String(order.customer_id) : undefined, name: order.customer_name ?? undefined, email: order.customer_email ?? undefined, mobile: order.customer_phone ?? undefined },
    products: items.map((i) => ({ name: i.title, price: Number(i.unit_price), quantity: i.quantity })),
    returnUrl: `${config.webUrl}/checkout/result?order=${order.number}`,
    cancelUrl: `${config.webUrl}/checkout/result?order=${order.number}&cancelled=1`,
    notificationUrl: `${config.apiPublicUrl}/api/payments/upayments/webhook`,
  });
  await db('payments').insert({ order_id: orderId, provider: 'upayments', method: source ?? null, amount: order.total, status: 'pending' });
  return { link };
}

/**
 * Apply a UPayments status to its order. Safe to call many times (webhook retries, return-page checks):
 * the order only moves forward once.
 */
export async function applyUPaymentsStatus(trackId: string) {
  const status = await getPaymentStatus(trackId);
  const orderNumber = String(status.order_id ?? status.requested_order_id ?? '');
  const order = await db('orders').where({ number: orderNumber }).first();
  if (!order) {
    logger.warn({ trackId, orderNumber }, 'UPayments status for unknown order');
    return { ok: false as const, reason: 'unknown_order' };
  }
  const outcome = mapResult(status.result);
  const terminal = status.isTerminalStatus !== false;
  let failedNow = false;

  await db.transaction(async (trx) => {
    const o = await trx('orders').where({ id: order.id }).forUpdate().first();
    let payment = await trx('payments').where({ order_id: o.id, provider: 'upayments', track_id: trackId }).first();
    if (!payment) payment = await trx('payments').where({ order_id: o.id, provider: 'upayments', status: 'pending' }).whereNull('track_id').orderBy('id', 'desc').first();
    const paymentRow = {
      track_id: trackId,
      payment_id: status.payment_id ?? null,
      refund_order_id: status.refund_order_id ?? null,
      method: status.payment_method ?? payment?.method ?? null,
      status: outcome === 'captured' ? 'captured' : outcome === 'failed' && terminal ? 'failed' : 'pending',
      raw: JSON.stringify(status),
      updated_at: trx.fn.now(),
    };
    if (payment) await trx('payments').where({ id: payment.id }).update(paymentRow);
    else await trx('payments').insert({ ...paymentRow, order_id: o.id, provider: 'upayments', amount: o.total });

    if (outcome === 'captured' && ['pending_payment', 'payment_failed'].includes(o.status)) {
      if (o.status === 'payment_failed') {
        // Stock was released when the earlier attempt failed; take it again.
        const items = await trx('order_items').where({ order_id: o.id }).whereNotNull('book_id');
        for (const i of items) await moveStock(trx, { bookId: i.book_id, change: -i.quantity, reason: 'web_order', orderId: o.id, allowNegative: true });
      }
      await trx('orders').where({ id: o.id }).update({ status: 'paid', payment_status: 'paid', payment_method: paymentRow.method, updated_at: trx.fn.now() });
      if (!o.invoice_number) await assignNumbers(trx, o.id, 'web', true);
      await addEvent(trx, { orderId: o.id, type: 'payment', from: o.status, to: 'paid', note: `UPayments ${status.result} (${trackId})` });
    } else if (outcome === 'failed' && terminal && o.status === 'pending_payment') {
      const items = await trx('order_items').where({ order_id: o.id }).whereNotNull('book_id');
      for (const i of items) await moveStock(trx, { bookId: i.book_id, change: i.quantity, reason: 'order_cancel', note: 'Payment failed', orderId: o.id });
      await trx('orders').where({ id: o.id }).update({ status: 'payment_failed', payment_status: 'failed', updated_at: trx.fn.now() });
      await addEvent(trx, { orderId: o.id, type: 'payment', from: o.status, to: 'payment_failed', note: `UPayments ${status.result} (${trackId})` });
      failedNow = true;
    }
  });

  if (failedNow && order.customer_email) {
    await sendTemplate(order.customer_email, `لم تكتمل عملية الدفع للطلب ${order.number}`, 'payment-failed', {
      order_number: order.number,
      amount: order.total,
      payment_method: methodLabels[status.payment_method ?? ''] ?? status.payment_method ?? '',
      retry_url: `${config.webUrl}/checkout/retry?order=${order.number}${order.access_token ? `&token=${order.access_token}` : ''}`,
    });
  }
  return { ok: true as const, orderId: order.id, outcome };
}

/**
 * Web orders reserve stock at checkout. When the customer never finishes paying (closed the tab,
 * left the gateway), the order is marked payment_failed after `minutes` so the books go back on sale.
 * A late successful payment still works: applyUPaymentsStatus takes the stock again.
 */
export async function expireUnpaidOrders(minutes = 60): Promise<number> {
  const stale = await db('orders')
    .where({ channel: 'web', status: 'pending_payment' })
    .where('created_at', '<', new Date(Date.now() - minutes * 60 * 1000))
    .select('id');
  let n = 0;
  for (const { id } of stale) {
    await db.transaction(async (trx) => {
      const o = await trx('orders').where({ id }).forUpdate().first();
      if (o.status !== 'pending_payment') return;
      const items = await trx('order_items').where({ order_id: id }).whereNotNull('book_id');
      for (const i of items) await moveStock(trx, { bookId: i.book_id, change: i.quantity, reason: 'order_cancel', note: 'Payment not completed', orderId: id });
      await trx('orders').where({ id }).update({ status: 'payment_failed', payment_status: 'failed', updated_at: trx.fn.now() });
      await addEvent(trx, { orderId: id, type: 'payment', from: 'pending_payment', to: 'payment_failed', note: `Payment not completed within ${minutes} minutes` });
      n++;
    });
  }
  return n;
}
