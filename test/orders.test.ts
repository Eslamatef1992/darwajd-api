import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/db/index.js';
import { outbox } from '../src/services/mailgun.js';
import { app, auth, createBook, createUser, resetDb } from './helpers.js';

async function webOrder(bookId: number, over: Record<string, unknown> = {}) {
  const [id] = await db('orders').insert({
    number: null, channel: 'web', status: 'pending_payment', subtotal: '7.000', delivery_fee: '1.000', total: '8.000',
    customer_name: 'أحمد', customer_email: 'ahmad@example.com', customer_phone: '+96599999999',
    shipping_address: JSON.stringify({ governorate: 'حولي', area: 'السالمية', block: '5', street: '10', house: '3' }), ...over,
  });
  await db('orders').where({ id }).update({ number: `W-${10000 + id}` });
  await db('order_items').insert({ order_id: id, book_id: bookId, title: 'كتاب', unit_price: '3.500', quantity: 2, line_total: '7.000' });
  await db('books').where({ id: bookId }).decrement('stock', 2);
  return id;
}

function mockTap(charge: Record<string, unknown>, refund?: Record<string, unknown>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/v2/charges/')) return new Response(JSON.stringify(charge), { status: 200 });
    if (url.endsWith('/v2/refunds')) return new Response(JSON.stringify(refund ?? { id: 're_1', status: 'PENDING' }), { status: 200 });
    return new Response('{}', { status: 404 });
  });
}

describe('web orders, Tap and Mailgun', () => {
  let token: string;
  let book: number;
  beforeEach(async () => {
    await resetDb();
    token = await createUser('admin');
    book = await createBook({ stock: 10 });
    outbox.length = 0;
  });
  afterEach(() => vi.restoreAllMocks());

  it('marks an order paid only after confirming the webhook with Tap', async () => {
    const id = await webOrder(book);
    const number = `W-${10000 + id}`;
    // A forged webhook saying CAPTURED is ignored: the charge is fetched from Tap.
    mockTap({ id: 'chg_T1', status: 'INITIATED', metadata: { order_number: number } });
    await request(app).post('/api/payments/tap/webhook').send({ id: 'chg_T1', status: 'CAPTURED' }).expect(200);
    expect((await db('orders').where({ id }).first()).status).toBe('pending_payment');
    vi.restoreAllMocks();
    mockTap({ id: 'chg_T1', status: 'CAPTURED', metadata: { order_number: number }, reference: { payment: 'P1' }, source: { payment_method: 'KNET' } });
    await request(app).post('/api/payments/tap/webhook').send({ id: 'chg_T1', status: 'CAPTURED' }).expect(200);
    await request(app).post('/api/payments/tap/webhook').send({ id: 'chg_T1' }).expect(200); // retry is harmless
    const o = await request(app).get(`/api/admin/orders/${id}`).set(auth(token));
    expect(o.body).toMatchObject({ status: 'paid', payment_status: 'paid', payment_method: 'knet', invoice_number: `INV-${10000 + id}` });
    expect(o.body.payments).toHaveLength(1);
    expect(o.body.events.filter((e: { type: string }) => e.type === 'payment')).toHaveLength(1);
    // One confirmation email, in both languages, even though the webhook came twice.
    const paid = outbox.filter((m) => m.template === 'order-paid');
    expect(paid).toHaveLength(1);
    expect(paid[0].subject).toBe(`تم تأكيد طلبك ${number} | Order ${number} confirmed`);
  });

  it('releases stock and emails the customer when payment fails', async () => {
    const id = await webOrder(book);
    mockTap({ id: 'chg_T2', status: 'DECLINED', metadata: { order_number: `W-${10000 + id}` }, source: { payment_method: 'KNET' } });
    await request(app).post('/api/payments/tap/webhook').send({ id: 'chg_T2' }).expect(200);
    expect((await db('orders').where({ id }).first()).status).toBe('payment_failed');
    expect((await db('books').where({ id: book }).first()).stock).toBe(10);
    const failed = outbox.find((m) => m.template === 'payment-failed');
    expect(failed?.variables).toMatchObject({ order_number: `W-${10000 + id}`, amount: '8.000', payment_method: 'knet' });
    expect(failed?.html).toContain('كي نت');
    expect(failed?.html).toContain('KNET');
  });

  it('moves a paid order through shipping and sends the shipped email', async () => {
    const id = await webOrder(book, { status: 'paid', payment_status: 'paid' });
    const bad = await request(app).post(`/api/admin/orders/${id}/status`).set(auth(token)).send({ status: 'delivered' });
    expect(bad.body.error.code).toBe('invalid_transition');
    await request(app).post(`/api/admin/orders/${id}/status`).set(auth(token)).send({ status: 'processing' }).expect(200);
    const shipped = await request(app).post(`/api/admin/orders/${id}/status`).set(auth(token)).send({ status: 'shipped' });
    expect(shipped.body.status).toBe('shipped');
    const mail = outbox.find((m) => m.template === 'order-shipped');
    expect(mail?.to).toBe('ahmad@example.com');
    expect(mail?.html).toContain('السالمية');
    expect(outbox.map((m) => m.template)).toEqual(['order-processing', 'order-shipped']);
  });

  it('cancelling puts reserved stock back', async () => {
    const id = await webOrder(book, { status: 'paid' });
    await request(app).post(`/api/admin/orders/${id}/status`).set(auth(token)).send({ status: 'cancelled' }).expect(200);
    expect((await db('books').where({ id: book }).first()).stock).toBe(10);
  });

  it('refunds through Tap and marks a full refund', async () => {
    const id = await webOrder(book, { status: 'delivered', payment_status: 'paid' });
    await db('payments').insert({ order_id: id, provider: 'tap', amount: '8.000', status: 'captured', track_id: 'chg_T3' });
    const spy = mockTap({}, { id: 're_3', status: 'PENDING' });
    const partial = await request(app).post(`/api/admin/orders/${id}/refund`).set(auth(token)).send({ amount: '3', reason: 'نسخة تالفة' });
    expect(partial.body).toMatchObject({ payment_status: 'partially_refunded', refunded_total: '3.000', status: 'delivered' });
    const sent = JSON.parse(String((spy.mock.calls[0][1] as RequestInit).body));
    expect(sent).toMatchObject({ charge_id: 'chg_T3', amount: 3, currency: 'KWD' });
    const tooMuch = await request(app).post(`/api/admin/orders/${id}/refund`).set(auth(token)).send({ amount: '6' });
    expect(tooMuch.body.error.code).toBe('invalid_amount');
    const rest = await request(app).post(`/api/admin/orders/${id}/refund`).set(auth(token)).send({ amount: '5' });
    expect(rest.body).toMatchObject({ status: 'refunded', payment_status: 'refunded', refunded_total: '8.000' });
  });

  it('shows dashboard totals for web and POS', async () => {
    await webOrder(book, { status: 'paid' });
    await db('orders').insert({ channel: 'pos', status: 'paid', total: '2.500', number: 'P-1' });
    const d = await request(app).get('/api/admin/dashboard').set(auth(token));
    expect(d.body.today).toMatchObject({ total: '10.500', web: '8.000', pos: '2.500', orders: 2 });
    expect(d.body.top_sellers[0].quantity).toBe(2);
  });
});
