import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import 'dotenv/config';
import { initDatabase, pool, startHistoryRetentionJob } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDist = path.resolve(__dirname, '../../frontend/dist');

const app = express();
const PORT = Number(process.env.PORT ?? process.env.API_PORT ?? 4000);

app.use(compression());
app.use(cors({ origin: process.env.CORS_ORIGIN ?? '*' }));
app.use(express.json());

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
  if (bucket.count > RATE_LIMIT) {
    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Rate limit exceeded', retryAfter });
    return;
  }
  next();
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
    res.setHeader('Cache-Control', 'public, max-age=15');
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
    res.setHeader('Cache-Control', 'public, max-age=15');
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
  const radius = Math.min(Math.max(Number(req.query.radius ?? 30) || 30, 1), 250);
  const limit = Math.min(Math.max(Number(req.query.limit ?? 25) || 25, 1), 100);

  const cacheKey = !q && !state && !near ? `systems:default:${limit}` : null;
  if (cacheKey) {
    const cached = getCached(cacheKey);
    if (cached) {
      res.setHeader('Cache-Control', 'public, max-age=10');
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
          [`${near}%`]
        );
        origin = prefixRows[0] ?? null;
      } else {
        origin = originRows[0];
      }

      if (!origin) {
        res.json({ data: [], origin: null, error: `Reference system "${near}" not found` });
        return;
      }
    }

    const where = [];
    const params = [];
    let selectDist = '';
    let havingSql = '';
    let orderSql = 'ORDER BY s.updated_at DESC';

    if (origin) {
      selectDist =
        ', ROUND(SQRT(POW(s.x - ?, 2) + POW(s.y - ?, 2) + POW(s.z - ?, 2)), 2) AS distance_ly';
      params.push(origin.x, origin.y, origin.z);
    }

    if (q) {
      where.push('s.name LIKE ?');
      params.push(`${q}%`);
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
      orderSql = 'ORDER BY distance_ly ASC';
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const sql = `SELECT s.system_address, s.name, s.x, s.y, s.z, s.population, s.allegiance, s.government,
                        s.security, s.economy, s.updated_at, f.name AS controlling_faction${selectDist}
                 FROM systems s
                 LEFT JOIN factions f ON f.id = s.controlling_faction_id
                 ${whereSql}
                 ${havingSql}
                 ${orderSql}
                 LIMIT ?`;

    params.push(limit);
    const [rows] = await pool.query(sql, params);
    const payload = origin
      ? { data: rows, origin: { system_address: origin.system_address, name: origin.name }, radius }
      : { data: rows };
    if (cacheKey) setCached(cacheKey, payload, 15000);
    res.setHeader('Cache-Control', 'public, max-age=10');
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
      'SELECT system_address, name, x, y, z FROM systems WHERE system_address = ? LIMIT 1',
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

    res.setHeader('Cache-Control', 'public, max-age=15');
    res.json({
      origin: { system_address: origin.system_address, name: origin.name },
      radius,
      data: rows,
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
    const [[sysRows], [presenceRows], [conflictRows], [historyRows]] = await Promise.all([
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
    ]);

    if (sysRows.length === 0) {
      res.status(404).json({ error: 'System not found' });
      return;
    }

    res.json({
      system: sysRows[0],
      factions: presenceRows,
      conflicts: conflictRows,
      history: historyRows,
    });
  } catch (err) {
    console.error('[API] /api/systems/:address error:', err.message);
    res.status(500).json({ error: 'Failed to load system details' });
  }
});

app.get('/api/factions', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const limit = Math.min(Math.max(Number(req.query.limit ?? 25) || 25, 1), 100);

  const cacheKey = !q ? `factions:${limit}` : null;
  if (cacheKey) {
    const cached = getCached(cacheKey);
    if (cached) {
      res.setHeader('Cache-Control', 'public, max-age=15');
      res.json(cached);
      return;
    }
  }

  try {
    const sql = q
      ? `SELECT f.id, f.name, f.allegiance, f.government, f.updated_at,
                COUNT(fp.system_address) AS system_count
         FROM factions f
         LEFT JOIN faction_presence fp ON fp.faction_id = f.id
         WHERE f.name LIKE ?
         GROUP BY f.id
         ORDER BY system_count DESC
         LIMIT ?`
      : `SELECT f.id, f.name, f.allegiance, f.government, f.updated_at,
                COUNT(fp.system_address) AS system_count
         FROM factions f
         LEFT JOIN faction_presence fp ON fp.faction_id = f.id
         GROUP BY f.id
         ORDER BY system_count DESC
         LIMIT ?`;

    const params = q ? [`%${q}%`, limit] : [limit];
    const [rows] = await pool.query(sql, params);
    const payload = { data: rows };
    if (cacheKey) setCached(cacheKey, payload, 15000);
    res.setHeader('Cache-Control', 'public, max-age=15');
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/factions error:', err.message);
    res.status(500).json({ error: 'Failed to load factions' });
  }
});

app.get('/api/factions/:id', async (req, res) => {
  const id = req.params.id;
  if (!/^\d+$/.test(id)) {
    res.status(400).json({ error: 'Invalid faction id' });
    return;
  }

  try {
    const [[factionRows], [presenceRows], [conflictRows]] = await Promise.all([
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
    ]);

    if (factionRows.length === 0) {
      res.status(404).json({ error: 'Faction not found' });
      return;
    }

    let controlledSystems = 0;
    let controlledPopulation = 0;
    let influenceSum = 0;
    const stateCounts = {};

    for (const row of presenceRows) {
      influenceSum += Number(row.influence ?? 0);
      if (row.is_controlling) {
        controlledSystems += 1;
        controlledPopulation += Number(row.population ?? 0);
      }
      const st = row.state || 'None';
      stateCounts[st] = (stateCounts[st] ?? 0) + 1;
    }

    res.json({
      faction: factionRows[0],
      summary: {
        total_systems: presenceRows.length,
        controlled_systems: controlledSystems,
        controlled_population: controlledPopulation,
        avg_influence: presenceRows.length > 0 ? influenceSum / presenceRows.length : 0,
        active_conflicts: conflictRows.length,
        state_counts: stateCounts,
      },
      systems: presenceRows,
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
  const limit = Math.min(Math.max(Number(req.query.limit ?? 30) || 30, 1), 100);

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
      where.push('(s.name LIKE ? OR f1.name LIKE ? OR f2.name LIKE ?)');
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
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
                 LIMIT ?`;

    params.push(limit);
    const [rows] = await pool.query(sql, params);
    res.json({ data: rows });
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
    res.json({ data: rows });
  } catch (err) {
    console.error('[API] /api/ticks error:', err.message);
    res.status(500).json({ error: 'Failed to load ticks' });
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
