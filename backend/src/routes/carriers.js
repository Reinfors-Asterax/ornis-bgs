import { Router } from 'express';
import { pool } from '../db.js';
import { requireAuth } from '../auth.js';
import {
  ALLOWED_CARRIER_SERVICES,
  ALLOWED_DOCKING_ACCESS,
  escapeLike,
  getCached,
  parseJsonArray,
  parsePagination,
  resolveOriginSystem,
  setCached,
  setPublicCache,
} from '../lib/http.js';
import {
  buildCarrierJumpEmbed,
  buildCarrierStatusEmbed,
  buildPromotionEmbed,
  getPublicOrigin,
  isValidCarrierImageUrl,
  isValidDiscordWebhookUrl,
  parseDiscordAlerts,
  sendDiscordEmbed,
  triggerThrottledArrivalSweep,
} from '../carrier-discord.js';

const router = Router();
const getRequestOrigin = (req) => getPublicOrigin(req);

router.get('/api/carriers', async (req, res) => {
  triggerThrottledArrivalSweep(getPublicOrigin(req));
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
      where.push("cc.status = 'verified' AND cc.verified_via = 'edmc'");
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
              (cc.status = 'verified' AND cc.verified_via = 'edmc') AS verified,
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

router.get('/api/carriers/search', async (req, res) => {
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

router.get('/api/carriers/:id', async (req, res) => {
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
              (cc.status = 'verified' AND cc.verified_via = 'edmc') AS verified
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
    const [marketRows, promoRows, settingsRows, eddnMetaRows, jumpHistoryRows] = await Promise.all([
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
                squadron_tag, jump_destination, jump_eta, public_note, is_public,
                carrier_image_url, updated_at
         FROM carrier_settings
         WHERE market_id = ? AND is_public = 1
         LIMIT 1`,
        [c.market_id]
      ),
      pool.query(
        'SELECT services, fuel_level, jump_range_curr, cargo_used, cargo_capacity FROM carrier_eddn_meta WHERE market_id = ? LIMIT 1',
        [c.market_id]
      ),
      pool.query(
        `SELECT system_address, system_name, jumped_at
           FROM carrier_jump_history
          WHERE market_id = ?
          ORDER BY jumped_at DESC
          LIMIT 15`,
        [c.market_id]
      ),
    ]);

    const sRow = settingsRows[0][0] ?? null;
    const metaRow = eddnMetaRows[0][0] ?? null;
    const eddnServices = parseJsonArray(metaRow?.services);
    const telemetry = metaRow
      ? {
          fuel_level: metaRow.fuel_level !== null && metaRow.fuel_level !== undefined ? Number(metaRow.fuel_level) : null,
          jump_range_curr:
            metaRow.jump_range_curr !== null && metaRow.jump_range_curr !== undefined
              ? Number(metaRow.jump_range_curr)
              : null,
          cargo_used: metaRow.cargo_used !== null && metaRow.cargo_used !== undefined ? Number(metaRow.cargo_used) : null,
          cargo_capacity:
            metaRow.cargo_capacity !== null && metaRow.cargo_capacity !== undefined
              ? Number(metaRow.cargo_capacity)
              : null,
        }
      : null;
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
          carrier_image_url: sRow.carrier_image_url || '',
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
        telemetry,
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
      jump_history: jumpHistoryRows[0].map((j) => ({
        system_address: String(j.system_address),
        system_name: j.system_name,
        jumped_at: j.jumped_at,
      })),
    });
  } catch (err) {
    console.error('[API] /api/carriers/:id error:', err.message);
    res.status(500).json({ error: 'Failed to load Fleet Carrier details' });
  }
});

router.post('/api/carriers/claim', requireAuth, async (_req, res) => {
  res.status(403).json({
    error:
      'Fleet Carriers must be linked and verified via the Ornis EDMC Sync plugin. Download load.py from your Dashboard, paste your Sync Token into EDMC, and open Carrier Management in-game.',
  });
});

router.post('/api/carriers/verify', requireAuth, async (req, res) => {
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
      res.status(404).json({ error: 'No ownership claim found for this carrier.' });
      return;
    }
    const claim = claims[0];
    if (claim.status === 'verified' && claim.verified_via === 'edmc') {
      res.json({ verified: true, status: 'verified', verified_via: 'edmc' });
      return;
    }

    res.status(400).json({
      verified: false,
      error: `Not synced from EDMC yet. Install the Ornis EDMC Sync plugin, paste your Sync Token, and open Carrier Management in-game to verify ${claim.callsign} automatically.`,
    });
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
      discord_webhook_url VARCHAR(255) DEFAULT '',
      discord_notify_jumps TINYINT(1) NOT NULL DEFAULT 1,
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

router.get('/api/dashboard', requireAuth, async (req, res) => {
  try {
    await ensureCarrierSettingsTable();
    triggerThrottledArrivalSweep(getPublicOrigin(req));

    const [[carrierRows], [promoRows]] = await Promise.all([
      pool.query(
        `SELECT cc.market_id, cc.callsign, cc.status, cc.verified_via, cc.challenge_commodity, cc.challenge_price,
                cc.verified_at, cc.created_at,
                st.name AS station_name, st.distance_ls, st.max_pad_size, st.updated_at AS eddn_updated_at,
                s.system_address, s.name AS system_name,
                cem.services AS eddn_services, cem.fuel_level, cem.jump_range_curr, cem.cargo_used, cem.cargo_capacity,
                cs.display_name, cs.docking_access, cs.notorious_allowed, cs.tariff_pct, cs.services,
                cs.squadron_tag, cs.jump_destination, cs.jump_eta, cs.public_note, cs.is_public,
                cs.discord_webhook_url, cs.discord_notify_jumps, cs.discord_alerts, cs.carrier_image_url,
                cs.updated_at AS settings_updated_at,
                (SELECT COUNT(*) FROM station_markets sm WHERE sm.market_id = cc.market_id AND (sm.stock > 0 OR sm.demand > 0)) AS market_items,
                (SELECT COUNT(*) FROM carrier_promotions cp WHERE cp.market_id = cc.market_id AND cp.user_id = cc.user_id AND cp.expires_at > UTC_TIMESTAMP()) AS active_promotions
         FROM carrier_claims cc
         LEFT JOIN stations st ON st.market_id = cc.market_id
         LEFT JOIN systems s ON s.system_address = st.system_address
         LEFT JOIN carrier_eddn_meta cem ON cem.market_id = cc.market_id
         LEFT JOIN carrier_settings cs ON cs.market_id = cc.market_id
         WHERE cc.user_id = ?
         ORDER BY (cc.status = 'verified' AND cc.verified_via = 'edmc') DESC, cc.created_at DESC`,
        [req.user.id]
      ),
      pool.query(
        `SELECT cp.id, cp.user_id, u.username, cp.market_id, cp.commodity_id,
                cp.order_type, cp.note, cp.expires_at, cp.created_at,
                st.name AS carrier_name, st.max_pad_size, st.distance_ls,
                s.system_address, s.name AS system_name,
                c.symbol AS commodity_symbol, c.name AS commodity_name,
                sm.buy_price, sm.sell_price, sm.stock, sm.demand, sm.updated_at AS market_updated_at,
                (cc.status = 'verified' AND cc.verified_via = 'edmc' AND cc.user_id = cp.user_id) AS owner_verified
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
        verified_via: r.verified_via || 'legacy',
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
        telemetry: {
          fuel_level: r.fuel_level !== null && r.fuel_level !== undefined ? Number(r.fuel_level) : null,
          jump_range_curr:
            r.jump_range_curr !== null && r.jump_range_curr !== undefined ? Number(r.jump_range_curr) : null,
          cargo_used: r.cargo_used !== null && r.cargo_used !== undefined ? Number(r.cargo_used) : null,
          cargo_capacity:
            r.cargo_capacity !== null && r.cargo_capacity !== undefined ? Number(r.cargo_capacity) : null,
        },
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
          discord_webhook_url: r.discord_webhook_url || '',
          discord_notify_jumps:
            r.discord_notify_jumps !== null && r.discord_notify_jumps !== undefined
              ? Boolean(Number(r.discord_notify_jumps))
              : true,
          discord_alerts: parseDiscordAlerts(r.discord_alerts, r.discord_notify_jumps),
          carrier_image_url: r.carrier_image_url || '',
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

router.put('/api/carriers/:marketId/settings', requireAuth, async (req, res) => {
  const marketId = String(req.params.marketId ?? '').trim();
  if (!/^\d+$/.test(marketId)) {
    res.status(400).json({ error: 'Valid carrier market_id is required.' });
    return;
  }

  try {
    await ensureCarrierSettingsTable();

    const [claims] = await pool.query(
      'SELECT user_id, status, verified_via FROM carrier_claims WHERE market_id = ? LIMIT 1',
      [marketId]
    );
    if (
      claims.length === 0 ||
      Number(claims[0].user_id) !== req.user.id ||
      claims[0].status !== 'verified' ||
      claims[0].verified_via !== 'edmc'
    ) {
      res.status(403).json({
        error:
          'Verify ownership of this Fleet Carrier via the Ornis EDMC Sync plugin before editing its settings.',
      });
      return;
    }

    // Preserve EDMC-synced fields when owner only updates Squadron, Note, Visibility, or Discord alerts
    const [existingSettings] = await pool.query(
      `SELECT display_name, docking_access, notorious_allowed, tariff_pct, services,
              jump_destination, jump_eta, discord_notify_jumps, discord_alerts
       FROM carrier_settings
       WHERE market_id = ?
       LIMIT 1`,
      [marketId]
    );
    const cur = existingSettings[0] ?? {};

    const body = req.body ?? {};
    const displayName =
      typeof body.display_name === 'string' && body.display_name.trim()
        ? body.display_name.trim().slice(0, 96)
        : cur.display_name || '';
    const dockingAccess = ALLOWED_DOCKING_ACCESS.has(body.docking_access)
      ? body.docking_access
      : cur.docking_access || 'all';
    const notoriousAllowed =
      typeof body.notorious_allowed === 'boolean'
        ? body.notorious_allowed
          ? 1
          : 0
        : cur.notorious_allowed !== undefined && cur.notorious_allowed !== null
          ? Number(cur.notorious_allowed)
          : 1;
    const tariffPct =
      body.tariff_pct !== undefined
        ? Math.min(Math.max(Math.round(Number(body.tariff_pct) || 0), 0), 100)
        : Number(cur.tariff_pct ?? 0);
    const services = Array.isArray(body.services)
      ? [...new Set(body.services.filter((s) => typeof s === 'string' && ALLOWED_CARRIER_SERVICES.has(s)))]
      : parseJsonArray(cur.services);
    const squadronTag = typeof body.squadron_tag === 'string' ? body.squadron_tag.trim().slice(0, 16) : '';
    const jumpDestination =
      typeof body.jump_destination === 'string'
        ? body.jump_destination.trim().slice(0, 128)
        : cur.jump_destination || '';
    const jumpEta =
      typeof body.jump_eta === 'string' ? body.jump_eta.trim().slice(0, 64) : cur.jump_eta || '';
    const publicNote = typeof body.public_note === 'string' ? body.public_note.trim().slice(0, 280) : '';
    const isPublic = body.is_public === false ? 0 : 1;
    const discordWebhookUrl =
      typeof body.discord_webhook_url === 'string' ? body.discord_webhook_url.trim().slice(0, 255) : '';
    if (discordWebhookUrl && !isValidDiscordWebhookUrl(discordWebhookUrl)) {
      res.status(400).json({
        error: 'Invalid Discord webhook URL. Must be a https://discord.com/api/webhooks/... URL.',
      });
      return;
    }
    const carrierImageUrl =
      typeof body.carrier_image_url === 'string' ? body.carrier_image_url.trim().slice(0, 500) : '';
    if (carrierImageUrl && !isValidCarrierImageUrl(carrierImageUrl)) {
      res.status(400).json({
        error: 'Invalid Carrier Image URL. Must be a valid https:// image URL.',
      });
      return;
    }
    const discordAlerts = parseDiscordAlerts(
      body.discord_alerts ?? cur.discord_alerts,
      body.discord_notify_jumps !== undefined
        ? body.discord_notify_jumps
          ? 1
          : 0
        : cur.discord_notify_jumps
    );
    const discordNotifyJumps =
      discordAlerts.departure || discordAlerts.cancelled || discordAlerts.arrival ? 1 : 0;

    await pool.query(
      `INSERT INTO carrier_settings (
         market_id, user_id, display_name, docking_access, notorious_allowed, tariff_pct,
         services, squadron_tag, jump_destination, jump_eta, public_note, is_public,
         discord_webhook_url, discord_notify_jumps, discord_alerts, carrier_image_url
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
         is_public = VALUES(is_public),
         discord_webhook_url = VALUES(discord_webhook_url),
         discord_notify_jumps = VALUES(discord_notify_jumps),
         discord_alerts = VALUES(discord_alerts),
         carrier_image_url = VALUES(carrier_image_url)`,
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
        discordWebhookUrl,
        discordNotifyJumps,
        JSON.stringify(discordAlerts),
        carrierImageUrl,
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
        discord_webhook_url: discordWebhookUrl,
        discord_notify_jumps: Boolean(discordNotifyJumps),
        discord_alerts: discordAlerts,
        carrier_image_url: carrierImageUrl,
        updated_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[API] PUT /api/carriers/:marketId/settings error:', err.message);
    res.status(500).json({ error: 'Failed to save carrier settings' });
  }
});

router.post('/api/carriers/:marketId/discord', requireAuth, async (req, res) => {
  const marketId = String(req.params.marketId ?? '').trim();
  if (!/^\d+$/.test(marketId)) {
    res.status(400).json({ error: 'Valid carrier market_id is required.' });
    return;
  }

  const type = typeof req.body?.type === 'string' ? req.body.type.trim() : 'status';
  const promotionId = Number(req.body?.promotion_id ?? 0);

  try {
    const [rows] = await pool.query(
      `SELECT cc.market_id, cc.user_id, cc.callsign,
              st.name AS station_name, s.name AS system_name,
              cem.services AS eddn_services,
              cs.display_name, cs.docking_access, cs.tariff_pct, cs.services,
              cs.jump_destination, cs.jump_eta, cs.public_note, cs.discord_webhook_url, cs.carrier_image_url
       FROM carrier_claims cc
       LEFT JOIN stations st ON st.market_id = cc.market_id
       LEFT JOIN systems s ON s.system_address = st.system_address
       LEFT JOIN carrier_eddn_meta cem ON cem.market_id = cc.market_id
       LEFT JOIN carrier_settings cs ON cs.market_id = cc.market_id
       WHERE cc.market_id = ? AND cc.user_id = ? AND cc.status = 'verified' AND cc.verified_via = 'edmc'
       LIMIT 1`,
      [marketId, req.user.id]
    );
    if (rows.length === 0) {
      res.status(403).json({
        error:
          'Verify ownership of this Fleet Carrier via the Ornis EDMC Sync plugin before sending Discord notifications.',
      });
      return;
    }

    const row = rows[0];
    const overrideUrl =
      typeof req.body?.webhook_url === 'string' && req.body.webhook_url.trim()
        ? req.body.webhook_url.trim()
        : '';
    const webhookUrl = overrideUrl || row.discord_webhook_url || '';
    if (!webhookUrl) {
      res.status(400).json({ error: 'Save a Discord webhook URL for this carrier first.' });
      return;
    }
    if (!isValidDiscordWebhookUrl(webhookUrl)) {
      res.status(400).json({ error: 'Invalid Discord webhook URL.' });
      return;
    }

    const origin = getRequestOrigin(req);
    const mergedServices = [
      ...new Set([...parseJsonArray(row.eddn_services), ...parseJsonArray(row.services)]),
    ];
    const carrierInfo = {
      callsign: row.station_name || row.callsign,
      display_name: row.display_name || '',
      commander: req.user.username || '',
      system_name: row.system_name || 'Unknown',
      docking_access: row.docking_access || 'all',
      tariff_pct: Number(row.tariff_pct ?? 0),
      jump_destination: row.jump_destination || '',
      jump_eta: row.jump_eta || '',
      public_note: row.public_note || '',
      image_url: row.carrier_image_url || '',
      services: mergedServices,
    };

    let embed;
    if (type === 'jump') {
      embed = buildCarrierJumpEmbed(carrierInfo, origin, 'scheduled');
    } else if (type === 'promotion' && Number.isInteger(promotionId) && promotionId > 0) {
      const [promoRows] = await pool.query(
        `SELECT cp.id, cp.order_type, cp.note, u.username,
                st.name AS carrier_name, s.name AS system_name,
                c.name AS commodity_name, sm.buy_price, sm.sell_price, sm.stock, sm.demand
         FROM carrier_promotions cp
         INNER JOIN users u ON u.id = cp.user_id
         INNER JOIN stations st ON st.market_id = cp.market_id
         INNER JOIN systems s ON s.system_address = st.system_address
         INNER JOIN commodities c ON c.id = cp.commodity_id
         LEFT JOIN station_markets sm ON sm.market_id = cp.market_id AND sm.commodity_id = cp.commodity_id
         WHERE cp.id = ? AND cp.market_id = ? AND cp.user_id = ?
         LIMIT 1`,
        [promotionId, marketId, req.user.id]
      );
      if (promoRows.length === 0) {
        res.status(404).json({ error: 'Promotion not found for this carrier.' });
        return;
      }
      embed = buildPromotionEmbed(
        promoRows[0],
        carrierInfo.display_name,
        origin,
        carrierInfo.image_url
      );
    } else {
      embed = buildCarrierStatusEmbed(carrierInfo, origin);
    }

    const result = await sendDiscordEmbed(webhookUrl, embed);
    if (!result.ok) {
      res.status(502).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[API] POST /api/carriers/:marketId/discord error:', err.message);
    res.status(500).json({ error: 'Failed to send Discord notification' });
  }
});

router.delete('/api/carriers/:marketId/claim', requireAuth, async (req, res) => {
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

export default router;
