import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { HttpError, badRequest } from '../lib/errors.js';
import { parse } from '../lib/validate.js';
import { requireAuth, signToken } from '../middleware/auth.js';
import { sendEmail } from '../services/mailgun.js';

export const authRouter = Router();

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: config.isTest ? 1000 : 20, standardHeaders: true, legacyHeaders: false });

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

authRouter.post('/login', limiter, async (req, res) => {
  const { email, password } = parse(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
  const user = await db('admin_users').where({ email: email.toLowerCase() }).first();
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    throw new HttpError(401, 'invalid_credentials', 'Email or password is incorrect');
  }
  if (!user.is_active) throw new HttpError(403, 'account_disabled', 'This account is disabled');
  await db('admin_users').where({ id: user.id }).update({ last_login_at: db.fn.now() });
  const authUser = { id: user.id, name: user.name, email: user.email, role: user.role, pos_country: user.pos_country ?? null };
  res.json({ token: signToken(authUser), user: authUser });
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

authRouter.post('/forgot-password', limiter, async (req, res) => {
  const { email } = parse(z.object({ email: z.string().email() }), req.body);
  const user = await db('admin_users').where({ email: email.toLowerCase(), is_active: true }).first();
  if (user) {
    const token = crypto.randomBytes(32).toString('hex');
    await db('password_resets').insert({
      admin_user_id: user.id,
      token_hash: sha256(token),
      expires_at: new Date(Date.now() + 60 * 60 * 1000),
    });
    await sendEmail(user.email, 'password-reset', { name: user.name, reset_url: `${config.adminUrl}/reset-password?token=${token}` }, 'ar');
  }
  // Same answer whether or not the email exists, so accounts cannot be discovered.
  res.json({ ok: true });
});

authRouter.post('/reset-password', limiter, async (req, res) => {
  const { token, password } = parse(z.object({ token: z.string().min(10), password: z.string().min(8) }), req.body);
  const row = await db('password_resets').where({ token_hash: sha256(token) }).first();
  if (!row || row.used_at || new Date(row.expires_at) < new Date()) {
    throw badRequest('invalid_token', 'This reset link is invalid or has expired');
  }
  await db.transaction(async (trx) => {
    await trx('admin_users').where({ id: row.admin_user_id }).update({ password_hash: await bcrypt.hash(password, 10) });
    await trx('password_resets').where({ id: row.id }).update({ used_at: trx.fn.now() });
  });
  res.json({ ok: true });
});

authRouter.post('/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = parse(
    z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(8) }),
    req.body,
  );
  const user = await db('admin_users').where({ id: req.user!.id }).first();
  if (!(await bcrypt.compare(currentPassword, user.password_hash))) {
    throw badRequest('invalid_credentials', 'Current password is incorrect');
  }
  await db('admin_users').where({ id: user.id }).update({ password_hash: await bcrypt.hash(newPassword, 10) });
  res.json({ ok: true });
});
