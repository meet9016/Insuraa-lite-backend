/**
 * Builds the Express application (no network listening here; see server.ts).
 *
 * Order: security headers → CORS for the two frontends → rate limit → body/cookie parsers
 * → request log → /api routes (routes/index.ts) → 404 → central error handler.
 * Exported as createApp() so tests and the server can create the same app.
 */
import express, { Application, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { EMAIL_ASSET_DIR } from './modules/platform/email/email.config.js';
import cookieParser from 'cookie-parser';
import morgan from 'morgan';
import { env } from './config/env.js';
import { globalRateLimiter } from './core/middlewares/rateLimiter.js';
import { errorHandler } from './core/middlewares/error.middleware.js';
import { ApiError } from './core/http/apiError.js';
import apiRoutes from './routes/index.js';
import { allowedOrigins } from './core/http/origins.js';

export const createApp = (): Application => {
  const app = express();

  // Security Middlewares
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );
  // Real client IPs for rate limiting behind TRUST_PROXY_HOPS reverse proxies (0 = none).
  app.set('trust proxy', env.TRUST_PROXY_HOPS);

  app.use(
    cors({
      // Local dev ports are only allowed outside production (core/http/origins.ts).
      origin: allowedOrigins(),
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      // Idempotency-Key: policy PDF uploads (a retried upload returns the same job, no second charge).
      // If-None-Match / Range / If-Range: documents the app already holds are only revalidated (304),
      // or read in parts (platform/storage/documentDelivery.ts).
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Tenant-Id', 'X-CSRF-Protection', 'Idempotency-Key', 'If-None-Match', 'Range', 'If-Range'],
      // Exports: the file name, and whether the file holds only the first rows (core/http/csv.ts).
      // Documents: their validator, size and the part sent.
      exposedHeaders: ['Content-Disposition', 'X-Export-Truncated', 'ETag', 'Content-Length', 'Content-Range', 'Accept-Ranges'],
    })
  );

  // Rate Limiting
  app.use('/api', globalRateLimiter);

  // Parsers. Files never travel as JSON (they are multipart uploads with their own limits), and the
  // largest JSON body any schema accepts is far below 1 MB, so a bigger body is refused early.
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(cookieParser());

  // Request Logging
  if (env.NODE_ENV !== 'test') {
    // Google's OAuth redirect carries a one-time code and state in its query: never written to logs.
    morgan.token('url', (req: Request) => {
      const url = req.originalUrl || req.url;
      return url.startsWith('/api/v1/storage/google-drive/callback') ? '/api/v1/storage/google-drive/callback?[redacted]' : url;
    });
    app.use(morgan(env.NODE_ENV === 'development' ? 'dev' : 'combined'));
  }

  // Welcome route
  app.get('/', (_req: Request, res: Response) => {
    res.json({
      name: 'Insuraa Lite API',
      version: '1.0.0',
      status: 'active',
      docs: '/api/health',
    });
  });

  // Email images (logo, banners): public, cacheable, only the generated .png/.gif files.
  app.use('/email-assets', (req: Request, res: Response, next: NextFunction) => (/^\/[a-z0-9-]+\.(png|gif)$/.test(req.path) ? next() : res.status(404).end()), express.static(EMAIL_ASSET_DIR, { maxAge: '7d', index: false, dotfiles: 'deny', fallthrough: false }));

  // Mount API routes under /api
  app.use('/api', apiRoutes);

  // Silently handle socket.io pings from any background browser tabs or legacy clients
  app.use('/socket.io', (_req: Request, res: Response) => {
    res.status(200).end();
  });

  // 404 Not Found Handler
  app.use((req: Request, _res: Response, next: NextFunction) => {
    next(ApiError.notFound(`Cannot find ${req.method} ${req.originalUrl} on this server`));
  });

  // Global Error Handler
  app.use(errorHandler);

  return app;
};

