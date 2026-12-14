import { config } from '../config.js';
import { db } from '../db/index.js';
import { badRequest, notFound } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { sendOrderEmail } from './orderEmails.js';
import { addEvent, assignNumbers } from './orders.js';
import { moveStock } from './stock.js';
import { createTapCharge, getTapCharge, mapTapStatus, tapMethod, type PaymentChoice } from './tap.js';


/**
 * Start an online payment for a web order (called by the storefront checkout).
 * Returns the Tap payment page to send the customer to.
 */
export async function startOnlinePayment(orderId: number, choice?: PaymentChoice, language: 'ar' | 'en' = 'ar') {
  const order = await db('orders').where({ id: orderId }).first();
  if (!order) throw notFound('Order');
  if (!['pending_payment', 'payment_failed'].includes(order.status)) throw badRequest('not_payable', 'This order is not awaiting payment');
  const token = order.access_token ? `&token=${order.access_token}` : '';
  const { id, url } = await createTapCharge({
    orderNumber: order.number,
    amount: order.total,
    description: `Dar Wajd order ${order.number}`,
    choice,
    lang: language,
    customer: { name: order.customer_name, email: order.customer_email, phone: order.customer_phone },
    redirectUrl: `${config.webUrl}/checkout/result?order=${order.number}${token}`,
    postUrl: `${config.apiPublicUrl}/api/payments/tap/webhook`,
  });
  await db('payments').insert({ order_id: orderId, provider: 'tap', method: choice ?? null, amount: order.total, status: 'pending', track_id: id });
  return { link: url };
}

/**
 * Apply a Tap charge to its order. Safe to call many times (webhook retries, return-page checks):
 * the order only moves forward once. The charge is always fetched from Tap, never taken from the request.
 */
export async function applyTapCharge(chargeId: string) {
  const charge = await getTapCharge(chargeId);
  const orderNumber = String(charge.metadata?.order_number ?? charge.reference?.order ?? '');
  const order = await db('orders').where({ number: orderNumber }).first();
  if (!order) {
    logger.warn({ chargeId, orderNumber }, 'Tap charge for unknown order');
    return { ok: false as const, reason: 'unknown_order' };
  }
  const outcome = mapTapStatus(charge.status);
  const method = tapMethod(charge);
  let failedNow = false;
  let paidNow = false;

  await db.transaction(async (trx) => {
    const o = await trx('orders').where({ id: order.id }).forUpdate().first();
    const payment = await trx('payments').where({ order_id: o.id, provider: 'tap', track_id: chargeId }).first();
    const paymentRow = {
      track_id: chargeId,
      payment_id: charge.reference?.payment ?? null,
      reference: charge.reference?.gateway ?? null,
      method: method ?? payment?.method ?? null,
      status: outcome,
      raw: JSON.stringify(charge),
      updated_at: trx.fn.now(),
    };
    if (payment?.status === 'refunded') return;
    if (payment) await trx('payments').where({ id: payment.id }).update(paymentRow);
    else await trx('payments').insert({ ...paymentRow, order_id: o.id, provider: 'tap', amount: o.total });

    if (outcome === 'captured' && ['pending_payment', 'payment_failed'].includes(o.status)) {
      if (o.status === 'payment_failed') {
        // Stock was released when the earlier attempt failed; take it again.
        const items = await trx('order_items').where({ order_id: o.id }).whereNotNull('book_id');
        for (const i of items) await moveStock(trx, { bookId: i.book_id, change: -i.quantity, reason: 'web_order', orderId: o.id, allowNegative: true });
      }
      await trx('orders').where({ id: o.id }).update({ status: 'paid', payment_status: 'paid', payment_method: paymentRow.method, updated_at: trx.fn.now() });
      if (!o.invoice_number) await assignNumbers(trx, o.id, 'web', true);
      await addEvent(trx, { orderId: o.id, type: 'payment', from: o.status, to: 'paid', note: `Tap ${charge.status} (${chargeId})` });
      paidNow = true;
    } else if (outcome === 'failed' && o.status === 'pending_payment') {
      const items = await trx('order_items').where({ order_id: o.id }).whereNotNull('book_id');
      for (const i of items) await moveStock(trx, { bookId: i.book_id, change: i.quantity, reason: 'order_cancel', note: 'Payment failed', orderId: o.id });
      await trx('orders').where({ id: o.id }).update({ status: 'payment_failed', payment_status: 'failed', updated_at: trx.fn.now() });
      await addEvent(trx, { orderId: o.id, type: 'payment', from: o.status, to: 'payment_failed', note: `Tap ${charge.status} (${chargeId})` });
      failedNow = true;
    }
  });

  if (failedNow) {
    await sendOrderEmail(order.id, 'payment-failed', {
      payment_method: method,
      retry_url: `${config.webUrl}/checkout/retry?order=${order.number}${order.access_token ? `&token=${order.access_token}` : ''}`,
    });
  }
  if (paidNow) await sendOrderEmail(order.id, 'order-paid');
  return { ok: true as const, orderId: order.id, outcome };
}

/**
 * Web orders reserve stock at checkout. When the customer never finishes paying (closed the tab,
 * left the gateway), the order is marked payment_failed after `minutes` so the books go back on sale.
 * A late successful payment still works: applyTapCharge takes the stock again.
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
