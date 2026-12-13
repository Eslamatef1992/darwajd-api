/**
 * Checks the UPayments key and base URL in .env by creating a 0.100 KWD test payment link.
 *   npm run upayments:test
 * Nothing is charged unless someone opens the link and pays.
 */
import { config } from '../src/config.js';
import { createCharge, upaymentsConfigured } from '../src/services/upayments.js';

async function main() {
  if (!upaymentsConfigured()) throw new Error('UPAYMENTS_API_KEY is missing in .env');
  const mode = config.upayments.baseUrl.includes('sandbox') ? 'SANDBOX (test)' : 'LIVE';
  console.log(`UPayments ${mode}: ${config.upayments.baseUrl}`);
  const id = `TEST-${Date.now()}`;
  const { link } = await createCharge({
    orderId: id,
    description: 'Dar Wajd connection test',
    amount: '0.100',
    language: 'en',
    customer: { name: 'Test', email: 'test@example.com', mobile: '+96599999999' },
    products: [{ name: 'Connection test', price: 0.1, quantity: 1 }],
    returnUrl: `${config.webUrl}/checkout/result?order=${id}`,
    cancelUrl: `${config.webUrl}/checkout/result?order=${id}&cancelled=1`,
    notificationUrl: `${config.apiPublicUrl}/api/payments/upayments/webhook`,
  });
  console.log('OK, payment link created:');
  console.log(link);
}

main().catch((err) => {
  console.error('FAILED:', err.message ?? err);
  process.exitCode = 1;
});
