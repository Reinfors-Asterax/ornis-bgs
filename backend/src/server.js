import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import 'dotenv/config';
import { initDatabase, pool, startHistoryRetentionJob } from './db.js';
import { buildOpenApiSpec } from './openapi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDist = path.resolve(__dirname, '../../frontend/dist');

const app = express();
const PORT = Number(process.env.PORT ?? process.env.API_PORT ?? 4000);

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(compression());
app.use(cors({ origin: process.env.CORS_ORIGIN ?? '*' }));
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
    statsCache = { data: payload, expiresAt: now + 15000 };
    setPublicCache(res, 15, 20);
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
    !q && !state && !near && offset === 0 ? `systems:default:${sort || 'updated'}:${limit}` : null;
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
    let orderSql = 'ORDER BY s.updated_at DESC';

    if (sort === 'population') orderSql = 'ORDER BY s.population DESC';
    else if (sort === 'name') orderSql = 'ORDER BY s.name ASC';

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
  const limit = Math.min(Math.max(Number(req.query.limit ?? 20) || 20, 1), 50);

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
        origin.controlling_faction_id ?? 0,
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
            `SELECT st.market_id, st.name, st.station_type, st.economy,
                    st.max_pad_size, st.distance_ls, st.updated_at,
                    f.name AS controlling_faction
             FROM stations st
             LEFT JOIN factions f ON f.id = st.controlling_faction_id
             WHERE st.system_address = ?
             ORDER BY st.distance_ls ASC`,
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

    const deltas = computeLastDeltas(historyRows, 'faction_id');
    const enrichedFactions = presenceRows.map((fp) => ({
      ...fp,
      faction_id: Number(fp.faction_id),
      influence_delta: deltas.get(String(fp.faction_id)) ?? null,
    }));

    setPublicCache(res, 10, 15);
    res.json({
      system: sysRows[0],
      factions: enrichedFactions,
      conflicts: conflictRows,
      stations: stationRows,
      history: historyRows.map((h) => ({ ...h, faction_id: Number(h.faction_id) })),
      ticks: tickRows.map((t) => t.tick_time),
    });
  } catch (err) {
    console.error('[API] /api/systems/:address error:', err.message);
    res.status(500).json({ error: 'Failed to load system details' });
  }
});

app.get('/api/factions', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const sort = typeof req.query.sort === 'string' ? req.query.sort.trim() : '';
  const { limit, offset } = parsePagination(req.query, 25, 100);

  const cacheKey = !q && offset === 0 ? `factions:${sort || 'systems'}:${limit}` : null;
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
    const [rawRows] = await pool.query(sql, params);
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
      return {
        ...row,
        is_controlling: isCtrl,
        influence_delta: deltas.get(String(row.system_address)) ?? null,
      };
    });

    setPublicCache(res, 10, 15);
    res.json({
      faction: { ...factionRows[0], id: Number(factionRows[0].id) },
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
    });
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
