import { createApp } from './app.js';
import { config } from './config.js';
import { db } from './db/index.js';
import { logger } from './lib/logger.js';

const server = createApp().listen(config.port, () => logger.info(`Dar Wajd API listening on :${config.port}`));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.close(() => void db.destroy().then(() => process.exit(0)));
  });
}
