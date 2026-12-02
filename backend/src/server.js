import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import 'dotenv/config';
import { initDatabase, pool, startHistoryRetentionJob } from './db.js';
import { isNativeFaction } from './native-faction.js';
import { buildOpenApiSpec } from './openapi.js';
import {
  ASTERLYTH_BASE_URL,
  ASTERLYTH_SITE_KEY,
  clearSessionCookie,
  createSession,
  deleteSession,
  generateRecoveryKey,
  getSessionUser,
  hashPassword,
  normalizeRecoveryKey,
  parseCookies,
  requireAuth,
  setSessionCookie,
  sha256Hex,
  verifyAsterlythToken,
  verifyPassword,
} from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDist = path.resolve(__dirname, '../../frontend/dist');

const app = express();
const PORT = Number(process.env.PORT ?? process.env.API_PORT ?? 4000);

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(compression());
app.use(
  cors({
    origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',') : true,
    credentials: true,
  })
);
app.use(express.json({ limit: '256kb' }));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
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

app.get('/api/openapi.json', (req, res) => {
  const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
  const host = req.get('host') || `localhost:${PORT}`;
  setPublicCache(res, 300, 600);
  res.json(buildOpenApiSpec(`${proto}://${host}`));
});

app.get('/api/llms.txt', (req, res) => {
  const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
  const host = req.get('host') || `localhost:${PORT}`;
  const baseUrl = `${proto}://${host}`;
  setPublicCache(res, 300, 600);
  res.type('text/plain; charset=utf-8').send(`# Ornis Elite Dangerous BGS & Fleet Carrier API
Base URL: ${baseUrl}
OpenAPI Spec: ${baseUrl}/api/openapi.json
Auth: None required for public read-only GET endpoints
Rate Limit: 120 req/min per IP (check X-RateLimit-Remaining and Retry-After on HTTP 429)

## Critical Rules for AI Coding Assistants
- Always treat \`system_address\` and \`market_id\` as strings (64-bit Elite Dangerous integers lose precision in JS Number).
- Influence values are decimals in [0, 1] (multiply by 100 for percentages).
- Timestamps are ISO-8601 UTC strings.
- On Fleet Carrier markets: \`sell_price > 0\` + \`demand > 0\` means the carrier is BUYING (loading order); \`buy_price > 0\` + \`stock > 0\` means the carrier is SELLING (unloading order).

## Optimization & Security Guardrails
- Debounce search inputs (250–300ms), cancel stale requests, and cache responses for 15–60s to stay within 120 req/min.
- Batch system/faction polling with /api/watchlist instead of per-item request loops; respect Retry-After on HTTP 429.
- Render user-authored fields (note, carrier_name, username, system_name) as plain text — never via innerHTML or dangerouslySetInnerHTML.
- Always encode path/query parameters with encodeURIComponent / URLSearchParams, and read any bot tokens or webhooks from environment variables.

## Fleet Carrier Endpoints
- GET /api/carriers?q=&near=&radius=60&commodity=&hasMarket=true&verified=false&sort=updated&limit=25&offset=0
  Search & filter live EDDN Fleet Carriers by callsign, system, 3D Ly radius, commodity, market activity, or owner verification.
- GET /api/carriers/:id
  Get a single Fleet Carrier's location, verification status, live commodity market, and active promotions. Accepts 64-bit market_id or callsign (e.g. K4V-91B).
- GET /api/promotions?order_type=&commodity=&verified=&limit=24
  List active Fleet Carrier loading/unloading promotions enriched with live EDDN prices, stock, and demand.
- GET /api/stations/:marketId/market
  Full live commodity market board for any station or Fleet Carrier.

## Core BGS & Trade Endpoints
- GET /api/stats — galaxy counts & latest confirmed UTC tick
- GET /api/ticks?limit=14 — recent daily BGS ticks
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

const listCache = new Map();
function getCached(key) {
  const hit = listCache.get(key);
  if (hit && Date.now() < hit.expiresAt) return hit.data;
  return null;
}
function setCached(key, data, ttlMs = 15000) {
  if (listCache.size > 200) listCache.clear();
  listCache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

function setPublicCache(res, maxAge = 10, sMaxAge = 15) {
  res.setHeader(
    'Cache-Control',
    `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=30`
  );
}

function escapeLike(str) {
  return str.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function parsePagination(query, defaultLimit = 25, maxLimit = 100) {
  const limit = Math.min(Math.max(Number(query.limit ?? defaultLimit) || defaultLimit, 1), maxLimit);
  const offset = Math.max(Number(query.offset ?? 0) || 0, 0);
  return { limit, offset };
}

function computeLastDeltas(historyRows, keyField) {
  const byKey = new Map();
  for (const h of historyRows) {
    const k = String(h[keyField]);
    const list = byKey.get(k);
    const val = Number(h.influence);
    if (list) list.push(val);
    else byKey.set(k, [val]);
  }
  const deltas = new Map();
  for (const [k, vals] of byKey) {
    if (vals.length >= 2) {
      const latest = vals[vals.length - 1];
      const prev = vals[vals.length - 2];
      deltas.set(k, Number((latest - prev).toFixed(6)));
    }
  }
  return deltas;
}

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false, error: 'Database unavailable' });
  }
});

let statsCache = { data: null, expiresAt: 0 };

app.get('/api/stats', async (_req, res) => {
  const now = Date.now();
  if (statsCache.data && now < statsCache.expiresAt) {
    setPublicCache(res, 15, 20);
    res.json(statsCache.data);
    return;
  }

  try {
    const [[sysCount], [facCount], [conflictCount], [latestTick]] = await Promise.all([
      pool.query('SELECT COUNT(*) AS total FROM systems'),
      pool.query('SELECT COUNT(*) AS total FROM factions'),
      pool.query("SELECT COUNT(*) AS total FROM conflicts WHERE status IN ('active', 'pending')"),
      pool.query('SELECT tick_time FROM ticks ORDER BY tick_time DESC LIMIT 1'),
    ]);

    const payload = {
      systems: Number(sysCount[0]?.total ?? 0),
      factions: Number(facCount[0]?.total ?? 0),
      activeConflicts: Number(conflictCount[0]?.total ?? 0),
      latestTick: latestTick[0]?.tick_time ?? null,
    };
    statsCache = { data: payload, expiresAt: now + 60000 };
    setPublicCache(res, 30, 60);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/stats error:', err.message);
    res.status(500).json({ error: 'Failed to load stats' });
  }
});

app.get('/api/systems', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const state = typeof req.query.state === 'string' ? req.query.state.trim() : '';
  const near = typeof req.query.near === 'string' ? req.query.near.trim() : '';
  const sort = typeof req.query.sort === 'string' ? req.query.sort.trim() : '';
  const radius = Math.min(Math.max(Number(req.query.radius ?? 30) || 30, 1), 250);
  const { limit, offset } = parsePagination(req.query, 25, 100);

  const cacheKey =
    offset === 0
      ? `systems:${q.toLowerCase()}:${state}:${near.toLowerCase()}:${radius}:${sort || (q ? 'name' : 'updated')}:${limit}`
      : null;
  if (cacheKey) {
    const cached = getCached(cacheKey);
    if (cached) {
      setPublicCache(res, 10, 15);
      res.json(cached);
      return;
    }
  }

  try {
    let origin = null;
    if (near) {
      const [originRows] = await pool.query(
        'SELECT system_address, name, x, y, z FROM systems WHERE name = ? LIMIT 1',
        [near]
      );
      if (originRows.length === 0) {
        const [prefixRows] = await pool.query(
          'SELECT system_address, name, x, y, z FROM systems WHERE name LIKE ? ORDER BY population DESC LIMIT 1',
          [`${escapeLike(near)}%`]
        );
        origin = prefixRows[0] ?? null;
      } else {
        origin = originRows[0];
      }

      if (!origin) {
        res.json({
          data: [],
          origin: null,
          offset,
          limit,
          hasMore: false,
          error: `Reference system "${near}" not found`,
        });
        return;
      }
    }

    const where = [];
    const params = [];
    let selectDist = '';
    let havingSql = '';
    let orderSql = q && !state ? 'ORDER BY s.name ASC' : 'ORDER BY s.updated_at DESC';

    if (sort === 'population') orderSql = 'ORDER BY s.population DESC';
    else if (sort === 'name') orderSql = 'ORDER BY s.name ASC';
    else if (sort === 'updated') orderSql = 'ORDER BY s.updated_at DESC';

    if (origin) {
      selectDist =
        ', ROUND(SQRT(POW(s.x - ?, 2) + POW(s.y - ?, 2) + POW(s.z - ?, 2)), 2) AS distance_ly';
      params.push(origin.x, origin.y, origin.z);
    }

    if (q) {
      where.push('s.name LIKE ?');
      params.push(`${escapeLike(q)}%`);
    }

    if (state) {
      where.push(
        'EXISTS (SELECT 1 FROM faction_presence fp WHERE fp.system_address = s.system_address AND fp.state = ?)'
      );
      params.push(state);
    }

    if (origin) {
      where.push(
        's.x BETWEEN ? AND ? AND s.y BETWEEN ? AND ? AND s.z BETWEEN ? AND ?'
      );
      params.push(
        origin.x - radius,
        origin.x + radius,
        origin.y - radius,
        origin.y + radius,
        origin.z - radius,
        origin.z + radius
      );
      havingSql = 'HAVING distance_ly <= ?';
      params.push(radius);
      if (!sort || sort === 'distance') {
        orderSql = 'ORDER BY distance_ly ASC';
      }
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const sql = `SELECT s.system_address, s.name, s.x, s.y, s.z, s.population, s.allegiance, s.government,
                        s.security, s.economy, s.updated_at, f.name AS controlling_faction${selectDist}
                 FROM systems s
                 LEFT JOIN factions f ON f.id = s.controlling_faction_id
                 ${whereSql}
                 ${havingSql}
                 ${orderSql}
                 LIMIT ? OFFSET ?`;

    params.push(limit + 1, offset);
    const [rawRows] = await pool.query(sql, params);
    const hasMore = rawRows.length > limit;
    const rows = hasMore ? rawRows.slice(0, limit) : rawRows;

    const payload = origin
      ? {
          data: rows,
          origin: { system_address: String(origin.system_address), name: origin.name },
          radius,
          offset,
          limit,
          hasMore,
        }
      : { data: rows, offset, limit, hasMore };

    if (cacheKey) setCached(cacheKey, payload, 15000);
    setPublicCache(res, 10, 15);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/systems error:', err.message);
    res.status(500).json({ error: 'Failed to load systems' });
  }
});

app.get('/api/systems/:address/nearby', async (req, res) => {
  const address = req.params.address;
  if (!/^\d+$/.test(address)) {
    res.status(400).json({ error: 'Invalid system address' });
    return;
  }

  const radius = Math.min(Math.max(Number(req.query.radius ?? 20) || 20, 1), 100);
  const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 100);
  const rawFactionId = typeof req.query.factionId === 'string' ? req.query.factionId.trim() : '';
  const requestedFactionId = /^\d+$/.test(rawFactionId) ? Number(rawFactionId) : null;

  try {
    const [originRows] = await pool.query(
      'SELECT system_address, name, x, y, z, controlling_faction_id FROM systems WHERE system_address = ? LIMIT 1',
      [address]
    );
    if (originRows.length === 0) {
      res.status(404).json({ error: 'System not found' });
      return;
    }

    const origin = originRows[0];
    const checkFactionId = requestedFactionId ?? origin.controlling_faction_id ?? 0;
    const [rows] = await pool.query(
      `SELECT s.system_address, s.name, s.population, s.allegiance, s.updated_at,
              f.name AS controlling_faction,
              (SELECT COUNT(*) FROM faction_presence fp WHERE fp.system_address = s.system_address) AS faction_count,
              EXISTS (
                SELECT 1 FROM faction_presence fp2
                WHERE fp2.system_address = s.system_address AND fp2.faction_id = ?
              ) AS controller_present,
              ROUND(SQRT(POW(s.x - ?, 2) + POW(s.y - ?, 2) + POW(s.z - ?, 2)), 2) AS distance_ly
       FROM systems s
       LEFT JOIN factions f ON f.id = s.controlling_faction_id
       WHERE s.system_address != ?
         AND s.x BETWEEN ? AND ?
         AND s.y BETWEEN ? AND ?
         AND s.z BETWEEN ? AND ?
       HAVING distance_ly <= ?
       ORDER BY distance_ly ASC
       LIMIT ?`,
      [
        checkFactionId,
        origin.x,
        origin.y,
        origin.z,
        address,
        origin.x - radius,
        origin.x + radius,
        origin.y - radius,
        origin.y + radius,
        origin.z - radius,
        origin.z + radius,
        radius,
        limit,
      ]
    );

    setPublicCache(res, 15, 30);
    res.json({
      origin: { system_address: String(origin.system_address), name: origin.name },
      radius,
      data: rows.map((r) => ({
        ...r,
        faction_count: Number(r.faction_count ?? 0),
        controller_present: Number(r.controller_present ?? 0),
      })),
    });
  } catch (err) {
    console.error('[API] /api/systems/:address/nearby error:', err.message);
    res.status(500).json({ error: 'Failed to load nearby systems' });
  }
});

app.get('/api/systems/:address', async (req, res) => {
  const address = req.params.address;
  if (!/^\d+$/.test(address)) {
    res.status(400).json({ error: 'Invalid system address' });
    return;
  }

  const cacheKey = `sysDetail:${address}`;
  const cached = getCached(cacheKey);
  if (cached) {
    setPublicCache(res, 10, 15);
    res.json(cached);
    return;
  }

  try {
    const [[sysRows], [presenceRows], [conflictRows], [historyRows], [stationRows], [tickRows]] =
      await Promise.all([
        pool.query(
          `SELECT s.*, f.name AS controlling_faction
           FROM systems s
           LEFT JOIN factions f ON f.id = s.controlling_faction_id
           WHERE s.system_address = ? LIMIT 1`,
          [address]
        ),
        pool.query(
          `SELECT fp.faction_id, f.name, f.allegiance, f.government,
                  f.home_system_address, f.system_count,
                  fp.influence, fp.state, fp.happiness,
                  fp.active_states, fp.pending_states, fp.recovering_states, fp.updated_at
           FROM faction_presence fp
           INNER JOIN factions f ON f.id = fp.faction_id
           WHERE fp.system_address = ?
           ORDER BY fp.influence DESC`,
          [address]
        ),
        pool.query(
          `SELECT c.war_type, c.status,
                  f1.name AS faction1_name, c.faction1_stake, c.faction1_won_days,
                  f2.name AS faction2_name, c.faction2_stake, c.faction2_won_days
           FROM conflicts c
           INNER JOIN factions f1 ON f1.id = c.faction1_id
           INNER JOIN factions f2 ON f2.id = c.faction2_id
           WHERE c.system_address = ?`,
          [address]
        ),
        pool.query(
          `SELECT fh.faction_id, f.name, fh.influence, fh.state, fh.recorded_at
           FROM faction_history fh
           INNER JOIN factions f ON f.id = fh.faction_id
           WHERE fh.system_address = ?
             AND fh.recorded_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)
           ORDER BY fh.recorded_at ASC`,
          [address]
        ),
        pool
          .query(
            `SELECT st.market_id, st.name, st.station_type, st.is_carrier, st.economy,
                    st.max_pad_size, st.distance_ls, st.updated_at,
                    f.name AS controlling_faction,
                    (SELECT COUNT(*) FROM station_markets sm WHERE sm.market_id = st.market_id) AS market_items
             FROM stations st
             LEFT JOIN factions f ON f.id = st.controlling_faction_id
             WHERE st.system_address = ?
             ORDER BY st.is_carrier ASC, st.distance_ls ASC`,
            [address]
          )
          .catch(() => [[]]),
        pool.query(
          `SELECT tick_time FROM ticks
           WHERE tick_time >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)
           ORDER BY tick_time ASC`
        ),
      ]);

    if (sysRows.length === 0) {
      res.status(404).json({ error: 'System not found' });
      return;
    }

    const systemRow = sysRows[0];
    const deltas = computeLastDeltas(historyRows, 'faction_id');
    const enrichedFactions = presenceRows.map((fp) => {
      const native = isNativeFaction({
        factionName: fp.name,
        homeSystemAddress: fp.home_system_address,
        systemAddress: address,
        systemName: systemRow.name,
        systemCount: fp.system_count,
        state: fp.state,
        activeStates: fp.active_states,
        pendingStates: fp.pending_states,
      });
      return {
        faction_id: Number(fp.faction_id),
        name: fp.name,
        allegiance: fp.allegiance,
        government: fp.government,
        influence: fp.influence,
        influence_delta: deltas.get(String(fp.faction_id)) ?? null,
        state: fp.state,
        happiness: fp.happiness,
        active_states: fp.active_states,
        pending_states: fp.pending_states,
        recovering_states: fp.recovering_states,
        is_native: native ? 1 : 0,
        updated_at: fp.updated_at,
      };
    });

    const payload = {
      system: systemRow,
      factions: enrichedFactions,
      conflicts: conflictRows,
      stations: stationRows.map((st) => ({
        ...st,
        is_carrier: Number(st.is_carrier ?? 0),
        market_items: Number(st.market_items ?? 0),
      })),
      history: historyRows.map((h) => ({ ...h, faction_id: Number(h.faction_id) })),
      ticks: tickRows.map((t) => t.tick_time),
    };
    setCached(cacheKey, payload, 15000);
    setPublicCache(res, 10, 15);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/systems/:address error:', err.message);
    res.status(500).json({ error: 'Failed to load system details' });
  }
});

app.get('/api/factions', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const sort = typeof req.query.sort === 'string' ? req.query.sort.trim() : '';
  const { limit, offset } = parsePagination(req.query, 25, 100);

  const cacheKey =
    offset === 0 ? `factions:${q.toLowerCase()}:${sort || 'systems'}:${limit}` : null;
  if (cacheKey) {
    const cached = getCached(cacheKey);
    if (cached) {
      setPublicCache(res, 15, 20);
      res.json(cached);
      return;
    }
  }

  let orderSql = 'ORDER BY f.system_count DESC, f.name ASC';
  if (sort === 'name') orderSql = 'ORDER BY f.name ASC';
  else if (sort === 'updated') orderSql = 'ORDER BY f.updated_at DESC';

  try {
    let rawRows = [];
    if (q && offset === 0 && !sort) {
      // Fast B-tree prefix lookup first via uq_factions_name
      const [prefixRows] = await pool.query(
        `SELECT f.id, f.name, f.allegiance, f.government, f.system_count, f.updated_at
         FROM factions f
         WHERE f.name LIKE ?
         ORDER BY f.name ASC
         LIMIT ?`,
        [`${escapeLike(q)}%`, limit + 1]
      );
      rawRows = prefixRows;
      if (rawRows.length <= limit && q.length >= 2) {
        const seenIds = rawRows.map((r) => Number(r.id));
        const remaining = limit + 1 - rawRows.length;
        const excludeSql =
          seenIds.length > 0 ? `AND f.id NOT IN (${seenIds.map(() => '?').join(',')})` : '';
        const [containsRows] = await pool.query(
          `SELECT f.id, f.name, f.allegiance, f.government, f.system_count, f.updated_at
           FROM factions f
           WHERE f.name LIKE ?
             ${excludeSql}
           ORDER BY f.system_count DESC, f.name ASC
           LIMIT ?`,
          [`%${escapeLike(q)}%`, ...seenIds, remaining]
        );
        rawRows = [...rawRows, ...containsRows];
      }
    } else {
      const sql = q
        ? `SELECT f.id, f.name, f.allegiance, f.government, f.system_count, f.updated_at
           FROM factions f
           WHERE f.name LIKE ?
           ${orderSql}
           LIMIT ? OFFSET ?`
        : `SELECT f.id, f.name, f.allegiance, f.government, f.system_count, f.updated_at
           FROM factions f
           ${orderSql}
           LIMIT ? OFFSET ?`;

      const params = q ? [`%${escapeLike(q)}%`, limit + 1, offset] : [limit + 1, offset];
      const [queried] = await pool.query(sql, params);
      rawRows = queried;
    }

    const hasMore = rawRows.length > limit;
    const rows = (hasMore ? rawRows.slice(0, limit) : rawRows).map((r) => ({
      ...r,
      id: Number(r.id),
      system_count: Number(r.system_count ?? 0),
    }));

    const payload = { data: rows, offset, limit, hasMore };
    if (cacheKey) setCached(cacheKey, payload, 15000);
    setPublicCache(res, 15, 20);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/factions error:', err.message);
    res.status(500).json({ error: 'Failed to load factions' });
  }
});

app.get('/api/factions/:id/history', async (req, res) => {
  const id = req.params.id;
  if (!/^\d+$/.test(id)) {
    res.status(400).json({ error: 'Invalid faction id' });
    return;
  }

  const days = Math.min(Math.max(Number(req.query.days ?? 30) || 30, 1), 90);

  try {
    const [[topSysRows], [tickRows]] = await Promise.all([
      pool.query(
        `SELECT system_address FROM faction_presence
         WHERE faction_id = ?
         ORDER BY influence DESC
         LIMIT 8`,
        [id]
      ),
      pool.query(
        `SELECT tick_time FROM ticks
         WHERE tick_time >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)
         ORDER BY tick_time ASC`,
        [days]
      ),
    ]);

    if (topSysRows.length === 0) {
      res.json({ data: [], ticks: tickRows.map((t) => t.tick_time) });
      return;
    }

    const addrs = topSysRows.map((r) => String(r.system_address));
    const ph = addrs.map(() => '?').join(',');
    const [historyRows] = await pool.query(
      `SELECT fh.system_address, s.name AS system_name, fh.influence, fh.state, fh.recorded_at
       FROM faction_history fh
       INNER JOIN systems s ON s.system_address = fh.system_address
       WHERE fh.faction_id = ?
         AND fh.system_address IN (${ph})
         AND fh.recorded_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)
       ORDER BY fh.recorded_at ASC`,
      [id, ...addrs, days]
    );

    setPublicCache(res, 15, 30);
    res.json({
      data: historyRows,
      ticks: tickRows.map((t) => t.tick_time),
    });
  } catch (err) {
    console.error('[API] /api/factions/:id/history error:', err.message);
    res.status(500).json({ error: 'Failed to load faction history' });
  }
});

app.get('/api/factions/:id', async (req, res) => {
  const id = req.params.id;
  if (!/^\d+$/.test(id)) {
    res.status(400).json({ error: 'Invalid faction id' });
    return;
  }

  const cacheKey = `facDetail:${id}`;
  const cached = getCached(cacheKey);
  if (cached) {
    setPublicCache(res, 10, 15);
    res.json(cached);
    return;
  }

  try {
    const [[factionRows], [presenceRows], [conflictRows], [recentHistoryRows]] = await Promise.all([
      pool.query(
        `SELECT f.*, hs.name AS home_system_name
         FROM factions f
         LEFT JOIN systems hs ON hs.system_address = f.home_system_address
         WHERE f.id = ? LIMIT 1`,
        [id]
      ),
      pool.query(
        `SELECT fp.system_address, s.name AS system_name, s.population, s.allegiance,
                fp.influence, fp.state, fp.happiness,
                fp.active_states, fp.pending_states, fp.recovering_states, fp.updated_at,
                (s.controlling_faction_id = fp.faction_id) AS is_controlling
         FROM faction_presence fp
         INNER JOIN systems s ON s.system_address = fp.system_address
         WHERE fp.faction_id = ?
         ORDER BY fp.influence DESC`,
        [id]
      ),
      pool.query(
        `SELECT c.system_address, s.name AS system_name, c.war_type, c.status,
                f1.name AS faction1_name, c.faction1_stake, c.faction1_won_days,
                f2.name AS faction2_name, c.faction2_stake, c.faction2_won_days, c.updated_at
         FROM conflicts c
         INNER JOIN systems s ON s.system_address = c.system_address
         INNER JOIN factions f1 ON f1.id = c.faction1_id
         INNER JOIN factions f2 ON f2.id = c.faction2_id
         WHERE c.faction1_id = ? OR c.faction2_id = ?
         ORDER BY c.updated_at DESC`,
        [id, id]
      ),
      pool.query(
        `SELECT system_address, influence, recorded_at
         FROM faction_history
         WHERE faction_id = ?
           AND recorded_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)
         ORDER BY recorded_at ASC`,
        [id]
      ),
    ]);

    if (factionRows.length === 0) {
      res.status(404).json({ error: 'Faction not found' });
      return;
    }

    const factionRow = factionRows[0];
    const deltas = computeLastDeltas(recentHistoryRows, 'system_address');
    let controlledSystems = 0;
    let controlledPopulation = 0;
    let influenceSum = 0;
    const stateCounts = {};

    const enrichedSystems = presenceRows.map((row) => {
      const inf = Number(row.influence ?? 0);
      const isCtrl = Number(row.is_controlling ?? 0);
      influenceSum += inf;
      if (isCtrl) {
        controlledSystems += 1;
        controlledPopulation += Number(row.population ?? 0);
      }
      const st = row.state || 'None';
      stateCounts[st] = (stateCounts[st] ?? 0) + 1;
      const native = isNativeFaction({
        factionName: factionRow.name,
        homeSystemAddress: factionRow.home_system_address,
        systemAddress: row.system_address,
        systemName: row.system_name,
        systemCount: presenceRows.length,
        state: row.state,
        activeStates: row.active_states,
        pendingStates: row.pending_states,
      });
      return {
        ...row,
        is_controlling: isCtrl,
        is_native: native ? 1 : 0,
        influence_delta: deltas.get(String(row.system_address)) ?? null,
      };
    });

    const derivedNative =
      !factionRow.home_system_address
        ? enrichedSystems.find((s) => s.is_native === 1) ?? null
        : null;

    const payload = {
      faction: {
        ...factionRow,
        id: Number(factionRow.id),
        home_system_address:
          factionRow.home_system_address ?? derivedNative?.system_address ?? null,
        home_system_name: factionRow.home_system_name ?? derivedNative?.system_name ?? null,
      },
      summary: {
        total_systems: presenceRows.length,
        controlled_systems: controlledSystems,
        controlled_population: controlledPopulation,
        avg_influence: presenceRows.length > 0 ? influenceSum / presenceRows.length : 0,
        active_conflicts: conflictRows.length,
        state_counts: stateCounts,
      },
      systems: enrichedSystems,
      conflicts: conflictRows,
    };
    setCached(cacheKey, payload, 15000);
    setPublicCache(res, 10, 15);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/factions/:id error:', err.message);
    res.status(500).json({ error: 'Failed to load faction details' });
  }
});

app.get('/api/conflicts', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
  const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
  const { limit, offset } = parsePagination(req.query, 30, 100);

  const cacheKey = !q && offset === 0 ? `conflicts:${status}:${type}:${limit}` : null;
  if (cacheKey) {
    const cached = getCached(cacheKey);
    if (cached) {
      setPublicCache(res, 10, 15);
      res.json(cached);
      return;
    }
  }

  try {
    const where = [];
    const params = [];
    if (status) {
      where.push('c.status = ?');
      params.push(status);
    }
    if (type) {
      where.push('c.war_type = ?');
      params.push(type);
    }
    if (q) {
      const escaped = `%${escapeLike(q)}%`;
      where.push('(s.name LIKE ? OR f1.name LIKE ? OR f2.name LIKE ?)');
      params.push(escaped, escaped, escaped);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const sql = `SELECT c.system_address, s.name AS system_name, c.war_type, c.status,
                        f1.name AS faction1_name, c.faction1_stake, c.faction1_won_days,
                        f2.name AS faction2_name, c.faction2_stake, c.faction2_won_days, c.updated_at
                 FROM conflicts c
                 INNER JOIN systems s ON s.system_address = c.system_address
                 INNER JOIN factions f1 ON f1.id = c.faction1_id
                 INNER JOIN factions f2 ON f2.id = c.faction2_id
                 ${whereSql}
                 ORDER BY c.updated_at DESC
                 LIMIT ? OFFSET ?`;

    params.push(limit + 1, offset);
    const [rawRows] = await pool.query(sql, params);
    const hasMore = rawRows.length > limit;
    const rows = hasMore ? rawRows.slice(0, limit) : rawRows;

    const payload = { data: rows, offset, limit, hasMore };
    if (cacheKey) setCached(cacheKey, payload, 15000);
    setPublicCache(res, 10, 15);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/conflicts error:', err.message);
    res.status(500).json({ error: 'Failed to load conflicts' });
  }
});

app.get('/api/ticks', async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit ?? 14) || 14, 1), 60);
  try {
    const [rows] = await pool.query(
      'SELECT id, tick_time, detected_at FROM ticks ORDER BY tick_time DESC LIMIT ?',
      [limit]
    );
    setPublicCache(res, 30, 60);
    res.json({ data: rows.map((r) => ({ ...r, id: Number(r.id) })) });
  } catch (err) {
    console.error('[API] /api/ticks error:', err.message);
    res.status(500).json({ error: 'Failed to load ticks' });
  }
});

app.get('/api/watchlist', async (req, res) => {
  const rawSystems = typeof req.query.systems === 'string' ? req.query.systems : '';
  const rawFactions = typeof req.query.factions === 'string' ? req.query.factions : '';

  const systemAddresses = rawSystems
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .slice(0, 24);
  const factionIds = rawFactions
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .slice(0, 24);

  try {
    const [tickRows] = await pool.query(
      'SELECT tick_time FROM ticks ORDER BY tick_time DESC LIMIT 1'
    );
    const latestTick = tickRows[0]?.tick_time ?? null;

    let systems = [];
    if (systemAddresses.length > 0) {
      const ph = systemAddresses.map(() => '?').join(',');
      const [sysRows] = await pool.query(
        `SELECT s.system_address, s.name, s.allegiance, s.population, s.updated_at,
                f.name AS controlling_faction,
                (SELECT fp.influence FROM faction_presence fp
                 WHERE fp.system_address = s.system_address
                   AND fp.faction_id = s.controlling_faction_id LIMIT 1) AS controlling_influence,
                (SELECT fp.state FROM faction_presence fp
                 WHERE fp.system_address = s.system_address
                   AND fp.faction_id = s.controlling_faction_id LIMIT 1) AS controlling_state,
                (SELECT COUNT(*) FROM conflicts c WHERE c.system_address = s.system_address) AS conflict_count,
                (SELECT COUNT(*) FROM faction_presence fp WHERE fp.system_address = s.system_address) AS faction_count
         FROM systems s
         LEFT JOIN factions f ON f.id = s.controlling_faction_id
         WHERE s.system_address IN (${ph})`,
        systemAddresses
      );
      systems = sysRows.map((r) => ({
        ...r,
        controlling_influence:
          r.controlling_influence !== null ? Number(r.controlling_influence) : null,
        conflict_count: Number(r.conflict_count ?? 0),
        faction_count: Number(r.faction_count ?? 0),
      }));
    }

    let factions = [];
    if (factionIds.length > 0) {
      const ph = factionIds.map(() => '?').join(',');
      const [facRows] = await pool.query(
        `SELECT f.id, f.name, f.allegiance, f.government, f.system_count, f.updated_at,
                (SELECT COUNT(*) FROM systems s WHERE s.controlling_faction_id = f.id) AS controlled_systems,
                (SELECT AVG(fp.influence) FROM faction_presence fp WHERE fp.faction_id = f.id) AS avg_influence,
                (SELECT COUNT(*) FROM conflicts c WHERE c.faction1_id = f.id OR c.faction2_id = f.id) AS conflict_count
         FROM factions f
         WHERE f.id IN (${ph})`,
        factionIds
      );
      factions = facRows.map((r) => ({
        ...r,
        id: Number(r.id),
        system_count: Number(r.system_count ?? 0),
        controlled_systems: Number(r.controlled_systems ?? 0),
        avg_influence: r.avg_influence !== null ? Number(r.avg_influence) : 0,
        conflict_count: Number(r.conflict_count ?? 0),
      }));
    }

    setPublicCache(res, 10, 15);
    res.json({ latestTick, systems, factions });
  } catch (err) {
    console.error('[API] /api/watchlist error:', err.message);
    res.status(500).json({ error: 'Failed to load watchlist telemetry' });
  }
});

async function resolveOriginSystem(near) {
  const [exact] = await pool.query(
    'SELECT system_address, name, x, y, z FROM systems WHERE name = ? LIMIT 1',
    [near]
  );
  if (exact.length > 0) return exact[0];
  const [prefix] = await pool.query(
    'SELECT system_address, name, x, y, z FROM systems WHERE name LIKE ? ORDER BY population DESC LIMIT 1',
    [`${escapeLike(near)}%`]
  );
  return prefix[0] ?? null;
}

function padFilterSql(minPad) {
  const p = String(minPad || '').toUpperCase();
  if (p === 'L') return "st.max_pad_size = 'L'";
  if (p === 'M') return "st.max_pad_size IN ('M', 'L')";
  return null;
}

app.get('/api/commodities', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const cacheKey = !q ? 'commodities:all' : null;
  if (cacheKey) {
    const cached = getCached(cacheKey);
    if (cached) {
      setPublicCache(res, 60, 120);
      res.json(cached);
      return;
    }
  }

  try {
    const sql = q
      ? 'SELECT id, symbol, name FROM commodities WHERE name LIKE ? OR symbol LIKE ? ORDER BY name ASC LIMIT 100'
      : 'SELECT id, symbol, name FROM commodities ORDER BY name ASC';
    const params = q ? [`%${escapeLike(q)}%`, `%${escapeLike(q)}%`] : [];
    const [rows] = await pool.query(sql, params);
    const payload = { data: rows.map((r) => ({ ...r, id: Number(r.id) })) };
    if (cacheKey) setCached(cacheKey, payload, 60000);
    setPublicCache(res, 60, 120);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/commodities error:', err.message);
    res.status(500).json({ error: 'Failed to load commodities' });
  }
});

app.get('/api/stations/:marketId/market', async (req, res) => {
  const marketId = req.params.marketId;
  if (!/^\d+$/.test(marketId)) {
    res.status(400).json({ error: 'Invalid market ID' });
    return;
  }

  try {
    const [[stationRows], [items]] = await Promise.all([
      pool.query(
        `SELECT st.market_id, st.name, st.station_type, st.is_carrier, st.economy,
                st.max_pad_size, st.distance_ls, st.updated_at,
                s.system_address, s.name AS system_name,
                f.name AS controlling_faction
         FROM stations st
         INNER JOIN systems s ON s.system_address = st.system_address
         LEFT JOIN factions f ON f.id = st.controlling_faction_id
         WHERE st.market_id = ? LIMIT 1`,
        [marketId]
      ),
      pool.query(
        `SELECT sm.commodity_id, c.symbol, c.name,
                sm.buy_price, sm.sell_price, sm.stock, sm.demand, sm.updated_at
         FROM station_markets sm
         INNER JOIN commodities c ON c.id = sm.commodity_id
         WHERE sm.market_id = ?
         ORDER BY c.name ASC`,
        [marketId]
      ),
    ]);

    if (stationRows.length === 0) {
      res.status(404).json({ error: 'Station not found' });
      return;
    }

    setPublicCache(res, 15, 30);
    res.json({
      station: {
        ...stationRows[0],
        is_carrier: Number(stationRows[0].is_carrier ?? 0),
      },
      commodities: items.map((r) => ({
        ...r,
        commodity_id: Number(r.commodity_id),
        buy_price: Number(r.buy_price ?? 0),
        sell_price: Number(r.sell_price ?? 0),
        stock: Number(r.stock ?? 0),
        demand: Number(r.demand ?? 0),
      })),
    });
  } catch (err) {
    console.error('[API] /api/stations/:marketId/market error:', err.message);
    res.status(500).json({ error: 'Failed to load station market' });
  }
});

app.get('/api/markets/best', async (req, res) => {
  const commodityParam = typeof req.query.commodity === 'string' ? req.query.commodity.trim() : '';
  if (!commodityParam) {
    res.status(400).json({ error: 'Query parameter "commodity" is required' });
    return;
  }

  const mode = req.query.mode === 'sell' ? 'sell' : 'buy';
  const near = typeof req.query.near === 'string' ? req.query.near.trim() : '';
  const radius = Math.min(Math.max(Number(req.query.radius ?? 60) || 60, 1), 250);
  const minPad = typeof req.query.minPad === 'string' ? req.query.minPad.trim() : '';
  const minQty = Math.max(Number(req.query.minQty ?? 1) || 1, 1);
  const maxLs = Number(req.query.maxLs ?? 0) || 0;
  const includeCarriers = req.query.includeCarriers !== 'false';
  const faction = typeof req.query.faction === 'string' ? req.query.faction.trim() : '';
  const limit = Math.min(Math.max(Number(req.query.limit ?? 25) || 25, 1), 50);

  try {
    const [comRows] = /^\d+$/.test(commodityParam)
      ? await pool.query('SELECT id, symbol, name FROM commodities WHERE id = ? LIMIT 1', [
          commodityParam,
        ])
      : await pool.query(
          'SELECT id, symbol, name FROM commodities WHERE symbol = ? OR name = ? OR name LIKE ? LIMIT 1',
          [commodityParam.toLowerCase(), commodityParam, `${escapeLike(commodityParam)}%`]
        );

    if (comRows.length === 0) {
      res.status(404).json({ error: `Commodity "${commodityParam}" not found` });
      return;
    }
    const commodity = { ...comRows[0], id: Number(comRows[0].id) };

    let origin = null;
    if (near) {
      origin = await resolveOriginSystem(near);
      if (!origin) {
        res.json({
          commodity,
          mode,
          origin: null,
          data: [],
          error: `Reference system "${near}" not found`,
        });
        return;
      }
    }

    const where = ['sm.commodity_id = ?'];
    const params = [];
    let selectDist = '';
    let havingSql = '';

    if (origin) {
      selectDist =
        ', ROUND(SQRT(POW(s.x - ?, 2) + POW(s.y - ?, 2) + POW(s.z - ?, 2)), 2) AS distance_ly';
      params.push(origin.x, origin.y, origin.z);
    }

    params.push(commodity.id);

    if (mode === 'buy') {
      where.push('sm.buy_price > 0 AND sm.stock >= ?');
      params.push(minQty);
    } else {
      where.push('sm.sell_price > 0 AND sm.demand >= ?');
      params.push(minQty);
    }

    if (!includeCarriers) {
      where.push('st.is_carrier = 0');
    }

    const padSql = padFilterSql(minPad);
    if (padSql) where.push(padSql);

    if (maxLs > 0) {
      where.push('(st.distance_ls IS NULL OR st.distance_ls <= ?)');
      params.push(maxLs);
    }

    if (faction) {
      where.push('f.name LIKE ?');
      params.push(`%${escapeLike(faction)}%`);
    }

    if (origin) {
      where.push('s.x BETWEEN ? AND ? AND s.y BETWEEN ? AND ? AND s.z BETWEEN ? AND ?');
      params.push(
        origin.x - radius,
        origin.x + radius,
        origin.y - radius,
        origin.y + radius,
        origin.z - radius,
        origin.z + radius
      );
      havingSql = 'HAVING distance_ly <= ?';
      params.push(radius);
    }

    const orderSql =
      mode === 'buy'
        ? 'ORDER BY sm.buy_price ASC, sm.stock DESC'
        : 'ORDER BY sm.sell_price DESC, sm.demand DESC';

    const sql = `SELECT sm.market_id, st.name AS station_name, st.station_type, st.is_carrier,
                        st.max_pad_size, st.distance_ls,
                        s.system_address, s.name AS system_name,
                        f.name AS controlling_faction,
                        sm.buy_price, sm.sell_price, sm.stock, sm.demand, sm.updated_at${selectDist}
                 FROM station_markets sm
                 INNER JOIN stations st ON st.market_id = sm.market_id
                 INNER JOIN systems s ON s.system_address = st.system_address
                 LEFT JOIN factions f ON f.id = st.controlling_faction_id
                 WHERE ${where.join(' AND ')}
                 ${havingSql}
                 ${orderSql}
                 LIMIT ?`;

    params.push(limit);
    const [rows] = await pool.query(sql, params);

    setPublicCache(res, 15, 30);
    res.json({
      commodity,
      mode,
      origin: origin ? { system_address: String(origin.system_address), name: origin.name } : null,
      radius: origin ? radius : null,
      data: rows.map((r) => ({
        ...r,
        is_carrier: Number(r.is_carrier ?? 0),
        buy_price: Number(r.buy_price ?? 0),
        sell_price: Number(r.sell_price ?? 0),
        stock: Number(r.stock ?? 0),
        demand: Number(r.demand ?? 0),
      })),
    });
  } catch (err) {
    console.error('[API] /api/markets/best error:', err.message);
    res.status(500).json({ error: 'Failed to search best market prices' });
  }
});

app.get('/api/markets/routes', async (req, res) => {
  const near = typeof req.query.near === 'string' && req.query.near.trim() ? req.query.near.trim() : 'Sol';
  const radius = Math.min(Math.max(Number(req.query.radius ?? 50) || 50, 5), 150);
  const maxHop = Math.min(Math.max(Number(req.query.maxHop ?? 40) || 40, 1), 150);
  const minPad = typeof req.query.minPad === 'string' ? req.query.minPad.trim() : 'L';
  const minQty = Math.max(Number(req.query.minQty ?? 100) || 100, 1);
  const maxLs = Number(req.query.maxLs ?? 0) || 0;
  const includeCarriers = req.query.includeCarriers !== 'false';
  const commodityParam = typeof req.query.commodity === 'string' ? req.query.commodity.trim() : '';
  const sellFaction = typeof req.query.sellFaction === 'string' ? req.query.sellFaction.trim() : '';
  const minProfit = Math.max(Number(req.query.minProfit ?? 1000) || 1000, 1);
  const cargo = Math.min(Math.max(Number(req.query.cargo ?? 720) || 720, 1), 2000);
  const limit = Math.min(Math.max(Number(req.query.limit ?? 25) || 25, 1), 40);

  try {
    const origin = await resolveOriginSystem(near);
    if (!origin) {
      res.json({ origin: null, data: [], error: `Reference system "${near}" not found` });
      return;
    }

    let commodityIdFilter = null;
    if (commodityParam) {
      const [comRows] = /^\d+$/.test(commodityParam)
        ? await pool.query('SELECT id FROM commodities WHERE id = ? LIMIT 1', [commodityParam])
        : await pool.query(
            'SELECT id FROM commodities WHERE symbol = ? OR name = ? OR name LIKE ? LIMIT 1',
            [commodityParam.toLowerCase(), commodityParam, `${escapeLike(commodityParam)}%`]
          );
      if (comRows.length === 0) {
        res.json({
          origin: { system_address: String(origin.system_address), name: origin.name },
          data: [],
          error: `Commodity "${commodityParam}" not found`,
        });
        return;
      }
      commodityIdFilter = Number(comRows[0].id);
    }

    const where = [
      's.x BETWEEN ? AND ? AND s.y BETWEEN ? AND ? AND s.z BETWEEN ? AND ?',
      '((sm.buy_price > 0 AND sm.stock >= ?) OR (sm.sell_price > 0 AND sm.demand >= ?))',
    ];
    const params = [
      origin.x - radius,
      origin.x + radius,
      origin.y - radius,
      origin.y + radius,
      origin.z - radius,
      origin.z + radius,
      minQty,
      minQty,
    ];

    if (!includeCarriers) where.push('st.is_carrier = 0');
    const padSql = padFilterSql(minPad);
    if (padSql) where.push(padSql);
    if (maxLs > 0) {
      where.push('(st.distance_ls IS NULL OR st.distance_ls <= ?)');
      params.push(maxLs);
    }
    if (commodityIdFilter !== null) {
      where.push('sm.commodity_id = ?');
      params.push(commodityIdFilter);
    }

    const [rows] = await pool.query(
      `SELECT sm.market_id, sm.commodity_id, c.symbol, c.name AS commodity_name,
              sm.buy_price, sm.sell_price, sm.stock, sm.demand, sm.updated_at,
              st.name AS station_name, st.station_type, st.is_carrier,
              st.max_pad_size, st.distance_ls,
              s.system_address, s.name AS system_name, s.x, s.y, s.z,
              f.name AS controlling_faction
       FROM station_markets sm
       INNER JOIN commodities c ON c.id = sm.commodity_id
       INNER JOIN stations st ON st.market_id = sm.market_id
       INNER JOIN systems s ON s.system_address = st.system_address
       LEFT JOIN factions f ON f.id = st.controlling_faction_id
       WHERE ${where.join(' AND ')}
       LIMIT 15000`,
      params
    );

    const byCommodity = new Map();
    const sellFactionLower = sellFaction.toLowerCase();

    for (const r of rows) {
      const dx = Number(r.x) - Number(origin.x);
      const dy = Number(r.y) - Number(origin.y);
      const dz = Number(r.z) - Number(origin.z);
      if (Math.sqrt(dx * dx + dy * dy + dz * dz) > radius) continue;

      const cid = Number(r.commodity_id);
      let bucket = byCommodity.get(cid);
      if (!bucket) {
        bucket = { id: cid, symbol: r.symbol, name: r.commodity_name, buys: [], sells: [] };
        byCommodity.set(cid, bucket);
      }

      const buyPrice = Number(r.buy_price ?? 0);
      const sellPrice = Number(r.sell_price ?? 0);
      const stock = Number(r.stock ?? 0);
      const demand = Number(r.demand ?? 0);

      if (buyPrice > 0 && stock >= minQty) {
        bucket.buys.push({ ...r, buy_price: buyPrice, stock, is_carrier: Number(r.is_carrier ?? 0) });
      }
      if (sellPrice > 0 && demand >= minQty) {
        if (
          !sellFactionLower ||
          String(r.controlling_faction ?? '')
            .toLowerCase()
            .includes(sellFactionLower)
        ) {
          bucket.sells.push({
            ...r,
            sell_price: sellPrice,
            demand,
            is_carrier: Number(r.is_carrier ?? 0),
          });
        }
      }
    }

    const routes = [];
    const maxHopSq = maxHop * maxHop;

    for (const bucket of byCommodity.values()) {
      if (bucket.buys.length === 0 || bucket.sells.length === 0) continue;
      bucket.buys.sort((a, b) => a.buy_price - b.buy_price);
      bucket.sells.sort((a, b) => b.sell_price - a.sell_price);

      const topBuys = bucket.buys.slice(0, 12);
      const topSells = bucket.sells.slice(0, 12);

      for (const b of topBuys) {
        for (const s of topSells) {
          if (String(b.market_id) === String(s.market_id)) continue;
          const profitPerTon = s.sell_price - b.buy_price;
          if (profitPerTon < minProfit) break;

          const dx = Number(b.x) - Number(s.x);
          const dy = Number(b.y) - Number(s.y);
          const dz = Number(b.z) - Number(s.z);
          const distSq = dx * dx + dy * dy + dz * dz;
          if (distSq > maxHopSq) continue;

          const hopLy = Number(Math.sqrt(distSq).toFixed(2));
          const maxUnits = Math.min(cargo, b.stock, s.demand);
          routes.push({
            commodity_id: bucket.id,
            commodity_symbol: bucket.symbol,
            commodity_name: bucket.name,
            profit_per_ton: profitPerTon,
            total_profit: profitPerTon * maxUnits,
            units: maxUnits,
            hop_ly: hopLy,
            buy: {
              market_id: String(b.market_id),
              station_name: b.station_name,
              station_type: b.station_type,
              is_carrier: b.is_carrier,
              max_pad_size: b.max_pad_size,
              distance_ls: b.distance_ls,
              system_address: String(b.system_address),
              system_name: b.system_name,
              controlling_faction: b.controlling_faction,
              price: b.buy_price,
              stock: b.stock,
              updated_at: b.updated_at,
            },
            sell: {
              market_id: String(s.market_id),
              station_name: s.station_name,
              station_type: s.station_type,
              is_carrier: s.is_carrier,
              max_pad_size: s.max_pad_size,
              distance_ls: s.distance_ls,
              system_address: String(s.system_address),
              system_name: s.system_name,
              controlling_faction: s.controlling_faction,
              price: s.sell_price,
              demand: s.demand,
              updated_at: s.updated_at,
            },
          });
        }
      }
    }

    routes.sort((a, b) => b.profit_per_ton - a.profit_per_ton || a.hop_ly - b.hop_ly);

    setPublicCache(res, 15, 30);
    res.json({
      origin: { system_address: String(origin.system_address), name: origin.name },
      radius,
      maxHop,
      cargo,
      data: routes.slice(0, limit),
    });
  } catch (err) {
    console.error('[API] /api/markets/routes error:', err.message);
    res.status(500).json({ error: 'Failed to compute trade routes' });
  }
});

// --- Auth (Username + Password + ASTERLYTH Signup Verification, no email) ---

const USERNAME_RE = /^[a-zA-Z0-9 _.-]{3,32}$/;

app.get('/api/auth/config', (_req, res) => {
  setPublicCache(res, 300, 600);
  res.json({
    asterlythBaseUrl: ASTERLYTH_BASE_URL,
    asterlythSiteKey: ASTERLYTH_SITE_KEY,
  });
});

app.get('/api/auth/me', async (req, res) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.json({ user: null, claims: [] });
      return;
    }
    const [claims] = await pool.query(
      `SELECT cc.market_id, cc.callsign, cc.status, cc.challenge_commodity,
              cc.challenge_price, cc.verified_at, s.name AS system_name
       FROM carrier_claims cc
       LEFT JOIN stations st ON st.market_id = cc.market_id
       LEFT JOIN systems s ON s.system_address = st.system_address
       WHERE cc.user_id = ?
       ORDER BY cc.created_at DESC`,
      [user.id]
    );
    res.json({
      user,
      claims: claims.map((c) => ({
        ...c,
        challenge_price: Number(c.challenge_price),
      })),
    });
  } catch (err) {
    console.error('[API] /api/auth/me error:', err.message);
    res.status(500).json({ error: 'Failed to load session' });
  }
});

let recoveryTablesReady = false;
async function ensureRecoveryTables() {
  if (recoveryTablesReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_recovery_keys (
      user_id INT UNSIGNED NOT NULL,
      key_hash CHAR(64) NOT NULL,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (user_id),
      UNIQUE KEY uq_recovery_key_hash (key_hash),
      CONSTRAINT fk_recovery_keys_user
        FOREIGN KEY (user_id) REFERENCES users (id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS carrier_recovery_challenges (
      id CHAR(32) NOT NULL,
      user_id INT UNSIGNED NOT NULL,
      market_id BIGINT UNSIGNED NOT NULL,
      callsign VARCHAR(128) NOT NULL,
      challenge_commodity VARCHAR(64) NOT NULL,
      challenge_price INT UNSIGNED NOT NULL,
      expires_at DATETIME(3) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      KEY idx_carrier_recovery_expires (expires_at),
      CONSTRAINT fk_carrier_recovery_user
        FOREIGN KEY (user_id) REFERENCES users (id)
        ON DELETE CASCADE,
      CONSTRAINT fk_carrier_recovery_station
        FOREIGN KEY (market_id) REFERENCES stations (market_id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  recoveryTablesReady = true;
}

async function issueRecoveryKey(userId) {
  await ensureRecoveryTables();
  const recoveryKey = generateRecoveryKey();
  const keyHash = sha256Hex(normalizeRecoveryKey(recoveryKey));
  await pool.query(
    `INSERT INTO user_recovery_keys (user_id, key_hash)
     VALUES (?, ?)
     ON DUPLICATE KEY UPDATE key_hash = VALUES(key_hash), updated_at = UTC_TIMESTAMP(3)`,
    [userId, keyHash]
  );
  return recoveryKey;
}

app.post('/api/auth/signup', async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const asterlythToken =
    typeof req.body?.asterlythToken === 'string' ? req.body.asterlythToken.trim() : '';
  const acceptedTerms = req.body?.acceptedTerms === true;

  if (!acceptedTerms) {
    res.status(400).json({ error: 'You must accept the Terms of Use and Privacy Policy.' });
    return;
  }

  if (!USERNAME_RE.test(username)) {
    res.status(400).json({
      error: 'CMDR name must be 3–32 characters (letters, numbers, spaces, _, ., -).',
    });
    return;
  }
  if (password.length < 8 || password.length > 128) {
    res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
    return;
  }

  const check = await verifyAsterlythToken(asterlythToken, username);
  if (!check.ok) {
    res.status(check.statusCode ?? 403).json({ error: check.error, status: check.status });
    return;
  }

  try {
    const passwordHash = await hashPassword(password);
    const [result] = await pool.query(
      'INSERT INTO users (username, password_hash, asterlyth_status) VALUES (?, ?, ?)',
      [username, passwordHash, check.status ?? 'passed']
    );
    const userId = Number(result.insertId);
    const [rawToken, recoveryKey] = await Promise.all([
      createSession(userId),
      issueRecoveryKey(userId),
    ]);
    setSessionCookie(req, res, rawToken);
    res.status(201).json({
      user: { id: userId, username, asterlyth_status: check.status ?? 'passed' },
      recoveryKey,
    });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      res.status(409).json({ error: 'That CMDR name is already registered.' });
      return;
    }
    console.error('[API] /api/auth/signup error:', err.message);
    res.status(500).json({ error: 'Failed to create account' });
  }
});

app.post('/api/auth/recovery-key/regenerate', requireAuth, async (req, res) => {
  try {
    const recoveryKey = await issueRecoveryKey(req.user.id);
    res.json({ recoveryKey });
  } catch (err) {
    console.error('[API] /api/auth/recovery-key/regenerate error:', err.message);
    res.status(500).json({ error: 'Failed to generate recovery key' });
  }
});

app.post('/api/auth/recover/key', async (req, res) => {
  const rawKey = typeof req.body?.recoveryKey === 'string' ? req.body.recoveryKey.trim() : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  const normalized = normalizeRecoveryKey(rawKey);

  if (normalized.length < 16) {
    res.status(400).json({ error: 'Enter a valid Ornis Recovery Key (e.g. ORNIS-XXXX-XXXX-XXXX-XXXX).' });
    return;
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    res.status(400).json({ error: 'New password must be between 8 and 128 characters.' });
    return;
  }

  try {
    await ensureRecoveryTables();
    const keyHash = sha256Hex(normalized);
    const [rows] = await pool.query(
      `SELECT u.id, u.username, u.asterlyth_status
       FROM user_recovery_keys rk
       INNER JOIN users u ON u.id = rk.user_id
       WHERE rk.key_hash = ?
       LIMIT 1`,
      [keyHash]
    );
    if (rows.length === 0) {
      res.status(401).json({ error: 'Invalid or already used Recovery Key.' });
      return;
    }

    const user = rows[0];
    const userId = Number(user.id);
    const newHash = await hashPassword(newPassword);

    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, userId]);
    await pool.query('DELETE FROM sessions WHERE user_id = ?', [userId]);

    const [rawToken, nextRecoveryKey] = await Promise.all([
      createSession(userId),
      issueRecoveryKey(userId),
    ]);
    setSessionCookie(req, res, rawToken);

    res.json({
      user: {
        id: userId,
        username: String(user.username),
        asterlyth_status: String(user.asterlyth_status),
      },
      recoveryKey: nextRecoveryKey,
    });
  } catch (err) {
    console.error('[API] /api/auth/recover/key error:', err.message);
    res.status(500).json({ error: 'Account recovery failed' });
  }
});

app.post('/api/auth/recover/carrier/start', async (req, res) => {
  const callsign = typeof req.body?.callsign === 'string' ? req.body.callsign.trim().toUpperCase() : '';
  if (!callsign || callsign.length < 3 || callsign.length > 32) {
    res.status(400).json({ error: 'Enter your Fleet Carrier callsign (e.g. K4V-91B).' });
    return;
  }

  try {
    await ensureRecoveryTables();
    const [rows] = await pool.query(
      `SELECT cc.market_id, cc.user_id, COALESCE(st.name, cc.callsign) AS callsign
       FROM carrier_claims cc
       LEFT JOIN stations st ON st.market_id = cc.market_id
       WHERE cc.status = 'verified' AND (UPPER(cc.callsign) = ? OR UPPER(st.name) = ?)
       LIMIT 1`,
      [callsign, callsign]
    );
    if (rows.length === 0) {
      res.status(404).json({
        error: 'No EDDN-verified Fleet Carrier account found for that callsign.',
      });
      return;
    }

    const claim = rows[0];
    const recoveryId = crypto.randomBytes(16).toString('hex');
    const challengeCommodity = 'biowaste';
    const challengePrice = 2101 + Math.floor(Math.random() * 799);
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

    await pool.query('DELETE FROM carrier_recovery_challenges WHERE expires_at <= UTC_TIMESTAMP()');
    await pool.query(
      `INSERT INTO carrier_recovery_challenges
         (id, user_id, market_id, callsign, challenge_commodity, challenge_price, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        recoveryId,
        Number(claim.user_id),
        String(claim.market_id),
        claim.callsign,
        challengeCommodity,
        challengePrice,
        expiresAt,
      ]
    );

    res.status(201).json({
      recoveryId,
      callsign: claim.callsign,
      challenge_commodity: challengeCommodity,
      challenge_price: challengePrice,
      expires_at: expiresAt,
    });
  } catch (err) {
    console.error('[API] /api/auth/recover/carrier/start error:', err.message);
    res.status(500).json({ error: 'Failed to start carrier recovery challenge' });
  }
});

app.post('/api/auth/recover/carrier/complete', async (req, res) => {
  const recoveryId = typeof req.body?.recoveryId === 'string' ? req.body.recoveryId.trim() : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

  if (!/^[a-f0-9]{32}$/i.test(recoveryId)) {
    res.status(400).json({ error: 'Invalid recovery challenge ID.' });
    return;
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    res.status(400).json({ error: 'New password must be between 8 and 128 characters.' });
    return;
  }

  try {
    await ensureRecoveryTables();
    const [challenges] = await pool.query(
      `SELECT crc.*, u.username, u.asterlyth_status
       FROM carrier_recovery_challenges crc
       INNER JOIN users u ON u.id = crc.user_id
       WHERE crc.id = ? AND crc.expires_at > UTC_TIMESTAMP()
       LIMIT 1`,
      [recoveryId]
    );
    if (challenges.length === 0) {
      res.status(404).json({ error: 'Recovery challenge expired or not found. Start a new one.' });
      return;
    }

    const ch = challenges[0];
    const [match] = await pool.query(
      `SELECT 1
       FROM station_markets sm
       INNER JOIN commodities c ON c.id = sm.commodity_id
       WHERE sm.market_id = ?
         AND c.symbol = ?
         AND (sm.buy_price = ? OR sm.sell_price = ?)
       LIMIT 1`,
      [ch.market_id, ch.challenge_commodity, ch.challenge_price, ch.challenge_price]
    );

    if (match.length === 0) {
      res.status(400).json({
        error: `EDDN hasn't reported ${ch.challenge_commodity} at ${ch.challenge_price} Cr on ${ch.callsign} yet. Open your carrier market in-game with EDMC/EDDiscovery running, then try again.`,
      });
      return;
    }

    const userId = Number(ch.user_id);
    const newHash = await hashPassword(newPassword);
    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, userId]);
    await pool.query('DELETE FROM sessions WHERE user_id = ?', [userId]);
    await pool.query('DELETE FROM carrier_recovery_challenges WHERE id = ?', [recoveryId]);

    const [rawToken, nextRecoveryKey] = await Promise.all([
      createSession(userId),
      issueRecoveryKey(userId),
    ]);
    setSessionCookie(req, res, rawToken);

    res.json({
      user: {
        id: userId,
        username: String(ch.username),
        asterlyth_status: String(ch.asterlyth_status),
      },
      recoveryKey: nextRecoveryKey,
    });
  } catch (err) {
    console.error('[API] /api/auth/recover/carrier/complete error:', err.message);
    res.status(500).json({ error: 'Carrier recovery verification failed' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!username || !password) {
    res.status(400).json({ error: 'Username and password are required.' });
    return;
  }

  try {
    const [rows] = await pool.query(
      'SELECT id, username, password_hash, asterlyth_status FROM users WHERE username = ? LIMIT 1',
      [username]
    );
    if (rows.length === 0) {
      res.status(401).json({ error: 'Invalid CMDR name or password.' });
      return;
    }
    const user = rows[0];
    const ok = await verifyPassword(password, user.password_hash);
    if (!ok) {
      res.status(401).json({ error: 'Invalid CMDR name or password.' });
      return;
    }

    const rawToken = await createSession(Number(user.id));
    setSessionCookie(req, res, rawToken);
    res.json({
      user: {
        id: Number(user.id),
        username: String(user.username),
        asterlyth_status: String(user.asterlyth_status),
      },
    });
  } catch (err) {
    console.error('[API] /api/auth/login error:', err.message);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const cookies = parseCookies(req.headers.cookie);
    await deleteSession(cookies.ornis_session);
    clearSessionCookie(req, res);
    res.json({ ok: true });
  } catch (err) {
    console.error('[API] /api/auth/logout error:', err.message);
    res.status(500).json({ error: 'Logout failed' });
  }
});

app.delete('/api/auth/account', requireAuth, async (req, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) {
    res.status(400).json({ error: 'Password confirmation is required to delete your account.' });
    return;
  }

  try {
    const [rows] = await pool.query('SELECT password_hash FROM users WHERE id = ? LIMIT 1', [
      req.user.id,
    ]);
    if (rows.length === 0) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }
    const ok = await verifyPassword(password, rows[0].password_hash);
    if (!ok) {
      res.status(401).json({ error: 'Incorrect password.' });
      return;
    }

    await pool.query('DELETE FROM users WHERE id = ?', [req.user.id]);
    clearSessionCookie(req, res);
    res.json({ ok: true });
  } catch (err) {
    console.error('[API] /api/auth/account DELETE error:', err.message);
    res.status(500).json({ error: 'Failed to delete account' });
  }
});

// --- Fleet Carrier Public API, Search, Ownership Verification & Commodity Promotions ---

app.get('/api/carriers', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const near = typeof req.query.near === 'string' ? req.query.near.trim() : '';
  const commodity = typeof req.query.commodity === 'string' ? req.query.commodity.trim() : '';
  const sort = typeof req.query.sort === 'string' ? req.query.sort.trim() : '';
  const hasMarket = req.query.hasMarket === 'true' || req.query.hasMarket === '1';
  const verifiedOnly = req.query.verified === 'true' || req.query.verified === '1';
  const radius = Math.min(Math.max(Number(req.query.radius ?? 60) || 60, 1), 500);
  const { limit, offset } = parsePagination(req.query, 25, 100);

  const cacheKey =
    !q && !near && !commodity && !hasMarket && !verifiedOnly && offset === 0
      ? `carriers:default:${sort || 'updated'}:${limit}`
      : null;
  if (cacheKey) {
    const cached = getCached(cacheKey);
    if (cached) {
      setPublicCache(res, 10, 15);
      res.json(cached);
      return;
    }
  }

  try {
    let origin = null;
    if (near) {
      const [originRows] = await pool.query(
        'SELECT system_address, name, x, y, z FROM systems WHERE name = ? LIMIT 1',
        [near]
      );
      if (originRows.length === 0) {
        const [prefixRows] = await pool.query(
          'SELECT system_address, name, x, y, z FROM systems WHERE name LIKE ? ORDER BY population DESC LIMIT 1',
          [`${escapeLike(near)}%`]
        );
        origin = prefixRows[0] ?? null;
      } else {
        origin = originRows[0];
      }

      if (!origin) {
        res.json({
          data: [],
          origin: null,
          offset,
          limit,
          hasMore: false,
          error: `Reference system "${near}" not found`,
        });
        return;
      }
    }

    const where = ['st.is_carrier = 1'];
    const params = [];
    let selectDist = '';
    let havingSql = '';

    if (origin) {
      selectDist =
        ', ROUND(SQRT(POW(s.x - ?, 2) + POW(s.y - ?, 2) + POW(s.z - ?, 2)), 2) AS distance_ly';
      params.push(origin.x, origin.y, origin.z);
    }

    if (q) {
      where.push('(st.name LIKE ? OR s.name LIKE ?)');
      const esc = `%${escapeLike(q)}%`;
      params.push(esc, esc);
    }

    if (origin) {
      where.push('s.x BETWEEN ? AND ? AND s.y BETWEEN ? AND ? AND s.z BETWEEN ? AND ?');
      params.push(
        origin.x - radius,
        origin.x + radius,
        origin.y - radius,
        origin.y + radius,
        origin.z - radius,
        origin.z + radius
      );
      havingSql = 'HAVING distance_ly <= ?';
    }

    if (commodity) {
      where.push(
        `EXISTS (
           SELECT 1
           FROM station_markets smc
           INNER JOIN commodities c ON c.id = smc.commodity_id
           WHERE smc.market_id = st.market_id
             AND (c.symbol = ? OR c.name LIKE ?)
             AND (smc.stock > 0 OR smc.demand > 0)
         )`
      );
      params.push(commodity.toLowerCase(), `%${escapeLike(commodity)}%`);
    }

    if (hasMarket) {
      where.push(
        'EXISTS (SELECT 1 FROM station_markets smm WHERE smm.market_id = st.market_id AND (smm.stock > 0 OR smm.demand > 0))'
      );
    }

    if (verifiedOnly) {
      where.push("cc.status = 'verified'");
    }

    let orderSql = origin ? 'ORDER BY distance_ly ASC, st.updated_at DESC' : 'ORDER BY st.updated_at DESC';
    if (sort === 'items') orderSql = 'ORDER BY market_items DESC, st.updated_at DESC';
    else if (sort === 'name') orderSql = 'ORDER BY st.name ASC';
    else if (sort === 'updated') orderSql = 'ORDER BY st.updated_at DESC';
    else if (sort === 'distance' && origin) orderSql = 'ORDER BY distance_ly ASC, st.updated_at DESC';

    if (origin) params.push(radius);
    params.push(limit + 1, offset);

    const [rows] = await pool.query(
      `SELECT st.market_id, st.name, st.max_pad_size, st.distance_ls, st.updated_at,
              s.system_address, s.name AS system_name, s.x, s.y, s.z,
              (cc.status = 'verified') AS verified,
              (SELECT COUNT(*) FROM station_markets sm WHERE sm.market_id = st.market_id AND (sm.stock > 0 OR sm.demand > 0)) AS market_items,
              (SELECT COUNT(*) FROM carrier_promotions cp WHERE cp.market_id = st.market_id AND cp.expires_at > UTC_TIMESTAMP()) AS active_promotions
              ${selectDist}
       FROM stations st
       INNER JOIN systems s ON s.system_address = st.system_address
       LEFT JOIN carrier_claims cc ON cc.market_id = st.market_id
       WHERE ${where.join(' AND ')}
       ${havingSql}
       ${orderSql}
       LIMIT ? OFFSET ?`,
      params
    );

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const payload = {
      ...(origin
        ? { origin: { system_address: String(origin.system_address), name: origin.name }, radius }
        : {}),
      offset,
      limit,
      hasMore,
      data: pageRows.map((r) => ({
        market_id: String(r.market_id),
        name: r.name,
        system_address: String(r.system_address),
        system_name: r.system_name,
        x: Number(r.x),
        y: Number(r.y),
        z: Number(r.z),
        ...(r.distance_ly !== undefined ? { distance_ly: Number(r.distance_ly) } : {}),
        distance_ls: r.distance_ls !== null ? Number(r.distance_ls) : null,
        max_pad_size: r.max_pad_size || 'L',
        market_items: Number(r.market_items ?? 0),
        active_promotions: Number(r.active_promotions ?? 0),
        verified: Boolean(Number(r.verified ?? 0)),
        updated_at: r.updated_at,
      })),
    };

    if (cacheKey) setCached(cacheKey, payload, 15000);
    setPublicCache(res, 10, 15);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/carriers error:', err.message);
    res.status(500).json({ error: 'Failed to load Fleet Carriers' });
  }
});

app.get('/api/carriers/search', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const limit = Math.min(Math.max(Number(req.query.limit ?? 20) || 20, 1), 40);

  try {
    const where = ['st.is_carrier = 1'];
    const params = [];
    if (q) {
      where.push('(st.name LIKE ? OR s.name LIKE ?)');
      const esc = `%${escapeLike(q)}%`;
      params.push(esc, esc);
    }
    params.push(limit);

    const [rows] = await pool.query(
      `SELECT st.market_id, st.name, st.updated_at,
              s.system_address, s.name AS system_name,
              cc.status AS claim_status, cc.user_id AS claimed_by_user_id,
              (SELECT COUNT(*) FROM station_markets sm WHERE sm.market_id = st.market_id) AS market_items
       FROM stations st
       INNER JOIN systems s ON s.system_address = st.system_address
       LEFT JOIN carrier_claims cc ON cc.market_id = st.market_id
       WHERE ${where.join(' AND ')}
       ORDER BY market_items DESC, st.updated_at DESC
       LIMIT ?`,
      params
    );

    res.json({
      data: rows.map((r) => ({
        ...r,
        claimed_by_user_id: r.claimed_by_user_id ? Number(r.claimed_by_user_id) : null,
        market_items: Number(r.market_items ?? 0),
      })),
    });
  } catch (err) {
    console.error('[API] /api/carriers/search error:', err.message);
    res.status(500).json({ error: 'Failed to search Fleet Carriers' });
  }
});

app.get('/api/carriers/:id', async (req, res) => {
  const id = String(req.params.id ?? '').trim();
  if (!id || id.length > 64) {
    res.status(400).json({ error: 'Valid carrier market_id or callsign is required' });
    return;
  }

  try {
    const isNumeric = /^\d+$/.test(id);
    const [carrierRows] = await pool.query(
      `SELECT st.market_id, st.name, st.station_type, st.max_pad_size, st.distance_ls, st.updated_at,
              s.system_address, s.name AS system_name, s.x, s.y, s.z,
              (cc.status = 'verified') AS verified
       FROM stations st
       INNER JOIN systems s ON s.system_address = st.system_address
       LEFT JOIN carrier_claims cc ON cc.market_id = st.market_id
       WHERE st.is_carrier = 1 AND ${isNumeric ? 'st.market_id = ?' : 'st.name = ?'}
       ORDER BY st.updated_at DESC
       LIMIT 1`,
      [id]
    );

    if (carrierRows.length === 0) {
      res.status(404).json({ error: 'Fleet Carrier not found' });
      return;
    }

    const c = carrierRows[0];
    await ensureCarrierSettingsTable();
    const [marketRows, promoRows, settingsRows, eddnMetaRows] = await Promise.all([
      pool.query(
        `SELECT sm.commodity_id, c.symbol, c.name, sm.buy_price, sm.sell_price, sm.stock, sm.demand, sm.updated_at
         FROM station_markets sm
         INNER JOIN commodities c ON c.id = sm.commodity_id
         WHERE sm.market_id = ?
           AND (sm.stock > 0 OR sm.demand > 0)
         ORDER BY c.name ASC`,
        [c.market_id]
      ),
      pool.query(
        `SELECT cp.id, u.username, cp.commodity_id, c.symbol AS commodity_symbol, c.name AS commodity_name,
                cp.order_type, cp.note, cp.expires_at, cp.created_at
         FROM carrier_promotions cp
         INNER JOIN users u ON u.id = cp.user_id
         INNER JOIN commodities c ON c.id = cp.commodity_id
         WHERE cp.market_id = ? AND cp.expires_at > UTC_TIMESTAMP()
         ORDER BY cp.created_at DESC`,
        [c.market_id]
      ),
      pool.query(
        `SELECT display_name, docking_access, notorious_allowed, tariff_pct, services,
                squadron_tag, jump_destination, jump_eta, public_note, is_public, updated_at
         FROM carrier_settings
         WHERE market_id = ? AND is_public = 1
         LIMIT 1`,
        [c.market_id]
      ),
      pool.query(
        'SELECT services FROM carrier_eddn_meta WHERE market_id = ? LIMIT 1',
        [c.market_id]
      ),
    ]);

    const sRow = settingsRows[0][0] ?? null;
    const eddnServices = parseJsonArray(eddnMetaRows[0][0]?.services);
    const publicSettings = sRow
      ? {
          display_name: sRow.display_name || '',
          docking_access: sRow.docking_access || 'all',
          notorious_allowed: Boolean(Number(sRow.notorious_allowed ?? 1)),
          tariff_pct: Number(sRow.tariff_pct ?? 0),
          services: eddnServices.length > 0 ? eddnServices : parseJsonArray(sRow.services),
          squadron_tag: sRow.squadron_tag || '',
          jump_destination: sRow.jump_destination || '',
          jump_eta: sRow.jump_eta || '',
          public_note: sRow.public_note || '',
          updated_at: sRow.updated_at,
        }
      : null;

    setPublicCache(res, 10, 15);
    res.json({
      carrier: {
        market_id: String(c.market_id),
        name: c.name,
        station_type: c.station_type || 'FleetCarrier',
        system_address: String(c.system_address),
        system_name: c.system_name,
        x: Number(c.x),
        y: Number(c.y),
        z: Number(c.z),
        distance_ls: c.distance_ls !== null ? Number(c.distance_ls) : null,
        max_pad_size: c.max_pad_size || 'L',
        services: eddnServices,
        verified: Boolean(Number(c.verified ?? 0)),
        updated_at: c.updated_at,
      },
      settings: publicSettings,
      market: marketRows[0].map((m) => ({
        commodity_id: Number(m.commodity_id),
        symbol: m.symbol,
        name: m.name,
        buy_price: Number(m.buy_price ?? 0),
        sell_price: Number(m.sell_price ?? 0),
        stock: Number(m.stock ?? 0),
        demand: Number(m.demand ?? 0),
        updated_at: m.updated_at,
      })),
      promotions: promoRows[0].map((p) => ({
        ...p,
        id: Number(p.id),
        commodity_id: Number(p.commodity_id),
      })),
    });
  } catch (err) {
    console.error('[API] /api/carriers/:id error:', err.message);
    res.status(500).json({ error: 'Failed to load Fleet Carrier details' });
  }
});

app.post('/api/carriers/claim', requireAuth, async (req, res) => {
  const marketId = String(req.body?.market_id ?? '').trim();
  if (!/^\d+$/.test(marketId)) {
    res.status(400).json({ error: 'Valid carrier market_id is required.' });
    return;
  }

  try {
    const [stRows] = await pool.query(
      'SELECT market_id, name, is_carrier FROM stations WHERE market_id = ? LIMIT 1',
      [marketId]
    );
    if (stRows.length === 0 || Number(stRows[0].is_carrier) !== 1) {
      res.status(404).json({ error: 'Fleet Carrier not found in EDDN data yet.' });
      return;
    }

    const [existing] = await pool.query(
      'SELECT user_id, status, challenge_commodity, challenge_price FROM carrier_claims WHERE market_id = ? LIMIT 1',
      [marketId]
    );

    if (
      existing.length > 0 &&
      existing[0].status === 'verified' &&
      Number(existing[0].user_id) !== req.user.id
    ) {
      res.status(409).json({ error: 'This Fleet Carrier is already verified by another CMDR.' });
      return;
    }

    if (existing.length > 0 && Number(existing[0].user_id) === req.user.id) {
      res.json({
        claim: {
          market_id: marketId,
          callsign: stRows[0].name,
          status: existing[0].status,
          challenge_commodity: existing[0].challenge_commodity,
          challenge_price: Number(existing[0].challenge_price),
        },
      });
      return;
    }

    // Generate a unique EDDN Market Price Challenge (random price between 1101 and 1899 Cr for Biowaste)
    const challengeCommodity = 'biowaste';
    const challengePrice = 1101 + Math.floor(Math.random() * 799);

    await pool.query(
      `INSERT INTO carrier_claims (market_id, user_id, callsign, status, challenge_commodity, challenge_price)
       VALUES (?, ?, ?, 'pending', ?, ?)
       ON DUPLICATE KEY UPDATE
         user_id = VALUES(user_id),
         callsign = VALUES(callsign),
         status = 'pending',
         challenge_commodity = VALUES(challenge_commodity),
         challenge_price = VALUES(challenge_price),
         verified_at = NULL`,
      [marketId, req.user.id, stRows[0].name, challengeCommodity, challengePrice]
    );

    res.status(201).json({
      claim: {
        market_id: marketId,
        callsign: stRows[0].name,
        status: 'pending',
        challenge_commodity: challengeCommodity,
        challenge_price: challengePrice,
      },
    });
  } catch (err) {
    console.error('[API] /api/carriers/claim error:', err.message);
    res.status(500).json({ error: 'Failed to initiate carrier claim' });
  }
});

app.post('/api/carriers/verify', requireAuth, async (req, res) => {
  const marketId = String(req.body?.market_id ?? '').trim();
  if (!/^\d+$/.test(marketId)) {
    res.status(400).json({ error: 'Valid carrier market_id is required.' });
    return;
  }

  try {
    const [claims] = await pool.query(
      'SELECT * FROM carrier_claims WHERE market_id = ? AND user_id = ? LIMIT 1',
      [marketId, req.user.id]
    );
    if (claims.length === 0) {
      res.status(404).json({ error: 'No pending ownership claim found for this carrier.' });
      return;
    }
    const claim = claims[0];
    if (claim.status === 'verified') {
      res.json({ verified: true, status: 'verified' });
      return;
    }

    const [match] = await pool.query(
      `SELECT sm.buy_price, sm.sell_price, sm.updated_at
       FROM station_markets sm
       INNER JOIN commodities c ON c.id = sm.commodity_id
       WHERE sm.market_id = ?
         AND c.symbol = ?
         AND (sm.buy_price = ? OR sm.sell_price = ?)
       LIMIT 1`,
      [marketId, claim.challenge_commodity, claim.challenge_price, claim.challenge_price]
    );

    if (match.length === 0) {
      res.status(400).json({
        verified: false,
        error: `EDDN hasn't reported ${claim.challenge_commodity} at ${claim.challenge_price} Cr on ${claim.callsign} yet. Open your carrier market in-game with EDMC/EDDiscovery running, then try again.`,
      });
      return;
    }

    await pool.query(
      "UPDATE carrier_claims SET status = 'verified', verified_at = UTC_TIMESTAMP(3) WHERE market_id = ?",
      [marketId]
    );

    res.json({ verified: true, status: 'verified' });
  } catch (err) {
    console.error('[API] /api/carriers/verify error:', err.message);
    res.status(500).json({ error: 'Verification check failed' });
  }
});

let carrierSettingsReady = false;
async function ensureCarrierSettingsTable() {
  if (carrierSettingsReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS carrier_settings (
      market_id BIGINT UNSIGNED NOT NULL,
      user_id INT UNSIGNED NOT NULL,
      display_name VARCHAR(96) DEFAULT '',
      docking_access VARCHAR(24) NOT NULL DEFAULT 'all',
      notorious_allowed TINYINT(1) NOT NULL DEFAULT 1,
      tariff_pct TINYINT UNSIGNED NOT NULL DEFAULT 0,
      services JSON DEFAULT NULL,
      squadron_tag VARCHAR(16) DEFAULT '',
      jump_destination VARCHAR(128) DEFAULT '',
      jump_eta VARCHAR(64) DEFAULT '',
      public_note VARCHAR(280) DEFAULT '',
      is_public TINYINT(1) NOT NULL DEFAULT 1,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (market_id),
      KEY idx_carrier_settings_user (user_id),
      CONSTRAINT fk_carrier_settings_station
        FOREIGN KEY (market_id) REFERENCES stations (market_id)
        ON DELETE CASCADE,
      CONSTRAINT fk_carrier_settings_user
        FOREIGN KEY (user_id) REFERENCES users (id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS carrier_eddn_meta (
      market_id BIGINT UNSIGNED NOT NULL,
      services JSON DEFAULT NULL,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (market_id),
      CONSTRAINT fk_carrier_eddn_meta_station
        FOREIGN KEY (market_id) REFERENCES stations (market_id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  carrierSettingsReady = true;
}

function parseJsonArray(val) {
  if (Array.isArray(val)) return val.filter((v) => typeof v === 'string');
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

const ALLOWED_DOCKING_ACCESS = new Set(['all', 'squadronfriends', 'squadron', 'friends', 'none']);
const ALLOWED_CARRIER_SERVICES = new Set([
  'refuel',
  'repair',
  'rearm',
  'shipyard',
  'outfitting',
  'universal_cartographics',
  'vista_genomics',
  'pioneer_supplies',
  'redemption',
  'bartender',
  'black_market',
]);

app.get('/api/dashboard', requireAuth, async (req, res) => {
  try {
    await ensureCarrierSettingsTable();

    const [[carrierRows], [promoRows]] = await Promise.all([
      pool.query(
        `SELECT cc.market_id, cc.callsign, cc.status, cc.challenge_commodity, cc.challenge_price,
                cc.verified_at, cc.created_at,
                st.name AS station_name, st.distance_ls, st.max_pad_size, st.updated_at AS eddn_updated_at,
                s.system_address, s.name AS system_name,
                cem.services AS eddn_services,
                cs.display_name, cs.docking_access, cs.notorious_allowed, cs.tariff_pct, cs.services,
                cs.squadron_tag, cs.jump_destination, cs.jump_eta, cs.public_note, cs.is_public,
                cs.updated_at AS settings_updated_at,
                (SELECT COUNT(*) FROM station_markets sm WHERE sm.market_id = cc.market_id AND (sm.stock > 0 OR sm.demand > 0)) AS market_items,
                (SELECT COUNT(*) FROM carrier_promotions cp WHERE cp.market_id = cc.market_id AND cp.user_id = cc.user_id AND cp.expires_at > UTC_TIMESTAMP()) AS active_promotions
         FROM carrier_claims cc
         LEFT JOIN stations st ON st.market_id = cc.market_id
         LEFT JOIN systems s ON s.system_address = st.system_address
         LEFT JOIN carrier_eddn_meta cem ON cem.market_id = cc.market_id
         LEFT JOIN carrier_settings cs ON cs.market_id = cc.market_id
         WHERE cc.user_id = ?
         ORDER BY (cc.status = 'verified') DESC, cc.created_at DESC`,
        [req.user.id]
      ),
      pool.query(
        `SELECT cp.id, cp.user_id, u.username, cp.market_id, cp.commodity_id,
                cp.order_type, cp.note, cp.expires_at, cp.created_at,
                st.name AS carrier_name, st.max_pad_size, st.distance_ls,
                s.system_address, s.name AS system_name,
                c.symbol AS commodity_symbol, c.name AS commodity_name,
                sm.buy_price, sm.sell_price, sm.stock, sm.demand, sm.updated_at AS market_updated_at,
                (cc.status = 'verified' AND cc.user_id = cp.user_id) AS owner_verified
         FROM carrier_promotions cp
         INNER JOIN users u ON u.id = cp.user_id
         INNER JOIN stations st ON st.market_id = cp.market_id
         INNER JOIN systems s ON s.system_address = st.system_address
         INNER JOIN commodities c ON c.id = cp.commodity_id
         LEFT JOIN station_markets sm ON sm.market_id = cp.market_id AND sm.commodity_id = cp.commodity_id
         LEFT JOIN carrier_claims cc ON cc.market_id = cp.market_id
         WHERE cp.user_id = ? AND cp.expires_at > UTC_TIMESTAMP()
         ORDER BY cp.created_at DESC`,
        [req.user.id]
      ),
    ]);

    res.json({
      carriers: carrierRows.map((r) => ({
        market_id: String(r.market_id),
        callsign: r.station_name || r.callsign,
        status: r.status,
        challenge_commodity: r.challenge_commodity,
        challenge_price: Number(r.challenge_price),
        verified_at: r.verified_at,
        system_address: r.system_address ? String(r.system_address) : null,
        system_name: r.system_name || null,
        distance_ls: r.distance_ls !== null && r.distance_ls !== undefined ? Number(r.distance_ls) : null,
        max_pad_size: r.max_pad_size || 'L',
        market_items: Number(r.market_items ?? 0),
        active_promotions: Number(r.active_promotions ?? 0),
        eddn_updated_at: r.eddn_updated_at,
        eddn_services: parseJsonArray(r.eddn_services),
        settings: {
          display_name: r.display_name || '',
          docking_access: r.docking_access || 'all',
          notorious_allowed: r.notorious_allowed !== null && r.notorious_allowed !== undefined ? Boolean(Number(r.notorious_allowed)) : true,
          tariff_pct: Number(r.tariff_pct ?? 0),
          services: parseJsonArray(r.services),
          squadron_tag: r.squadron_tag || '',
          jump_destination: r.jump_destination || '',
          jump_eta: r.jump_eta || '',
          public_note: r.public_note || '',
          is_public: r.is_public !== null && r.is_public !== undefined ? Boolean(Number(r.is_public)) : true,
          updated_at: r.settings_updated_at || null,
        },
      })),
      promotions: promoRows.map((r) => ({
        ...r,
        id: Number(r.id),
        user_id: Number(r.user_id),
        market_id: String(r.market_id),
        system_address: String(r.system_address),
        commodity_id: Number(r.commodity_id),
        buy_price: Number(r.buy_price ?? 0),
        sell_price: Number(r.sell_price ?? 0),
        stock: Number(r.stock ?? 0),
        demand: Number(r.demand ?? 0),
        owner_verified: Number(r.owner_verified ?? 0),
      })),
    });
  } catch (err) {
    console.error('[API] /api/dashboard error:', err.message);
    res.status(500).json({ error: 'Failed to load dashboard data' });
  }
});

app.put('/api/carriers/:marketId/settings', requireAuth, async (req, res) => {
  const marketId = String(req.params.marketId ?? '').trim();
  if (!/^\d+$/.test(marketId)) {
    res.status(400).json({ error: 'Valid carrier market_id is required.' });
    return;
  }

  try {
    await ensureCarrierSettingsTable();

    const [claims] = await pool.query(
      'SELECT user_id, status FROM carrier_claims WHERE market_id = ? LIMIT 1',
      [marketId]
    );
    if (claims.length === 0 || Number(claims[0].user_id) !== req.user.id) {
      res.status(403).json({ error: 'Claim this Fleet Carrier on your account before editing its settings.' });
      return;
    }

    const body = req.body ?? {};
    const displayName = typeof body.display_name === 'string' ? body.display_name.trim().slice(0, 96) : '';
    const dockingAccess = ALLOWED_DOCKING_ACCESS.has(body.docking_access) ? body.docking_access : 'all';
    const notoriousAllowed = body.notorious_allowed === false ? 0 : 1;
    const tariffPct = Math.min(Math.max(Math.round(Number(body.tariff_pct ?? 0) || 0), 0), 100);
    const services = Array.isArray(body.services)
      ? [...new Set(body.services.filter((s) => typeof s === 'string' && ALLOWED_CARRIER_SERVICES.has(s)))]
      : [];
    const squadronTag = typeof body.squadron_tag === 'string' ? body.squadron_tag.trim().slice(0, 16) : '';
    const jumpDestination =
      typeof body.jump_destination === 'string' ? body.jump_destination.trim().slice(0, 128) : '';
    const jumpEta = typeof body.jump_eta === 'string' ? body.jump_eta.trim().slice(0, 64) : '';
    const publicNote = typeof body.public_note === 'string' ? body.public_note.trim().slice(0, 280) : '';
    const isPublic = body.is_public === false ? 0 : 1;

    await pool.query(
      `INSERT INTO carrier_settings (
         market_id, user_id, display_name, docking_access, notorious_allowed, tariff_pct,
         services, squadron_tag, jump_destination, jump_eta, public_note, is_public
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         user_id = VALUES(user_id),
         display_name = VALUES(display_name),
         docking_access = VALUES(docking_access),
         notorious_allowed = VALUES(notorious_allowed),
         tariff_pct = VALUES(tariff_pct),
         services = VALUES(services),
         squadron_tag = VALUES(squadron_tag),
         jump_destination = VALUES(jump_destination),
         jump_eta = VALUES(jump_eta),
         public_note = VALUES(public_note),
         is_public = VALUES(is_public)`,
      [
        marketId,
        req.user.id,
        displayName,
        dockingAccess,
        notoriousAllowed,
        tariffPct,
        JSON.stringify(services),
        squadronTag,
        jumpDestination,
        jumpEta,
        publicNote,
        isPublic,
      ]
    );

    res.json({
      ok: true,
      settings: {
        display_name: displayName,
        docking_access: dockingAccess,
        notorious_allowed: Boolean(notoriousAllowed),
        tariff_pct: tariffPct,
        services,
        squadron_tag: squadronTag,
        jump_destination: jumpDestination,
        jump_eta: jumpEta,
        public_note: publicNote,
        is_public: Boolean(isPublic),
        updated_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[API] PUT /api/carriers/:marketId/settings error:', err.message);
    res.status(500).json({ error: 'Failed to save carrier settings' });
  }
});

app.delete('/api/carriers/:marketId/claim', requireAuth, async (req, res) => {
  const marketId = String(req.params.marketId ?? '').trim();
  if (!/^\d+$/.test(marketId)) {
    res.status(400).json({ error: 'Valid carrier market_id is required.' });
    return;
  }

  try {
    await ensureCarrierSettingsTable();
    const [result] = await pool.query(
      'DELETE FROM carrier_claims WHERE market_id = ? AND user_id = ?',
      [marketId, req.user.id]
    );
    if (Number(result.affectedRows ?? 0) === 0) {
      res.status(404).json({ error: 'Carrier claim not found on your account.' });
      return;
    }
    await pool.query('DELETE FROM carrier_settings WHERE market_id = ? AND user_id = ?', [
      marketId,
      req.user.id,
    ]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[API] DELETE /api/carriers/:marketId/claim error:', err.message);
    res.status(500).json({ error: 'Failed to remove carrier claim' });
  }
});

app.get('/api/promotions', async (req, res) => {
  const orderType = typeof req.query.order_type === 'string' ? req.query.order_type.trim() : '';
  const commodity = typeof req.query.commodity === 'string' ? req.query.commodity.trim() : '';
  const verifiedOnly = req.query.verified === 'true' || req.query.verified === '1';
  const limit = Math.min(Math.max(Number(req.query.limit ?? 24) || 24, 1), 100);

  try {
    const where = ['cp.expires_at > UTC_TIMESTAMP()'];
    const params = [];

    if (orderType === 'loading' || orderType === 'unloading') {
      where.push('cp.order_type = ?');
      params.push(orderType);
    }
    if (commodity) {
      where.push('(c.symbol = ? OR c.name LIKE ?)');
      params.push(commodity.toLowerCase(), `%${escapeLike(commodity)}%`);
    }
    if (verifiedOnly) {
      where.push("(cc.status = 'verified' AND cc.user_id = cp.user_id)");
    }
    params.push(limit);

    const [rows] = await pool.query(
      `SELECT cp.id, cp.user_id, u.username, cp.market_id, cp.commodity_id,
              cp.order_type, cp.note, cp.expires_at, cp.created_at,
              st.name AS carrier_name, st.max_pad_size, st.distance_ls,
              s.system_address, s.name AS system_name,
              c.symbol AS commodity_symbol, c.name AS commodity_name,
              sm.buy_price, sm.sell_price, sm.stock, sm.demand, sm.updated_at AS market_updated_at,
              (cc.status = 'verified' AND cc.user_id = cp.user_id) AS owner_verified
       FROM carrier_promotions cp
       INNER JOIN users u ON u.id = cp.user_id
       INNER JOIN stations st ON st.market_id = cp.market_id
       INNER JOIN systems s ON s.system_address = st.system_address
       INNER JOIN commodities c ON c.id = cp.commodity_id
       LEFT JOIN station_markets sm ON sm.market_id = cp.market_id AND sm.commodity_id = cp.commodity_id
       LEFT JOIN carrier_claims cc ON cc.market_id = cp.market_id
       WHERE ${where.join(' AND ')}
       ORDER BY owner_verified DESC, cp.created_at DESC
       LIMIT ?`,
      params
    );

    setPublicCache(res, 10, 15);
    res.json({
      data: rows.map((r) => ({
        ...r,
        id: Number(r.id),
        user_id: Number(r.user_id),
        market_id: String(r.market_id),
        system_address: String(r.system_address),
        commodity_id: Number(r.commodity_id),
        buy_price: Number(r.buy_price ?? 0),
        sell_price: Number(r.sell_price ?? 0),
        stock: Number(r.stock ?? 0),
        demand: Number(r.demand ?? 0),
        owner_verified: Number(r.owner_verified ?? 0),
      })),
    });
  } catch (err) {
    console.error('[API] /api/promotions error:', err.message);
    res.status(500).json({ error: 'Failed to load carrier promotions' });
  }
});

app.post('/api/promotions', requireAuth, async (req, res) => {
  const marketId = String(req.body?.market_id ?? '').trim();
  const commodityId = Number(req.body?.commodity_id ?? 0);
  const orderType = req.body?.order_type === 'unloading' ? 'unloading' : 'loading';
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 240) : '';
  const hours = Math.min(Math.max(Number(req.body?.hours ?? 24) || 24, 1), 72);

  if (!/^\d+$/.test(marketId) || !Number.isInteger(commodityId) || commodityId <= 0) {
    res.status(400).json({ error: 'Valid Fleet Carrier and EDDN commodity are required.' });
    return;
  }

  try {
    const [stRows] = await pool.query(
      'SELECT market_id, is_carrier FROM stations WHERE market_id = ? LIMIT 1',
      [marketId]
    );
    if (stRows.length === 0 || Number(stRows[0].is_carrier) !== 1) {
      res.status(404).json({ error: 'Fleet Carrier not found in EDDN data.' });
      return;
    }

    // Block promoting a carrier that is verified as owned by a different CMDR
    const [claimRows] = await pool.query(
      "SELECT user_id FROM carrier_claims WHERE market_id = ? AND status = 'verified' LIMIT 1",
      [marketId]
    );
    if (claimRows.length > 0 && Number(claimRows[0].user_id) !== req.user.id) {
      res.status(403).json({ error: 'This Fleet Carrier is verified as owned by another CMDR.' });
      return;
    }

    const [mktRows] = await pool.query(
      'SELECT 1 FROM station_markets WHERE market_id = ? AND commodity_id = ? LIMIT 1',
      [marketId, commodityId]
    );
    if (mktRows.length === 0) {
      res.status(400).json({
        error: 'That commodity is not currently listed in this carrier’s live EDDN market.',
      });
      return;
    }

    const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000);
    const [result] = await pool.query(
      `INSERT INTO carrier_promotions (user_id, market_id, commodity_id, order_type, note, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [req.user.id, marketId, commodityId, orderType, note, expiresAt]
    );

    res.status(201).json({ id: Number(result.insertId), expires_at: expiresAt });
  } catch (err) {
    console.error('[API] /api/promotions POST error:', err.message);
    res.status(500).json({ error: 'Failed to publish promotion' });
  }
});

app.delete('/api/promotions/:id', requireAuth, async (req, res) => {
  const id = req.params.id;
  if (!/^\d+$/.test(id)) {
    res.status(400).json({ error: 'Invalid promotion ID' });
    return;
  }

  try {
    const [result] = await pool.query(
      'DELETE FROM carrier_promotions WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    if (Number(result.affectedRows ?? 0) === 0) {
      res.status(404).json({ error: 'Promotion not found or not owned by you' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[API] /api/promotions DELETE error:', err.message);
    res.status(500).json({ error: 'Failed to delete promotion' });
  }
});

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
  await initDatabase();
  startHistoryRetentionJob();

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
