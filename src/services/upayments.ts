import { config } from '../config.js';
import { HttpError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/**
 * UPayments API v1 (https://developers.upayments.com/reference).
 * Base URL: sandbox https://sandboxapi.upayments.com, live https://uapi.upayments.com ("/api/v1" is added here).
 *  - POST /api/v1/charge                    create a payment link
 *  - GET  /api/v1/get-payment-status/{id}   status by track_id
 *  - POST /api/v1/create-refund             refund a captured payment
 * The webhook carries no signature, so every webhook is re-checked with get-payment-status.
 */

export type UPaymentsSource = 'knet' | 'cc' | 'apple-pay' | 'google-pay' | 'samsung-pay';

export interface ChargeInput {
  orderId: string;
  description: string;
  amount: string; // KWD, 3 decimals
  language?: 'ar' | 'en';
  source?: UPaymentsSource;
  customer?: { uniqueId?: string; name?: string; email?: string; mobile?: string };
  returnUrl: string;
  cancelUrl: string;
  notificationUrl: string;
  products?: { name: string; price: number; quantity: number }[];
}

export interface PaymentStatus {
  result: string; // e.g. CAPTURED, NOT CAPTURED, CANCELED
  track_id?: string;
  payment_id?: string;
  order_id?: string;
  refund_order_id?: string;
  payment_method?: string;
  total_price?: string | number;
  isTerminalStatus?: boolean;
  [key: string]: unknown;
}

export function upaymentsConfigured(): boolean {
  return Boolean(config.upayments.apiKey);
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  if (!upaymentsConfigured()) throw new HttpError(503, 'upayments_not_configured', 'UPayments API key is not set');
  const url = `${config.upayments.baseUrl.replace(/\/$/, '')}/api/v1/${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${config.upayments.apiKey}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as { status?: boolean; message?: string; data?: T };
  if (!res.ok || json.status === false) {
    logger.warn({ path, status: res.status, message: json.message }, 'UPayments call failed');
    throw new HttpError(502, 'upayments_error', json.message ?? `UPayments returned HTTP ${res.status}`);
  }
  return json.data as T;
}

/** Map UPayments result strings to our payment status. */
export function mapResult(result: string | undefined): 'captured' | 'failed' | 'pending' {
  const r = (result ?? '').toUpperCase();
  if (r === 'CAPTURED' || r === 'SUCCESS') return 'captured';
  if (r === '' || r === 'PENDING' || r === 'INITIATED') return 'pending';
  return 'failed';
}

export async function createCharge(input: ChargeInput): Promise<{ link: string }> {
  return call<{ link: string }>('POST', 'charge', {
    products: input.products,
    order: {
      id: input.orderId,
      reference: input.orderId,
      description: input.description,
      currency: 'KWD',
      amount: Number(input.amount),
    },
    ...(input.source ? { paymentGateway: { src: input.source } } : {}),
    language: input.language ?? 'ar',
    reference: { id: input.orderId },
    customer: input.customer,
    returnUrl: input.returnUrl,
    cancelUrl: input.cancelUrl,
    notificationUrl: input.notificationUrl,
  });
}

export async function getPaymentStatus(trackId: string): Promise<PaymentStatus> {
  const data = await call<{ transaction?: PaymentStatus } & PaymentStatus>('GET', `get-payment-status/${encodeURIComponent(trackId)}`);
  const t = data?.transaction ?? data;
  // isTerminalStatus can arrive as a string.
  return { ...t, isTerminalStatus: t?.isTerminalStatus === undefined ? undefined : String(t.isTerminalStatus) !== 'false' };
}

export async function createRefund(input: {
  refundOrderId: string;
  amount: string;
  reference: string;
  customerName?: string;
  customerEmail?: string;
  customerMobile?: string;
}): Promise<{ orderId?: string; refundOrderId?: string; refundArn?: string }> {
  return call('POST', 'create-refund', {
    orderId: input.refundOrderId,
    totalPrice: Number(input.amount),
    reference: input.reference,
    customerFirstName: input.customerName,
    customerEmail: input.customerEmail,
    // Refund API takes at most 10 characters: send the local Kuwait number without +965.
    customerMobileNumber: input.customerMobile?.replace(/^\+?965/, '').slice(-10),
    notifyUrl: `${config.apiPublicUrl}/api/payments/upayments/webhook`,
  });
}
