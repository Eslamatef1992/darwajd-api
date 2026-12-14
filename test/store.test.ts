import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/db/index.js';
import { outbox } from '../src/services/mailgun.js';
import { expireUnpaidOrders } from '../src/services/payments.js';
import { app, auth, createBook, createUser, resetDb } from './helpers.js';

const address = { governorate: 'حولي', area: 'السالمية', block: '5', street: '10', house: '3' };
const customer = { name: 'سارة', email: 'sara@example.com', phone: '99998888' };

function mockGateway(opts: { chargeOk?: boolean; charge?: Record<string, unknown> } = {}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/v2/charges') && init?.method === 'POST') {
      if (opts.chargeOk === false) return new Response(JSON.stringify({ errors: [{ code: '1', description: 'down' }] }), { status: 500 });
      const body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ id: `chg_${body.reference.order.replace('-', '')}`, status: 'INITIATED', transaction: { url: 'https://pay.example/abc' } }), { status: 200 });
    }
    if (url.includes('/v2/charges/')) return new Response(JSON.stringify(opts.charge ?? {}), { status: 200 });
    return new Response('{}', { status: 404 });
  });
}

async function register(email = 'reader@example.com') {
  const res = await request(app).post('/api/store/auth/register').send({ name: 'قارئ', email, password: 'password123' }).expect(201);
  return res.body.token as string;
}

describe('storefront catalogue', () => {
  beforeEach(resetDb);

  it('lists only published books with public stock info and sale prices', async () => {
    const [authorId] = await db('authors').insert({ name_ar: 'كاتب', slug: 'writer' });
    const [catId] = await db('categories').insert({ name_ar: 'روايات', slug: 'novels' });
    await createBook({ title_ar: 'منشور', slug: 'pub', price: '5.000', sale_price: '3.750', stock: 2, author_id: authorId, category_id: catId });
    await createBook({ title_ar: 'مسودة', slug: 'draft', status: 'draft' });
    const list = await request(app).get('/api/store/books?category=novels').expect(200);
    expect(list.body.total).toBe(1);
    expect(list.body.data[0]).toMatchObject({ slug: 'pub', final_price: '3.750', on_sale: true, stock_status: 'low', max_quantity: 2, author_slug: 'writer' });
    expect(list.body.data[0].stock).toBeUndefined();
    await request(app).get('/api/store/books/draft').expect(404);
    const detail = await request(app).get('/api/store/books/pub').expect(200);
    expect(detail.body.is_favourite).toBe(false);
    expect(detail.body).toMatchObject({ sample_page_1_url: null, quote_ar: null, tags: [] });
    await db('books').where({ slug: 'pub' }).update({ sample_page_1_url: 'https://x/p1.jpg', quote_ar: 'سطر', publisher: 'وجد', tags: 'أدب كويتي، هدية' });
    const rich = await request(app).get('/api/store/books/pub').expect(200);
    expect(rich.body).toMatchObject({ sample_page_1_url: 'https://x/p1.jpg', sample_page_2_url: null, quote_ar: 'سطر', publisher: 'وجد', tags: ['أدب كويتي', 'هدية'] });
    const shelf = await request(app).get('/api/store/books').expect(200);
    expect(shelf.body.data[0].quote_ar).toBeUndefined();
    const home = await request(app).get('/api/store/home').expect(200);
    expect(home.body.offers).toHaveLength(1);
    expect(home.body.shelves[0].books).toHaveLength(1);
    // The hero is not picked automatically any more; it waits for an admin banner.
    expect(home.body.hero_banners).toEqual([]);
    // Arabic and case-insensitive search (knex whereLike forced utf8_bin and failed on utf8mb4).
    const ar = await request(app).get('/api/store/books').query({ search: 'منشو' }).expect(200);
    expect(ar.body.total).toBe(1);
    const byAuthor = await request(app).get('/api/store/search/suggest').query({ q: 'كاتب' }).expect(200);
    expect(byAuthor.body.authors).toHaveLength(1);
  });

  it('takes reviews and back-in-stock requests, and emails when the book returns', async () => {
    const bookId = await createBook({ slug: 'gone', stock: 0 });
    const text = 'رواية جميلة جداً قرأتها في ليلة واحدة وأنصح بها كل من يحب البحر';
    await request(app).post('/api/store/books/gone/reviews').send({ rating: 4, name: 'ضيف', body: text }).expect(401); // guests must sign in
    const token = await register();
    const as = { Authorization: `Bearer ${token}` };
    await request(app).post('/api/store/books/gone/reviews').set(as).send({ rating: 4, name: 'ضيف', body: 'جميل' }).expect(400); // under 10 words
    // Signed in but never bought it: allowed, no reward.
    const posted = await request(app).post('/api/store/books/gone/reviews').set(as)
      .send({ rating: 4, name: 'ضيف', body: 'رواية جميلة جداً قرأتها في ليلة واحدة وأنصح بها كل من يحب البحر' }).expect(201);
    expect(posted.body).toMatchObject({ verified: false, reward: null, helpful_count: 0 });
    await request(app).post(`/api/store/reviews/${posted.body.id}/helpful`).expect(200);
    const reviews = await request(app).get('/api/store/books/gone/reviews').expect(200);
    expect(reviews.body.breakdown[4]).toBe(1);
    expect(reviews.body.data[0]).toMatchObject({ helpful_count: 1, verified: false });
    await db('reviews').insert({ book_id: bookId, name: 'ب', rating: 2, body: 'x', status: 'approved' });
    const low = await request(app).get('/api/store/books/gone/reviews?sort=lowest').expect(200);
    expect(low.body.data.map((r: { rating: number }) => r.rating)).toEqual([2, 4]);
    const high = await request(app).get('/api/store/books/gone/reviews?sort=highest').expect(200);
    expect(high.body.data[0].rating).toBe(4);
    await request(app).post('/api/store/books/gone/notify-me').send({ email: 'Wait@Example.com' }).expect(201);
    await request(app).post('/api/store/books/gone/notify-me').send({ email: 'wait@example.com' }).expect(201);
    expect(await db('back_in_stock_requests').count({ n: '*' }).first()).toMatchObject({ n: 1 });
    outbox.length = 0;
    const admin = await createUser('admin');
    await request(app).post(`/api/admin/books/${bookId}/stock`).set(auth(admin)).send({ change: 3, reason: 'restock' }).expect(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(outbox.find((m) => m.template === 'back-in-stock')?.to).toBe('wait@example.com');
  });
});

describe('cart and checkout', () => {
  let book: number;
  beforeEach(async () => {
    await resetDb();
    outbox.length = 0;
    book = await createBook({ slug: 'novel', price: '4.000', stock: 5 });
  });
  afterEach(() => vi.restoreAllMocks());

  it('quotes from database prices with coupon and free delivery over the threshold', async () => {
    await db('coupons').insert({ code: 'READ10', type: 'percent', value: '10.000' });
    const small = await request(app).post('/api/store/cart/quote').send({ items: [{ book_id: book, quantity: 1 }] }).expect(200);
    expect(small.body).toMatchObject({ subtotal: '4.000', delivery_fee: '1.000', total: '5.000' });
    const big = await request(app).post('/api/store/cart/quote').send({ items: [{ book_id: book, quantity: 5 }], coupon_code: 'read10' }).expect(200);
    expect(big.body).toMatchObject({ subtotal: '20.000', discount: '2.000', delivery_fee: '0.000', total: '18.000', coupon: { code: 'READ10', valid: true } });
    const tooMany = await request(app).post('/api/store/cart/quote').send({ items: [{ book_id: book, quantity: 6 }] }).expect(200);
    expect(tooMany.body.unavailable[0]).toMatchObject({ reason: 'not_enough_stock', available: 5 });
    const bad = await request(app).post('/api/store/cart/quote').send({ items: [{ book_id: book, quantity: 1 }], coupon_code: 'NOPE' }).expect(200);
    expect(bad.body.coupon).toMatchObject({ valid: false, reason: 'invalid' });
  });

  it('applies the highest spend tier the cart reaches', async () => {
    const admin = await createUser('admin');
    const cheap = await createBook({ slug: 'cheap', price: '5.000', stock: 50 });
    await request(app).post('/api/admin/coupons').set(auth(admin))
      .send({ code: 'tiers', type: 'percent', value: '1', tiers: [{ min_order: '35', value: '10' }, { min_order: '25', value: '5' }] })
      .expect(201)
      .expect((r) => expect(r.body).toMatchObject({ value: '5.000', min_order: '25.000', tiers: [{ min_order: '25.000', value: '5.000' }, { min_order: '35.000', value: '10.000' }] }));
    const quote = (qty: number) => request(app).post('/api/store/cart/quote').send({ items: [{ book_id: cheap, quantity: qty }], coupon_code: 'TIERS' }).expect(200);
    const below = await quote(4); // 20 KWD
    expect(below.body.coupon).toMatchObject({ valid: false, reason: 'min_order', min_order: '25.000' });
    const mid = await quote(6); // 30 KWD -> 5%
    expect(mid.body).toMatchObject({ discount: '1.500', coupon: { valid: true, tier: { min_order: '25.000', value: '5.000' }, next_tier: { min_order: '35.000', remaining: '5.000' } } });
    const top = await quote(8); // 40 KWD -> 10%
    expect(top.body).toMatchObject({ discount: '4.000', coupon: { valid: true, tier: { value: '10.000' }, next_tier: null } });
    // Tiers must climb in both spend and discount.
    await request(app).post('/api/admin/coupons').set(auth(admin))
      .send({ code: 'BADTIERS', type: 'percent', value: '1', tiers: [{ min_order: '25', value: '10' }, { min_order: '35', value: '5' }] }).expect(400);
    // Single-value coupons are unchanged.
    await request(app).post('/api/admin/coupons').set(auth(admin)).send({ code: 'FLAT', type: 'fixed', value: '2', min_order: '10' }).expect(201)
      .expect((r) => expect(r.body.tiers).toBeNull());
  });

  it('new-customer coupon: emailed on sign-up, needs a signed-in customer with no orders, once each', async () => {
    const admin = await createUser('admin');
    await request(app).post('/api/admin/coupons').set(auth(admin))
      .send({ code: 'WELCOME10', type: 'percent', value: '10', audience: 'new_customers' }).expect(201)
      .expect((r) => expect(r.body.audience).toBe('new_customers'));
    const token = await register('new@example.com');
    const welcome = outbox.find((m) => m.to === 'new@example.com' && m.template === 'welcome')!;
    expect(welcome.html).toContain('WELCOME10');
    expect(welcome.text).toContain('10%');

    const quote = (h: Record<string, string> = {}) => request(app).post('/api/store/cart/quote').set(h)
      .send({ items: [{ book_id: book, quantity: 1 }], coupon_code: 'WELCOME10' }).expect(200);
    expect((await quote()).body.coupon).toMatchObject({ valid: false, reason: 'login_required' });
    expect((await quote({ Authorization: `Bearer ${token}` })).body).toMatchObject({ discount: '0.400', coupon: { valid: true } });

    mockGateway();
    await request(app).post('/api/store/checkout').set({ Authorization: `Bearer ${token}` })
      .send({ items: [{ book_id: book, quantity: 1 }], coupon_code: 'WELCOME10', customer, address, payment_method: 'knet' }).expect(201);
    // Second order: no longer a new customer.
    expect((await quote({ Authorization: `Bearer ${token}` })).body.coupon).toMatchObject({ valid: false, reason: 'not_new_customer' });

    // An inactive new-customer coupon is not emailed.
    await db('coupons').update({ is_active: false });
    await register('later@example.com');
    expect(outbox.find((m) => m.to === 'later@example.com' && m.template === 'welcome')!.html).not.toContain('WELCOME10');
  });

  it('admin lists, searches and deletes reviews; editors cannot delete; the book rating updates', async () => {
    const admin = await createUser('admin');
    const editor = await createUser('editor');
    const text = 'رواية جميلة جداً قرأتها في ليلة واحدة وأنصح بها كل من يحب البحر';
    const as = { Authorization: `Bearer ${await register('one@example.com')}` };
    const low = await request(app).post('/api/store/books/novel/reviews').set(as).send({ rating: 1, body: text }).expect(201);
    await request(app).post('/api/store/books/novel/reviews').set({ Authorization: `Bearer ${await register('two@example.com')}` }).send({ rating: 5, body: text }).expect(201);
    expect((await request(app).get('/api/store/books/novel').expect(200)).body.rating).toBe(3);
    const list = await request(app).get('/api/admin/reviews').query({ search: 'one@example' }).set(auth(editor)).expect(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ rating: 1, customer_email: 'one@example.com', book_slug: 'novel' });
    await request(app).delete(`/api/admin/reviews/${low.body.id}`).set(auth(editor)).expect(403);
    await request(app).delete(`/api/admin/reviews/${low.body.id}`).set(auth(admin)).expect(204);
    await request(app).delete(`/api/admin/reviews/${low.body.id}`).set(auth(admin)).expect(404);
    expect((await request(app).get('/api/store/books/novel').expect(200)).body.rating).toBe(5);
  });

  it('reviewers coupon: emailed once per customer on review, only they can use it, once', async () => {
    const admin = await createUser('admin');
    await request(app).post('/api/admin/coupons').set(auth(admin))
      .send({ code: 'THANKS15', type: 'percent', value: '15', audience: 'reviewers' }).expect(201);
    expect((await request(app).get('/api/store/settings').expect(200)).body.review_reward).toMatchObject({ type: 'percent', value: '15.000' });
    const other = await createBook({ slug: 'other', price: '2.000', stock: 10 });
    const text = 'رواية جميلة جداً قرأتها في ليلة واحدة وأنصح بها كل من يحب البحر';
    const token = await register('rev@example.com');
    const as = { Authorization: `Bearer ${token}` };
    const quote = (h: Record<string, string> = {}) => request(app).post('/api/store/cart/quote').set(h)
      .send({ items: [{ book_id: book, quantity: 1 }], coupon_code: 'THANKS15' }).expect(200);
    expect((await quote(as)).body.coupon).toMatchObject({ valid: false, reason: 'reviewers_only' });

    const first = await request(app).post('/api/store/books/novel/reviews').set(as).send({ rating: 5, body: text }).expect(201);
    expect(first.body.reward).toMatchObject({ code: 'THANKS15', value: '15.000' });
    expect(outbox.filter((m) => m.template === 'review-reward')).toHaveLength(1);
    expect(outbox.find((m) => m.template === 'review-reward')!.html).toContain('THANKS15');
    // A second review does not send it again.
    const second = await request(app).post('/api/store/books/other/reviews').set(as).send({ rating: 4, body: text }).expect(201);
    expect(second.body.reward).toBeNull();
    expect(outbox.filter((m) => m.template === 'review-reward')).toHaveLength(1);

    // Someone else who has not reviewed cannot use the code.
    const stranger = await register('stranger@example.com');
    expect((await quote({ Authorization: `Bearer ${stranger}` })).body.coupon).toMatchObject({ valid: false, reason: 'reviewers_only' });
    expect((await quote(as)).body).toMatchObject({ discount: '0.600', coupon: { valid: true } });
    mockGateway();
    await request(app).post('/api/store/checkout').set(as)
      .send({ items: [{ book_id: other, quantity: 1 }], coupon_code: 'THANKS15', customer, address, payment_method: 'knet' }).expect(201);
    expect((await quote(as)).body.coupon).toMatchObject({ valid: false, reason: 'already_used' });
  });

  it('charges the delivery fee of the chosen area, else its governorate, else the default', async () => {
    const admin = await createUser('admin');
    await request(app).put('/api/admin/settings').set(auth(admin))
      .send({ delivery_fee: '1.000', governorate_fees: { 'الجهراء': '2.000' }, area_fees: { 'السالمية': '0.750', 'العبدلي': '3.500' } }).expect(200);
    const q = (a: object) => request(app).post('/api/store/cart/quote').send({ items: [{ book_id: book, quantity: 1 }], ...a }).expect(200);
    expect((await q({ governorate: 'حولي', area: 'السالمية' })).body).toMatchObject({ delivery_fee: '0.750', total: '4.750' });
    expect((await q({ governorate: 'الجهراء', area: 'العبدلي' })).body).toMatchObject({ delivery_fee: '3.500' });
    expect((await q({ governorate: 'الجهراء', area: 'القصر' })).body).toMatchObject({ delivery_fee: '2.000' });
    expect((await q({ governorate: 'حولي', area: 'حطين' })).body).toMatchObject({ delivery_fee: '1.000' });
    expect((await q({})).body).toMatchObject({ delivery_fee: '1.000' });
    mockGateway();
    const res = await request(app).post('/api/store/checkout')
      .send({ items: [{ book_id: book, quantity: 1 }], customer: { name: 'قارئ', email: 'fee@example.com', phone: '99887766' }, address, payment_method: 'knet' }).expect(201);
    const o = await db('orders').where({ number: res.body.order_number }).first();
    expect(o).toMatchObject({ delivery_fee: '0.750', total: '4.750' });
  });

  it('guest checkout reserves stock, returns the payment link, and the result page confirms payment', async () => {
    mockGateway();
    const res = await request(app).post('/api/store/checkout')
      .send({ items: [{ book_id: book, quantity: 2 }], customer, address, payment_method: 'knet' }).expect(201);
    expect(res.body.payment_url).toBe('https://pay.example/abc');
    expect(res.body.order_number).toMatch(/^W-1\d{4}$/);
    const sent = JSON.parse(String(((globalThis.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1]).body));
    expect(sent).toMatchObject({ currency: 'KWD', source: { id: 'src_kw.knet' }, reference: { order: res.body.order_number }, customer: { phone: { country_code: '965', number: '99998888' } } });
    expect(sent.post.url).toMatch(/\/api\/payments\/tap\/webhook$/);
    expect(sent.redirect.url).toContain(`/checkout/result?order=${res.body.order_number}&token=`);
    expect((await db('books').where({ id: book }).first()).stock).toBe(3);
    const order = await db('orders').where({ number: res.body.order_number }).first();
    expect(order).toMatchObject({ status: 'pending_payment', total: '9.000', customer_phone: '+96599998888' });

    await request(app).get(`/api/store/orders/${res.body.order_number}?token=wrong-token-wrong-token-wrong-token-wrong-to`).expect(404);
    vi.restoreAllMocks();
    const chg = `chg_${res.body.order_number.replace('-', '')}`;
    // Tap's request body: KNET source, order reference, Kuwait phone split, our webhook and return page.
    mockGateway({ charge: { id: chg, status: 'CAPTURED', metadata: { order_number: res.body.order_number }, source: { payment_method: 'KNET' } } });
    const result = await request(app).get(`/api/store/orders/${res.body.order_number}?token=${res.body.access_token}&tap_id=${chg}`).expect(200);
    expect(result.body).toMatchObject({ status: 'paid', payment_status: 'paid', can_retry_payment: false });
    expect(result.body.invoice_number).toMatch(/^INV-/);
    expect(result.body.items[0]).toMatchObject({ quantity: 2, unit_price: '4.000' });
  });

  it('refuses a cart that has changed and puts stock back when the gateway fails', async () => {
    mockGateway();
    const short = await request(app).post('/api/store/checkout').send({ items: [{ book_id: book, quantity: 9 }], customer, address, payment_method: 'knet' });
    expect(short.body.error.code).toBe('cart_changed');
    vi.restoreAllMocks();
    mockGateway({ chargeOk: false });
    await request(app).post('/api/store/checkout').send({ items: [{ book_id: book, quantity: 2 }], customer, address, payment_method: 'cc' }).expect(502);
    expect((await db('books').where({ id: book }).first()).stock).toBe(5);
    expect((await db('orders').first()).status).toBe('cancelled');
  });

  it('releases stock from orders that were never paid, and a late payment still counts', async () => {
    mockGateway();
    const res = await request(app).post('/api/store/checkout').send({ items: [{ book_id: book, quantity: 2 }], customer, address, payment_method: 'knet' }).expect(201);
    await db('orders').where({ number: res.body.order_number }).update({ created_at: new Date(Date.now() - 2 * 3600 * 1000) });
    expect(await expireUnpaidOrders(60)).toBe(1);
    expect((await db('books').where({ id: book }).first()).stock).toBe(5);
    vi.restoreAllMocks();
    mockGateway({ charge: { id: `chg_${res.body.order_number.replace('-', '')}`, status: 'CAPTURED', metadata: { order_number: res.body.order_number } } });
    await request(app).post('/api/payments/tap/webhook').send({ id: `chg_${res.body.order_number.replace('-', '')}` }).expect(200);
    expect((await db('orders').where({ number: res.body.order_number }).first()).status).toBe('paid');
    expect((await db('books').where({ id: book }).first()).stock).toBe(3);
  });

  it('lets a failed payment be retried with another method', async () => {
    mockGateway();
    const res = await request(app).post('/api/store/checkout').send({ items: [{ book_id: book, quantity: 1 }], customer, address, payment_method: 'knet' }).expect(201);
    vi.restoreAllMocks();
    mockGateway({ charge: { id: `chg_${res.body.order_number.replace('-', '')}`, status: 'DECLINED', metadata: { order_number: res.body.order_number } } });
    const failed = await request(app).get(`/api/store/orders/${res.body.order_number}?token=${res.body.access_token}&tap_id=${`chg_${res.body.order_number.replace('-', '')}`}`).expect(200);
    expect(failed.body.status).toBe('payment_failed');
    const retry = await request(app).post(`/api/store/orders/${res.body.order_number}/pay`).send({ token: res.body.access_token, payment_method: 'cc' }).expect(200);
    expect(retry.body.payment_url).toBe('https://pay.example/abc');
  });
});

describe('customer accounts', () => {
  beforeEach(resetDb);
  afterEach(() => vi.restoreAllMocks());

  it('customer tokens are not accepted by the admin API', async () => {
    await createUser('admin'); // admin id 1
    const token = await register(); // customer id 1
    await request(app).get('/api/admin/orders').set(auth(token)).expect(401);
    await request(app).get('/api/store/account/orders').set(auth(token)).expect(200);
  });

  it('registering attaches earlier guest orders, and unpaid orders can be cancelled', async () => {
    const book = await createBook({ stock: 4 });
    mockGateway();
    const res = await request(app).post('/api/store/checkout')
      .send({ items: [{ book_id: book, quantity: 1 }], customer: { ...customer, email: 'reader@example.com' }, address, payment_method: 'knet' }).expect(201);
    const token = await register('reader@example.com');
    const orders = await request(app).get('/api/store/account/orders').set(auth(token)).expect(200);
    expect(orders.body.data).toHaveLength(1);
    expect(orders.body.counts.current).toBe(1);
    await request(app).post(`/api/store/account/orders/${res.body.order_number}/cancel`).set(auth(token)).expect(200);
    expect((await db('books').where({ id: book }).first()).stock).toBe(4);
    await request(app).post('/api/store/auth/register').send({ name: 'x y', email: 'reader@example.com', password: 'password123' }).expect(409);
  });

  it('manages addresses, favourites, follows and password reset', async () => {
    const token = await register();
    const a1 = await request(app).post('/api/store/account/addresses').set(auth(token)).send(address).expect(201);
    expect(a1.body.is_default).toBeTruthy();
    const a2 = await request(app).post('/api/store/account/addresses').set(auth(token)).send({ ...address, is_default: true }).expect(201);
    await request(app).delete(`/api/store/account/addresses/${a2.body.id}`).set(auth(token)).expect(200);
    expect((await db('addresses').where({ id: a1.body.id }).first()).is_default).toBeTruthy();

    const book = await createBook({ slug: 'fav' });
    await request(app).put(`/api/store/account/favourites/${book}`).set(auth(token)).expect(200);
    expect((await request(app).get('/api/store/books/fav').set(auth(token))).body.is_favourite).toBe(true);

    await db('authors').insert({ name_ar: 'كاتب', slug: 'w' });
    await request(app).post('/api/store/authors/w/follow').set(auth(token)).send({}).expect(201);
    expect((await request(app).get('/api/store/account/follows').set(auth(token))).body).toHaveLength(1);
    expect((await request(app).get('/api/store/authors/w').set(auth(token))).body).toMatchObject({ is_following: true, follower_count: 1, rating: null, review_count: 0 });
    // Guests choose what they want to hear about; following again updates the choice.
    await request(app).post('/api/store/authors/w/follow').send({ email: 'g@example.com', wants_offers: false }).expect(201);
    await request(app).post('/api/store/authors/w/follow').send({ email: 'g@example.com', wants_offers: true }).expect(201);
    expect(await db('author_follows').where({ email: 'g@example.com' }).first()).toMatchObject({ wants_new: 1, wants_offers: 1 });

    outbox.length = 0;
    await request(app).post('/api/store/auth/forgot-password').send({ email: 'reader@example.com' }).expect(200);
    const url = String(outbox[0].variables?.reset_url);
    expect(url).toContain('/reset-password?token=');
    await request(app).post('/api/store/auth/reset-password').send({ token: url.split('token=')[1], password: 'newpassword1' }).expect(200);
    await request(app).post('/api/store/auth/login').send({ email: 'reader@example.com', password: 'newpassword1' }).expect(200);
  });

  it('stores contact messages for staff', async () => {
    await request(app).post('/api/store/contact').send({ type: 'publish', name: 'كاتب جديد', message: 'أود نشر روايتي' }).expect(400);
    await request(app).post('/api/store/contact').send({ type: 'publish', name: 'كاتب جديد', phone: '99990000', message: 'أود نشر روايتي' }).expect(201);
    await request(app).post('/api/store/contact').send({ type: 'publish', name: 'كاتب', phone: '99990000', message: 'أود نشر روايتي', attachment_url: 'https://evil.example/x.docx' }).expect(400);
    await request(app).post('/api/store/contact/attachment').attach('file', Buffer.from('x'), { filename: 'a.png', contentType: 'image/png' }).expect(400);
    const up = await request(app).post('/api/store/contact/attachment')
      .attach('file', Buffer.from('PK'), { filename: 'رواية.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }).expect(201);
    await request(app).post('/api/store/contact').send({
      type: 'publish', name: 'كاتب', email: 'k@example.com', message: 'نبذة عن الرواية', book_title: 'عنوان', book_genre: 'novel', published_before: false, attachment_url: up.body.url,
    }).expect(201);
    expect(await db('contact_messages').where({ book_title: 'عنوان' }).first()).toMatchObject({ book_genre: 'novel', published_before: 0 });
    const mail = outbox.at(-1)!;
    expect(mail).toMatchObject({ to: 'darrwajd@gmail.com', replyTo: 'k@example.com' });
    expect(mail.text).toContain('عنوان الكتاب: عنوان');
    const owner = await createUser('admin');
    await request(app).put('/api/admin/settings').set(auth(owner)).send({ contact_email: 'a@x.com, b@x.com' }).expect(200);
    await request(app).put('/api/admin/settings').set(auth(owner)).send({ contact_email: 'not-an-email' }).expect(400);
    await request(app).post('/api/store/contact').send({ type: 'other', name: 'سارة', phone: '99990000', message: 'سؤال عن الطلب' }).expect(201);
    expect(outbox.at(-1)).toMatchObject({ to: 'a@x.com,b@x.com' });
    const admin = await createUser('editor');
    const list = await request(app).get('/api/admin/contact-messages').set(auth(admin)).expect(200);
    expect(list.body.data[1]).toMatchObject({ type: 'publish', status: 'new' });
  });
});

describe('store settings', () => {
  beforeEach(resetDb);
  it('drops number-only area names and gives every governorate a fee', async () => {
    const admin = await createUser('admin');
    await request(app).put('/api/admin/settings').set(auth(admin))
      .send({ delivery_fee: '1.000', governorates: [{ name: 'حولي', areas: ['2', 'منطقة جديدة'] }, { name: 'الجهراء', areas: [] }], governorate_fees: { 'حولي': '1.500' } }).expect(200);
    await db('settings').where({ key: 'area_fees' }).delete();
    const s = await request(app).get('/api/admin/settings').set(auth(admin)).expect(200);
    expect(s.body.governorates[0].areas).toEqual(['منطقة جديدة']);
    expect(s.body.governorate_fees).toEqual({ 'حولي': '1.500', 'الجهراء': '1.000' });
    const pub = await request(app).get('/api/store/settings').expect(200);
    expect(pub.body.delivery_by_area).toBe(true);
    await request(app).put('/api/admin/settings').set(auth(admin)).send({ governorate_fees: { 'حولي': '2.000', 'الجهراء': '2.000' } }).expect(200);
    const same = await request(app).get('/api/store/settings').expect(200);
    expect(same.body).toMatchObject({ delivery_by_area: false, delivery_fee: '2.000' });
  });

  it('reads string settings saved by the admin panel', async () => {
    const admin = await createUser('admin');
    await request(app).put('/api/admin/settings').set(auth(admin)).send({ delivery_fee: '1.500', instagram_url: 'https://instagram.com/darwajd' }).expect(200);
    const s = await request(app).get('/api/store/settings').expect(200);
    expect(s.body).toMatchObject({ delivery_fee: '1.500', instagram_url: 'https://instagram.com/darwajd' });
  });
});

describe('customer emails follow the site language', () => {
  beforeEach(async () => {
    await resetDb();
    outbox.length = 0;
  });

  it('sends a bilingual welcome email in the sign-up language, and resets in the language last used', async () => {
    await request(app).post('/api/store/auth/register').set('X-Lang', 'en').send({ name: 'Reader', email: 'en@example.com', password: 'password123' }).expect(201);
    const welcome = outbox.find((m) => m.template === 'welcome');
    expect(welcome).toMatchObject({ to: 'en@example.com', lang: 'en', subject: 'Welcome to Dar Wajd | أهلاً بك في دار وجد' });
    expect(welcome!.html!.indexOf('Hi Reader')).toBeLessThan(welcome!.html.indexOf('أهلاً Reader'));

    // Logging in on the Arabic site switches later emails to Arabic first.
    await request(app).post('/api/store/auth/login').set('X-Lang', 'ar').send({ email: 'en@example.com', password: 'password123' }).expect(200);
    await request(app).post('/api/store/auth/forgot-password').send({ email: 'en@example.com' }).expect(200);
    const reset = outbox.find((m) => m.template === 'password-reset');
    expect(reset).toMatchObject({ lang: 'ar', subject: 'إعادة تعيين كلمة المرور | Reset your password' });
    expect(String(reset!.variables!.reset_url)).toContain('/reset-password?token=');
  });

  it('escapes customer text in emails', async () => {
    await request(app).post('/api/store/auth/register').send({ name: '<b>x</b>', email: 'x@example.com', password: 'password123' }).expect(201);
    expect(outbox[0].html!).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(outbox[0].html!).not.toContain('<b>x</b>');
  });
});

describe('Tap keys in the admin panel', () => {
  beforeEach(resetDb);
  afterEach(() => vi.restoreAllMocks());

  it('stores keys encrypted, never returns them, and only admins can change them', async () => {
    const admin = await createUser('admin');
    const editor = await createUser('editor');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const key = String((init?.headers as Record<string, string>).Authorization);
      return new Response('{}', { status: key.includes('bad') ? 401 : 404 });
    });
    expect((await request(app).put('/api/admin/settings/integrations/tap').set(auth(editor)).send({ test_secret_key: 'sk_test_abc12345' })).status).toBe(403);
    const bad = await request(app).put('/api/admin/settings/integrations/tap').set(auth(admin)).send({ test_secret_key: 'sk_test_bad99999' });
    expect(bad.body.error.code).toBe('invalid_key');
    const noLive = await request(app).put('/api/admin/settings/integrations/tap').set(auth(admin)).send({ mode: 'live' });
    expect(noLive.body.error.code).toBe('missing_key');

    await request(app).put('/api/admin/settings/integrations/tap').set(auth(admin)).send({ mode: 'test', test_secret_key: 'sk_test_abcdef123456' }).expect(200);
    const row = await db('integration_secrets').where({ name: 'tap' }).first();
    expect(row.value).not.toContain('sk_test_abcdef123456');
    const integ = await request(app).get('/api/admin/settings/integrations').set(auth(admin)).expect(200);
    expect(integ.body.tap).toMatchObject({ configured: true, mode: 'test', test_key: 'sk_test_…3456', live_key: null });
    expect(JSON.stringify(integ.body)).not.toContain('abcdef123456');
    expect(JSON.stringify((await request(app).get('/api/admin/settings').set(auth(admin))).body)).not.toContain('sk_test');

    await request(app).put('/api/admin/settings/integrations/tap').set(auth(admin)).send({ live_secret_key: 'sk_live_zzz987654321', mode: 'live' }).expect(200);
    const after = await request(app).get('/api/admin/settings/integrations').set(auth(admin));
    expect(after.body.tap).toMatchObject({ mode: 'live', test_key: 'sk_test_…3456', live_key: 'sk_live_…4321' });
  });
});
