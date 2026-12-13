import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { fromFils, toFils } from '../lib/money.js';
import { parse } from '../lib/validate.js';
import { requireRole } from '../middleware/auth.js';
import { mailgunConfigured, sendText } from '../services/mailgun.js';
import { getSettings, saveSettings } from '../services/settings.js';
import { upaymentsConfigured } from '../services/upayments.js';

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
      governorates: z.array(z.object({ name: z.string().trim().min(1), areas: z.array(z.string().trim().min(1)) })),
      currency_rates: z.partialRecord(z.enum(['SAR', 'AED', 'QAR', 'BHD', 'OMR']), z.coerce.number().positive()),
    }).partial(),
    req.body,
  );
  res.json(await saveSettings(body));
});

/** Integration keys live in the server .env, never in the database; this shows their status only. */
settingsRouter.get('/integrations', requireRole(), (_req, res) => {
  res.json({
    upayments: {
      configured: upaymentsConfigured(),
      mode: config.upayments.baseUrl.includes('sandbox') ? 'test' : 'live',
      webhook_url: `${config.apiPublicUrl}/api/payments/upayments/webhook`,
    },
    mailgun: { configured: mailgunConfigured(), domain: config.mailgun.domain, from: config.mailgun.from, region: config.mailgun.baseUrl.includes('.eu.') ? 'EU' : 'US' },
  });
});

settingsRouter.post('/integrations/mailgun/test', requireRole(), async (req, res) => {
  const { to } = parse(z.object({ to: z.string().email() }), req.body);
  const r = await sendText(to, 'Dar Wajd test email', 'This is a test email from the Dar Wajd admin panel. Mailgun is working.');
  res.status(r.sent ? 200 : 502).json(r);
});
