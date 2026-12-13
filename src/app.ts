import cors from 'cors';
import express, { Router } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { config } from './config.js';
import { db } from './db/index.js';
import { logger } from './lib/logger.js';
import { requireAuth } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import { authRouter } from './routes/auth.js';
import { catalogueRouter } from './routes/catalogue.js';
import { couponsRouter } from './routes/coupons.js';
import { customersRouter } from './routes/customers.js';
import { dashboardRouter } from './routes/dashboard.js';
import { ordersRouter } from './routes/orders.js';
import { paymentsRouter } from './routes/payments.js';
import { posRouter } from './routes/pos.js';
import { settingsRouter } from './routes/settings.js';
import { uploadsRouter } from './routes/uploads.js';
import { usersRouter } from './routes/users.js';
import { inboxRouter } from './routes/inbox.js';
import { bannersRouter } from './routes/banners.js';
import { accountRouter } from './routes/store/account.js';
import { storeAuthRouter } from './routes/store/auth.js';
import { storeCatalogueRouter } from './routes/store/catalogue.js';
import { checkoutRouter } from './routes/store/checkout.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cors({ origin: config.corsOrigins, credentials: false }));
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false }));
  if (!config.isTest) app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/api/health' } }));

  app.use('/uploads', express.static(config.uploadDir, { maxAge: '30d', immutable: true }));

  app.get('/api/health', async (_req, res) => {
    await db.raw('select 1');
    res.json({ ok: true });
  });

  app.use('/api/auth', authRouter);
  // UPayments webhook is public; everything else under /api/payments requires login (checked in the router).
  app.use('/api/payments', paymentsRouter);

  // Customer website (public, plus customer accounts with their own tokens).
  const store = Router();
  store.use('/auth', storeAuthRouter);
  store.use('/account', accountRouter);
  store.use('/', storeCatalogueRouter);
  store.use('/', checkoutRouter);
  app.use('/api/store', store);

  const admin = Router();
  admin.use(requireAuth);
  admin.use('/dashboard', dashboardRouter);
  admin.use('/orders', ordersRouter);
  admin.use('/customers', customersRouter);
  admin.use('/coupons', couponsRouter);
  admin.use('/settings', settingsRouter);
  admin.use('/users', usersRouter);
  admin.use('/uploads', uploadsRouter);
  admin.use('/pos', posRouter);
  admin.use('/banners', bannersRouter);
  admin.use('/', inboxRouter);
  admin.use('/', catalogueRouter);
  app.use('/api/admin', admin);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
