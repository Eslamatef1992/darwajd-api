import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { badRequest, notFound } from '../lib/errors.js';
import { parse } from '../lib/validate.js';
import { requireRole } from '../middleware/auth.js';

/** Home page banners (hero and quote band). The website shows only what is set here. */
export const bannersRouter = Router();
bannersRouter.use(requireRole('editor'));

const idParam = z.object({ id: z.coerce.number().int().positive() });
const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);

const bannerBody = z.object({
  placement: z.enum(['hero', 'quote']).default('hero'),
  book_id: z.preprocess((v) => (v === '' ? null : v), z.coerce.number().int().positive().nullish()).transform((v) => v ?? null),
  eyebrow_ar: text(120),
  eyebrow_en: text(120),
  title_ar: text(255),
  title_en: text(255),
  text_ar: text(2000),
  text_en: text(2000),
  image_url: text(255),
  button_ar: text(60),
  button_en: text(60),
  link_url: text(255),
  sort_order: z.coerce.number().int().default(0),
  active: z.coerce.boolean().default(true),
});

const select = ['bn.*', 'b.title_ar as book_title', 'b.cover_url as book_cover', 'b.status as book_status'];

async function check(body: z.infer<typeof bannerBody>) {
  if (!body.book_id && !body.title_ar) throw badRequest('banner_needs_content', 'Choose a book or enter a title');
  if (body.book_id && !(await db('books').where({ id: body.book_id }).first('id'))) throw badRequest('book_not_found', 'Book not found');
}

bannersRouter.get('/', async (_req, res) => {
  res.json(await db('banners as bn').leftJoin('books as b', 'b.id', 'bn.book_id').select(select).orderBy('bn.placement').orderBy('bn.sort_order').orderBy('bn.id'));
});

bannersRouter.post('/', async (req, res) => {
  const body = parse(bannerBody, req.body);
  await check(body);
  const [id] = await db('banners').insert(body);
  res.status(201).json(await db('banners as bn').leftJoin('books as b', 'b.id', 'bn.book_id').where('bn.id', id).first(select));
});

bannersRouter.put('/:id', async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(bannerBody, req.body);
  await check(body);
  if (!(await db('banners').where({ id }).update({ ...body, updated_at: db.fn.now() }))) throw notFound('Banner');
  res.json(await db('banners as bn').leftJoin('books as b', 'b.id', 'bn.book_id').where('bn.id', id).first(select));
});

bannersRouter.delete('/:id', async (req, res) => {
  const { id } = parse(idParam, req.params);
  if (!(await db('banners').where({ id }).del())) throw notFound('Banner');
  res.status(204).end();
});
