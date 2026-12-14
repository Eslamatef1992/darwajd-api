import { createApp } from './app.js';
import { config } from './config.js';
import { db } from './db/index.js';
import { logger } from './lib/logger.js';
import { expireUnpaidOrders } from './services/payments.js';

const server = createApp().listen(config.port, () => logger.info(`Dar Wajd API listening on :${config.port}`));

// Release stock held by website orders that were never paid (checked every 10 minutes).
const expiry = setInterval(() => {
  expireUnpaidOrders(60)
    .then((n) => n && logger.info({ n }, 'Expired unpaid web orders'))
    .catch((err) => logger.error({ err }, 'Expiring unpaid orders failed'));
}, 10 * 60 * 1000);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    clearInterval(expiry);
    server.close(() => void db.destroy().then(() => process.exit(0)));
  });
}
