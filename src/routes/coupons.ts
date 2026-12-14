import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { badRequest, notFound } from '../lib/errors.js';
import { fromFils, toFils } from '../lib/money.js';
import { pageQuery, paginate } from '../lib/pagination.js';
import { parse } from '../lib/validate.js';
import { requireRole } from '../middleware/auth.js';

export const couponsRouter = Router();
const staff = requireRole('editor');
const money = z.union([z.string(), z.number()]).transform((v) => fromFils(toFils(v)));
const optDate = z.string().datetime({ offset: true }).or(z.string().date()).nullish().or(z.literal('')).transform((v) => (v ? new Date(v) : null));

const tier = z.object({ min_order: money, value: money });

/** Spend tiers: sorted by min_order; each later tier needs a higher spend and a bigger discount. */
const tiersField = z
  .array(tier)
  .max(10)
  .nullish()
  .transform((t) => (t && t.length ? [...t].sort((a, b) => toFils(a.min_order) - toFils(b.min_order)) : null));

const couponBody = z
  .object({
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,40}$/, 'Use 3 to 40 letters, numbers, - or _'),
    type: z.enum(['percent', 'fixed']),
    value: money,
    min_order: money.default('0.000'),
    usage_limit: z.coerce.number().int().positive().nullish().or(z.literal('')).transform((v) => (v ? Number(v) : null)),
    starts_at: optDate,
    ends_at: optDate,
    is_active: z.boolean().default(true),
    tiers: tiersField,
    /**
     * new_customers: signed-in customers with no orders yet; emailed to everyone who signs up.
     * reviewers: emailed to a customer when they post a review; only they can use it, once.
     */
    audience: z.enum(['all', 'new_customers', 'reviewers']).default('all'),
  })
  .transform((c) => {
    // With tiers, value/min_order mirror the first tier so lists and older clients still read sensibly.
    if (c.tiers) return { ...c, value: c.tiers[0].value, min_order: c.tiers[0].min_order };
    return c;
  })
  .refine((c) => !c.tiers || c.tiers.length >= 2, { message: 'Add at least two tiers', path: ['tiers'] })
  .refine((c) => !c.tiers || c.tiers.every((t) => toFils(t.value) > 0), { message: 'Each tier needs a discount', path: ['tiers'] })
  .refine((c) => !c.tiers || c.type !== 'percent' || c.tiers.every((t) => toFils(t.value) <= 100000), { message: 'Percent must be between 0 and 100', path: ['tiers'] })
  .refine((c) => !c.tiers || c.tiers.every((t, i) => i === 0 || (toFils(t.min_order) > toFils(c.tiers![i - 1].min_order) && toFils(t.value) > toFils(c.tiers![i - 1].value))), {
    message: 'Each tier needs a higher order total and a bigger discount than the one before', path: ['tiers'],
  })
  .refine((c) => c.type !== 'percent' || (toFils(c.value) > 0 && toFils(c.value) <= 100000), { message: 'Percent must be between 0 and 100', path: ['value'] })
  .refine((c) => !c.starts_at || !c.ends_at || c.starts_at < c.ends_at, { message: 'End date must be after start date', path: ['ends_at'] });

const row = (b: z.infer<typeof couponBody>) => ({ ...b, tiers: b.tiers ? JSON.stringify(b.tiers) : null });

couponsRouter.get('/', staff, async (req, res) => {
  const q = parse(pageQuery.extend({ search: z.string().optional() }), req.query);
  const query = db('coupons').orderBy('id', 'desc');
  if (q.search) query.where('code', 'like', `%${q.search}%`);
  const page = await paginate<Record<string, unknown>>(query, q);
  const now = new Date();
  page.data = page.data.map((c) => ({
    ...c,
    state: !c.is_active ? 'inactive'
      : c.ends_at && new Date(c.ends_at as string) < now ? 'expired'
      : c.usage_limit && Number(c.used_count) >= Number(c.usage_limit) ? 'used_up'
      : c.starts_at && new Date(c.starts_at as string) > now ? 'scheduled' : 'active',
  }));
  res.json(page);
});

couponsRouter.post('/', staff, async (req, res) => {
  const body = parse(couponBody, req.body);
  const [id] = await db('coupons').insert(row(body));
  res.status(201).json(await db('coupons').where({ id }).first());
});

couponsRouter.put('/:id', staff, async (req, res) => {
  const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
  const body = parse(couponBody, req.body);
  if (!(await db('coupons').where({ id }).update({ ...row(body), updated_at: db.fn.now() }))) throw notFound('Coupon');
  res.json(await db('coupons').where({ id }).first());
});

couponsRouter.delete('/:id', staff, async (req, res) => {
  const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
  const c = await db('coupons').where({ id }).first();
  if (!c) throw notFound('Coupon');
  if (c.used_count > 0) throw badRequest('coupon_used', 'This coupon has been used; deactivate it instead');
  await db('coupons').where({ id }).del();
  res.status(204).end();
});
