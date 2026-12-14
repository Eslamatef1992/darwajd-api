import { config } from '../config.js';
import { logger } from '../lib/logger.js';
import { db } from '../db/index.js';
import { renderEmail, type EmailKind, type EmailVars } from '../emails/render.js';
import { asLang, type Lang } from '../lib/lang.js';

export type { EmailKind, EmailVars };

export interface SendResult {
  sent: boolean;
  id?: string;
  error?: string;
}

/** Messages captured when Mailgun is not configured (dev and tests). */
export const outbox: { to: string; subject: string; template?: EmailKind; lang?: Lang; variables?: EmailVars; html?: string; text?: string; replyTo?: string }[] = [];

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

/**
 * Sends one bilingual email (Arabic and English in the same message, `lang` first).
 * Failures are logged, never thrown, so an email can never break an order or sign-up.
 */
export async function sendEmail(to: string, kind: EmailKind, variables: EmailVars, lang: Lang = 'ar'): Promise<SendResult> {
  let mail;
  try {
    mail = renderEmail(kind, variables, lang);
  } catch (err) {
    logger.error({ err, kind }, 'Email render failed');
    return { sent: false, error: 'render_failed' };
  }
  if (!mailgunConfigured()) {
    outbox.push({ to, subject: mail.subject, template: kind, lang, variables, html: mail.html, text: mail.text });
    logger.info({ to, kind }, 'Mailgun not configured; email logged only');
    return { sent: false, error: 'not_configured' };
  }
  const form = new FormData();
  form.append('from', config.mailgun.from);
  form.append('to', to);
  form.append('subject', mail.subject);
  form.append('html', mail.html);
  form.append('text', mail.text);
  form.append('o:tag', kind);
  const result = await post(form);
  if (!result.sent) logger.warn({ to, kind, error: result.error }, 'Email not sent');
  return result;
}

/** The language a customer chose on the website (Arabic when unknown). */
export async function customerLang(email: string | null | undefined): Promise<Lang> {
  if (!email) return 'ar';
  const c = await db('customers').where({ email }).orderBy('is_guest', 'asc').first('lang');
  return asLang(c?.lang);
}

export async function sendText(to: string, subject: string, text: string, replyTo?: string | null): Promise<SendResult> {
  if (!mailgunConfigured()) {
    outbox.push({ to, subject, text, replyTo: replyTo ?? undefined });
    return { sent: false, error: 'not_configured' };
  }
  const form = new FormData();
  form.append('from', config.mailgun.from);
  form.append('to', to);
  form.append('subject', subject);
  form.append('text', text);
  if (replyTo) form.append('h:Reply-To', replyTo);
  return post(form);
}
