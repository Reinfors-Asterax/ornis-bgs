import { pool } from './db.js';

export const DISCORD_WEBHOOK_RE =
  /^https:\/\/(?:discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/;

export const DOCKING_LABELS = {
  all: 'All',
  squadronfriends: 'Squadron & Friends',
  squadron: 'Squadron Only',
  friends: 'Friends Only',
  none: 'None (Closed)',
};

const ARRIVAL_DELAY_MS = (75 + 25) * 1000; // 1m 15s jump + 25s grace

export function parseDiscordAlerts(val, legacyNotifyJumps = 1) {
  const jumpDefault =
    legacyNotifyJumps !== null && legacyNotifyJumps !== undefined
      ? Boolean(Number(legacyNotifyJumps))
      : true;
  const defaults = {
    departure: jumpDefault,
    cancelled: jumpDefault,
    arrival: jumpDefault,
    promotions: true,
  };
  let obj = val;
  if (typeof val === 'string' && val.trim()) {
    try {
      obj = JSON.parse(val);
    } catch {
      obj = null;
    }
  }
  if (!obj || typeof obj !== 'object') return defaults;
  return {
    departure: obj.departure !== undefined ? Boolean(obj.departure) : defaults.departure,
    cancelled: obj.cancelled !== undefined ? Boolean(obj.cancelled) : defaults.cancelled,
    arrival: obj.arrival !== undefined ? Boolean(obj.arrival) : defaults.arrival,
    promotions: obj.promotions !== undefined ? Boolean(obj.promotions) : defaults.promotions,
  };
}

export function isValidDiscordWebhookUrl(url) {
  return typeof url === 'string' && DISCORD_WEBHOOK_RE.test(url.trim());
}

export function isValidCarrierImageUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 500) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

const SAFE_HOST_RE = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/;

export function getPublicOrigin(req) {
  const configured = (process.env.PUBLIC_URL || process.env.APP_URL || '').trim();
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured.replace(/\/+$/, '');
  }
  if (req) {
    const rawProto = String(req.get('x-forwarded-proto') || req.protocol || 'https')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const proto = rawProto === 'http' ? 'http' : 'https';
    const host = String(req.get('host') || '').trim();
    if (host && SAFE_HOST_RE.test(host)) {
      return `${proto}://${host}`;
    }
  }
  return 'https://ornis.asterax.xyz';
}

export async function sendDiscordEmbed(webhookUrl, embed) {
  if (!isValidDiscordWebhookUrl(webhookUrl)) {
    return { ok: false, error: 'Invalid Discord webhook URL.' };
  }
  try {
    const resp = await fetch(webhookUrl.trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Ornis Fleet Carrier',
        embeds: [embed],
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      return {
        ok: false,
        error: `Discord returned HTTP ${resp.status}${text ? `: ${text.slice(0, 120)}` : ''}`,
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || 'Failed to reach Discord webhook' };
  }
}

function formatCr(n) {
  return `${Math.round(Number(n) || 0).toLocaleString('en-US')} Cr`;
}

export function parseIsoEpochSeconds(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  // Require ISO-like timestamp (YYYY-MM-DDTHH:MM...) so free-text ETAs like "20:00 UTC" don't auto-expire
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

export function buildCarrierStatusEmbed(carrier, origin) {
  const titleParts = [carrier.callsign];
  if (carrier.display_name) titleParts.push(carrier.display_name);
  const fields = [
    { name: 'System', value: carrier.system_name || 'Unknown', inline: true },
    {
      name: 'Docking',
      value: DOCKING_LABELS[carrier.docking_access] || carrier.docking_access || 'All',
      inline: true,
    },
    { name: 'Tariff', value: `${Number(carrier.tariff_pct ?? 0)}%`, inline: true },
  ];
  if (carrier.jump_destination) {
    fields.push({
      name: 'Next Planned Jump',
      value: carrier.jump_eta
        ? `${carrier.jump_destination} (${carrier.jump_eta})`
        : carrier.jump_destination,
      inline: false,
    });
  }
  if (carrier.services?.length) {
    fields.push({
      name: 'Services',
      value: carrier.services.join(', '),
      inline: false,
    });
  }
  if (carrier.public_note) {
    fields.push({ name: 'Note', value: carrier.public_note, inline: false });
  }
  const footerText = carrier.commander ? `CMDR ${carrier.commander}` : 'Ornis Fleet Carrier';
  const embed = {
    title: `Fleet Carrier Status — ${titleParts.join(' · ')}`,
    url: `${origin}/api/carriers/${encodeURIComponent(carrier.callsign)}`,
    color: 0xe68a2e,
    fields,
    footer: { text: footerText },
    timestamp: new Date().toISOString(),
  };
  if (isValidCarrierImageUrl(carrier.image_url)) {
    embed.image = { url: carrier.image_url.trim() };
  }
  return embed;
}

export function buildCarrierJumpEmbed(carrier, origin, kind = 'scheduled') {
  const titleParts = [carrier.callsign];
  if (carrier.display_name) titleParts.push(carrier.display_name);
  const label = titleParts.join(' · ');
  const footerText = carrier.commander ? `CMDR ${carrier.commander}` : 'Ornis Fleet Carrier';
  const imageField = isValidCarrierImageUrl(carrier.image_url)
    ? { image: { url: carrier.image_url.trim() } }
    : {};

  if (kind === 'arrived') {
    const fields = [
      { name: 'Arrived In', value: `**${carrier.system_name || 'Unknown'}**`, inline: true },
    ];
    if (carrier.target_body && carrier.target_body !== carrier.system_name) {
      fields.push({ name: 'Orbiting', value: `**${carrier.target_body}**`, inline: true });
    }
    fields.push({
      name: 'Docking',
      value: DOCKING_LABELS[carrier.docking_access] || carrier.docking_access || 'All',
      inline: true,
    });
    if (carrier.public_note) {
      fields.push({ name: 'Note', value: carrier.public_note, inline: false });
    }
    const desc =
      carrier.confirmedBy === 'EDDN'
        ? 'Capital class signature confirmed via live EDDN telemetry.'
        : carrier.inferred
          ? 'Capital class signature detected (scheduled arrival completed).'
          : 'Capital class signature detected at destination.';
    return {
      title: `Carrier Arrived — ${label}`,
      description: desc,
      url: `${origin}/api/carriers/${encodeURIComponent(carrier.callsign)}`,
      color: 0x22c55e,
      fields,
      ...imageField,
      footer: { text: footerText },
      timestamp: new Date().toISOString(),
    };
  }

  if (kind === 'cancelled') {
    const fields = [
      { name: 'Staying In', value: `**${carrier.system_name || 'Unknown'}**`, inline: true },
    ];
    if (carrier.jump_destination) {
      fields.push({
        name: 'Cancelled Destination',
        value: carrier.jump_destination,
        inline: true,
      });
    }
    return {
      title: `Jump Cancelled — ${label}`,
      description: carrier.jump_destination
        ? `Carrier jump to **${carrier.jump_destination}** has been cancelled.`
        : 'Scheduled carrier jump has been cancelled.',
      url: `${origin}/api/carriers/${encodeURIComponent(carrier.callsign)}`,
      color: 0xd9534f,
      fields,
      ...imageField,
      footer: { text: footerText },
      timestamp: new Date().toISOString(),
    };
  }

  const fields = [
    { name: 'Departing From', value: `**${carrier.system_name || 'Unknown'}**`, inline: true },
    {
      name: 'Destination',
      value: `**${carrier.jump_destination || 'Not set'}**`,
      inline: true,
    },
  ];
  if (carrier.target_body && carrier.target_body !== carrier.jump_destination) {
    fields.push({ name: 'Orbit Destination', value: `**${carrier.target_body}**`, inline: true });
  }

  const depEpoch = parseIsoEpochSeconds(carrier.jump_eta);
  if (depEpoch) {
    const lockdownEpoch = depEpoch - 200; // 3m 20s before departure
    const arrivalEpoch = depEpoch + 75; // 1m 15s after departure
    fields.push({
      name: 'Estimated Lockdown',
      value: `<t:${lockdownEpoch}:t> (<t:${lockdownEpoch}:R>)`,
      inline: true,
    });
    fields.push({
      name: 'Estimated Departure',
      value: `<t:${depEpoch}:t> (<t:${depEpoch}:R>)`,
      inline: true,
    });
    fields.push({
      name: 'Estimated Arrival',
      value: `<t:${arrivalEpoch}:t> (<t:${arrivalEpoch}:R>)`,
      inline: true,
    });
  } else if (carrier.jump_eta) {
    fields.push({ name: 'Departure / ETA', value: carrier.jump_eta, inline: true });
  }

  fields.push({
    name: 'Docking',
    value: DOCKING_LABELS[carrier.docking_access] || carrier.docking_access || 'All',
    inline: true,
  });
  if (carrier.public_note) {
    fields.push({ name: 'Note', value: carrier.public_note, inline: false });
  }
  return {
    title: `Frame Shift Drive Charging — ${label}`,
    url: `${origin}/api/carriers/${encodeURIComponent(carrier.callsign)}`,
    color: 0x3b82f6,
    fields,
    ...imageField,
    footer: { text: footerText },
    timestamp: new Date().toISOString(),
  };
}

export function buildPromotionEmbed(promo, displayName, origin, imageUrl = '') {
  const isLoading = promo.order_type === 'loading';
  const action = isLoading ? 'LOADING (Carrier Buying)' : 'UNLOADING (Carrier Selling)';
  const price = isLoading ? promo.sell_price : promo.buy_price;
  const qty = isLoading ? promo.demand : promo.stock;
  const carrierLabel = displayName
    ? `${promo.carrier_name} (${displayName})`
    : promo.carrier_name;
  const fields = [
    { name: 'Carrier', value: carrierLabel, inline: true },
    { name: 'System', value: promo.system_name || 'Unknown', inline: true },
    { name: 'Commodity', value: promo.commodity_name, inline: true },
    { name: 'Price', value: price > 0 ? `${formatCr(price)}/t` : 'Live EDDN', inline: true },
    {
      name: isLoading ? 'Demand' : 'Stock',
      value: qty > 0 ? `${Number(qty).toLocaleString('en-US')} t` : 'See EDDN',
      inline: true,
    },
  ];
  if (promo.note) {
    fields.push({ name: 'Hauler Note', value: promo.note, inline: false });
  }
  const embed = {
    title: `${action}: ${promo.commodity_name}`,
    url: `${origin}/?view=trade`,
    color: isLoading ? 0x22c55e : 0xf59e0b,
    fields,
    footer: { text: `Posted by CMDR ${promo.username || 'Owner'} · Ornis BGS` },
    timestamp: new Date().toISOString(),
  };
  if (isValidCarrierImageUrl(imageUrl)) {
    embed.image = { url: imageUrl.trim() };
  }
  return embed;
}

/**
 * Called by EDDN ingestion whenever ANY CMDR docks at or opens market on a carrier.
 * If the carrier had a pending jump to this system, atomically confirms arrival and
 * fires the Discord arrival embed — even if the owner's PC/EDMC is completely off.
 */
export async function confirmCarrierArrivalFromEddn(marketId, systemName) {
  if (!marketId || !systemName) return;
  try {
    const [rows] = await pool.query(
      `SELECT cs.market_id, cs.display_name, cs.docking_access, cs.jump_destination, cs.jump_eta,
              cs.public_note, cs.discord_webhook_url, cs.discord_notify_jumps, cs.discord_alerts,
              cs.carrier_image_url, u.username AS commander,
              COALESCE(st.name, cc.callsign) AS callsign
       FROM carrier_settings cs
       LEFT JOIN users u ON u.id = cs.user_id
       LEFT JOIN stations st ON st.market_id = cs.market_id
       LEFT JOIN carrier_claims cc ON cc.market_id = cs.market_id
       WHERE cs.market_id = ?
         AND cs.jump_destination <> ''
         AND LOWER(cs.jump_destination) = LOWER(?)
       LIMIT 1`,
      [String(marketId), String(systemName).trim()]
    );
    if (rows.length === 0) return;

    const row = rows[0];
    // Atomic claim so only one worker/event ever fires the arrival embed
    const [upd] = await pool.query(
      `UPDATE carrier_settings
       SET jump_destination = '', jump_eta = ''
       WHERE market_id = ? AND jump_destination = ?`,
      [String(marketId), row.jump_destination]
    );
    if (Number(upd.affectedRows ?? 0) === 0) return;

    const alerts = parseDiscordAlerts(row.discord_alerts, row.discord_notify_jumps);
    if (row.discord_webhook_url && alerts.arrival) {
      const embed = buildCarrierJumpEmbed(
        {
          callsign: row.callsign || `FC-${String(marketId).slice(-6)}`,
          display_name: row.display_name || '',
          commander: row.commander || '',
          system_name: String(systemName).trim(),
          docking_access: row.docking_access || 'all',
          public_note: row.public_note || '',
          image_url: row.carrier_image_url || '',
          confirmedBy: 'EDDN',
        },
        getPublicOrigin(),
        'arrived'
      );
      await sendDiscordEmbed(row.discord_webhook_url, embed);
    }
  } catch (err) {
    console.error('[CarrierArrival] EDDN confirmation error:', err.message);
  }
}

let lastSweepMs = 0;

/**
 * Checks all carriers with an active ISO `jump_eta` whose arrival window
 * (`DepartureTime + 1m 40s`) has elapsed. Atomically updates carrier location
 * and sends the Discord arrival embed even if the owner disconnected & closed EDMC.
 */
export async function processDueCarrierArrivals(origin = getPublicOrigin()) {
  const nowMs = Date.now();
  let checked = 0;
  let arrived = 0;

  try {
    const [rows] = await pool.query(
      `SELECT cs.market_id, cs.display_name, cs.docking_access, cs.jump_destination, cs.jump_eta,
              cs.public_note, cs.discord_webhook_url, cs.discord_notify_jumps, cs.discord_alerts,
              cs.carrier_image_url, u.username AS commander,
              COALESCE(st.name, cc.callsign) AS callsign
       FROM carrier_settings cs
       LEFT JOIN users u ON u.id = cs.user_id
       LEFT JOIN stations st ON st.market_id = cs.market_id
       LEFT JOIN carrier_claims cc ON cc.market_id = cs.market_id
       WHERE cs.jump_destination <> '' AND cs.jump_eta <> ''`
    );

    checked = rows.length;
    for (const row of rows) {
      const depEpoch = parseIsoEpochSeconds(row.jump_eta);
      if (!depEpoch) continue;
      if (nowMs < depEpoch * 1000 + ARRIVAL_DELAY_MS) continue;

      // Atomic transition prevents duplicate Discord posts across concurrent workers/cron/EDMC
      const [upd] = await pool.query(
        `UPDATE carrier_settings
         SET jump_destination = '', jump_eta = ''
         WHERE market_id = ? AND jump_destination = ? AND jump_eta = ?`,
        [row.market_id, row.jump_destination, row.jump_eta]
      );
      if (Number(upd.affectedRows ?? 0) === 0) continue;

      arrived += 1;

      // Update station's system_address if the destination system exists in our DB
      const [sysRows] = await pool.query(
        'SELECT system_address, name FROM systems WHERE name = ? LIMIT 1',
        [row.jump_destination]
      );
      if (sysRows.length > 0) {
        await pool.query(
          'UPDATE stations SET system_address = ?, updated_at = UTC_TIMESTAMP(3) WHERE market_id = ?',
          [sysRows[0].system_address, row.market_id]
        );
      }

      const alerts = parseDiscordAlerts(row.discord_alerts, row.discord_notify_jumps);
      if (row.discord_webhook_url && alerts.arrival) {
        const embed = buildCarrierJumpEmbed(
          {
            callsign: row.callsign || `FC-${String(row.market_id).slice(-6)}`,
            display_name: row.display_name || '',
            commander: row.commander || '',
            system_name: sysRows[0]?.name || row.jump_destination,
            docking_access: row.docking_access || 'all',
            public_note: row.public_note || '',
            image_url: row.carrier_image_url || '',
            inferred: true,
          },
          origin,
          'arrived'
        );
        await sendDiscordEmbed(row.discord_webhook_url, embed);
      }
    }
  } catch (err) {
    console.error('[CarrierArrival] Sweep error:', err.message);
  }

  return { checked, arrived };
}

export function triggerThrottledArrivalSweep(origin) {
  const now = Date.now();
  if (now - lastSweepMs < 30_000) return;
  lastSweepMs = now;
  void processDueCarrierArrivals(origin);
}

export function startCarrierArrivalWatcher(origin = getPublicOrigin()) {
  const timer = setInterval(() => {
    void processDueCarrierArrivals(origin);
  }, 30_000);
  timer.unref();
  void processDueCarrierArrivals(origin);
  return timer;
}
