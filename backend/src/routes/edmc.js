import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { pool } from '../db.js';
import { requireAuth, sha256Hex } from '../auth.js';
import { ALLOWED_DOCKING_ACCESS, parseJsonArray } from '../lib/http.js';
import {
  buildCarrierJumpEmbed,
  getPublicOrigin,
  parseDiscordAlerts,
  processDueCarrierArrivals,
  sendDiscordEmbed,
} from '../carrier-discord.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const router = Router();
const getRequestOrigin = (req) => getPublicOrigin(req);

const EDMC_CREW_SERVICE_MAP = {
  refuel: 'refuel',
  repair: 'repair',
  rearm: 'rearm',
  shipyard: 'shipyard',
  outfitting: 'outfitting',
  exploration: 'universal_cartographics',
  vistagenomics: 'vista_genomics',
  pioneersupplies: 'pioneer_supplies',
  voucherredemption: 'redemption',
  bartender: 'bartender',
  blackmarket: 'black_market',
};

router.get('/api/edmc/token', requireAuth, async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT token_preview, last_used_at, created_at FROM user_edmc_tokens WHERE user_id = ? LIMIT 1',
      [req.user.id]
    );
    if (rows.length === 0) {
      res.json({ has_token: false, token_preview: null, last_used_at: null });
      return;
    }
    res.json({
      has_token: true,
      token_preview: rows[0].token_preview,
      last_used_at: rows[0].last_used_at,
      created_at: rows[0].created_at,
    });
  } catch (err) {
    console.error('[API] GET /api/edmc/token error:', err.message);
    res.status(500).json({ error: 'Failed to load EDMC sync token status' });
  }
});

router.post('/api/edmc/token', requireAuth, async (req, res) => {
  try {
    const rawToken = `orns_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(rawToken);
    const tokenPreview = `${rawToken.slice(0, 9)}...${rawToken.slice(-4)}`;

    await pool.query(
      `INSERT INTO user_edmc_tokens (user_id, token_hash, token_preview, last_used_at)
       VALUES (?, ?, ?, NULL)
       ON DUPLICATE KEY UPDATE
         token_hash = VALUES(token_hash),
         token_preview = VALUES(token_preview),
         last_used_at = NULL,
         created_at = UTC_TIMESTAMP(3)`,
      [req.user.id, tokenHash, tokenPreview]
    );

    res.status(201).json({ token: rawToken, token_preview: tokenPreview });
  } catch (err) {
    console.error('[API] POST /api/edmc/token error:', err.message);
    res.status(500).json({ error: 'Failed to generate EDMC sync token' });
  }
});

router.delete('/api/edmc/token', requireAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM user_edmc_tokens WHERE user_id = ?', [req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[API] DELETE /api/edmc/token error:', err.message);
    res.status(500).json({ error: 'Failed to revoke EDMC sync token' });
  }
});

router.get('/api/edmc/plugin', (_req, res) => {
  const pluginPath = path.resolve(__dirname, '../../../edmc-plugin/OrnisSync/load.py');
  if (!fs.existsSync(pluginPath)) {
    res.status(404).json({ error: 'EDMC plugin file not found' });
    return;
  }
  res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="load.py"');
  res.sendFile(pluginPath);
});

router.post('/api/edmc/sync', async (req, res) => {
  const authHeader = String(req.headers.authorization ?? '');
  const match = /^Bearer\s+([A-Za-z0-9_-]{16,128})$/i.exec(authHeader.trim());
  if (!match) {
    res.status(401).json({ error: 'Missing or invalid Bearer sync token' });
    return;
  }

  const tokenHash = sha256Hex(match[1]);
  const event = typeof req.body?.event === 'string' ? req.body.event.trim() : '';
  const entry = req.body?.entry && typeof req.body.entry === 'object' ? req.body.entry : null;
  if (!event || !entry) {
    res.status(400).json({ error: 'Missing journal event payload' });
    return;
  }

  const marketId = String(entry.CarrierID ?? entry.MarketID ?? '').trim();
  if (!/^\d+$/.test(marketId)) {
    res.status(400).json({ error: 'Missing valid CarrierID / MarketID in journal entry' });
    return;
  }

  try {
    const [tokenRows] = await pool.query(
      `SELECT t.user_id, u.username
       FROM user_edmc_tokens t
       INNER JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?
       LIMIT 1`,
      [tokenHash]
    );
    if (tokenRows.length === 0) {
      res.status(401).json({ error: 'Invalid or revoked EDMC sync token' });
      return;
    }
    const userId = Number(tokenRows[0].user_id);
    const commanderName =
      (typeof req.body?.cmdr === 'string' && req.body.cmdr.trim()) ||
      String(tokenRows[0].username || '').trim();

    await pool.query('UPDATE user_edmc_tokens SET last_used_at = UTC_TIMESTAMP(3) WHERE user_id = ?', [
      userId,
    ]);

    // Resolve callsign and ensure carrier station exists in `stations`
    const callsignFromEntry =
      typeof entry.Callsign === 'string' && entry.Callsign.trim()
        ? entry.Callsign.trim().slice(0, 128)
        : typeof entry.StationName === 'string' && entry.StationName.trim()
          ? entry.StationName.trim().slice(0, 128)
          : '';

    const [stRows] = await pool.query(
      `SELECT st.market_id, st.name, st.system_address, s.name AS system_name
       FROM stations st
       LEFT JOIN systems s ON s.system_address = st.system_address
       WHERE st.market_id = ?
       LIMIT 1`,
      [marketId]
    );

    let callsign = callsignFromEntry || stRows[0]?.name || `FC-${marketId.slice(-6)}`;
    // IMPORTANT: Never fall back to player_system — owner may be in a different system than their carrier!
    const reportedCarrierSystem =
      typeof req.body?.carrier_system === 'string' && req.body.carrier_system.trim()
        ? req.body.carrier_system.trim()
        : '';
    const reportedCarrierBody =
      typeof req.body?.carrier_body === 'string' && req.body.carrier_body.trim()
        ? req.body.carrier_body.trim()
        : typeof entry.Body === 'string' && entry.Body.trim()
          ? entry.Body.trim()
          : '';
    let currentSystemName = stRows[0]?.system_name || reportedCarrierSystem || '';

    const isLocationAuthoritativeEvent =
      event === 'CarrierJump' ||
      event === 'CarrierJumpCompleted' ||
      event === 'CarrierLocation' ||
      event === 'CarrierCAPI';

    // Helper to resolve a system_address by numeric address or exact system name
    async function resolveSystemAddress(addrCandidate, nameCandidate, starPos) {
      let sysAddr =
        addrCandidate && /^\d+$/.test(String(addrCandidate)) ? String(addrCandidate) : null;
      const sysName = typeof nameCandidate === 'string' ? nameCandidate.trim() : '';

      if (sysAddr) {
        const [sysRows] = await pool.query(
          'SELECT system_address, name FROM systems WHERE system_address = ? LIMIT 1',
          [sysAddr]
        );
        if (sysRows.length > 0) {
          return { address: String(sysRows[0].system_address), name: sysRows[0].name };
        }
        if (sysName && Array.isArray(starPos) && starPos.length === 3) {
          await pool.query(
            `INSERT IGNORE INTO systems (system_address, name, x, y, z, updated_at)
             VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
            [
              sysAddr,
              sysName.slice(0, 128),
              Number(starPos[0]) || 0,
              Number(starPos[1]) || 0,
              Number(starPos[2]) || 0,
            ]
          );
          return { address: sysAddr, name: sysName };
        }
      }

      if (sysName) {
        const [sysRows] = await pool.query(
          'SELECT system_address, name FROM systems WHERE name = ? LIMIT 1',
          [sysName]
        );
        if (sysRows.length > 0) {
          return { address: String(sysRows[0].system_address), name: sysRows[0].name };
        }
      }
      return null;
    }

    // If station isn't in DB yet, resolve using authoritative carrier system (or docked player system)
    if (stRows.length === 0) {
      const candidateName =
        (isLocationAuthoritativeEvent && typeof entry.StarSystem === 'string' && entry.StarSystem.trim()) ||
        reportedCarrierSystem ||
        (req.body?.docked_on_carrier === true && typeof req.body?.player_system === 'string'
          ? req.body.player_system.trim()
          : '');
      const candidateAddr = isLocationAuthoritativeEvent ? entry.SystemAddress : null;
      const resolved = await resolveSystemAddress(candidateAddr, candidateName, entry.StarPos);

      if (!resolved) {
        res.status(404).json({
          error: 'Carrier system not found in database yet. Dock at your carrier once with EDMC running, then retry.',
        });
        return;
      }

      currentSystemName = resolved.name;
      await pool.query(
        `INSERT INTO stations (market_id, system_address, name, station_type, is_carrier, max_pad_size, updated_at)
         VALUES (?, ?, ?, 'FleetCarrier', 1, 'L', UTC_TIMESTAMP(3))
         ON DUPLICATE KEY UPDATE
           system_address = VALUES(system_address),
           name = VALUES(name),
           is_carrier = 1,
           updated_at = UTC_TIMESTAMP(3)`,
        [marketId, resolved.address, callsign]
      );
    } else if (isLocationAuthoritativeEvent) {
      const targetName =
        (typeof entry.StarSystem === 'string' && entry.StarSystem.trim()) || reportedCarrierSystem;
      const resolved = await resolveSystemAddress(entry.SystemAddress, targetName, entry.StarPos);
      if (resolved) {
        await pool.query(
          'UPDATE stations SET system_address = ?, updated_at = UTC_TIMESTAMP(3) WHERE market_id = ?',
          [resolved.address, marketId]
        );
        currentSystemName = resolved.name;
      } else if (targetName) {
        currentSystemName = targetName;
      }
    }

    // Block takeover of ANY existing verified claim (legacy or EDMC) belonging to another CMDR
    const [existingClaims] = await pool.query(
      'SELECT user_id, status, verified_via FROM carrier_claims WHERE market_id = ? LIMIT 1',
      [marketId]
    );
    if (
      existingClaims.length > 0 &&
      existingClaims[0].status === 'verified' &&
      Number(existingClaims[0].user_id) !== userId
    ) {
      res.status(409).json({ error: 'This Fleet Carrier is already verified by another CMDR.' });
      return;
    }

    // Journal events like CarrierStats / CarrierJumpRequest are owner-only in Elite Dangerous:
    // automatically verify ownership via EDMC without any price challenge!
    await pool.query(
      `INSERT INTO carrier_claims (market_id, user_id, callsign, status, verified_via, challenge_commodity, challenge_price, verified_at)
       VALUES (?, ?, ?, 'verified', 'edmc', '', 0, UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE
         user_id = VALUES(user_id),
         callsign = VALUES(callsign),
         status = 'verified',
         verified_via = 'edmc',
         challenge_commodity = '',
         challenge_price = 0,
         verified_at = COALESCE(verified_at, UTC_TIMESTAMP(3))`,
      [marketId, userId, callsign]
    );

    // Load existing carrier_settings ONLY if owned by the same userId (never leak/inherit another user's webhook)
    const [existingSettings] = await pool.query(
      `SELECT user_id, display_name, docking_access, notorious_allowed, tariff_pct, services,
              squadron_tag, jump_destination, jump_eta, public_note, is_public,
              discord_webhook_url, discord_notify_jumps, discord_alerts, carrier_image_url
       FROM carrier_settings
       WHERE market_id = ?
       LIMIT 1`,
      [marketId]
    );
    const cur =
      existingSettings.length > 0 && Number(existingSettings[0].user_id) === userId
        ? existingSettings[0]
        : {};

    let displayName = cur.display_name || '';
    let dockingAccess = cur.docking_access || 'all';
    let notoriousAllowed =
      cur.notorious_allowed !== undefined && cur.notorious_allowed !== null
        ? Number(cur.notorious_allowed)
        : 1;
    let tariffPct = Number(cur.tariff_pct ?? 0);
    let jumpDestination = cur.jump_destination || '';
    let jumpEta = cur.jump_eta || '';
    let syncedServices = null;

    if (typeof entry.Name === 'string' && entry.Name.trim()) {
      displayName = entry.Name.trim().slice(0, 96);
    }
    if (typeof entry.DockingAccess === 'string') {
      const norm = entry.DockingAccess.trim().toLowerCase();
      if (ALLOWED_DOCKING_ACCESS.has(norm)) dockingAccess = norm;
    }
    if (typeof entry.AllowNotorious === 'boolean') {
      notoriousAllowed = entry.AllowNotorious ? 1 : 0;
    }
    if (event === 'CarrierStats' && entry.Finance && typeof entry.Finance === 'object') {
      const rates = Object.entries(entry.Finance)
        .filter(([k, v]) => k.startsWith('TaxRate_') && typeof v === 'number' && Number.isFinite(v))
        .map(([, v]) => v);
      if (rates.length > 0) {
        tariffPct = Math.min(100, Math.max(0, Math.round(Math.max(...rates))));
      }
    }

    if (event === 'CarrierStats') {
      if (Array.isArray(entry.Crew)) {
        const svcs = [];
        for (const member of entry.Crew) {
          if (!member || member.Activated !== true) continue;
          const roleKey = String(member.CrewRole ?? '').toLowerCase();
          const mapped = EDMC_CREW_SERVICE_MAP[roleKey];
          if (mapped) svcs.push(mapped);
        }
        syncedServices = [...new Set(svcs)];
      }
      const fuelLevel =
        typeof entry.FuelLevel === 'number' && Number.isFinite(entry.FuelLevel)
          ? Math.min(1000, Math.max(0, Math.round(entry.FuelLevel)))
          : null;
      const jumpRangeCurr =
        typeof entry.JumpRangeCurr === 'number' && Number.isFinite(entry.JumpRangeCurr)
          ? Math.max(0, Number(entry.JumpRangeCurr.toFixed(2)))
          : null;
      const spaceUsage = entry.SpaceUsage && typeof entry.SpaceUsage === 'object' ? entry.SpaceUsage : null;
      const cargoUsed =
        spaceUsage && typeof spaceUsage.Cargo === 'number' && Number.isFinite(spaceUsage.Cargo)
          ? Math.max(0, Math.round(spaceUsage.Cargo))
          : null;
      const cargoCapacity =
        spaceUsage && typeof spaceUsage.TotalCapacity === 'number' && Number.isFinite(spaceUsage.TotalCapacity)
          ? Math.max(0, Math.round(spaceUsage.TotalCapacity))
          : spaceUsage
            ? 25000
            : null;

      if (syncedServices !== null || fuelLevel !== null || jumpRangeCurr !== null || cargoUsed !== null) {
        await pool.query(
          `INSERT INTO carrier_eddn_meta (market_id, services, fuel_level, jump_range_curr, cargo_used, cargo_capacity)
           VALUES (?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             services = COALESCE(VALUES(services), services),
             fuel_level = COALESCE(VALUES(fuel_level), fuel_level),
             jump_range_curr = COALESCE(VALUES(jump_range_curr), jump_range_curr),
             cargo_used = COALESCE(VALUES(cargo_used), cargo_used),
             cargo_capacity = COALESCE(VALUES(cargo_capacity), cargo_capacity),
             updated_at = UTC_TIMESTAMP(3)`,
          [
            marketId,
            syncedServices !== null ? JSON.stringify(syncedServices) : null,
            fuelLevel,
            jumpRangeCurr,
            cargoUsed,
            cargoCapacity,
          ]
        );
      }
    }

    const previousJumpDest = jumpDestination;

    if (event === 'CarrierJumpRequest') {
      if (typeof entry.SystemName === 'string' && entry.SystemName.trim()) {
        jumpDestination = entry.SystemName.trim().slice(0, 128);
      }
      if (typeof entry.DepartureTime === 'string' && entry.DepartureTime.trim()) {
        jumpEta = entry.DepartureTime.trim().slice(0, 64);
      }
    } else if (
      event === 'CarrierJumpCancelled' ||
      event === 'CarrierJump' ||
      event === 'CarrierJumpCompleted'
    ) {
      jumpDestination = '';
      jumpEta = '';
    } else if (
      isLocationAuthoritativeEvent &&
      jumpDestination &&
      currentSystemName &&
      jumpDestination.toLowerCase() === currentSystemName.toLowerCase()
    ) {
      jumpDestination = '';
      jumpEta = '';
    }

    await pool.query(
      `INSERT INTO carrier_settings (
         market_id, user_id, display_name, docking_access, notorious_allowed, tariff_pct,
         services, squadron_tag, jump_destination, jump_eta, public_note, is_public,
         discord_webhook_url, discord_notify_jumps
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         user_id = VALUES(user_id),
         display_name = VALUES(display_name),
         docking_access = VALUES(docking_access),
         notorious_allowed = VALUES(notorious_allowed),
         tariff_pct = VALUES(tariff_pct),
         jump_destination = VALUES(jump_destination),
         jump_eta = VALUES(jump_eta)`,
      [
        marketId,
        userId,
        displayName,
        dockingAccess,
        notoriousAllowed,
        tariffPct,
        JSON.stringify(parseJsonArray(cur.services)),
        cur.squadron_tag || '',
        jumpDestination,
        jumpEta,
        cur.public_note || '',
        cur.is_public !== undefined && cur.is_public !== null ? Number(cur.is_public) : 1,
        cur.discord_webhook_url || '',
        cur.discord_notify_jumps !== undefined && cur.discord_notify_jumps !== null
          ? Number(cur.discord_notify_jumps)
          : 1,
      ]
    );

    // Optional automatic Discord jump notification from EDMC (respects per-alert toggles)
    const webhookUrl = cur.discord_webhook_url || '';
    const alerts = parseDiscordAlerts(cur.discord_alerts, cur.discord_notify_jumps);
    const isArrivalEvent = event === 'CarrierJump' || event === 'CarrierJumpCompleted';
    const alertEnabled =
      (event === 'CarrierJumpRequest' && alerts.departure) ||
      (event === 'CarrierJumpCancelled' && alerts.cancelled) ||
      (isArrivalEvent && alerts.arrival);
    // Deduplicate: if server watcher or EDDN already completed the pending jump while EDMC was closed, skip double-posting
    const alreadyCompletedOnServer =
      isArrivalEvent &&
      !previousJumpDest &&
      (event === 'CarrierJumpCompleted' ||
        (stRows[0]?.system_name &&
          currentSystemName &&
          stRows[0].system_name.toLowerCase() === currentSystemName.toLowerCase()));

    let discordSent = false;
    if (webhookUrl && alertEnabled && !alreadyCompletedOnServer) {
      const origin = getRequestOrigin(req);
      const kind =
        event === 'CarrierJumpCancelled'
          ? 'cancelled'
          : isArrivalEvent
            ? 'arrived'
            : 'scheduled';
      const cancelledDest =
        (typeof entry.SystemName === 'string' && entry.SystemName.trim()) || previousJumpDest || '';
      const embed = buildCarrierJumpEmbed(
        {
          callsign,
          display_name: displayName,
          commander: commanderName,
          system_name: currentSystemName || 'Unknown',
          docking_access: dockingAccess,
          jump_destination: kind === 'cancelled' ? cancelledDest : jumpDestination || 'Unknown',
          jump_eta: jumpEta,
          target_body: reportedCarrierBody || '',
          inferred: Boolean(entry.Inferred),
          public_note: cur.public_note || '',
          image_url: cur.carrier_image_url || '',
        },
        origin,
        kind
      );
      // MUST await on serverless (Vercel freezes execution immediately after res.json)
      const hookRes = await sendDiscordEmbed(webhookUrl, embed);
      discordSent = hookRes.ok;
    }

    res.json({
      ok: true,
      market_id: marketId,
      callsign,
      current_system: currentSystemName || null,
      verified: true,
      event,
      discord_sent: discordSent,
    });
  } catch (err) {
    console.error('[API] POST /api/edmc/sync error:', err.message);
    res.status(500).json({ error: 'EDMC sync failed' });
  }
});

router.get('/api/cron/carrier-arrivals', async (req, res) => {
  const secret = (process.env.CRON_SECRET || '').trim();
  if (!secret) {
    res.status(503).json({ error: 'CRON_SECRET is not configured' });
    return;
  }
  const provided = String(req.headers.authorization || '');
  const expected = `Bearer ${secret}`;
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const result = await processDueCarrierArrivals(getPublicOrigin());
  res.json({ ok: true, ...result });
});

export default router;
