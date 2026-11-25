import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { logger } from './lib/logger.js';
import { authenticate, optionalAuth } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestContext } from './middleware/request-context.js';
import { adminRoutes } from './modules/admin/routes.js';
import { authRoutes } from './modules/auth/routes.js';
import { catalogRoutes, mediaRoutes } from './modules/catalog/routes.js';
import { customerRoutes } from './modules/customer/routes.js';
import { docsRoutes } from './modules/health/docs.js';
import { healthRoutes } from './modules/health/routes.js';
import { meRoutes } from './modules/me/routes.js';
import { cartRoutes } from './modules/orders/cart.js';
import { orderRoutes } from './modules/orders/routes.js';
import { sellerRoutes } from './modules/seller/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { warehouseRoutes } from './modules/warehouse/routes.js';
import { webhookRoutes } from './modules/webhooks/routes.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // one reverse proxy (nginx / the host's load balancer) in front
  app.use(requestContext);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).requestId,
      autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/metrics' },
      // Never log query strings (they can carry search terms such as names) or request bodies.
      serializers: { req: (req) => ({ id: req.id, method: req.method, url: String(req.url).split('?')[0] }) },
    }),
  );
  app.use(helmet());
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store'); // personal data and live stock/prices must not sit in shared caches
    next();
  });
  app.use(healthRoutes);
  app.use(docsRoutes);

  // Webhooks need the raw bytes to verify signatures, so they are mounted before the JSON parser.
  app.use('/api/v1/webhooks', express.raw({ type: 'application/json', limit: '64kb' }), webhookRoutes);
  app.use('/api/v1', mediaRoutes);

  const v1 = express.Router();
  v1.use(express.json({ limit: '100kb' }));
  v1.use('/auth', authRoutes);
  v1.use('/catalog', optionalAuth, catalogRoutes);
  v1.use('/me', authenticate, meRoutes);
  v1.use('/cart', authenticate, cartRoutes);
  v1.use('/seller', authenticate, sellerRoutes);
  v1.use('/warehouse', authenticate, warehouseRoutes);
  v1.use('/support', authenticate, supportRoutes);
  v1.use('/admin', authenticate, adminRoutes);
  v1.use(authenticate, orderRoutes);
  v1.use('/account', authenticate, customerRoutes);

  app.use('/api/v1', v1);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
