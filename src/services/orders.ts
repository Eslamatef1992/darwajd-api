import { db, type Trx } from '../db/index.js';
import { notFound } from '../lib/errors.js';

export type OrderStatus =
  | 'pending_payment' | 'payment_failed' | 'paid' | 'processing' | 'shipped' | 'delivered' | 'cancelled' | 'refunded';

/** Status changes staff can make from the order screen. Payment-driven changes come from the webhook. */
export const allowedTransitions: Record<OrderStatus, OrderStatus[]> = {
  pending_payment: ['cancelled'],
  payment_failed: ['cancelled'],
  paid: ['processing', 'shipped', 'cancelled'],
  processing: ['shipped', 'cancelled'],
  shipped: ['delivered'],
  delivered: [],
  cancelled: [],
  refunded: [],
};

/** W-10001 for web orders, P-10001 for POS sales; INV-10001 for invoices. */
export async function assignNumbers(trx: Trx, orderId: number, channel: 'web' | 'pos', withInvoice: boolean) {
  const n = 10000 + orderId;
  await trx('orders')
    .where({ id: orderId })
    .update({ number: `${channel === 'pos' ? 'P' : 'W'}-${n}`, ...(withInvoice ? { invoice_number: `INV-${n}` } : {}) });
}

export async function addEvent(
  trx: Trx | typeof db,
  e: { orderId: number; type: string; from?: string | null; to?: string | null; note?: string | null; adminUserId?: number | null },
) {
  await trx('order_events').insert({
    order_id: e.orderId,
    type: e.type,
    from_status: e.from ?? null,
    to_status: e.to ?? null,
    note: e.note ?? null,
    admin_user_id: e.adminUserId ?? null,
  });
}

export async function getOrderDetail(id: number) {
  const order = await db('orders').where({ id }).first();
  if (!order) throw notFound('Order');
  const [items, payments, refunds, events] = await Promise.all([
    db('order_items as i').leftJoin('books as b', 'b.id', 'i.book_id').where('i.order_id', id)
      .select('i.*', 'b.cover_url', 'b.isbn'),
    db('payments').where({ order_id: id }).orderBy('id').select('id', 'provider', 'method', 'amount', 'cash_given', 'status', 'track_id', 'payment_id', 'reference', 'refund_order_id', 'created_at'),
    db('refunds').where({ order_id: id }).orderBy('id'),
    db('order_events as e').leftJoin('admin_users as u', 'u.id', 'e.admin_user_id').where('e.order_id', id)
      .orderBy('e.id').select('e.*', 'u.name as admin_name'),
  ]);
  if (typeof order.shipping_address === 'string') order.shipping_address = JSON.parse(order.shipping_address);
  return { ...order, items, payments, refunds, events };
}
