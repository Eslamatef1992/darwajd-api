import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/db/index.js';
import { app, auth, createUser, resetDb } from './helpers.js';

describe('catalogue and inventory', () => {
  let token: string;
  beforeEach(async () => {
    await resetDb();
    token = await createUser('editor');
  });

  it('creates an author, category and book with opening stock history', async () => {
    const author = await request(app).post('/api/admin/authors').set(auth(token)).send({ name_ar: 'نجيب محفوظ' });
    expect(author.status).toBe(201);
    expect(author.body.slug).toBe('نجيب-محفوظ');
    const cat = await request(app).post('/api/admin/categories').set(auth(token)).send({ name_ar: 'روايات', name_en: 'Novels', shelf_color: 'novels' });
    const book = await request(app).post('/api/admin/books').set(auth(token)).send({
      title_ar: 'الثلاثية', author_id: author.body.id, category_id: cat.body.id, isbn: '978-9953-21-123-4', price: '4.5', stock: 12, status: 'published',
    });
    expect(book.status).toBe(201);
    expect(book.body.price).toBe('4.500');
    expect(book.body.stock).toBe(12);
    const moves = await request(app).get(`/api/admin/books/${book.body.id}/stock-movements`).set(auth(token));
    expect(moves.body.data[0]).toMatchObject({ change: 12, reason: 'restock', stock_after: 12 });

    const byIsbn = await request(app).get('/api/admin/books/by-isbn/9789953211234').set(auth(token));
    expect(byIsbn.body.title_ar).toBe('الثلاثية');
  });

  it('adjusts stock and refuses to go below zero', async () => {
    const book = await request(app).post('/api/admin/books').set(auth(token)).send({ title_ar: 'كتاب', price: 2, stock: 3 });
    const ok = await request(app).post(`/api/admin/books/${book.body.id}/stock`).set(auth(token)).send({ change: -2, reason: 'damaged' });
    expect(ok.body.stock).toBe(1);
    const bad = await request(app).post(`/api/admin/books/${book.body.id}/stock`).set(auth(token)).send({ change: -5, reason: 'adjustment' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('insufficient_stock');
  });

  it('filters books by low stock and search', async () => {
    await db('books').insert([
      { title_ar: 'أ', slug: 'a', price: 1, stock: 2, low_stock_threshold: 5 },
      { title_ar: 'ب', slug: 'b', price: 1, stock: 20 },
      { title_ar: 'ج', slug: 'c', price: 1, stock: 0 },
    ]);
    const low = await request(app).get('/api/admin/books?stock=low').set(auth(token));
    expect(low.body.data.map((b: { slug: string }) => b.slug)).toEqual(['a']);
    const out = await request(app).get('/api/admin/books?stock=out').set(auth(token));
    expect(out.body.total).toBe(1);
  });
});

describe('book form edge cases', () => {
  it('treats an empty or zero sale price as no sale price', async () => {
    await resetDb();
    const token = await createUser('editor');
    const b = await request(app).post('/api/admin/books').set(auth(token)).send({ title_ar: 'س', price: '2.000', sale_price: '', isbn: '' });
    expect(b.status).toBe(201);
    expect(b.body.sale_price).toBeNull();
    expect(b.body.isbn).toBeNull();
    const u = await request(app).put(`/api/admin/books/${b.body.id}`).set(auth(token)).send({ title_ar: 'س', price: '2.000', sale_price: '0' });
    expect(u.body.sale_price).toBeNull();
    const x = await request(app).put(`/api/admin/books/${b.body.id}`).set(auth(token)).send({ title_ar: 'س', price: '2.000', sample_page_1_url: 'https://a/1.jpg', sample_page_2_url: '', quote_ar: ' سطر ', language: 'العربية' });
    expect(x.body).toMatchObject({ sample_page_1_url: 'https://a/1.jpg', sample_page_2_url: null, quote_ar: 'سطر', language: 'العربية' });
    const s = await request(app).put(`/api/admin/books/${b.body.id}`).set(auth(token)).send({ title_ar: 'س', price: '2.000', sale_price: '1.5' });
    expect(s.body.sale_price).toBe('1.500');
  });
});
