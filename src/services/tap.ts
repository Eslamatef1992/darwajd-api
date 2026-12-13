import { config } from '../config.js';
import { db } from '../db/index.js';
import { HttpError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { open, seal } from '../lib/secretBox.js';

/**
 * Tap Payments API v2 (https://developers.tap.company).
 *  - POST /v2/charges           create a charge; the customer pays on Tap's page (transaction.url)
 *  - GET  /v2/charges/{id}      charge status (CAPTURED, DECLINED, ...)
 *  - POST /v2/refunds           full or partial refund
 * Tap sends the customer back to redirect.url with ?tap_id=chg_..., and POSTs the charge to post.url.
 * Neither is trusted as is: every result is fetched again from Tap with our secret key.
 */

export type PaymentChoice = 'knet' | 'cc' | 'apple-pay' | 'google-pay';
export type TapMode = 'test' | 'live';

/** KNET and cards open their own Tap page; Apple Pay and Google Pay are offered on Tap's all-methods page. */
const sources: Record<PaymentChoice, string> = { knet: 'src_kw.knet', cc: 'src_card', 'apple-pay': 'src_all', 'google-pay': 'src_all' };

export interface TapKeys {
  mode: TapMode;
  test_secret: string | null;
  live_secret: string | null;
}

const SECRET_NAME = 'tap';

/** Keys entered in Admin > Settings win; TAP_SECRET_KEY in .env is a fallback (and what tests use). */
export async function getTapKeys(): Promise<TapKeys> {
  const row = await db('integration_secrets').where({ name: SECRET_NAME }).first().catch(() => undefined);
  const saved = row ? (JSON.parse(open(row.value) ?? '{}') as Partial<TapKeys>) : {};
  const envKey = config.tap.secretKey || null;
  const envMode: TapMode = envKey?.startsWith('sk_live_') ? 'live' : 'test';
  return {
    mode: saved.mode ?? envMode,
    test_secret: saved.test_secret ?? (envMode === 'test' ? envKey : null),
    live_secret: saved.live_secret ?? (envMode === 'live' ? envKey : null),
  };
}

export async function saveTapKeys(patch: Partial<TapKeys>): Promise<TapKeys> {
  const current = await getTapKeys();
  const next: TapKeys = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  const value = seal(JSON.stringify(next));
  await db('integration_secrets').insert({ name: SECRET_NAME, value, updated_at: db.fn.now() }).onConflict('name').merge();
  return next;
}

export const activeSecret = (k: TapKeys) => (k.mode === 'live' ? k.live_secret : k.test_secret);
export const maskKey = (k: string | null) => (k ? `${k.slice(0, 8)}…${k.slice(-4)}` : null);

export async function tapConfigured(): Promise<boolean> {
  return Boolean(activeSecret(await getTapKeys()));
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown, opts: { secret?: string; lang?: string } = {}): Promise<T> {
  const secret = opts.secret ?? activeSecret(await getTapKeys());
  if (!secret) throw new HttpError(503, 'payments_not_configured', 'Online payment is not set up yet');
  const res = await fetch(`${config.tap.baseUrl.replace(/\/$/, '')}/v2/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secret}`,
      Accept: 'application/json',
      ...(opts.lang ? { lang_code: opts.lang } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as T & { errors?: { code?: string; description?: string }[] };
  if (!res.ok || json.errors?.length) {
    const msg = json.errors?.[0]?.description ?? `Tap returned HTTP ${res.status}`;
    logger.warn({ path, status: res.status, msg }, 'Tap call failed');
    throw new HttpError(502, 'payment_gateway_error', msg);
  }
  return json;
}

export interface TapCharge {
  id: string;
  status: string; // INITIATED, IN_PROGRESS, CAPTURED, ABANDONED, CANCELLED, FAILED, DECLINED, RESTRICTED, VOID, TIMEDOUT, UNKNOWN
  amount?: number;
  currency?: string;
  reference?: { order?: string; transaction?: string; payment?: string; gateway?: string };
  metadata?: Record<string, string>;
  source?: { id?: string; payment_method?: string; payment_type?: string };
  transaction?: { url?: string };
  response?: { code?: string; message?: string };
  [key: string]: unknown;
}

export function mapTapStatus(status: string | undefined): 'captured' | 'failed' | 'pending' {
  const s = (status ?? '').toUpperCase();
  if (s === 'CAPTURED') return 'captured';
  if (s === '' || s === 'INITIATED' || s === 'IN_PROGRESS' || s === 'AUTHORIZED') return 'pending';
  return 'failed';
}

/** Our method name for the way the customer actually paid. */
export function tapMethod(c: TapCharge): string | null {
  const pm = (c.source?.payment_method ?? '').toUpperCase();
  if (pm.includes('KNET')) return 'knet';
  if (pm.includes('APPLE')) return 'apple-pay';
  if (pm.includes('GOOGLE')) return 'google-pay';
  if (pm) return 'cc';
  return null;
}

export async function createTapCharge(input: {
  orderNumber: string;
  amount: string;
  description: string;
  choice?: PaymentChoice;
  lang: 'ar' | 'en';
  customer: { name?: string | null; email?: string | null; phone?: string | null };
  redirectUrl: string;
  postUrl: string;
}): Promise<{ id: string; url: string }> {
  const [first, ...rest] = (input.customer.name ?? '').trim().split(/\s+/);
  const local = (input.customer.phone ?? '').replace(/^\+?965/, '');
  const charge = await call<TapCharge>(
    'POST',
    'charges',
    {
      amount: Number(input.amount),
      currency: 'KWD',
      customer_initiated: true,
      threeDSecure: true,
      save_card: false,
      description: input.description,
      metadata: { order_number: input.orderNumber },
      reference: { transaction: `${input.orderNumber}-${Date.now()}`, order: input.orderNumber },
      receipt: { email: false, sms: false },
      customer: {
        first_name: first || 'Customer',
        last_name: rest.join(' ') || undefined,
        email: input.customer.email ?? undefined,
        phone: local ? { country_code: '965', number: local } : undefined,
      },
      source: { id: sources[input.choice ?? 'knet'] ?? 'src_all' },
      post: { url: input.postUrl },
      redirect: { url: input.redirectUrl },
    },
    { lang: input.lang },
  );
  if (!charge.transaction?.url) throw new HttpError(502, 'payment_gateway_error', 'Tap did not return a payment page');
  return { id: charge.id, url: charge.transaction.url };
}

export function getTapCharge(id: string, secret?: string): Promise<TapCharge> {
  return call<TapCharge>('GET', `charges/${encodeURIComponent(id)}`, undefined, { secret });
}

export async function createTapRefund(input: { chargeId: string; amount: string; reason: string; reference: string }) {
  return call<{ id: string; status: string }>('POST', 'refunds', {
    charge_id: input.chargeId,
    amount: Number(input.amount),
    currency: 'KWD',
    reason: input.reason,
    reference: { merchant: input.reference },
    post: { url: `${config.apiPublicUrl}/api/payments/tap/webhook` },
  });
}

/** Checks a secret key without charging anything: a made-up charge id gives 404 for a good key, 401 for a bad one. */
export async function checkTapKey(secret: string): Promise<{ ok: boolean; message?: string }> {
  try {
    const res = await fetch(`${config.tap.baseUrl.replace(/\/$/, '')}/v2/charges/chg_connection_check`, {
      headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json' },
    });
    if (res.status === 401 || res.status === 403) return { ok: false, message: 'Tap refused this key' };
    return { ok: true };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}
