import { Router, type Request } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../../config.js';
import { db } from '../../db/index.js';
import { HttpError, badRequest, notFound } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { parse } from '../../lib/validate.js';
import { optionalCustomer } from '../../middleware/customerAuth.js';
import { assertCartOk, quoteCart } from '../../services/cart.js';
import { getSettings } from '../../services/settings.js';
import { asLang, reqLang } from '../../lib/lang.js';
import { sendText } from '../../services/mailgun.js';
import { addEvent, assignNumbers } from '../../services/orders.js';
import { applyTapCharge, startOnlinePayment } from '../../services/payments.js';
import { moveStock } from '../../services/stock.js';
import { addressBody, publicOrder } from './account.js';
import { kuwaitPhone } from './auth.js';

export const checkoutRouter = Router();

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: config.isTest ? 1000 : 30, standardHeaders: true, legacyHeaders: false });

const cartItems = z.array(z.object({ book_id: z.coerce.number().int().positive(), quantity: z.coerce.number().int().min(1).max(20) })).max(50);
const paymentMethod = z.enum(['knet', 'cc', 'apple-pay', 'google-pay']);

/** Prices the cart from the database, with stock checks, coupon and delivery fee. */
checkoutRouter.post('/cart/quote', optionalCustomer, async (req, res) => {
  const body = parse(z.object({ items: cartItems, coupon_code: z.string().trim().max(40).nullish(), governorate: z.string().trim().max(80).nullish(), area: z.string().trim().max(80).nullish() }), req.body);
  res.json(await quoteCart(body.items, body.coupon_code, db, { governorate: body.governorate, area: body.area }, req.customer?.id));
});

const checkoutBody = z.object({
  items: cartItems.min(1),
  coupon_code: z.string().trim().max(40).nullish(),
  customer: z.object({ name: z.string().trim().min(2).max(120), email: z.string().trim().toLowerCase().email(), phone: kuwaitPhone }),
  address: addressBody.optional(),
  address_id: z.coerce.number().int().positive().optional(),
  save_address: z.boolean().default(false),
  payment_method: paymentMethod,
  notes: z.string().trim().max(500).nullish(),
});

/**
 * One-page checkout: creates the web order (stock is reserved now), then starts the Tap charge.
 * The browser is sent to `payment_url`; Tap returns the customer to /checkout/result?tap_id=...
 */
checkoutRouter.post('/checkout', limiter, optionalCustomer, async (req, res) => {
  const body = parse(checkoutBody, req.body);
  if (!body.address && !body.address_id) throw badRequest('validation_error', 'Some fields are invalid', [{ path: 'address', message: 'Delivery address is required' }]);
  const accessToken = crypto.randomBytes(24).toString('hex');
  const lang = reqLang(req);

  const orderId = await db.transaction(async (trx) => {
    let address = body.address as Record<string, unknown> | undefined;
    if (body.address_id) {
      if (!req.customer) throw badRequest('login_required', 'Log in to use a saved address');
      const saved = await trx('addresses').where({ id: body.address_id, customer_id: req.customer.id }).first();
      if (!saved) throw notFound('Address');
      const { id: _id, customer_id: _c, is_default: _d, created_at: _ca, updated_at: _ua, ...rest } = saved;
      address = rest;
    }

    let customerId: number;
    if (req.customer) {
      customerId = req.customer.id;
      await trx('customers').where({ id: customerId }).update({ lang });
      if (body.save_address && body.address) await trx('addresses').insert({ ...body.address, customer_id: customerId, is_default: !(await trx('addresses').where({ customer_id: customerId }).first('id')) });
    } else {
      const guest = await trx('customers').where({ email: body.customer.email, is_guest: true }).orderBy('id', 'desc').first('id');
      if (guest) {
        customerId = guest.id;
        await trx('customers').where({ id: guest.id }).update({ name: body.customer.name, phone: body.customer.phone, lang, updated_at: trx.fn.now() });
      } else {
        [customerId] = await trx('customers').insert({ name: body.customer.name, email: body.customer.email, phone: body.customer.phone, is_guest: true, lang });
      }
    }

    const quote = await quoteCart(body.items, body.coupon_code, trx, address as { governorate?: string; area?: string }, req.customer?.id);
    assertCartOk(quote);

    const [id] = await trx('orders').insert({
      channel: 'web', customer_id: customerId,
      customer_name: body.customer.name, customer_email: body.customer.email, customer_phone: body.customer.phone,
      shipping_address: JSON.stringify(address), status: 'pending_payment', payment_status: 'pending', payment_source: body.payment_method,
      subtotal: quote.subtotal, discount: quote.discount, delivery_fee: quote.delivery_fee, total: quote.total,
      coupon_code: quote.coupon?.valid ? quote.coupon.code : null, notes: body.notes || null, access_token: accessToken, lang,
    });
    for (const l of quote.lines) {
      await trx('order_items').insert({ order_id: id, book_id: l.book_id, title: l.title, unit_price: l.unit_price, quantity: l.quantity, line_total: l.line_total });
      // Locks the book row, so two customers cannot buy the last copy at the same time.
      await moveStock(trx, { bookId: l.book_id, change: -l.quantity, reason: 'web_order', orderId: id });
    }
    if (quote.coupon?.valid) await trx('coupons').where({ code: quote.coupon.code }).increment('used_count', 1);
    await assignNumbers(trx, id, 'web', false);
    await addEvent(trx, { orderId: id, type: 'created', to: 'pending_payment', note: 'Website order' });
    return id as number;
  });

  const order = await db('orders').where({ id: orderId }).first('number');
  try {
    const { link } = await startOnlinePayment(orderId, body.payment_method, lang);
    res.status(201).json({ order_number: order.number, access_token: accessToken, payment_url: link });
  } catch (err) {
    // The gateway could not start: put the books back so they are not stuck in an unpaid order.
    await cancelUnpaid(orderId, 'Payment could not be started');
    logger.error({ err, orderId }, 'Tap charge failed at checkout');
    throw err instanceof HttpError ? err : new HttpError(502, 'payment_start_failed', 'Payment could not be started, please try again');
  }
});

async function cancelUnpaid(orderId: number, note: string) {
  await db.transaction(async (trx) => {
    const o = await trx('orders').where({ id: orderId }).forUpdate().first();
    if (o.status !== 'pending_payment') return;
    const items = await trx('order_items').where({ order_id: orderId }).whereNotNull('book_id');
    for (const i of items) await moveStock(trx, { bookId: i.book_id, change: i.quantity, reason: 'order_cancel', note, orderId });
    if (o.coupon_code) await trx('coupons').where({ code: o.coupon_code }).where('used_count', '>', 0).decrement('used_count', 1);
    await trx('orders').where({ id: orderId }).update({ status: 'cancelled', updated_at: trx.fn.now() });
    await addEvent(trx, { orderId, type: 'status', from: o.status, to: 'cancelled', note });
  });
}

/** An order can be read by its owner (logged in) or with the access token issued at checkout. */
async function findAccessibleOrder(req: Request, number: string, token?: string) {
  const o = await db('orders').where({ number, channel: 'web' }).first('id', 'customer_id', 'access_token', 'status', 'customer_email');
  if (!o) throw notFound('Order');
  const owner = req.customer && o.customer_id === req.customer.id;
  const tokenOk = token && o.access_token && token.length === o.access_token.length
    && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(o.access_token));
  if (!owner && !tokenOk) throw notFound('Order');
  return o;
}

/**
 * Payment result page. Tap adds tap_id to the return URL; it is re-checked with Tap
 * (never trusted as is), so the page can show the final result even before the webhook arrives.
 */
checkoutRouter.get('/orders/:number', optionalCustomer, async (req, res) => {
  const q = parse(z.object({ token: z.string().max(64).optional(), tap_id: z.string().max(80).optional(), track_id: z.string().max(80).optional() }), req.query);
  const chargeId = q.tap_id ?? q.track_id;
  const o = await findAccessibleOrder(req, req.params.number as string, q.token);
  if (chargeId && ['pending_payment', 'payment_failed'].includes(o.status)) {
    try {
      // Only this order's own charges are looked up.
      if (await db('payments').where({ order_id: o.id, provider: 'tap', track_id: chargeId }).first('id')) await applyTapCharge(chargeId);
    } catch (err) {
      logger.warn({ err, number: req.params.number }, 'Could not re-check payment on return');
    }
  }
  res.json(await publicOrder(o.id));
});

/** Try paying again (after a failed or cancelled payment), optionally with another method. */
checkoutRouter.post('/orders/:number/pay', limiter, optionalCustomer, async (req, res) => {
  const body = parse(z.object({ token: z.string().max(64).optional(), payment_method: paymentMethod }), req.body);
  const o = await findAccessibleOrder(req, req.params.number as string, body.token);
  if (o.status === 'payment_failed') {
    // Stock went back on the shelf when the earlier attempt failed; make sure it is still there.
    const items = await db('order_items').where({ order_id: o.id }).whereNotNull('book_id');
    const quote = await quoteCart(items.map((i) => ({ book_id: i.book_id, quantity: i.quantity })));
    if (quote.unavailable.length) throw badRequest('cart_changed', 'Some books are no longer available in that quantity', quote.unavailable);
  }
  await db('orders').where({ id: o.id }).update({ payment_source: body.payment_method });
  const { link } = await startOnlinePayment(o.id, body.payment_method, asLang(o.lang));
  res.json({ payment_url: link });
});

// Manuscripts for "publish a book": Word files only, random names under uploads/manuscripts.
const manuscriptDir = path.join(config.uploadDir, 'manuscripts');
fs.mkdirSync(manuscriptDir, { recursive: true });
const wordTypes: Record<string, string> = {
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
};
const manuscriptUpload = multer({
  storage: multer.diskStorage({
    destination: manuscriptDir,
    filename: (_req, file, cb) => cb(null, `${crypto.randomBytes(12).toString('hex')}${wordTypes[file.mimetype]}`),
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (wordTypes[file.mimetype]) cb(null, true);
    else cb(badRequest('invalid_file_type', 'Only Word files (.doc, .docx) are allowed'));
  },
});

checkoutRouter.post('/contact/attachment', limiter, manuscriptUpload.single('file'), (req, res) => {
  if (!req.file) throw badRequest('no_file', 'No file uploaded');
  res.status(201).json({ url: `${config.apiPublicUrl}/uploads/manuscripts/${path.basename(req.file.filename)}`, name: req.file.originalname });
});

/** Contact us: book requests, publish-a-book submissions and other messages. Staff get an email. */
checkoutRouter.post('/contact', limiter, async (req, res) => {
  const body = parse(z.object({
    type: z.enum(['request', 'publish', 'other']),
    name: z.string().trim().min(2).max(120),
    email: z.string().trim().toLowerCase().email().nullish(),
    phone: z.string().trim().max(20).nullish(),
    subject: z.string().trim().max(200).nullish(),
    message: z.string().trim().min(5).max(5000),
    book_title: z.string().trim().max(255).nullish(),
    book_genre: z.enum(['novel', 'poetry', 'self_development', 'english']).nullish(),
    published_before: z.boolean().nullish(),
    attachment_url: z.string().url().max(255).refine((u) => u.startsWith(`${config.apiPublicUrl}/uploads/manuscripts/`), 'Invalid attachment').nullish(),
  }).refine((b) => b.email || b.phone, { message: 'Email or phone is required', path: ['email'] }), req.body);
  const [id] = await db('contact_messages').insert({
    ...body, email: body.email || null, phone: body.phone || null, subject: body.subject || null,
    book_title: body.book_title || null, book_genre: body.book_genre ?? null, published_before: body.published_before ?? null, attachment_url: body.attachment_url ?? null,
  });
  // Emailed to the address in Admin > Settings (and the server's MAIL_STAFF_TO, if set); replying answers the customer.
  const to = [...new Set([...(await getSettings()).contact_email.split(','), config.mailgun.staffTo].map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (to.length) {
    const labels = { request: 'طلب', publish: 'نشر كتاب', other: 'أخرى' };
    const genres = { novel: 'رواية', poetry: 'شعر', self_development: 'تطوير ذات', english: 'إنجليزي' };
    const text = [
      `رسالة جديدة من صفحة تواصل معنا (رقم ${id})`, '',
      `موضوع الرسالة: ${labels[body.type]}`, `الاسم: ${body.name}`, `رقم الهاتف: ${body.phone ?? '-'}`, `البريد الإلكتروني: ${body.email ?? '-'}`,
      ...(body.subject ? [`العنوان: ${body.subject}`] : []),
      ...(body.type === 'publish' ? [`عنوان الكتاب: ${body.book_title ?? '-'}`, `نوع الكتاب: ${body.book_genre ? genres[body.book_genre] : '-'}`, `نشر من قبل: ${body.published_before == null ? '-' : body.published_before ? 'نعم' : 'لا'}`, `الملف: ${body.attachment_url ?? '-'}`] : []),
      '', 'الرسالة:', body.message, '', `كل الرسائل في لوحة التحكم: ${config.adminUrl}/messages`,
    ].join('\n').trim();
    await sendText(to.join(','), `تواصل معنا: ${labels[body.type]} من ${body.name}`, text, body.email);
  }
  res.status(201).json({ ok: true, id });
});
