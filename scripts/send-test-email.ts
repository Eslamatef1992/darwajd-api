/**
 * Sends sample emails through Mailgun so you can see them in a real inbox.
 *   npm run mail:test -- you@example.com            every email, Arabic first
 *   npm run mail:test -- you@example.com en         every email, English first
 *   npm run mail:test -- you@example.com ar welcome one email
 */
import { config } from '../src/config.js';
import type { EmailKind } from '../src/emails/render.js';
import { mailgunConfigured, sendEmail } from '../src/services/mailgun.js';
import { db } from '../src/db/index.js';

const kinds: EmailKind[] = [
  'welcome', 'password-reset', 'order-paid', 'payment-failed', 'order-processing',
  'order-shipped', 'order-delivered', 'order-cancelled', 'order-refunded', 'back-in-stock', 'review-reward',
];

async function main() {
  const [to, langArg, only] = process.argv.slice(2);
  if (!to || !to.includes('@')) throw new Error('Usage: npm run mail:test -- you@example.com [ar|en] [email-kind]');
  if (!mailgunConfigured()) throw new Error('MAILGUN_API_KEY or MAILGUN_DOMAIN is missing in .env');
  const lang = langArg === 'en' ? 'en' : 'ar';
  const web = config.webUrl.replace(/\/$/, '');
  const sample = {
    name: lang === 'ar' ? 'أحمد' : 'Ahmad',
    order_number: 'W-10001',
    amount: '7.900',
    payment_method: 'knet',
    address: { governorate: 'حولي', area: 'السالمية', block: '5', street: '12', house: '7' },
    items: [
      { title: 'ليل الكويت الطويل', title_en: 'The Long Kuwaiti Night', quantity: 1, line_total: '2.900' },
      { title: 'ساق البامبو', title_en: 'The Bamboo Stalk', quantity: 1, line_total: '5.500' },
    ],
    subtotal: '8.400', discount: '1.500', delivery_fee: '1.000', total: '7.900',
    order_url: `${web}/account/orders/W-10001`,
    retry_url: `${web}/checkout`,
    reset_url: `${web}/reset-password?token=sample`,
    book_title: 'ساق البامبو', book_title_en: 'The Bamboo Stalk', author_name: 'سعود السنعوسي', author_name_en: 'Saud Alsanousi',
    book_url: `${web}/books`,
    coupon: { code: 'SAMPLE10', type: 'percent' as const, value: '10.000', min_order: '0.000', tiers: null, ends_at: null },
  };
  for (const kind of only ? [only as EmailKind] : kinds) {
    const r = await sendEmail(to, kind, sample, lang);
    console.log(`${kind}: ${r.sent ? `sent (${r.id})` : `FAILED - ${r.error}`}`);
  }
}

main()
  .catch((err) => {
    console.error(err.message ?? err);
    process.exitCode = 1;
  })
  .finally(() => db.destroy());
