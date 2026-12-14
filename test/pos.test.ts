import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/db/index.js';
import { app, auth, createBook, createUser, resetDb } from './helpers.js';

describe('POS', () => {
  let cashier: string;
  let bookA: number;
  let bookB: number;

  beforeEach(async () => {
    await resetDb();
    cashier = await createUser('sales');
    bookA = await createBook({ title_ar: 'أ', price: '3.500', stock: 5 });
    bookB = await createBook({ title_ar: 'ب', price: '2.000', sale_price: '1.750', stock: 1 });
  });

  const open = () => request(app).post('/api/admin/pos/sessions').set(auth(cashier)).send({ location: 'معرض الكويت الدولي للكتاب', opening_float: '20' });

  it('needs an open session and allows only one per cashier', async () => {
    const sale = await request(app).post('/api/admin/pos/sales').set(auth(cashier)).send({ client_id: 'abcdefgh-1', items: [{ book_id: bookA, quantity: 1 }], payments: [{ method: 'cash', amount: '3.5' }] });
    expect(sale.body.error.code).toBe('no_open_session');
    expect((await open()).status).toBe(201);
    expect((await open()).body.error.code).toBe('session_already_open');
  });

  it('sells with cash, returns change, takes stock, and is idempotent', async () => {
    await open();
    const body = {
      client_id: 'sale-0001-xyz',
      items: [{ book_id: bookA, quantity: 2 }, { book_id: bookB, quantity: 1 }],
      payments: [{ method: 'cash', amount: '8.750', cash_given: '10' }],
    };
    const sale = await request(app).post('/api/admin/pos/sales').set(auth(cashier)).send(body);
    expect(sale.status).toBe(201);
    expect(sale.body.total).toBe('8.750'); // 2 × 3.500 + sale price 1.750
    expect(sale.body.change_due).toBe('1.250');
    expect(sale.body.number).toMatch(/^P-1\d{4}$/);
    expect(sale.body.invoice_number).toMatch(/^INV-/);
    expect((await db('books').where({ id: bookA }).first()).stock).toBe(3);

    const again = await request(app).post('/api/admin/pos/sales').set(auth(cashier)).send(body);
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(await db('orders').count({ n: '*' }).first()).toMatchObject({ n: 1 });
  });

  it('rejects payments that do not match and card payments without a reference', async () => {
    await open();
    const short = await request(app).post('/api/admin/pos/sales').set(auth(cashier)).send({ client_id: 'sale-short-1', items: [{ book_id: bookA, quantity: 1 }], payments: [{ method: 'cash', amount: '3' }] });
    expect(short.body.error.code).toBe('payment_mismatch');
    const card = await request(app).post('/api/admin/pos/sales').set(auth(cashier)).send({ client_id: 'sale-card-1', items: [{ book_id: bookA, quantity: 1 }], payments: [{ method: 'card', amount: '3.5' }] });
    expect(card.body.error.code).toBe('card_reference_required');
  });

  it('blocks overselling online but records offline sales and flags the conflict', async () => {
    await open();
    const online = await request(app).post('/api/admin/pos/sales').set(auth(cashier)).send({ client_id: 'sale-over-1', items: [{ book_id: bookB, quantity: 2 }], payments: [{ method: 'cash', amount: '3.5' }] });
    expect(online.body.error.code).toBe('insufficient_stock');
    const offline = await request(app).post('/api/admin/pos/sales').set(auth(cashier)).send({
      client_id: 'sale-over-2', offline: true, created_at: '2026-12-13T09:00:00+03:00',
      items: [{ book_id: bookB, quantity: 2, unit_price: '1.750' }], payments: [{ method: 'cash', amount: '3.5' }],
    });
    expect(offline.status).toBe(201);
    expect(offline.body.stock_conflict).toBe(1);
    expect((await db('books').where({ id: bookB }).first()).stock).toBe(-1);
  });

  it('handles a split payment, a partial return, and closes the session with the right cash', async () => {
    await open();
    const sale = await request(app).post('/api/admin/pos/sales').set(auth(cashier)).send({
      client_id: 'sale-split-1', discount: '0.500',
      items: [{ book_id: bookA, quantity: 2 }],
      payments: [{ method: 'cash', amount: '3.500', cash_given: '5' }, { method: 'card', amount: '3.000', reference: 'KNET-778899' }],
      customer: { phone: '+96550000000', name: 'سارة' },
    });
    expect(sale.status).toBe(201);
    expect(sale.body.payment_method).toBe('split');
    expect(sale.body.total).toBe('6.500');

    const ret = await request(app).post(`/api/admin/pos/sales/${sale.body.id}/return`).set(auth(cashier)).send({
      items: [{ order_item_id: sale.body.items[0].id, quantity: 1 }], method: 'cash', reason: 'نسخة مكررة',
    });
    expect(ret.status).toBe(200);
    // Half the books back: 3.500 less half the 0.500 discount.
    expect(ret.body.refunded_total).toBe('3.250');
    expect(ret.body.payment_status).toBe('partially_refunded');
    expect((await db('books').where({ id: bookA }).first()).stock).toBe(4);

    const current = await request(app).get('/api/admin/pos/session/current').set(auth(cashier));
    // 20 float + 3.500 cash − 3.250 cash refund
    expect(current.body.session.expected_cash).toBe('20.250');

    const close = await request(app).post(`/api/admin/pos/sessions/${current.body.session.id}/close`).set(auth(cashier)).send({ counted_cash: '20' });
    expect(close.status).toBe(200);
    expect(close.body).toMatchObject({ status: 'closed', expected_cash: '20.250', counted_cash: '20.000', difference: '-0.250', card_total: '3.000', over_threshold: false });
  });

  it('lets only an admin void a sale, which puts the books back', async () => {
    await open();
    const sale = await request(app).post('/api/admin/pos/sales').set(auth(cashier)).send({ client_id: 'sale-void-1', items: [{ book_id: bookA, quantity: 1 }], payments: [{ method: 'cash', amount: '3.5' }] });
    expect((await request(app).post(`/api/admin/pos/sales/${sale.body.id}/void`).set(auth(cashier)).send({ reason: 'خطأ' })).status).toBe(403);
    const admin = await createUser('admin');
    const v = await request(app).post(`/api/admin/pos/sales/${sale.body.id}/void`).set(auth(admin)).send({ reason: 'خطأ في الإدخال' });
    expect(v.body.status).toBe('cancelled');
    expect((await db('books').where({ id: bookA }).first()).stock).toBe(5);
  });

  it('sells in the session country: own country price, else the KWD price converted, and reports in KWD', async () => {
    const admin = await createUser('admin');
    await request(app).put('/api/admin/settings').set(auth(admin)).send({ currency_rates: { SAR: 12.2, AED: 11.95 } }).expect(200);
    await db('books').where({ id: bookA }).update({ price_sar: '45.000', sale_price_sar: '40.000' });
    // Assign the cashier to Saudi Arabia: they cannot open a session elsewhere.
    const cashierRow = await db('admin_users').where({ role: 'sales' }).first();
    await request(app).put(`/api/admin/users/${cashierRow.id}`).set(auth(admin)).send({ name: 'sales', role: 'sales', is_active: true, pos_country: 'SA' }).expect(200);
    const wrong = await request(app).post('/api/admin/pos/sessions').set(auth(cashier)).send({ location: 'الرياض', country: 'AE' });
    expect(wrong.status).toBe(403);
    const s = await request(app).post('/api/admin/pos/sessions').set(auth(cashier)).send({ location: 'معرض الرياض', opening_float: '100' }).expect(201);
    expect(s.body).toMatchObject({ country: 'SA', currency: 'SAR', opening_float: '100.000' });

    // bookA: own SAR sale price 40; bookB: KWD sale 1.750 × 12.2 = 21.35 SAR.
    const sale = await request(app).post('/api/admin/pos/sales').set(auth(cashier)).send({
      client_id: 'sar-sale-0001', items: [{ book_id: bookA, quantity: 1 }, { book_id: bookB, quantity: 1 }],
      payments: [{ method: 'cash', amount: '61.35', cash_given: '100' }],
    });
    expect(sale.status).toBe(201);
    expect(sale.body).toMatchObject({ total: '61.350', currency: 'SAR', change_due: '38.650' });
    const cur = await request(app).get('/api/admin/pos/session/current').set(auth(cashier));
    expect(cur.body.session).toMatchObject({ currency: 'SAR', expected_cash: '161.350' });

    // The dashboard adds it up in KWD: 61.35 / 12.2 = 5.029
    const d = await request(app).get('/api/admin/dashboard').set(auth(admin));
    expect(d.body.today.pos).toBe('5.029');
    const sa = await request(app).get('/api/admin/orders').query({ country: 'SA' }).set(auth(admin)).expect(200);
    expect(sa.body.data).toHaveLength(1);
    expect(sa.body.data[0]).toMatchObject({ country: 'SA', currency: 'SAR' });
    expect((await request(app).get('/api/admin/orders').query({ country: 'AE' }).set(auth(admin))).body.data).toHaveLength(0);
  });
});
