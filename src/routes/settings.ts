import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { badRequest } from '../lib/errors.js';
import { fromFils, toFils } from '../lib/money.js';
import { parse } from '../lib/validate.js';
import { requireRole } from '../middleware/auth.js';
import { mailgunConfigured, sendText } from '../services/mailgun.js';
import { getSettings, isAreaName, saveSettings } from '../services/settings.js';
import { activeSecret, checkTapKey, getTapKeys, maskKey, saveTapKeys } from '../services/tap.js';

export const settingsRouter = Router();
const money = z.union([z.string(), z.number()]).transform((v) => fromFils(toFils(v)));

settingsRouter.get('/', requireRole('editor', 'sales'), async (_req, res) => {
  res.json(await getSettings());
});

settingsRouter.put('/', requireRole(), async (req, res) => {
  const body = parse(
    z.object({
      store_name: z.string().trim().min(1).max(120),
      delivery_fee: money,
      free_shipping_threshold: money,
      whatsapp_number: z.string().trim().max(20),
      instagram_url: z.string().trim().max(255),
      default_low_stock_threshold: z.coerce.number().int().min(0),
      pos_cash_difference_threshold: money,
      pos_return_days: z.coerce.number().int().min(0).max(365),
      governorates: z.array(z.object({ name: z.string().trim().min(1), areas: z.array(z.string().trim().min(1)).transform((a) => a.filter(isAreaName)) })),
      governorate_fees: z.record(z.string().trim().min(1).max(80), money),
      contact_email: z.string().trim().max(500).refine((v) => v === '' || v.split(',').every((e) => z.email().safeParse(e.trim()).success), 'Enter valid email addresses separated by commas'),
      area_fees: z.record(z.string().trim().min(1).max(80), money),
      currency_rates: z.partialRecord(z.enum(['SAR', 'AED', 'QAR', 'BHD', 'OMR']), z.coerce.number().positive()),
    }).partial(),
    req.body,
  );
  res.json(await saveSettings(body));
});

/**
 * Integration status for the admin panel. Secret keys are never sent back, only a masked hint.
 * Tap keys are entered here by an admin and stored encrypted; Mailgun stays in the server .env.
 */
settingsRouter.get('/integrations', requireRole(), async (_req, res) => {
  const tap = await getTapKeys();
  res.json({
    tap: {
      configured: Boolean(activeSecret(tap)),
      mode: tap.mode,
      test_key: maskKey(tap.test_secret),
      live_key: maskKey(tap.live_secret),
      webhook_url: `${config.apiPublicUrl}/api/payments/tap/webhook`,
    },
    mailgun: { configured: mailgunConfigured(), domain: config.mailgun.domain, from: config.mailgun.from, region: config.mailgun.baseUrl.includes('.eu.') ? 'EU' : 'US' },
  });
});

/** Save Tap keys (admin only). Empty fields keep the saved key. Each new key is checked with Tap first. */
settingsRouter.put('/integrations/tap', requireRole(), async (req, res) => {
  const body = parse(
    z.object({
      mode: z.enum(['test', 'live']).optional(),
      test_secret_key: z.string().trim().regex(/^sk_test_[A-Za-z0-9]+$/, 'Test secret key starts with sk_test_').optional().or(z.literal('')),
      live_secret_key: z.string().trim().regex(/^sk_live_[A-Za-z0-9]+$/, 'Live secret key starts with sk_live_').optional().or(z.literal('')),
    }),
    req.body,
  );
  for (const k of [body.test_secret_key, body.live_secret_key]) {
    if (!k) continue;
    const check = await checkTapKey(k);
    if (!check.ok) throw badRequest('invalid_key', check.message ?? 'Tap refused this key');
  }
  const current = await getTapKeys();
  const next = { mode: body.mode, test_secret: body.test_secret_key || undefined, live_secret: body.live_secret_key || undefined };
  const mode = next.mode ?? current.mode;
  if (!(mode === 'live' ? next.live_secret ?? current.live_secret : next.test_secret ?? current.test_secret)) {
    throw badRequest('missing_key', `Add the ${mode} secret key before switching to ${mode} mode`);
  }
  const saved = await saveTapKeys(next);
  res.json({ configured: Boolean(activeSecret(saved)), mode: saved.mode, test_key: maskKey(saved.test_secret), live_key: maskKey(saved.live_secret) });
});

/** Check the key in use right now. */
settingsRouter.post('/integrations/tap/test', requireRole(), async (_req, res) => {
  const secret = activeSecret(await getTapKeys());
  if (!secret) return res.status(400).json({ ok: false, message: 'No key saved for this mode' });
  const r = await checkTapKey(secret);
  res.status(r.ok ? 200 : 502).json(r);
});

settingsRouter.post('/integrations/mailgun/test', requireRole(), async (req, res) => {
  const { to } = parse(z.object({ to: z.string().email() }), req.body);
  const r = await sendText(to, 'Dar Wajd test email', 'This is a test email from the Dar Wajd admin panel. Mailgun is working.');
  res.status(r.sent ? 200 : 502).json(r);
});
