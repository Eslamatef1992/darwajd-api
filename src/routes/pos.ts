import { Router } from 'express';
import { z } from 'zod';
import { db, type Trx } from '../db/index.js';
import { HttpError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { fromFils, toFils } from '../lib/money.js';
import { pageQuery, paginate } from '../lib/pagination.js';
import { parse } from '../lib/validate.js';
import { requireRole } from '../middleware/auth.js';
import { addEvent, assignNumbers, getOrderDetail } from '../services/orders.js';
import { getSettings } from '../services/settings.js';
import { countryUnitFils, gccCodes, gccCountries, roundForCurrency, type GccCountry } from '../lib/gcc.js';
import { moveStock } from '../services/stock.js';

/**
 * POS for book fairs. A sale is an order with channel "pos", so stock, reports and the
 * orders list are shared with the website. Card payments go through a separate K-Net
 * terminal and are recorded here by reference.
 */
export const posRouter = Router();
const cashiers = requireRole('sales');
const money = z.union([z.string(), z.number()]).transform((v) => toFils(v));
const idParam = z.object({ id: z.coerce.number().int().positive() });

/** Units of the session currency per 1 KWD (1 for Kuwait), from Settings > currency rates. */
async function rateFor(country: GccCountry): Promise<number> {
  const cur = gccCountries[country].currency;
  if (cur === 'KWD') return 1;
  const rate = Number((await getSettings()).currency_rates?.[cur]);
  if (!(rate > 0)) throw badRequest('missing_rate', `Set the ${cur} exchange rate in Settings first`);
  return rate;
}

async function openSessionFor(userId: number, trx: Trx | typeof db = db) {
  return trx('pos_sessions').where({ admin_user_id: userId, status: 'open' }).first();
}

async function sessionTotals(sessionId: number) {
  const sales = await db('orders')
    .where({ pos_session_id: sessionId, channel: 'pos' })
    .whereNot('status', 'cancelled')
    .select(db.raw('count(*) as sale_count'), db.raw('coalesce(sum(total),0) as sales_total'))
    .first();
  const pays = await db('payments as p')
    .join('orders as o', 'o.id', 'p.order_id')
    .where('o.pos_session_id', sessionId)
    .where('p.status', 'captured')
    .select('p.provider')
    .sum({ amount: 'p.amount' })
    .groupBy('p.provider');
  const refunds = await db('refunds').where({ pos_session_id: sessionId }).select('method').sum({ amount: 'amount' }).groupBy('method');
  const by = (rows: { provider?: string; method?: string; amount: string }[], key: string) =>
    toFils(rows.find((r) => (r.provider ?? r.method) === key)?.amount ?? 0);
  const cashIn = by(pays as never, 'cash');
  const cardIn = by(pays as never, 'card_terminal');
  const cashOut = by(refunds as never, 'cash');
  const cardOut = by(refunds as never, 'card_terminal');
  return {
    sale_count: Number(sales?.sale_count ?? 0),
    sales_total: fromFils(toFils(sales?.sales_total)),
    cash_sales: fromFils(cashIn),
    card_sales: fromFils(cardIn),
    cash_refunds: fromFils(cashOut),
    card_refunds: fromFils(cardOut),
    cashIn, cardIn, cashOut, cardOut,
  };
}

/* ---------- Sessions ---------- */

posRouter.get('/session/current', cashiers, async (req, res) => {
  const s = await openSessionFor(req.user!.id);
  if (!s) return res.json({ session: null });
  const t = await sessionTotals(s.id);
  const expected = toFils(s.opening_float) + t.cashIn - t.cashOut;
  res.json({ session: { ...s, ...strip(t), expected_cash: fromFils(expected) } });
});

posRouter.post('/sessions', cashiers, async (req, res) => {
  const body = parse(z.object({ location: z.string().trim().min(1).max(160), opening_float: money.default(0), country: z.enum(gccCodes).optional() }), req.body);
  const existing = await openSessionFor(req.user!.id);
  if (existing) throw conflict('session_already_open', 'You already have an open session', { sessionId: existing.id });
  // Sales staff assigned to a country always sell there; admins and unassigned staff choose.
  const me = req.user!;
  const assigned = (me.pos_country ?? null) as GccCountry | null;
  if (assigned && me.role === 'sales' && body.country && body.country !== assigned) throw forbidden('You are assigned to sell in another country');
  const country: GccCountry = (me.role === 'sales' && assigned) || body.country || assigned || 'KW';
  const fxRate = await rateFor(country);
  const [id] = await db('pos_sessions').insert({
    admin_user_id: req.user!.id,
    location: body.location,
    opening_float: fromFils(roundForCurrency(body.opening_float, country)),
    opened_at: new Date(),
    country,
    currency: gccCountries[country].currency,
    fx_rate: fxRate,
  });
  res.status(201).json(await db('pos_sessions').where({ id }).first());
});

posRouter.get('/sessions', requireRole(), async (req, res) => {
  const q = parse(pageQuery.extend({ status: z.enum(['open', 'closed']).optional() }), req.query);
  const query = db('pos_sessions as s').join('admin_users as u', 'u.id', 's.admin_user_id').select('s.*', 'u.name as cashier_name').orderBy('s.id', 'desc');
  if (q.status) query.where('s.status', q.status);
  res.json(await paginate(query, q));
});

posRouter.get('/sessions/:id/summary', cashiers, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const s = await db('pos_sessions as s').join('admin_users as u', 'u.id', 's.admin_user_id').where('s.id', id).first('s.*', 'u.name as cashier_name');
  if (!s) throw notFound('Session');
  if (req.user!.role === 'sales' && s.admin_user_id !== req.user!.id) throw forbidden();
  const t = await sessionTotals(id);
  const topBooks = await db('order_items as i')
    .join('orders as o', 'o.id', 'i.order_id')
    .where('o.pos_session_id', id).whereNot('o.status', 'cancelled')
    .select('i.title').sum({ quantity: 'i.quantity' }).groupBy('i.title').orderBy('quantity', 'desc').limit(10);
  res.json({ ...s, ...strip(t), expected_cash: s.expected_cash ?? fromFils(toFils(s.opening_float) + t.cashIn - t.cashOut), top_books: topBooks });
});

posRouter.post('/sessions/:id/close', cashiers, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(z.object({ counted_cash: money, notes: z.string().max(500).nullish() }), req.body);
  const s = await db('pos_sessions').where({ id }).first();
  if (!s) throw notFound('Session');
  if (req.user!.role === 'sales' && s.admin_user_id !== req.user!.id) throw forbidden();
  if (s.status !== 'open') throw conflict('session_closed', 'This session is already closed');
  const t = await sessionTotals(id);
  const expected = toFils(s.opening_float) + t.cashIn - t.cashOut;
  const difference = body.counted_cash - expected;
  const settings = await getSettings();
  await db('pos_sessions').where({ id }).update({
    status: 'closed',
    closed_at: new Date(),
    expected_cash: fromFils(expected),
    counted_cash: fromFils(body.counted_cash),
    card_total: fromFils(t.cardIn - t.cardOut),
    difference: fromFils(difference),
    notes: body.notes ?? null,
  });
  res.json({
    ...(await db('pos_sessions').where({ id }).first()),
    ...strip(t),
    over_threshold: Math.abs(difference) > toFils(settings.pos_cash_difference_threshold),
  });
});

function strip<T extends Record<string, unknown>>(t: T) {
  const { cashIn, cardIn, cashOut, cardOut, ...rest } = t as Record<string, unknown>;
  void cashIn; void cardIn; void cashOut; void cardOut;
  return rest;
}

/* ---------- Customers (phone lookup) ---------- */

posRouter.get('/customers', cashiers, async (req, res) => {
  const { phone } = parse(z.object({ phone: z.string().trim().min(3) }), req.query);
  const rows = await db('customers').where('phone', 'like', `%${phone}%`).limit(10).select('id', 'name', 'phone', 'email');
  res.json({ data: rows });
});

/* ---------- Sales ---------- */

const saleBody = z.object({
  client_id: z.string().trim().min(8).max(64),
  offline: z.boolean().default(false),
  created_at: z.string().datetime({ offset: true }).optional(),
  items: z
    .array(
      z.object({
        book_id: z.number().int().positive(),
        quantity: z.number().int().positive().max(999),
        unit_price: money.optional(),
        line_discount: money.default(0),
      }),
    )
    .min(1),
  discount: money.default(0),
  customer: z
    .object({ phone: z.string().trim().min(6).max(20), name: z.string().trim().max(120).nullish(), email: z.string().email().nullish() })
    .nullish(),
  payments: z
    .array(
      z.object({
        method: z.enum(['cash', 'card']),
        amount: money,
        cash_given: money.optional(),
        reference: z.string().trim().max(120).nullish(),
      }),
    )
    .min(1),
});

posRouter.post('/sales', cashiers, async (req, res) => {
  const body = parse(saleBody, req.body);

  const dup = await db('orders').where({ pos_client_id: body.client_id }).first('id');
  if (dup) return res.status(200).json({ ...(await getOrderDetail(dup.id)), duplicate: true });

  const session = await openSessionFor(req.user!.id);
  if (!session) throw conflict('no_open_session', 'Open a POS session before selling');

  const orderId = await db.transaction(async (trx) => {
    const books = await trx('books').whereIn('id', body.items.map((i) => i.book_id)).select('*');
    const country = session.country as GccCountry;
    const rate = Number(session.fx_rate);
    const byId = new Map(books.map((b) => [b.id, b]));

    let subtotal = 0;
    const lines = body.items.map((i) => {
      const b = byId.get(i.book_id);
      if (!b) throw badRequest('book_not_found', `Book ${i.book_id} not found`);
      // Offline sales keep the price the cashier saw; online sales always use the current price.
      // Prices are in the session's currency (the country's own price, else KWD converted at the session's rate).
      const unit = body.offline && i.unit_price !== undefined ? i.unit_price : countryUnitFils(b, country, rate);
      const gross = unit * i.quantity;
      if (i.line_discount > gross) throw badRequest('invalid_discount', 'A line discount is larger than the line total');
      subtotal += gross - i.line_discount;
      return { book_id: b.id, title: b.title_ar, unit, quantity: i.quantity, line_discount: i.line_discount, line_total: gross - i.line_discount };
    });
    if (body.discount > subtotal) throw badRequest('invalid_discount', 'Discount is larger than the subtotal');
    const total = subtotal - body.discount;

    const paid = body.payments.reduce((s, p) => s + p.amount, 0);
    if (paid !== total) throw badRequest('payment_mismatch', `Payments (${fromFils(paid)}) must equal the total (${fromFils(total)})`);
    for (const p of body.payments) {
      if (p.method === 'cash' && p.cash_given !== undefined && p.cash_given < p.amount) throw badRequest('cash_short', 'Cash given is less than the cash amount');
      if (p.method === 'card' && !p.reference) throw badRequest('card_reference_required', 'Enter the K-Net terminal reference for card payments');
    }

    let customerId: number | null = null;
    if (body.customer?.phone) {
      const c = await trx('customers').where({ phone: body.customer.phone }).first();
      if (c) customerId = c.id;
      else [customerId] = await trx('customers').insert({ phone: body.customer.phone, name: body.customer.name ?? null, email: body.customer.email ?? null, is_guest: true });
    }

    const methods = new Set(body.payments.map((p) => p.method));
    const createdAt = body.created_at ? new Date(body.created_at) : new Date();
    const [id] = await trx('orders').insert({
      channel: 'pos',
      status: 'paid',
      payment_status: 'paid',
      payment_method: methods.size > 1 ? 'split' : [...methods][0],
      customer_id: customerId,
      customer_name: body.customer?.name ?? null,
      customer_phone: body.customer?.phone ?? null,
      customer_email: body.customer?.email ?? null,
      subtotal: fromFils(subtotal),
      discount: fromFils(body.discount),
      total: fromFils(total),
      currency: session.currency,
      fx_rate: session.fx_rate,
      pos_session_id: session.id,
      pos_client_id: body.client_id,
      created_by_admin_id: req.user!.id,
      created_at: createdAt,
      updated_at: createdAt,
    });
    await assignNumbers(trx, id, 'pos', true);
    await trx('order_items').insert(
      lines.map((l) => ({ order_id: id, book_id: l.book_id, title: l.title, unit_price: fromFils(l.unit), quantity: l.quantity, line_discount: fromFils(l.line_discount), line_total: fromFils(l.line_total) })),
    );
    await trx('payments').insert(
      body.payments.map((p) => ({
        order_id: id,
        provider: p.method === 'cash' ? 'cash' : 'card_terminal',
        method: p.method === 'cash' ? 'cash' : 'knet',
        amount: fromFils(p.amount),
        cash_given: p.method === 'cash' && p.cash_given !== undefined ? fromFils(p.cash_given) : null,
        reference: p.reference ?? null,
        status: 'captured',
      })),
    );

    let conflictFlag = false;
    for (const l of lines) {
      const r = await moveStock(trx, { bookId: l.book_id, change: -l.quantity, reason: 'pos_sale', orderId: id, adminUserId: req.user!.id, allowNegative: body.offline });
      if (r.wentNegative) conflictFlag = true;
    }
    if (conflictFlag) await trx('orders').where({ id }).update({ stock_conflict: true });
    await addEvent(trx, { orderId: id, type: 'pos_sale', to: 'paid', note: `${session.location}${body.offline ? ' (بيع دون اتصال، تمت مزامنته)' : ''}`, adminUserId: req.user!.id });
    return id;
  });

  const detail = await getOrderDetail(orderId);
  const cash = body.payments.find((p) => p.method === 'cash');
  const change = cash?.cash_given !== undefined ? cash.cash_given - cash.amount : 0;
  res.status(201).json({ ...detail, change_due: fromFils(change) });
});

posRouter.get('/sales', cashiers, async (req, res) => {
  const q = parse(pageQuery.extend({ session_id: z.coerce.number().int().optional(), search: z.string().optional() }), req.query);
  let sessionId = q.session_id;
  if (req.user!.role === 'sales') {
    const s = sessionId ? await db('pos_sessions').where({ id: sessionId }).first() : await openSessionFor(req.user!.id);
    if (!s || s.admin_user_id !== req.user!.id) return res.json({ data: [], page: 1, pageSize: q.pageSize, total: 0 });
    sessionId = s.id;
  }
  const query = db('orders as o')
    .where('o.channel', 'pos')
    .select('o.id', 'o.number', 'o.status', 'o.payment_method', 'o.total', 'o.currency', 'o.refunded_total', 'o.customer_phone', 'o.created_at', 'o.stock_conflict',
      db.raw('(select coalesce(sum(quantity),0) from order_items i where i.order_id = o.id) as item_count'))
    .orderBy('o.id', 'desc');
  if (sessionId) query.where('o.pos_session_id', sessionId);
  if (q.search) query.where((w) => w.where('o.number', 'like', `%${q.search}%`).orWhere('o.invoice_number', 'like', `%${q.search}%`));
  res.json(await paginate(query, q));
});

posRouter.get('/sales/lookup/:number', cashiers, async (req, res) => {
  const number = String(req.params.number).trim().toUpperCase();
  const o = await db('orders').where({ channel: 'pos' }).where((w) => w.where('number', number).orWhere('invoice_number', number)).first('id');
  if (!o) throw notFound('Sale');
  res.json(await getOrderDetail(o.id));
});

posRouter.get('/sales/:id', cashiers, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const o = await getOrderDetail(id);
  if (o.channel !== 'pos') throw notFound('Sale');
  res.json(o);
});

/** Void a whole sale (manager / admin only), only while its session is open. */
posRouter.post('/sales/:id/void', requireRole(), async (req, res) => {
  const { id } = parse(idParam, req.params);
  const { reason } = parse(z.object({ reason: z.string().trim().min(2).max(255) }), req.body);
  await db.transaction(async (trx) => {
    const o = await trx('orders').where({ id, channel: 'pos' }).forUpdate().first();
    if (!o) throw notFound('Sale');
    if (o.status === 'cancelled') throw conflict('already_void', 'This sale is already void');
    if (toFils(o.refunded_total) > 0) throw conflict('has_returns', 'This sale has returns; use a return instead');
    const s = await trx('pos_sessions').where({ id: o.pos_session_id }).first();
    if (s?.status !== 'open') throw conflict('session_closed', 'Sales from a closed session cannot be voided; use a return');
    const items = await trx('order_items').where({ order_id: id }).whereNotNull('book_id');
    for (const i of items) await moveStock(trx, { bookId: i.book_id, change: i.quantity, reason: 'pos_void', orderId: id, adminUserId: req.user!.id });
    await trx('payments').where({ order_id: id }).update({ status: 'refunded' });
    await trx('orders').where({ id }).update({ status: 'cancelled', payment_status: 'refunded', updated_at: trx.fn.now() });
    await addEvent(trx, { orderId: id, type: 'void', from: o.status, to: 'cancelled', note: reason, adminUserId: req.user!.id });
  });
  res.json(await getOrderDetail(id));
});

/** Return some or all items of a POS sale, within the return window. Refund is recorded in the cashier's open session. */
posRouter.post('/sales/:id/return', cashiers, async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(
    z.object({
      items: z.array(z.object({ order_item_id: z.number().int().positive(), quantity: z.number().int().positive() })).min(1),
      method: z.enum(['cash', 'card_terminal']),
      reason: z.string().trim().max(255).nullish(),
    }),
    req.body,
  );
  const session = await openSessionFor(req.user!.id);
  if (!session) throw conflict('no_open_session', 'Open a POS session to process a return');
  const settings = await getSettings();

  await db.transaction(async (trx) => {
    const o = await trx('orders').where({ id, channel: 'pos' }).forUpdate().first();
    if (!o) throw notFound('Sale');
    if (o.status === 'cancelled') throw conflict('already_void', 'This sale was voided');
    const ageDays = (Date.now() - new Date(o.created_at).getTime()) / 86400000;
    if (ageDays > settings.pos_return_days && req.user!.role !== 'admin') {
      throw new HttpError(409, 'return_window_passed', `Returns are accepted within ${settings.pos_return_days} days`);
    }
    const items = await trx('order_items').where({ order_id: id });
    let refund = 0;
    for (const r of body.items) {
      const it = items.find((i) => i.id === r.order_item_id);
      if (!it) throw badRequest('item_not_in_sale', 'An item is not part of this sale');
      if (r.quantity > it.quantity - it.returned_quantity) throw badRequest('return_too_many', `Only ${it.quantity - it.returned_quantity} of "${it.title}" can be returned`);
      // Refund what the customer actually paid per copy (after the line discount).
      refund += Math.round((toFils(it.line_total) * r.quantity) / it.quantity);
      await trx('order_items').where({ id: it.id }).update({ returned_quantity: it.returned_quantity + r.quantity });
      if (it.book_id) await moveStock(trx, { bookId: it.book_id, change: r.quantity, reason: 'pos_return', orderId: id, adminUserId: req.user!.id });
    }
    // Spread the order-level discount across the returned share.
    const subtotal = toFils(o.subtotal);
    if (subtotal > 0 && toFils(o.discount) > 0) refund -= Math.round((toFils(o.discount) * refund) / subtotal);
    refund = Math.min(refund, toFils(o.total) - toFils(o.refunded_total));
    const newRefunded = toFils(o.refunded_total) + refund;
    const full = newRefunded >= toFils(o.total);
    await trx('refunds').insert({ order_id: id, method: body.method, amount: fromFils(refund), reason: body.reason ?? null, status: 'done', pos_session_id: session.id, admin_user_id: req.user!.id });
    await trx('orders').where({ id }).update({
      refunded_total: fromFils(newRefunded),
      payment_status: full ? 'refunded' : 'partially_refunded',
      ...(full ? { status: 'refunded' } : {}),
      updated_at: trx.fn.now(),
    });
    await addEvent(trx, { orderId: id, type: 'return', from: o.status, to: full ? 'refunded' : o.status, note: `${fromFils(refund)} ${o.currency === 'KWD' ? 'د.ك' : o.currency} ${body.method === 'cash' ? 'نقداً' : 'على البطاقة'}${body.reason ? ` — ${body.reason}` : ''}`, adminUserId: req.user!.id });
  });
  res.json(await getOrderDetail(id));
});
