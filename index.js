// Must be first: makes every async route's errors reach the error handler.
import { requestDeadline, scrubServerErrors } from './middlewares/safety.middleware.js';
import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import path from 'path';
import { fileURLToPath } from 'url';
import { sequelize } from './config/database.js';
import router from './api/router.js';
import './api/users/cleanUnconfirmedUsers.js'; 
import User from './api/users/users.model.js';
import Survey from './api/surveys/surveys.model.js';
import Client from './api/client/client.model.js';
import Result from './api/results/results.model.js';
import { printCerebroBootReport } from './api/results/results.cerebro.util.js';
import { handleStripeWebhook } from './api/payments/stripe.controller.js';
import { emailProviderName, isEmailConfigured } from './config/mailer.js';
import { ensureOutboxTable, startOutboxWorker, stopOutboxWorker, outboxStats } from './config/emailOutbox.js';
import { isEmailConfirmationRequired } from './api/auth/auth.policy.js';

// ─── Process-level safety nets ───────────────────────────────────────────────
// An unhandled promise rejection would otherwise crash the whole API (Node
// 15+ default) because of one bad request. Log loudly and keep serving.
process.on('unhandledRejection', (reason) => {
  console.error('🔥 Unhandled promise rejection:', reason?.stack || reason);
});
// A synchronous uncaught exception leaves the process in an unknown state:
// log and exit so Render restarts a clean instance.
process.on('uncaughtException', (error) => {
  console.error('💥 Uncaught exception, exiting so the platform restarts us:', error?.stack || error);
  process.exit(1);
});

// Fail at boot, not at the first login, if the JWT secret is missing.
if (!process.env.JWT_SECRET) {
  console.error('❌ JWT_SECRET is not set — refusing to start.');
  process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 3000;

// Render terminates TLS at a proxy; without this req.ip is the proxy's IP
// (breaking per-IP rate limiting) and req.secure is always false.
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Every request gets an answer within a bounded time (see safety.middleware).
app.use(requestDeadline());
app.use(scrubServerErrors);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Define which domains are allowed to make requests
const allowedOrigins = [
  'https://www.opinacash.com',
  'https://opinacash.com',
  'http://localhost:5174',
  'http://localhost:5175',
  'http://localhost:5173',
  'http://localhost:5180', // Enova Price dev server
  'https://enova-pulse-rwpd.vercel.app',
  'https://enova-pulse-rne2.vercel.app',
  'https://enova-pulse.vercel.app'
];

const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (like Postman, mobile apps, etc.)
    if (!origin) return callback(null, true);
    
    // Check if origin is in allowed list
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    
    // Vercel preview deployments — but only OUR projects. Allowing every
    // *.vercel.app with credentials:true meant any site anyone deploys on
    // Vercel could read a logged-in user's /users/me with their cookies.
    if (/^https:\/\/(enova-pulse|opina-cash|opinacash|enova)[a-z0-9-]*\.vercel\.app$/i.test(origin)) {
      return callback(null, true);
    }

    // Render deployments — exact host match (the old `includes('onrender.com')`
    // also matched e.g. https://onrender.com.attacker.example).
    if (/^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(origin)) {
      return callback(null, true);
    }

    // Extra origins without a code change: CORS_EXTRA_ORIGINS=https://a.com,https://b.com
    const extra = (process.env.CORS_EXTRA_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
    if (extra.includes(origin)) {
      return callback(null, true);
    }
    
    // Block unauthorized origins
    console.warn(`🌐 CORS blocked for origin: ${origin}`);
    callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-CSRF-Token']
};

// Stripe webhook — MUST be registered before express.json(): Stripe signs
// the exact raw bytes, and a body that's been parsed to JSON can never be
// verified. express.raw() leaves req.body as a Buffer for this route only.
app.post('/api/payments/stripe/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);

// Apply middlewares
app.use(express.json({ limit: '2mb' })); // Parse incoming JSON data (bounded)
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(cookieParser()); // Parse cookies (httpOnly access/refresh/csrf tokens)
app.use(cors(corsOptions)); // Apply CORS with our configuration
app.use(helmet()); // Add security headers

// Handle pre-flight requests for all routes
app.options('*', cors(corsOptions));

// Serve uploaded question media (converted images + videos). Marked
// cross-origin explicitly, since helmet's default Cross-Origin-Resource-Policy
// (same-origin) would otherwise block <img>/<video> tags loading these
// files from the Pulse/opina-cash frontends' different origins.
app.use(
  '/uploads',
  (req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
  },
  express.static(path.join(__dirname, 'uploads'))
);

// Mount API routes under /api prefix
app.use('/api', router);

// Unknown /api route → JSON 404 instead of Express's HTML page.
app.use('/api', (req, res) => {
  res.status(404).json({ code: 'NOT_FOUND', message: `Route not found: ${req.method} ${req.originalUrl}` });
});

// Health check endpoint — also pings the DB, so Render's health check (and
// you) can tell "process up" apart from "process up but DB unreachable".
app.get('/health', async (req, res) => {
  let db = 'ok';
  try {
    await sequelize.query('SELECT 1');
  } catch {
    db = 'unreachable';
  }
  res.status(db === 'ok' ? 200 : 503).json({
    status: db === 'ok' ? 'OK' : 'DEGRADED',
    db,
    email: {
      provider: emailProviderName(),
      configured: isEmailConfigured(),
      confirmationRequired: isEmailConfirmationRequired(),
      outbox: db === 'ok' ? await outboxStats() : undefined,
    },
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// Global error handler (must be registered after all routes).
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  if (err.message === 'Not allowed by CORS') {
    return res.status(403).json({ code: 'CORS_FORBIDDEN', message: 'Origin not allowed by CORS policy' });
  }
  // Malformed JSON body → client error, not a 500.
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ code: 'INVALID_JSON', message: 'Request body is not valid JSON.' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.' });
  }
  // Upload errors (multer): too big / wrong field → client error, not 500.
  if (err.name === 'MulterError') {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ code: err.code || 'UPLOAD_ERROR', message: err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (max 25 MB).' : 'Invalid upload.' });
  }
  // Bad ids / malformed values that reach the DB → 400 instead of 500.
  if (err.name === 'SequelizeDatabaseError' && /invalid input syntax|out of range/i.test(err.message)) {
    return res.status(400).json({ code: 'INVALID_INPUT', message: 'Invalid parameter.' });
  }
  if (err.name === 'SequelizeConnectionError' || err.name === 'SequelizeConnectionAcquireTimeoutError' || err.name === 'SequelizeConnectionRefusedError') {
    console.error(`🔌 Database unavailable on ${req.method} ${req.originalUrl}:`, err.message);
    return res.status(503).json({ code: 'DB_UNAVAILABLE', message: 'Service temporarily unavailable. Please try again in a moment.' });
  }

  console.error(`🔥 Internal server error on ${req.method} ${req.originalUrl}:`, err.stack || err);
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  res.status(status).json({ code: 'INTERNAL_ERROR', message: 'Something went wrong!' });
});

// Test database connection (with retries — Neon/Postgres can take a few
// seconds to wake up from idle) and start the server.
const connectWithRetry = async (attempts = 5) => {
  for (let i = 1; i <= attempts; i++) {
    try {
      await sequelize.authenticate();
      return;
    } catch (err) {
      console.error(`❌ Database connection attempt ${i}/${attempts} failed:`, err.message);
      if (i === attempts) throw err;
      await new Promise((r) => setTimeout(r, Math.min(2000 * 2 ** (i - 1), 15000)));
    }
  }
};

connectWithRetry()
  .then(async () => {
    console.log('✅ Connected to PostgreSQL database');

    // Email path #4: durable outbox for when all providers are down.
    if (await ensureOutboxTable()) startOutboxWorker();

    const server = app.listen(PORT, '0.0.0.0', () => {
      console.log(`🚀 Server running on port ${PORT}`);
      console.log('🌐 Allowed origins:', allowedOrigins);
      console.log(`📧 Email provider: ${emailProviderName()} (configured: ${isEmailConfigured()}, confirmation required: ${isEmailConfirmationRequired()})`);
      console.log(`📊 Health check: http://localhost:${PORT}/health`);
      // Visual check that the cerebro docs loaded (CEREBRO_DEBUG=1 or NODE_ENV=development).
      printCerebroBootReport();
    });

    // Slightly above Render's LB idle timeout so keep-alive sockets aren't
    // closed under an in-flight request.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;

    // Graceful shutdown on deploy/restart: stop accepting, finish in-flight.
    const shutdown = (signal) => {
      console.log(`${signal} received — shutting down gracefully`);
      stopOutboxWorker();
      server.close(() => {
        sequelize.close().finally(() => process.exit(0));
      });
      setTimeout(() => process.exit(0), 10_000).unref();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  })
  .catch(err => {
    console.error('❌ Database connection error, giving up:', err.message);
    process.exit(1); // Render restarts the service
  });

// Setup database associations
Result.associate({ User, Survey });
User.associate({ Result });
// Was defined in surveys.model.js but never actually invoked — every
// `include: [{ model: Client, as: 'client' }]` on Survey (getAllSurveys,
// among others) threw "Client is not associated to Survey!" until this ran.
Survey.associate({ Client, Result });
