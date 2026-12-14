import bcrypt from 'bcryptjs';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { db } from '../src/db/index.js';

export const app = createApp();

export async function resetDb() {
  await db.raw('set foreign_key_checks = 0');
  for (const t of ['coupon_grants', 'integration_secrets', 'banners', 'contact_messages', 'back_in_stock_requests', 'author_follows', 'favourites', 'reviews', 'customer_password_resets', 'settings', 'refunds', 'payments', 'order_events', 'order_items', 'orders', 'pos_sessions', 'coupons', 'stock_movements', 'books', 'categories', 'authors', 'addresses', 'customers', 'password_resets', 'admin_users']) {
    await db(t).truncate();
  }
  await db.raw('set foreign_key_checks = 1');
}

export async function createUser(role: 'admin' | 'editor' | 'sales', email = `${role}@test.kw`) {
  await db('admin_users').insert({ name: role, email, role, password_hash: await bcrypt.hash('password123', 4) });
  const res = await request(app).post('/api/auth/login').send({ email, password: 'password123' });
  return res.body.token as string;
}

export async function createBook(over: Record<string, unknown> = {}) {
  const [id] = await db('books').insert({ title_ar: 'كتاب', slug: `b-${Math.random().toString(36).slice(2)}`, price: '3.500', stock: 10, status: 'published', ...over });
  return id;
}

export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
