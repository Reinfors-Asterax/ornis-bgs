import { Router } from 'express';
import { pool } from '../db.js';
import { isNativeFaction } from '../native-faction.js';
import {
  computeLastDeltas,
  escapeLike,
  getCached,
  padFilterSql,
  parsePagination,
  resolveOriginSystem,
  setCached,
  setPublicCache,
} from '../lib/http.js';

const router = Router();

router.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false, error: 'Database unavailable' });
  }
});

let statsCache = { data: null, expiresAt: 0 };

router.get('/api/stats', async (_req, res) => {
  const now = Date.now();
  if (statsCache.data && now < statsCache.expiresAt) {
    setPublicCache(res, 15, 20);
    res.json(statsCache.data);
    return;
  }

  try {
    const [[sysCount], [facCount], [conflictCount], [latestTick], [recentSys], [recentMkt], [latestSys]] =
      await Promise.all([
        pool.query('SELECT COUNT(*) AS total FROM systems'),
        pool.query('SELECT COUNT(*) AS total FROM factions'),
        pool.query("SELECT COUNT(*) AS total FROM conflicts WHERE status IN ('active', 'pending')"),
        pool.query('SELECT tick_time FROM ticks ORDER BY tick_time DESC LIMIT 1'),
        pool.query(
          'SELECT COUNT(*) AS total FROM systems WHERE updated_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 15 MINUTE)'
        ),
        pool.query(
          'SELECT COUNT(DISTINCT market_id) AS total FROM station_markets WHERE updated_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 15 MINUTE)'
        ),
        pool.query('SELECT MAX(updated_at) AS latest FROM systems'),
      ]);

    const payload = {
      systems: Number(sysCount[0]?.total ?? 0),
      factions: Number(facCount[0]?.total ?? 0),
      activeConflicts: Number(conflictCount[0]?.total ?? 0),
      latestTick: latestTick[0]?.tick_time ?? null,
      recentSystems15m: Number(recentSys[0]?.total ?? 0),
      recentMarkets15m: Number(recentMkt[0]?.total ?? 0),
      latestSystemUpdate: latestSys[0]?.latest ?? null,
    };
    statsCache = { data: payload, expiresAt: now + 60000 };
    setPublicCache(res, 30, 60);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/stats error:', err.message);
    res.status(500).json({ error: 'Failed to load stats' });
  }
});

router.get('/api/systems', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const state = typeof req.query.state === 'string' ? req.query.state.trim() : '';
  const economy = typeof req.query.economy === 'string' ? req.query.economy.trim() : '';
  const near = typeof req.query.near === 'string' ? req.query.near.trim() : '';
  const sort = typeof req.query.sort === 'string' ? req.query.sort.trim() : '';
  const radius = Math.min(Math.max(Number(req.query.radius ?? 30) || 30, 1), 250);
  const { limit, offset } = parsePagination(req.query, 25, 100);

  const cacheKey =
    offset === 0
      ? `systems:${q.toLowerCase()}:${state}:${economy.toLowerCase()}:${near.toLowerCase()}:${radius}:${sort || (q ? 'name' : 'updated')}:${limit}`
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

    if (economy) {
      where.push('s.economy LIKE ?');
      params.push(`%${escapeLike(economy)}%`);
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
                        s.security, s.economy, s.power, s.power_state, s.updated_at, f.name AS controlling_faction${selectDist}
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

    const isDefaultList = !q && !state && !economy && !near && offset === 0;
    if (cacheKey) setCached(cacheKey, payload, isDefaultList ? 30000 : 15000);
    setPublicCache(res, isDefaultList ? 20 : 10, isDefaultList ? 45 : 15);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/systems error:', err.message);
    res.status(500).json({ error: 'Failed to load systems' });
  }
});

router.get('/api/systems/massacre', async (req, res) => {
  const near = typeof req.query.near === 'string' && req.query.near.trim() ? req.query.near.trim() : 'Sol';
  const radius = Math.min(Math.max(Number(req.query.radius ?? 50) || 50, 5), 120);
  const { limit } = parsePagination(req.query, 20, 40);

  const cacheKey = `massacre:${near.toLowerCase()}:${radius}:${limit}`;
  const cached = getCached(cacheKey);
  if (cached) {
    setPublicCache(res, 20, 40);
    return res.json(cached);
  }

  try {
    const origin = await resolveOriginSystem(near);
    if (!origin) {
      return res.json({ data: [], origin: null, error: `Reference system "${near}" not found` });
    }

    // Find inhabited systems containing an Anarchy minor faction (preferring native pirate factions),
    // then find non-Anarchy hub systems within 10 Ly that have ONLY that single Anarchy-faction system in range.
    const targetBox = radius + 10;
    const [anarchyRows] = await pool.query(
      `SELECT s.system_address, s.name, s.x, s.y, s.z, s.population,
              f.name AS pirate_faction, f.home_system_address, f.system_count
         FROM systems s
         JOIN faction_presence fp ON fp.system_address = s.system_address
         JOIN factions f ON f.id = fp.faction_id
        WHERE s.population > 0
          AND f.government = 'Anarchy'
          AND s.x BETWEEN ? AND ?
          AND s.y BETWEEN ? AND ?
          AND s.z BETWEEN ? AND ?`,
      [
        origin.x - targetBox,
        origin.x + targetBox,
        origin.y - targetBox,
        origin.y + targetBox,
        origin.z - targetBox,
        origin.z + targetBox,
      ]
    );

    const anarchySystemsMap = new Map();
    for (const r of anarchyRows) {
      const dx = r.x - origin.x;
      const dy = r.y - origin.y;
      const dz = r.z - origin.z;
      if (Math.sqrt(dx * dx + dy * dy + dz * dz) > targetBox) continue;

      const addr = String(r.system_address);
      const isNative = Boolean(
        isNativeFaction({
          factionName: r.pirate_faction,
          homeSystemAddress: r.home_system_address,
          systemAddress: r.system_address,
          systemName: r.name,
          systemCount: r.system_count,
        })
      );
      const prev = anarchySystemsMap.get(addr);
      if (!prev || (!prev.is_native_pirate && isNative)) {
        anarchySystemsMap.set(addr, {
          system_address: addr,
          name: r.name,
          x: r.x,
          y: r.y,
          z: r.z,
          pirate_faction: r.pirate_faction,
          is_native_pirate: isNative,
        });
      }
    }
    const anarchySystems = [...anarchySystemsMap.values()];

    if (anarchySystems.length === 0) {
      const empty = {
        origin: { system_address: String(origin.system_address), name: origin.name },
        radius,
        data: [],
      };
      setCached(cacheKey, empty, 20000);
      setPublicCache(res, 20, 40);
      return res.json(empty);
    }

    const [candidateRows] = await pool.query(
      `SELECT s.system_address, s.name, s.x, s.y, s.z, s.population, s.security, s.allegiance,
              f.name AS controlling_faction,
              (SELECT COUNT(*)
                 FROM faction_presence fp
                 JOIN factions pf ON pf.id = fp.faction_id
                WHERE fp.system_address = s.system_address
                  AND (pf.government IS NULL OR pf.government <> 'Anarchy')) AS faction_count,
              (SELECT COUNT(*)
                 FROM faction_presence fp
                 JOIN factions pf ON pf.id = fp.faction_id
                WHERE fp.system_address = s.system_address
                  AND (pf.government IS NULL OR pf.government <> 'Anarchy')
                  AND fp.state IN ('War', 'CivilWar', 'Election', 'Outbreak', 'Famine', 'Lockdown')) AS busy_faction_count,
              ROUND(SQRT(POW(s.x - ?, 2) + POW(s.y - ?, 2) + POW(s.z - ?, 2)), 2) AS distance_ly
         FROM systems s
         LEFT JOIN factions f ON f.id = s.controlling_faction_id
        WHERE s.population > 0
          AND (s.government IS NULL OR s.government <> 'Anarchy')
          AND s.x BETWEEN ? AND ?
          AND s.y BETWEEN ? AND ?
          AND s.z BETWEEN ? AND ?
        HAVING distance_ly <= ?
        ORDER BY faction_count DESC, s.population DESC
        LIMIT 300`,
      [
        origin.x,
        origin.y,
        origin.z,
        origin.x - radius,
        origin.x + radius,
        origin.y - radius,
        origin.y + radius,
        origin.z - radius,
        origin.z + radius,
        radius,
      ]
    );

    const originAddr = String(origin.system_address);
    const results = [];
    for (const c of candidateRows) {
      const nearbyAnarchy = [];
      for (const a of anarchySystems) {
        if (String(c.system_address) === a.system_address) continue;
        const dx = c.x - a.x;
        const dy = c.y - a.y;
        const dz = c.z - a.z;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist <= 10.0) {
          nearbyAnarchy.push({
            system_address: a.system_address,
            name: a.name,
            distance_ly: Number(dist.toFixed(2)),
            pirate_faction: a.pirate_faction,
            is_native_pirate: a.is_native_pirate,
          });
        }
      }
      if (nearbyAnarchy.length >= 1 && Number(c.faction_count ?? 0) >= 3) {
        nearbyAnarchy.sort(
          (a, b) =>
            Number(b.system_address === originAddr) - Number(a.system_address === originAddr) ||
            Number(b.is_native_pirate) - Number(a.is_native_pirate) ||
            a.distance_ly - b.distance_ly
        );
        const totalFac = Number(c.faction_count ?? 0);
        const busyFac = Number(c.busy_faction_count ?? 0);
        const activeFac = Math.max(0, totalFac - busyFac);
        results.push({
          system_address: String(c.system_address),
          name: c.name,
          controlling_faction: c.controlling_faction || null,
          security: c.security || null,
          population: Number(c.population ?? 0),
          faction_count: totalFac,
          busy_faction_count: busyFac,
          active_faction_count: activeFac,
          distance_ly: Number(c.distance_ly),
          anarchy_targets_10ly: nearbyAnarchy.length,
          target_system: nearbyAnarchy[0],
        });
      }
    }

    results.sort(
      (a, b) =>
        Number(b.target_system.system_address === originAddr) -
          Number(a.target_system.system_address === originAddr) ||
        a.anarchy_targets_10ly - b.anarchy_targets_10ly ||
        Number(b.target_system.is_native_pirate) - Number(a.target_system.is_native_pirate) ||
        b.active_faction_count - a.active_faction_count ||
        a.distance_ly - b.distance_ly
    );
    const payload = {
      origin: { system_address: String(origin.system_address), name: origin.name },
      radius,
      data: results.slice(0, limit),
    };
    setCached(cacheKey, payload, 30000);
    setPublicCache(res, 20, 40);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/systems/massacre error:', err.message);
    res.status(500).json({ error: 'Failed to search massacre stacking hubs' });
  }
});

router.get('/api/stations/services', async (req, res) => {
  const near = typeof req.query.near === 'string' && req.query.near.trim() ? req.query.near.trim() : 'Sol';
  const radius = Math.min(Math.max(Number(req.query.radius ?? 50) || 50, 1), 150);
  const minPad = typeof req.query.minPad === 'string' ? req.query.minPad.trim().toUpperCase() : '';
  const economy = typeof req.query.economy === 'string' ? req.query.economy.trim() : '';
  const stationType = typeof req.query.stationType === 'string' ? req.query.stationType.trim() : '';
  const includeCarriers = req.query.includeCarriers === 'true';
  const { limit } = parsePagination(req.query, 25, 50);

  const cacheKey = `services:${near.toLowerCase()}:${radius}:${minPad}:${economy.toLowerCase()}:${stationType.toLowerCase()}:${includeCarriers}:${limit}`;
  const cached = getCached(cacheKey);
  if (cached) {
    setPublicCache(res, 15, 30);
    return res.json(cached);
  }

  try {
    const origin = await resolveOriginSystem(near);
    if (!origin) {
      return res.json({ data: [], origin: null, error: `Reference system "${near}" not found` });
    }

    const where = ['s.x BETWEEN ? AND ?', 's.y BETWEEN ? AND ?', 's.z BETWEEN ? AND ?'];
    const distParams = [origin.x, origin.y, origin.z];
    const whereParams = [
      origin.x - radius,
      origin.x + radius,
      origin.y - radius,
      origin.y + radius,
      origin.z - radius,
      origin.z + radius,
    ];

    if (!includeCarriers) {
      where.push('st.is_carrier = 0');
    }
    const padSql = padFilterSql(minPad);
    if (padSql) where.push(padSql);
    if (economy) {
      where.push('(st.economy LIKE ? OR s.economy LIKE ?)');
      const pat = `%${escapeLike(economy)}%`;
      whereParams.push(pat, pat);
    }
    if (stationType) {
      where.push('st.station_type LIKE ?');
      whereParams.push(`%${escapeLike(stationType)}%`);
    }

    const sql = `SELECT st.market_id, st.name, st.station_type, st.is_carrier, st.max_pad_size,
                        st.distance_ls, COALESCE(st.economy, s.economy) AS economy, st.updated_at,
                        s.system_address, s.name AS system_name, s.security,
                        f.name AS controlling_faction,
                        ROUND(SQRT(POW(s.x - ?, 2) + POW(s.y - ?, 2) + POW(s.z - ?, 2)), 2) AS distance_ly
                   FROM stations st
                   JOIN systems s ON s.system_address = st.system_address
                   LEFT JOIN factions f ON f.id = st.controlling_faction_id
                  WHERE ${where.join(' AND ')}
                  HAVING distance_ly <= ?
                  ORDER BY distance_ly ASC, COALESCE(st.distance_ls, 999999) ASC
                  LIMIT ?`;

    const [rows] = await pool.query(sql, [...distParams, ...whereParams, radius, limit]);
    const payload = {
      origin: { system_address: String(origin.system_address), name: origin.name },
      radius,
      data: rows.map((r) => ({
        ...r,
        market_id: String(r.market_id),
        system_address: String(r.system_address),
        is_carrier: Number(r.is_carrier ?? 0),
        distance_ls: r.distance_ls !== null ? Number(r.distance_ls) : null,
        distance_ly: Number(r.distance_ly),
      })),
    };
    setCached(cacheKey, payload, 20000);
    setPublicCache(res, 15, 30);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/stations/services error:', err.message);
    res.status(500).json({ error: 'Failed to search stations' });
  }
});

router.get('/api/systems/:address/nearby', async (req, res) => {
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

router.get('/api/systems/:address', async (req, res) => {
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

router.get('/api/factions', async (req, res) => {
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

router.get('/api/factions/:id/expansion-targets', async (req, res) => {
  const id = req.params.id;
  if (!/^\d+$/.test(id)) {
    return res.status(400).json({ error: 'Invalid faction id' });
  }

  const cacheKey = `expTargets:${id}`;
  const cached = getCached(cacheKey);
  if (cached) {
    setPublicCache(res, 20, 40);
    return res.json(cached);
  }

  try {
    const [srcRows] = await pool.query(
      `SELECT s.system_address, s.name, s.x, s.y, s.z
         FROM faction_presence fp
         JOIN systems s ON s.system_address = fp.system_address
        WHERE fp.faction_id = ?
        ORDER BY fp.influence DESC
        LIMIT 40`,
      [id]
    );
    if (srcRows.length === 0) {
      return res.json({ data: [] });
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const s of srcRows) {
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
      if (s.y < minY) minY = s.y;
      if (s.y > maxY) maxY = s.y;
      if (s.z < minZ) minZ = s.z;
      if (s.z > maxZ) maxZ = s.z;
    }

    const [candRows] = await pool.query(
      `SELECT s.system_address, s.name, s.x, s.y, s.z, s.population, s.security,
              f.name AS controlling_faction,
              (SELECT COUNT(*) FROM faction_presence fp2 WHERE fp2.system_address = s.system_address) AS faction_count
         FROM systems s
         LEFT JOIN factions f ON f.id = s.controlling_faction_id
        WHERE s.population > 0
          AND s.x BETWEEN ? AND ?
          AND s.y BETWEEN ? AND ?
          AND s.z BETWEEN ? AND ?
          AND NOT EXISTS (
            SELECT 1 FROM faction_presence fp3
             WHERE fp3.system_address = s.system_address AND fp3.faction_id = ?
          )
        HAVING faction_count < 7
        LIMIT 600`,
      [minX - 20, maxX + 20, minY - 20, maxY + 20, minZ - 20, maxZ + 20, id]
    );

    const targets = [];
    for (const c of candRows) {
      let bestDist = Infinity;
      let fromSystem = null;
      for (const s of srcRows) {
        const dx = c.x - s.x;
        const dy = c.y - s.y;
        const dz = c.z - s.z;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist <= 20.0 && dist < bestDist) {
          bestDist = dist;
          fromSystem = s.name;
        }
      }
      if (fromSystem) {
        targets.push({
          system_address: String(c.system_address),
          name: c.name,
          population: Number(c.population ?? 0),
          security: c.security || null,
          controlling_faction: c.controlling_faction || null,
          faction_count: Number(c.faction_count ?? 0),
          distance_ly: Number(bestDist.toFixed(2)),
          from_system: fromSystem,
        });
      }
    }

    targets.sort((a, b) => a.distance_ly - b.distance_ly || a.faction_count - b.faction_count);
    const payload = { data: targets.slice(0, 20) };
    setCached(cacheKey, payload, 30000);
    setPublicCache(res, 20, 40);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/factions/:id/expansion-targets error:', err.message);
    res.status(500).json({ error: 'Failed to predict expansion targets' });
  }
});

router.get('/api/factions/:id/history', async (req, res) => {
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

router.get('/api/factions/:id', async (req, res) => {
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

router.get('/api/conflicts', async (req, res) => {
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
    if (cacheKey) setCached(cacheKey, payload, 20000);
    setPublicCache(res, 15, 30);
    res.json(payload);
  } catch (err) {
    console.error('[API] /api/conflicts error:', err.message);
    res.status(500).json({ error: 'Failed to load conflicts' });
  }
});

router.get('/api/ticks', async (req, res) => {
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

router.get('/api/watchlist', async (req, res) => {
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

export default router;
