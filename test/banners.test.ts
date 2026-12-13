import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/db/index.js';
import { app, auth, createBook, createUser, resetDb } from './helpers.js';

describe('home banners, section toggles and country prices', () => {
  beforeEach(resetDb);

  it('shows only admin banners on the home page, not the newest book', async () => {
    const editor = await createUser('editor');
    const bookId = await createBook({ title_ar: 'مختار', slug: 'chosen', description: 'سطر أول\nسطر ثاني' });
    await createBook({ title_ar: 'أحدث', slug: 'newest' });
    await request(app).post('/api/admin/banners').set(auth(editor)).send({}).expect(400);
    const bn = await request(app).post('/api/admin/banners').set(auth(editor)).send({ book_id: bookId, eyebrow_ar: 'إصدار هذا الأسبوع' }).expect(201);
    await request(app).post('/api/admin/banners').set(auth(editor)).send({ placement: 'quote', title_ar: 'اقتباس', text_ar: 'نص' }).expect(201);
    let home = await request(app).get('/api/store/home').expect(200);
    expect(home.body.hero_banners).toHaveLength(1);
    expect(home.body.hero_banners[0]).toMatchObject({ eyebrow_ar: 'إصدار هذا الأسبوع', book: { slug: 'chosen', description: 'سطر أول\nسطر ثاني' } });
    expect(home.body.quote_banner).toMatchObject({ title_ar: 'اقتباس', book: null });
    // Publishing another book leaves the hero alone.
    await createBook({ title_ar: 'جديد جداً', slug: 'brand-new' });
    home = await request(app).get('/api/store/home').expect(200);
    expect(home.body.hero_banners[0].book.slug).toBe('chosen');
    // Switched off: gone from the site.
    await request(app).put(`/api/admin/banners/${bn.body.id}`).set(auth(editor)).send({ book_id: bookId, active: false }).expect(200);
    home = await request(app).get('/api/store/home').expect(200);
    expect(home.body.hero_banners).toEqual([]);
    expect((await request(app).get('/api/admin/banners').set(auth(editor))).body).toHaveLength(2);
    const sales = await createUser('sales');
    await request(app).get('/api/admin/banners').set(auth(sales)).expect(403);
  });

  it('fills sections from the toggles once any book is ticked', async () => {
    const a = await createBook({ slug: 'a' });
    await createBook({ slug: 'b', sale_price: '1.000' });
    let home = await request(app).get('/api/store/home').expect(200);
    expect(home.body.offers.map((b: { slug: string }) => b.slug)).toEqual(['b']); // automatic until ticked
    await db('books').where({ id: a }).update({ is_offer: true, is_bestseller: true, is_new_arrival: true });
    home = await request(app).get('/api/store/home').expect(200);
    expect(home.body.offers.map((b: { slug: string }) => b.slug)).toEqual(['a']);
    expect(home.body.bestsellers.map((b: { slug: string }) => b.slug)).toEqual(['a']);
    expect(home.body.new_arrivals.map((b: { slug: string }) => b.slug)).toEqual(['a']);
    const list = await request(app).get('/api/store/books').query({ flag: 'bestseller' }).expect(200);
    expect(list.body.data.map((b: { slug: string }) => b.slug)).toEqual(['a']);
    expect(list.body.data[0]).toMatchObject({ is_bestseller: true, is_offer: true });
  });

  it('lets only the admin set per-country prices', async () => {
    const admin = await createUser('admin');
    const editor = await createUser('editor');
    const created = await request(app).post('/api/admin/books').set(auth(admin))
      .send({ title_ar: 'كتاب', price: '3.500', status: 'published', is_new_arrival: true, price_sar: '45', price_aed: '', price_omr: '4.5' }).expect(201);
    expect(created.body).toMatchObject({ price_sar: '45.000', price_aed: null, price_omr: '4.500', is_new_arrival: 1 });
    // An editor can change the book but not its country prices.
    await request(app).put(`/api/admin/books/${created.body.id}`).set(auth(editor)).send({ title_ar: 'كتاب ٢', price: '3.500', status: 'published', price_sar: '1' }).expect(200);
    const row = await db('books').where({ id: created.body.id }).first();
    expect(row).toMatchObject({ title_ar: 'كتاب ٢', price_sar: '45.000' });
    await request(app).put(`/api/admin/books/${created.body.id}`).set(auth(admin)).send({ title_ar: 'كتاب ٢', price: '3.500', status: 'published', price_sar: '45', sale_price_sar: '50' }).expect(400);
    await request(app).put(`/api/admin/books/${created.body.id}`).set(auth(admin)).send({ title_ar: 'كتاب ٢', price: '3.500', status: 'published', sale_price_aed: '5' }).expect(400);
    await request(app).put(`/api/admin/books/${created.body.id}`).set(auth(admin)).send({ title_ar: 'كتاب ٢', price: '3.500', status: 'published', price_sar: '45', sale_price_sar: '39.5', price_omr: '4.5' }).expect(200);
    const pub = await request(app).get(`/api/store/books/${created.body.slug}`).expect(200);
    expect(pub.body.country_prices).toEqual({ SAR: '45.000', OMR: '4.500' });
    expect(pub.body.country_sale_prices).toEqual({ SAR: '39.500' });
    expect(pub.body.sale_price_sar).toBeUndefined();
    expect(pub.body.price_sar).toBeUndefined();
  });
});
