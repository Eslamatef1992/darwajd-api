import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../../config.js';
import { db } from '../../db/index.js';
import { HttpError, badRequest, conflict } from '../../lib/errors.js';
import { parse } from '../../lib/validate.js';
import { requireCustomer, signCustomerToken } from '../../middleware/customerAuth.js';
import { couponTiers, hasOrders, welcomeCoupon } from '../../services/cart.js';
import { sendEmail } from '../../services/mailgun.js';
import { asLang, reqLang } from '../../lib/lang.js';

export const storeAuthRouter = Router();

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: config.isTest ? 1000 : 20, standardHeaders: true, legacyHeaders: false });
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export const kuwaitPhone = z
  .string()
  .trim()
  .transform((v) => v.replace(/[\s-]/g, '').replace(/^00/, '+'))
  .transform((v) => (/^[0-9]{8}$/.test(v) ? `+965${v}` : v))
  .refine((v) => /^\+965[0-9]{8}$/.test(v), 'Enter a Kuwait mobile number (8 digits)');

const email = z.string().trim().toLowerCase().email();
const publicCustomer = (c: { id: number; name: string | null; email: string; phone: string | null }) => ({ id: c.id, name: c.name, email: c.email, phone: c.phone });

/**
 * Sign up. A guest who already ordered with this email becomes a registered customer,
 * so their earlier orders show in the new account.
 */
storeAuthRouter.post('/register', limiter, async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(2).max(120), email, phone: kuwaitPhone.optional(), password: z.string().min(8).max(100), lang: z.enum(['ar', 'en']).optional() }), req.body);
  const lang = body.lang ?? reqLang(req);
  const hash = await bcrypt.hash(body.password, 10);
  const id = await db.transaction(async (trx) => {
    const existing = await trx('customers').where({ email: body.email }).orderBy('is_guest', 'asc').orderBy('id', 'asc').forUpdate().first();
    if (existing && !existing.is_guest) throw conflict('email_taken', 'An account with this email already exists');
    if (existing) {
      await trx('customers').where({ id: existing.id }).update({ name: body.name, phone: body.phone ?? existing.phone, is_guest: false, password_hash: hash, lang, updated_at: trx.fn.now() });
      // Attach other guest orders placed with the same email.
      await trx('orders').where({ customer_email: body.email }).whereNull('customer_id').update({ customer_id: existing.id });
      return existing.id as number;
    }
    const [newId] = await trx('customers').insert({ name: body.name, email: body.email, phone: body.phone ?? null, is_guest: false, password_hash: hash, lang });
    await trx('orders').where({ customer_email: body.email }).whereNull('customer_id').update({ customer_id: newId });
    return newId;
  });
  const c = await db('customers').where({ id }).first();
  // A running new-customer coupon goes in the welcome email (not to a guest whose past orders came with them).
  const gift = (await hasOrders(id)) ? null : await welcomeCoupon();
  const coupon = gift ? { code: gift.code, type: gift.type, value: gift.value, min_order: gift.min_order, tiers: couponTiers(gift), ends_at: gift.ends_at } : null;
  await sendEmail(c.email, 'welcome', { name: c.name, coupon }, lang);
  res.status(201).json({ token: signCustomerToken(id), customer: publicCustomer(c) });
});

storeAuthRouter.post('/login', limiter, async (req, res) => {
  const body = parse(z.object({ email, password: z.string().min(1) }), req.body);
  const c = await db('customers').where({ email: body.email, is_guest: false }).first();
  if (!c?.password_hash || !(await bcrypt.compare(body.password, c.password_hash))) {
    throw new HttpError(401, 'invalid_credentials', 'Email or password is incorrect');
  }
  // Emails follow the language the customer last used on the site.
  const lang = reqLang(req);
  if (c.lang !== lang) await db('customers').where({ id: c.id }).update({ lang });
  res.json({ token: signCustomerToken(c.id), customer: publicCustomer(c) });
});

storeAuthRouter.get('/me', requireCustomer, (req, res) => {
  res.json({ customer: req.customer });
});

storeAuthRouter.put('/me', requireCustomer, async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(2).max(120), phone: kuwaitPhone.nullish(), lang: z.enum(['ar', 'en']).optional() }), req.body);
  await db('customers').where({ id: req.customer!.id }).update({ name: body.name, phone: body.phone ?? null, ...(body.lang ? { lang: body.lang } : {}), updated_at: db.fn.now() });
  res.json({ customer: publicCustomer(await db('customers').where({ id: req.customer!.id }).first()) });
});

storeAuthRouter.post('/change-password', requireCustomer, async (req, res) => {
  const body = parse(z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(8).max(100) }), req.body);
  const c = await db('customers').where({ id: req.customer!.id }).first();
  if (!(await bcrypt.compare(body.currentPassword, c.password_hash))) throw badRequest('invalid_credentials', 'Current password is incorrect');
  await db('customers').where({ id: c.id }).update({ password_hash: await bcrypt.hash(body.newPassword, 10), updated_at: db.fn.now() });
  res.json({ ok: true });
});

storeAuthRouter.post('/forgot-password', limiter, async (req, res) => {
  const body = parse(z.object({ email }), req.body);
  const c = await db('customers').where({ email: body.email, is_guest: false }).first();
  if (c) {
    const token = crypto.randomBytes(32).toString('hex');
    await db('customer_password_resets').insert({ customer_id: c.id, token_hash: sha256(token), expires_at: new Date(Date.now() + 60 * 60 * 1000) });
    await sendEmail(c.email, 'password-reset', { name: c.name, reset_url: `${config.webUrl}/reset-password?token=${token}` }, asLang(c.lang));
  }
  // Same answer either way, so emails cannot be checked against our customer list.
  res.json({ ok: true });
});

storeAuthRouter.post('/reset-password', limiter, async (req, res) => {
  const body = parse(z.object({ token: z.string().min(10), password: z.string().min(8).max(100) }), req.body);
  const row = await db('customer_password_resets').where({ token_hash: sha256(body.token) }).first();
  if (!row || row.used_at || new Date(row.expires_at) < new Date()) throw badRequest('invalid_token', 'This reset link is invalid or has expired');
  await db.transaction(async (trx) => {
    await trx('customers').where({ id: row.customer_id }).update({ password_hash: await bcrypt.hash(body.password, 10), updated_at: trx.fn.now() });
    await trx('customer_password_resets').where({ id: row.id }).update({ used_at: trx.fn.now() });
  });
  res.json({ ok: true });
});
