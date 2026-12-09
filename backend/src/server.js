import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import 'dotenv/config';
import { ensureDatabaseInitialized, pool, startHistoryRetentionJob } from './db.js';
import { getPublicOrigin, startCarrierArrivalWatcher } from './carrier-discord.js';
import { setPublicCache } from './lib/http.js';
import { buildOpenApiSpec } from './openapi.js';
import bgsRouter from './routes/bgs.js';
import marketsRouter from './routes/markets.js';
import authRouter from './routes/auth.js';
import carriersRouter from './routes/carriers.js';
import edmcRouter from './routes/edmc.js';
import promotionsRouter from './routes/promotions.js';
import squadronsRouter from './routes/squadrons.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDist = path.resolve(__dirname, '../../frontend/dist');

const app = express();
const PORT = Number(process.env.PORT ?? process.env.API_PORT ?? 4000);

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(compression());
const allowedCorsOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : [];

app.use(
  cors(
    allowedCorsOrigins.length > 0
      ? { origin: allowedCorsOrigins, credentials: true }
      : { origin: '*', credentials: false }
  )
);
app.use(express.json({ limit: '256kb' }));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// CSRF protection for cookie-authenticated state-changing requests
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  const hasSessionCookie =
    typeof req.headers.cookie === 'string' && req.headers.cookie.includes('ornis_session=');
  if (!hasSessionCookie) {
    next();
    return;
  }
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  const origin = String(req.headers.origin || '').trim();
  if (
    fetchSite === 'cross-site' &&
    (!origin || !allowedCorsOrigins.includes(origin))
  ) {
    res.status(403).json({ error: 'Cross-site request blocked' });
    return;
  }
  next();
});

// Lightweight per-IP rate limiter for public /api/* endpoints (120 req/min)
const rateBuckets = new Map();
const RATE_LIMIT = Number(process.env.API_RATE_LIMIT ?? 120);
const RATE_WINDOW_MS = 60 * 1000;

app.use('/api', (req, res, next) => {
  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  let bucket = rateBuckets.get(ip);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    if (rateBuckets.size > 10000) rateBuckets.clear();
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  const remaining = Math.max(0, RATE_LIMIT - bucket.count);
  res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT));
  res.setHeader('X-RateLimit-Remaining', String(remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
  if (bucket.count > RATE_LIMIT) {
    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Rate limit exceeded', retryAfter });
    return;
  }
  next();
});

app.use('/api', async (req, res, next) => {
  if (req.path === '/openapi.json' || req.path === '/llms.txt') {
    next();
    return;
  }
  try {
    await ensureDatabaseInitialized();
    next();
  } catch (err) {
    console.error('[DB] Auto-initialization failed:', err.message);
    res.status(503).json({ error: 'Database unavailable' });
  }
});

app.get('/api/openapi.json', (req, res) => {
  setPublicCache(res, 300, 600);
  res.json(buildOpenApiSpec(getPublicOrigin(req)));
});

app.get('/api/llms.txt', (req, res) => {
  const base = getPublicOrigin(req);
  setPublicCache(res, 300, 600);
  res.type('text/plain; charset=utf-8').send(`# Ornis — Elite Dangerous BGS & Trade API

> Free, unauthenticated, real-time Elite Dangerous Background Simulation (BGS) and commodity market API powered by live EDDN telemetry.

- Base URL: ${base}
- OpenAPI 3.1 Spec: ${base}/api/openapi.json
- Auth: None required (CORS enabled, 120 req/min per IP)
- Coordinates: Light-years (x, y, z) from Sol (0, 0, 0)
- Influence: Decimal 0..1 (0.452 = 45.2%)
- Timestamps: ISO-8601 UTC

## Key Endpoints
- GET /api/health
- GET /api/stats
- GET /api/ticks?limit=14
- GET /api/systems?q=&state=&near=&radius=30&sort=updated&limit=25&offset=0
- GET /api/systems/:address — full system telemetry, factions, conflicts, stations, 30d history
- GET /api/systems/:address/nearby?radius=20&limit=20 — nearby expansion targets
- GET /api/factions?q=&sort=systems&limit=25&offset=0
- GET /api/factions/:id — faction summary, presence, conflicts
- GET /api/factions/:id/history?days=30
- GET /api/conflicts?q=&type=&status=&limit=30&offset=0
- GET /api/watchlist?systems=&factions= — batch telemetry for up to 24 systems & 24 factions
- GET /api/commodities?q=
- GET /api/markets/best?commodity=&mode=buy&near=&radius=60&minPad=&minQty=1&includeCarriers=true&limit=25
- GET /api/markets/routes?near=Sol&radius=50&maxHop=40&minPad=L&cargo=720&includeCarriers=true&limit=25
`);
});

// Mount domain route modules
const publicReadCache = (req, res, next) => {
  if (req.method === 'GET') {
    setPublicCache(res, 30, 60);
  }
  next();
};
app.use(publicReadCache, bgsRouter);
app.use(publicReadCache, marketsRouter);
app.use(authRouter);
app.use(carriersRouter);
app.use(edmcRouter);
app.use(promotionsRouter);
app.use(squadronsRouter);

if (fs.existsSync(frontendDist)) {
  app.use(
    '/assets',
    express.static(path.join(frontendDist, 'assets'), {
      maxAge: '1y',
      immutable: true,
    })
  );
  app.use(express.static(frontendDist, { maxAge: 0 }));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
}

let server;

async function main() {
  await ensureDatabaseInitialized();
  startHistoryRetentionJob();
  startCarrierArrivalWatcher();

  server = app.listen(PORT, () => {
    console.log(`[Ornis] Server listening on http://localhost:${PORT}`);

    if (process.env.ENABLE_EDDN !== 'false') {
      import('./eddn.js')
        .then(({ startEddnListener }) => startEddnListener())
        .catch((err) => {
          console.error('[EDDN] Listener error:', err.message);
        });
    }
  });
}

async function shutdown(signal) {
  console.log(`[Ornis] Received ${signal}, shutting down...`);
  if (server) {
    server.close(async () => {
      await pool.end().catch(() => {});
      process.exit(0);
    });
  } else {
    await pool.end().catch(() => {});
    process.exit(0);
  }
}

if (process.env.VERCEL !== '1') {
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  main().catch((err) => {
    console.error('[Ornis] Startup failed:', err.message);
    process.exit(1);
  });
}

export default app;
