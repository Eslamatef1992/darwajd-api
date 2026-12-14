import { db, type Trx } from '../db/index.js';
import { badRequest } from '../lib/errors.js';
import { fromFils, percentOf, toFils } from '../lib/money.js';
import { deliveryFeeFor, getSettings } from './settings.js';

export interface CartInputItem {
  book_id: number;
  quantity: number;
}

export interface QuoteLine {
  book_id: number;
  title: string;
  slug: string;
  cover_url: string | null;
  author_name: string | null;
  unit_price: string;
  original_price: string;
  quantity: number;
  line_total: string;
  stock: number;
  available: boolean;
}

export interface Quote {
  lines: QuoteLine[];
  unavailable: { book_id: number; reason: 'not_found' | 'out_of_stock' | 'not_enough_stock'; available: number }[];
  subtotal: string;
  discount: string;
  delivery_fee: string;
  free_shipping_threshold: string;
  total: string;
  coupon: {
    code: string; valid: boolean; reason?: string; min_order?: string;
    type?: 'percent' | 'fixed';
    /** Spend tiers of a tiered coupon; `tier` is the one reached, `next_tier` the next one up and how much more to spend. */
    tiers?: CouponTier[]; tier?: CouponTier | null; next_tier?: (CouponTier & { remaining: string }) | null;
  } | null;
}

/** The price a customer pays for one copy: the sale price when it is lower than the list price. */
export function effectivePrice(book: { price: string; sale_price: string | null }): string {
  const sale = book.sale_price ? toFils(book.sale_price) : 0;
  return sale > 0 && sale < toFils(book.price) ? fromFils(sale) : fromFils(toFils(book.price));
}

export interface CouponTier { min_order: string; value: string }

/** A coupon's spend tiers, sorted by min_order, or null for a single-value coupon. */
export function couponTiers(c: { tiers?: unknown }): CouponTier[] | null {
  let t = c.tiers;
  if (typeof t === 'string') { try { t = JSON.parse(t); } catch { return null; } }
  if (!Array.isArray(t) || !t.length) return null;
  return t
    .map((x) => ({ min_order: fromFils(toFils(x.min_order)), value: fromFils(toFils(x.value)) }))
    .sort((a, b) => toFils(a.min_order) - toFils(b.min_order));
}

/** Checks a coupon against the cart subtotal. Returns the discount in fils, or a reason it cannot be used. */
/** Orders that count when deciding whether a customer is new (failed and cancelled attempts do not). */
export async function hasOrders(customerId: number, trx: Trx | typeof db = db) {
  return !!(await trx('orders').where({ customer_id: customerId }).whereNotIn('status', ['cancelled', 'payment_failed']).first('id'));
}

/** The coupon an audience gets by email: the newest active, in-date, not used-up one. */
export async function audienceCoupon(audience: 'new_customers' | 'reviewers', trx: Trx | typeof db = db) {
  const now = new Date();
  return trx('coupons')
    .where({ audience, is_active: true })
    .where((q) => q.whereNull('starts_at').orWhere('starts_at', '<=', now))
    .where((q) => q.whereNull('ends_at').orWhere('ends_at', '>=', now))
    .where((q) => q.whereNull('usage_limit').orWhereRaw('used_count < usage_limit'))
    .orderBy('id', 'desc')
    .first();
}

/** The coupon sent to new sign-ups. */
export const welcomeCoupon = (trx: Trx | typeof db = db) => audienceCoupon('new_customers', trx);

/** What an emailed coupon gives, for emails and the website (never the code). */
export function couponOffer(c: { type: 'percent' | 'fixed'; value: string; min_order: string; ends_at: Date | string | null; tiers?: unknown }) {
  return { type: c.type, value: fromFils(toFils(c.value)), min_order: fromFils(toFils(c.min_order)), tiers: couponTiers(c), ends_at: c.ends_at };
}

export async function checkCoupon(code: string, subtotal: number, trx: Trx | typeof db = db, customerId?: number | null) {
  const c = await trx('coupons').where({ code: code.trim().toUpperCase() }).first();
  const now = new Date();
  if (!c || !c.is_active) return { ok: false as const, reason: 'invalid' };
  if (c.starts_at && new Date(c.starts_at) > now) return { ok: false as const, reason: 'not_started' };
  if (c.ends_at && new Date(c.ends_at) < now) return { ok: false as const, reason: 'expired' };
  if (c.usage_limit && c.used_count >= c.usage_limit) return { ok: false as const, reason: 'used_up' };
  if (c.audience === 'new_customers') {
    if (!customerId) return { ok: false as const, reason: 'login_required' };
    if (await hasOrders(customerId, trx)) return { ok: false as const, reason: 'not_new_customer' };
  }
  if (c.audience === 'reviewers') {
    // Only the customer it was emailed to, and only once.
    if (!customerId) return { ok: false as const, reason: 'login_required' };
    if (!(await trx('coupon_grants').where({ coupon_id: c.id, customer_id: customerId }).first('id'))) return { ok: false as const, reason: 'reviewers_only' };
    const used = await trx('orders').where({ customer_id: customerId, coupon_code: c.code }).whereNotIn('status', ['cancelled', 'payment_failed']).first('id');
    if (used) return { ok: false as const, reason: 'already_used' };
  }
  const tiers = couponTiers(c);
  const minOrder = tiers ? toFils(tiers[0].min_order) : toFils(c.min_order);
  if (subtotal < minOrder) return { ok: false as const, reason: 'min_order', minOrder: fromFils(minOrder), coupon: c, tiers };
  // Tiered: the highest tier the subtotal reaches applies.
  const reached = tiers ? tiers.filter((t) => subtotal >= toFils(t.min_order)).pop()! : null;
  const next = tiers ? tiers.find((t) => subtotal < toFils(t.min_order)) ?? null : null;
  const value = toFils(reached ? reached.value : c.value);
  const discount = c.type === 'percent' ? percentOf(subtotal, value / 1000) : Math.min(value, subtotal);
  return { ok: true as const, coupon: c, discount, tiers, tier: reached, next };
}

/**
 * Prices a cart from the database (the browser's prices are never trusted).
 * Quantities are merged per book; books that are missing or short on stock are listed in `unavailable`.
 */
export async function quoteCart(items: CartInputItem[], couponCode?: string | null, trx: Trx | typeof db = db, address?: { governorate?: string | null; area?: string | null } | null, customerId?: number | null): Promise<Quote> {
  const merged = new Map<number, number>();
  for (const i of items) merged.set(i.book_id, (merged.get(i.book_id) ?? 0) + i.quantity);
  const ids = [...merged.keys()];
  const books = ids.length
    ? await trx('books as b').leftJoin('authors as a', 'a.id', 'b.author_id').whereIn('b.id', ids).where('b.status', 'published')
        .select('b.id', 'b.title_ar', 'b.slug', 'b.cover_url', 'b.price', 'b.sale_price', 'b.stock', 'a.name_ar as author_name')
    : [];
  const byId = new Map(books.map((b) => [b.id as number, b]));
  const lines: QuoteLine[] = [];
  const unavailable: Quote['unavailable'] = [];
  let subtotal = 0;
  for (const [bookId, qty] of merged) {
    const b = byId.get(bookId);
    if (!b) {
      unavailable.push({ book_id: bookId, reason: 'not_found', available: 0 });
      continue;
    }
    const unit = effectivePrice(b);
    const available = b.stock >= qty;
    if (!available) unavailable.push({ book_id: bookId, reason: b.stock <= 0 ? 'out_of_stock' : 'not_enough_stock', available: Math.max(0, b.stock) });
    const lineTotal = toFils(unit) * qty;
    subtotal += lineTotal;
    lines.push({
      book_id: bookId, title: b.title_ar, slug: b.slug, cover_url: b.cover_url, author_name: b.author_name,
      unit_price: unit, original_price: fromFils(toFils(b.price)), quantity: qty, line_total: fromFils(lineTotal), stock: b.stock, available,
    });
  }

  let discount = 0;
  let coupon: Quote['coupon'] = null;
  if (couponCode?.trim()) {
    const r = await checkCoupon(couponCode, subtotal, trx, customerId);
    if (r.ok) {
      coupon = { code: r.coupon.code, valid: true, type: r.coupon.type };
      if (r.tiers) {
        coupon.tiers = r.tiers;
        coupon.tier = r.tier;
        coupon.next_tier = r.next ? { ...r.next, remaining: fromFils(toFils(r.next.min_order) - subtotal) } : null;
      }
    } else {
      coupon = { code: couponCode.trim().toUpperCase(), valid: false, reason: r.reason };
      if (r.reason === 'min_order') {
        coupon.min_order = r.minOrder;
        coupon.type = r.coupon.type;
        if (r.tiers) coupon.tiers = r.tiers;
      }
    }
    if (r.ok) discount = r.discount;
  }

  const settings = await getSettings();
  const threshold = toFils(settings.free_shipping_threshold);
  const afterDiscount = subtotal - discount;
  const delivery = lines.length === 0 || (threshold > 0 && afterDiscount >= threshold) ? 0 : toFils(deliveryFeeFor(settings, address));
  return {
    lines, unavailable,
    subtotal: fromFils(subtotal), discount: fromFils(discount), delivery_fee: fromFils(delivery),
    free_shipping_threshold: fromFils(threshold), total: fromFils(afterDiscount + delivery), coupon,
  };
}

export function assertCartOk(q: Quote) {
  if (!q.lines.length) throw badRequest('empty_cart', 'Your cart is empty');
  if (q.unavailable.length) throw badRequest('cart_changed', 'Some books are no longer available in that quantity', q.unavailable);
  if (q.coupon && !q.coupon.valid) throw badRequest('invalid_coupon', 'This coupon cannot be used', q.coupon);
}
