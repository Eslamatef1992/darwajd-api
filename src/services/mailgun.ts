import { config } from '../config.js';
import { logger } from '../lib/logger.js';

/** Template names match the files in src/emails/templates (uploaded with npm run mailgun:templates). */
export type TemplateName = 'password-reset' | 'order-shipped' | 'payment-failed' | 'back-in-stock';

export interface SendResult {
  sent: boolean;
  id?: string;
  error?: string;
}

/** Messages captured when Mailgun is not configured (dev and tests). */
export const outbox: { to: string; subject: string; template?: string; variables?: Record<string, unknown>; text?: string }[] = [];

export function mailgunConfigured(): boolean {
  return Boolean(config.mailgun.apiKey && config.mailgun.domain);
}

async function post(form: FormData): Promise<SendResult> {
  const url = `${config.mailgun.baseUrl.replace(/\/$/, '')}/v3/${config.mailgun.domain}/messages`;
  const auth = Buffer.from(`api:${config.mailgun.apiKey}`).toString('base64');
  try {
    const res = await fetch(url, { method: 'POST', headers: { Authorization: `Basic ${auth}` }, body: form });
    const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!res.ok) {
      logger.warn({ status: res.status, body }, 'Mailgun send failed');
      return { sent: false, error: body.message ?? `HTTP ${res.status}` };
    }
    return { sent: true, id: body.id };
  } catch (err) {
    logger.warn({ err }, 'Mailgun request error');
    return { sent: false, error: (err as Error).message };
  }
}

/** Sends a stored Mailgun template. Email failures are logged, never thrown, so they cannot break an order flow. */
export async function sendTemplate(
  to: string,
  subject: string,
  template: TemplateName,
  variables: Record<string, unknown>,
): Promise<SendResult> {
  const vars = { logo_url: config.mailgun.logoUrl, support_whatsapp: config.mailgun.supportWhatsapp, ...variables };
  if (!mailgunConfigured()) {
    outbox.push({ to, subject, template, variables: vars });
    logger.info({ to, template }, 'Mailgun not configured; email logged only');
    return { sent: false, error: 'not_configured' };
  }
  const form = new FormData();
  form.append('from', config.mailgun.from);
  form.append('to', to);
  form.append('subject', subject);
  form.append('template', template);
  form.append('t:variables', JSON.stringify(vars));
  return post(form);
}

export async function sendText(to: string, subject: string, text: string): Promise<SendResult> {
  if (!mailgunConfigured()) {
    outbox.push({ to, subject, text });
    return { sent: false, error: 'not_configured' };
  }
  const form = new FormData();
  form.append('from', config.mailgun.from);
  form.append('to', to);
  form.append('subject', subject);
  form.append('text', text);
  return post(form);
}
