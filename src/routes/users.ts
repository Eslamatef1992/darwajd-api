import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { conflict, notFound } from '../lib/errors.js';
import { parse } from '../lib/validate.js';
import { requireRole } from '../middleware/auth.js';
import { gccCodes } from '../lib/gcc.js';

export const usersRouter = Router();
usersRouter.use(requireRole());

const cols = ['id', 'name', 'email', 'role', 'is_active', 'pos_country', 'last_login_at', 'created_at'];
/** The GCC country a sales person sells in at the POS (empty = they choose when opening a session). */
const posCountry = z.enum(gccCodes).nullish();

usersRouter.get('/', async (_req, res) => {
  res.json({ data: await db('admin_users').select(cols).orderBy('id') });
});

usersRouter.post('/', async (req, res) => {
  const body = parse(
    z.object({ name: z.string().trim().min(1).max(120), email: z.string().email().toLowerCase(), role: z.enum(['admin', 'editor', 'sales']), password: z.string().min(8), pos_country: posCountry }),
    req.body,
  );
  const [id] = await db('admin_users').insert({ name: body.name, email: body.email, role: body.role, pos_country: body.pos_country ?? null, password_hash: await bcrypt.hash(body.password, 10) });
  res.status(201).json(await db('admin_users').where({ id }).first(cols));
});

/** Guard: there must always be at least one active admin. */
async function assertNotLastAdmin(id: number) {
  const target = await db('admin_users').where({ id }).first();
  if (!target) throw notFound('User');
  if (target.role === 'admin' && target.is_active) {
    const others = await db('admin_users').where({ role: 'admin', is_active: true }).whereNot({ id }).count({ n: '*' }).first();
    if (Number(others?.n) === 0) throw conflict('last_admin', 'The last active admin cannot be removed, disabled or demoted');
  }
}

usersRouter.put('/:id', async (req, res) => {
  const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
  const body = parse(
    z.object({ name: z.string().trim().min(1).max(120), role: z.enum(['admin', 'editor', 'sales']), is_active: z.boolean(), password: z.string().min(8).optional().or(z.literal('')), pos_country: posCountry }),
    req.body,
  );
  if (body.role !== 'admin' || !body.is_active) await assertNotLastAdmin(id);
  const n = await db('admin_users').where({ id }).update({
    name: body.name,
    role: body.role,
    is_active: body.is_active,
    ...(body.pos_country !== undefined ? { pos_country: body.pos_country } : {}),
    ...(body.password ? { password_hash: await bcrypt.hash(body.password, 10) } : {}),
    updated_at: db.fn.now(),
  });
  if (!n) throw notFound('User');
  res.json(await db('admin_users').where({ id }).first(cols));
});

usersRouter.delete('/:id', async (req, res) => {
  const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
  await assertNotLastAdmin(id);
  const used = await db('pos_sessions').where({ admin_user_id: id }).first('id');
  if (used) {
    await db('admin_users').where({ id }).update({ is_active: false });
    return res.json({ disabled: true });
  }
  await db('admin_users').where({ id }).del();
  res.status(204).end();
});
