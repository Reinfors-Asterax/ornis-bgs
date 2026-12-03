import crypto from 'node:crypto';
import { pool } from './db.js';
import {
  getPublicOrigin,
  isValidCarrierImageUrl,
  isValidDiscordWebhookUrl,
} from './carrier-discord.js';
import { matchesSystemName } from './native-faction.js';

const PINNED_CACHE_TTL_MS = 60 * 1000;
let pinnedAddressSet = null;
let pinnedFactionIdSet = null;
let pinnedCacheExpiresAt = 0;

export function invalidatePinnedSystemsCache() {
  pinnedAddressSet = null;
  pinnedFactionIdSet = null;
  pinnedCacheExpiresAt = 0;
}

async function ensurePinnedCaches() {
  const now = Date.now();
  if (pinnedAddressSet && pinnedFactionIdSet && now < pinnedCacheExpiresAt) {
    return { addresses: pinnedAddressSet, factionIds: pinnedFactionIdSet };
  }
  const [[sysRows], [facRows]] = await Promise.all([
    pool.query(
      `SELECT DISTINCT p.system_address
         FROM squadron_pinned_systems p
         JOIN squadrons sq ON sq.id = p.squadron_id
        WHERE sq.discord_webhook_url <> ''`
    ),
    pool.query(
      `SELECT DISTINCT pf.faction_id
         FROM squadron_pinned_factions pf
         JOIN squadrons sq ON sq.id = pf.squadron_id
        WHERE sq.discord_webhook_url <> ''`
    ),
  ]);
  pinnedAddressSet = new Set(sysRows.map((r) => String(r.system_address)));
  pinnedFactionIdSet = new Set(facRows.map((r) => Number(r.faction_id)));
  pinnedCacheExpiresAt = now + PINNED_CACHE_TTL_MS;
  return { addresses: pinnedAddressSet, factionIds: pinnedFactionIdSet };
}

export async function sendSquadronDiscord(webhookUrl, squadron, embed) {
  if (!isValidDiscordWebhookUrl(webhookUrl)) {
    return { ok: false, error: 'Invalid Discord webhook URL.' };
  }
  try {
    const payload = {
      username: squadron.tag ? `[${squadron.tag}] ${squadron.name}` : squadron.name,
      embeds: [embed],
    };
    if (isValidCarrierImageUrl(squadron.avatar_url)) {
      payload.avatar_url = squadron.avatar_url.trim();
    }
    const resp = await fetch(webhookUrl.trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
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

function parseJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function hasState(faction, target) {
  if (faction.state === target) return true;
  const active = parseJsonArray(faction.active_states);
  if (active.some((s) => (typeof s === 'string' ? s : s?.State) === target)) return true;
  return false;
}

export function evaluateAlertsFromRows(
  system,
  factions,
  conflicts,
  watchedFaction = '',
  opts = {},
  deltaByFaction = null
) {
  const checkConflicts = opts.alert_conflicts !== undefined ? Boolean(opts.alert_conflicts) : true;
  const checkExpansion = opts.alert_expansion !== undefined ? Boolean(opts.alert_expansion) : true;
  const checkRetreat = opts.alert_retreat !== undefined ? Boolean(opts.alert_retreat) : true;
  const watchedLower = String(watchedFaction || '').trim().toLowerCase();

  const matchesWatched = (name) =>
    !watchedLower || String(name || '').toLowerCase().includes(watchedLower);

  const alerts = [];
  const activeConflictFactions = new Set();

  for (const c of conflicts) {
    const statusLower = String(c.status || '').toLowerCase();
    if (statusLower === 'ended' || statusLower === 'concluded') continue;
    activeConflictFactions.add(String(c.faction1_name || '').toLowerCase());
    activeConflictFactions.add(String(c.faction2_name || '').toLowerCase());
    if (!checkConflicts) continue;
    if (!matchesWatched(c.faction1_name) && !matchesWatched(c.faction2_name)) continue;
    const typeLabel = c.war_type || 'Conflict';
    const statusLabel = c.status ? c.status[0].toUpperCase() + c.status.slice(1) : 'Active';
    alerts.push({
      kind: 'conflict',
      severity: statusLower === 'active' ? 'critical' : 'high',
      summary: `${typeLabel} (${statusLabel} ${c.faction1_won_days}-${c.faction2_won_days}): ${c.faction1_name} vs ${c.faction2_name}`,
    });
  }

  for (const f of factions) {
    if (!matchesWatched(f.name)) continue;
    const inf = Number(f.influence) || 0;
    const pct = `${(inf * 100).toFixed(1)}%`;

    if (checkExpansion && (inf >= 0.7 || hasState(f, 'Expansion'))) {
      const tag = hasState(f, 'Expansion') ? 'Expansion active' : 'Expansion Watch (>=70%)';
      alerts.push({
        kind: 'expansion',
        severity: 'high',
        summary: `${f.name} at ${pct} — ${tag}`,
      });
    }

    const isNative =
      (f.home_system_address !== null &&
        f.home_system_address !== undefined &&
        String(f.home_system_address) === String(system.system_address)) ||
      matchesSystemName(f.name, system.name);

    if (checkRetreat && !isNative && (inf <= 0.05 || hasState(f, 'Retreat'))) {
      const tag = hasState(f, 'Retreat') ? 'Retreat active' : 'Retreat Risk (<=5%)';
      alerts.push({
        kind: 'retreat',
        severity: 'critical',
        summary: `${f.name} at ${pct} — ${tag}`,
      });
    }

    if (deltaByFaction && !activeConflictFactions.has(String(f.name || '').toLowerCase())) {
      const delta = deltaByFaction.get(Number(f.faction_id));
      if (delta !== undefined && delta <= -0.05) {
        alerts.push({
          kind: 'anomaly',
          severity: 'critical',
          summary: `${f.name} dropped ${(delta * 100).toFixed(1)}% (now ${pct}) — Possible BGS Attack`,
        });
      }
    }
  }

  const alertHash =
    alerts.length > 0
      ? crypto
          .createHash('sha1')
          .update(
            alerts
              .map((a) => `${a.kind}:${a.summary}`)
              .sort()
              .join('|')
          )
          .digest('hex')
          .slice(0, 16)
      : '';

  return { system, factions, conflicts, alerts, alertHash };
}

export async function fetchSystemBgsSnapshot(systemAddress) {
  const [[sysRows], [facRows], [conRows], [histRows]] = await Promise.all([
    pool.query(
      `SELECT s.system_address, s.name, s.controlling_faction_id, s.updated_at, f.name AS controlling_faction
         FROM systems s
         LEFT JOIN factions f ON f.id = s.controlling_faction_id
        WHERE s.system_address = ?
        LIMIT 1`,
      [systemAddress]
    ),
    pool.query(
      `SELECT fp.faction_id, f.name, f.home_system_address, fp.influence, fp.state, fp.active_states
         FROM faction_presence fp
         JOIN factions f ON f.id = fp.faction_id
        WHERE fp.system_address = ?
        ORDER BY fp.influence DESC`,
      [systemAddress]
    ),
    pool.query(
      `SELECT c.war_type, c.status, c.faction1_won_days, c.faction2_won_days,
              f1.name AS faction1_name, f2.name AS faction2_name
         FROM conflicts c
         JOIN factions f1 ON f1.id = c.faction1_id
         JOIN factions f2 ON f2.id = c.faction2_id
        WHERE c.system_address = ?`,
      [systemAddress]
    ),
    pool.query(
      `SELECT faction_id, influence, recorded_at
         FROM faction_history
        WHERE system_address = ?
          AND recorded_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 72 HOUR)
        ORDER BY faction_id ASC, recorded_at DESC
        LIMIT 80`,
      [systemAddress]
    ),
  ]);

  if (!sysRows.length) return null;

  const deltaByFaction = new Map();
  const seen = new Map();
  for (const h of histRows) {
    const fid = Number(h.faction_id);
    if (!seen.has(fid)) {
      seen.set(fid, Number(h.influence));
    } else if (!deltaByFaction.has(fid)) {
      const latestInf = seen.get(fid);
      const prevInf = Number(h.influence);
      deltaByFaction.set(fid, Number((latestInf - prevInf).toFixed(6)));
    }
  }

  return {
    system: sysRows[0],
    factions: facRows,
    conflicts: conRows,
    deltaByFaction,
  };
}

export async function evaluateSystemBgsAlerts(systemAddress, watchedFaction = '', opts = {}) {
  const snap = await fetchSystemBgsSnapshot(systemAddress);
  if (!snap) return null;
  return evaluateAlertsFromRows(
    snap.system,
    snap.factions,
    snap.conflicts,
    watchedFaction,
    opts,
    snap.deltaByFaction
  );
}

export function buildPinnedSystemAlertEmbed(squadron, pin, evaluation, origin) {
  const { system, factions, alerts } = evaluation;
  const hasCritical = alerts.some((a) => a.severity === 'critical');
  const color = alerts.length === 0 ? 0x22c55e : hasCritical ? 0xd9534f : 0xe68a2e;

  const topStandings = factions
    .slice(0, 6)
    .map((f) => {
      const pct = ((Number(f.influence) || 0) * 100).toFixed(1);
      const stateTag = f.state && f.state !== 'None' ? ` (${f.state})` : '';
      return `• **${f.name}**: ${pct}%${stateTag}`;
    })
    .join('\n');

  const fields = [];
  if (system.controlling_faction) {
    fields.push({ name: 'Controlling Faction', value: system.controlling_faction, inline: true });
  }
  if (pin.watched_faction) {
    fields.push({ name: 'Watched Faction', value: pin.watched_faction, inline: true });
  }
  fields.push({
    name: alerts.length > 0 ? `BGS Alerts (${alerts.length})` : 'BGS Status',
    value:
      alerts.length > 0
        ? alerts.map((a) => `• **${a.kind.toUpperCase()}**: ${a.summary}`).join('\n')
        : 'All clear — no conflict, expansion, or retreat thresholds triggered.',
    inline: false,
  });
  if (topStandings) {
    fields.push({ name: 'Influence Standings', value: topStandings, inline: false });
  }

  const embed = {
    title:
      alerts.length > 0
        ? `BGS Alert — ${system.name}`
        : `Pinned System Report — ${system.name}`,
    url: `${origin}/system/${system.system_address}`,
    color,
    fields,
    footer: {
      text: `${squadron.tag ? `[${squadron.tag}] ` : ''}${squadron.name} · Pinned System`,
    },
    timestamp: new Date().toISOString(),
  };

  if (isValidCarrierImageUrl(squadron.avatar_url)) {
    embed.thumbnail = { url: squadron.avatar_url.trim() };
  }
  return embed;
}

export async function checkSquadronPinnedAlerts(systemAddress, updatedFactionIds = []) {
  try {
    const { addresses, factionIds } = await ensurePinnedCaches();

    if (addresses.has(String(systemAddress))) {
      const [pinRows] = await pool.query(
        `SELECT p.*, sq.id AS sq_id, sq.name AS sq_name, sq.tag AS sq_tag,
                sq.avatar_url AS sq_avatar_url, sq.discord_webhook_url AS sq_webhook_url
           FROM squadron_pinned_systems p
           JOIN squadrons sq ON sq.id = p.squadron_id
          WHERE p.system_address = ? AND sq.discord_webhook_url <> ''`,
        [systemAddress]
      );
      if (pinRows.length) {
        const snap = await fetchSystemBgsSnapshot(systemAddress);
        if (snap) {
          const origin = getPublicOrigin(null);
          for (const pin of pinRows) {
            const evaluation = evaluateAlertsFromRows(
              snap.system,
              snap.factions,
              snap.conflicts,
              pin.watched_faction,
              pin,
              snap.deltaByFaction
            );
            if (evaluation.alerts.length === 0) {
              if (pin.last_alert_hash) {
                await pool.query(
                  `UPDATE squadron_pinned_systems SET last_alert_hash = '' WHERE id = ?`,
                  [pin.id]
                );
              }
              continue;
            }
            if (evaluation.alertHash === pin.last_alert_hash) continue;

            const squadron = {
              id: pin.sq_id,
              name: pin.sq_name,
              tag: pin.sq_tag || '',
              avatar_url: pin.sq_avatar_url || '',
            };
            const embed = buildPinnedSystemAlertEmbed(squadron, pin, evaluation, origin);
            const sent = await sendSquadronDiscord(pin.sq_webhook_url, squadron, embed);
            if (sent.ok) {
              await pool.query(
                `UPDATE squadron_pinned_systems
                    SET last_alert_hash = ?, last_alerted_at = NOW(3)
                  WHERE id = ?`,
                [evaluation.alertHash, pin.id]
              );
            }
          }
        }
      }
    }

    const matchingFactionIds = updatedFactionIds
      .map(Number)
      .filter((id) => Number.isFinite(id) && factionIds.has(id));
    if (matchingFactionIds.length > 0) {
      const placeholders = matchingFactionIds.map(() => '?').join(', ');
      const [facPins] = await pool.query(
        `SELECT pf.*, sq.id AS sq_id, sq.name AS sq_name, sq.tag AS sq_tag,
                sq.avatar_url AS sq_avatar_url, sq.discord_webhook_url AS sq_webhook_url
           FROM squadron_pinned_factions pf
           JOIN squadrons sq ON sq.id = pf.squadron_id
          WHERE pf.faction_id IN (${placeholders}) AND sq.discord_webhook_url <> ''`,
        matchingFactionIds
      );
      if (facPins.length) {
        const origin = getPublicOrigin(null);
        const evalCache = new Map();
        for (const pin of facPins) {
          const evalKey = `${pin.faction_id}:${pin.alert_conflicts ? 1 : 0}:${pin.alert_expansion ? 1 : 0}:${pin.alert_retreat ? 1 : 0}`;
          let evaluation = evalCache.get(evalKey);
          if (!evaluation) {
            evaluation = await evaluateFactionBgsAlerts(pin.faction_id, pin);
            evalCache.set(evalKey, evaluation);
          }
          if (!evaluation) continue;

          if (evaluation.alerts.length === 0) {
            if (pin.last_alert_hash) {
              await pool.query(
                `UPDATE squadron_pinned_factions SET last_alert_hash = '' WHERE id = ?`,
                [pin.id]
              );
            }
            continue;
          }
          if (evaluation.alertHash === pin.last_alert_hash) continue;

          const squadron = {
            id: pin.sq_id,
            name: pin.sq_name,
            tag: pin.sq_tag || '',
            avatar_url: pin.sq_avatar_url || '',
          };
          const embed = buildPinnedFactionAlertEmbed(squadron, pin, evaluation, origin);
          const sent = await sendSquadronDiscord(pin.sq_webhook_url, squadron, embed);
          if (sent.ok) {
            await pool.query(
              `UPDATE squadron_pinned_factions
                  SET last_alert_hash = ?, last_alerted_at = NOW(3)
                WHERE id = ?`,
              [evaluation.alertHash, pin.id]
            );
          }
        }
      }
    }
  } catch (err) {
    console.warn(`[SquadronAlerts] Failed checking pinned alerts for ${systemAddress}:`, err?.message);
  }
}

export async function evaluateFactionBgsAlerts(factionId, opts = {}) {
  const checkConflicts = opts.alert_conflicts !== undefined ? Boolean(opts.alert_conflicts) : true;
  const checkExpansion = opts.alert_expansion !== undefined ? Boolean(opts.alert_expansion) : true;
  const checkRetreat = opts.alert_retreat !== undefined ? Boolean(opts.alert_retreat) : true;

  const [[facRows], [presRows], [conRows]] = await Promise.all([
    pool.query(
      `SELECT id, name, allegiance, government, home_system_address, system_count, updated_at
         FROM factions WHERE id = ? LIMIT 1`,
      [factionId]
    ),
    pool.query(
      `SELECT fp.system_address, s.name AS system_name, fp.influence, fp.state, fp.active_states
         FROM faction_presence fp
         JOIN systems s ON s.system_address = fp.system_address
        WHERE fp.faction_id = ?
        ORDER BY fp.influence DESC`,
      [factionId]
    ),
    pool.query(
      `SELECT c.system_address, s.name AS system_name, c.war_type, c.status,
              c.faction1_won_days, c.faction2_won_days,
              f1.name AS faction1_name, f2.name AS faction2_name
         FROM conflicts c
         JOIN systems s ON s.system_address = c.system_address
         JOIN factions f1 ON f1.id = c.faction1_id
         JOIN factions f2 ON f2.id = c.faction2_id
        WHERE c.faction1_id = ? OR c.faction2_id = ?`,
      [factionId, factionId]
    ),
  ]);

  if (!facRows.length) return null;
  const faction = facRows[0];
  const alerts = [];

  if (checkConflicts) {
    for (const c of conRows) {
      const statusLower = String(c.status || '').toLowerCase();
      if (statusLower === 'ended' || statusLower === 'concluded') continue;
      const typeLabel = c.war_type || 'Conflict';
      const statusLabel = c.status ? c.status[0].toUpperCase() + c.status.slice(1) : 'Active';
      alerts.push({
        kind: 'conflict',
        severity: statusLower === 'active' ? 'critical' : 'high',
        summary: `${c.system_name} — ${typeLabel} (${statusLabel} ${c.faction1_won_days}-${c.faction2_won_days}): ${c.faction1_name} vs ${c.faction2_name}`,
      });
    }
  }

  for (const row of presRows) {
    const inf = Number(row.influence) || 0;
    const pct = `${(inf * 100).toFixed(1)}%`;

    if (checkExpansion && (inf >= 0.7 || hasState(row, 'Expansion'))) {
      const tag = hasState(row, 'Expansion') ? 'Expansion active' : 'Expansion Watch (>=70%)';
      alerts.push({
        kind: 'expansion',
        severity: 'high',
        summary: `${row.system_name} at ${pct} — ${tag}`,
      });
    }

    const isNative =
      (faction.home_system_address !== null &&
        faction.home_system_address !== undefined &&
        String(faction.home_system_address) === String(row.system_address)) ||
      matchesSystemName(faction.name, row.system_name);

    if (checkRetreat && !isNative && (inf <= 0.05 || hasState(row, 'Retreat'))) {
      const tag = hasState(row, 'Retreat') ? 'Retreat active' : 'Retreat Risk (<=5%)';
      alerts.push({
        kind: 'retreat',
        severity: 'critical',
        summary: `${row.system_name} at ${pct} — ${tag}`,
      });
    }
  }

  const alertHash =
    alerts.length > 0
      ? crypto
          .createHash('sha1')
          .update(
            alerts
              .map((a) => `${a.kind}:${a.summary}`)
              .sort()
              .join('|')
          )
          .digest('hex')
          .slice(0, 16)
      : '';

  return {
    faction,
    systemCount: presRows.length,
    topSystems: presRows.slice(0, 8),
    alerts,
    alertHash,
  };
}

export function buildPinnedFactionAlertEmbed(squadron, pin, evaluation, origin) {
  const { faction, systemCount, topSystems, alerts } = evaluation;
  const hasCritical = alerts.some((a) => a.severity === 'critical');
  const color = alerts.length === 0 ? 0x22c55e : hasCritical ? 0xd9534f : 0xe68a2e;

  const standings = topSystems
    .map((s) => {
      const pct = ((Number(s.influence) || 0) * 100).toFixed(1);
      const stateTag = s.state && s.state !== 'None' ? ` (${s.state})` : '';
      return `• **${s.system_name}**: ${pct}%${stateTag}`;
    })
    .join('\n');

  const fields = [
    { name: 'Presence', value: `${systemCount} systems`, inline: true },
  ];
  if (faction.allegiance) {
    fields.push({ name: 'Allegiance', value: faction.allegiance, inline: true });
  }
  fields.push({
    name: alerts.length > 0 ? `BGS Alerts (${alerts.length})` : 'BGS Status',
    value:
      alerts.length > 0
        ? alerts.slice(0, 12).map((a) => `• **${a.kind.toUpperCase()}**: ${a.summary}`).join('\n')
        : 'All clear — no conflict, expansion, or retreat thresholds triggered across watched systems.',
    inline: false,
  });
  if (standings) {
    fields.push({ name: 'Top Systems', value: standings, inline: false });
  }

  const embed = {
    title:
      alerts.length > 0
        ? `Faction BGS Alert — ${faction.name}`
        : `Pinned Faction Report — ${faction.name}`,
    url: `${origin}/faction/${faction.id}`,
    color,
    fields,
    footer: {
      text: `${squadron.tag ? `[${squadron.tag}] ` : ''}${squadron.name} · Pinned Faction`,
    },
    timestamp: new Date().toISOString(),
  };

  if (isValidCarrierImageUrl(squadron.avatar_url)) {
    embed.thumbnail = { url: squadron.avatar_url.trim() };
  }
  return embed;
}

function truncateField(text, max = 1000) {
  if (!text) return '—';
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

export async function buildSquadronTickDigestEmbed(squadron, origin, tickDate = null) {
  const [[facPins], [sysPins]] = await Promise.all([
    pool.query(
      `SELECT * FROM squadron_pinned_factions WHERE squadron_id = ? ORDER BY faction_name ASC LIMIT 25`,
      [squadron.id]
    ),
    pool.query(
      `SELECT * FROM squadron_pinned_systems WHERE squadron_id = ? ORDER BY system_name ASC LIMIT 25`,
      [squadron.id]
    ),
  ]);

  const [facEvals, sysEvals] = await Promise.all([
    Promise.all(facPins.map((pin) => evaluateFactionBgsAlerts(pin.faction_id, pin))),
    Promise.all(
      sysPins.map((pin) => evaluateSystemBgsAlerts(pin.system_address, pin.watched_faction, pin))
    ),
  ]);

  const validFacs = facEvals.filter(Boolean);
  const validSys = sysEvals.filter(Boolean);
  const pinnedCount = validFacs.length + validSys.length;

  let alertCount = 0;
  let hasCritical = false;
  const fields = [];

  for (let i = 0; i < facPins.length; i += 1) {
    const evalRes = facEvals[i];
    if (!evalRes) continue;
    alertCount += evalRes.alerts.length;
    if (evalRes.alerts.some((a) => a.severity === 'critical')) hasCritical = true;

    const lines = evalRes.topSystems.slice(0, 6).map((s) => {
      const pct = ((Number(s.influence) || 0) * 100).toFixed(1);
      const st = s.state && s.state !== 'None' ? ` (${s.state})` : '';
      return `• **${s.system_name}**: ${pct}%${st}`;
    });
    if (evalRes.alerts.length > 0) {
      lines.push(...evalRes.alerts.slice(0, 4).map((a) => `⚠ **${a.kind.toUpperCase()}**: ${a.summary}`));
    }
    fields.push({
      name: `Faction · ${evalRes.faction.name} (${evalRes.systemCount} sys)`,
      value: truncateField(lines.join('\n') || 'No presence data recorded.'),
      inline: false,
    });
  }

  for (let i = 0; i < sysPins.length; i += 1) {
    const pin = sysPins[i];
    const evalRes = sysEvals[i];
    if (!evalRes) continue;
    alertCount += evalRes.alerts.length;
    if (evalRes.alerts.some((a) => a.severity === 'critical')) hasCritical = true;

    const lines = evalRes.factions.slice(0, 6).map((f) => {
      const pct = ((Number(f.influence) || 0) * 100).toFixed(1);
      const st = f.state && f.state !== 'None' ? ` (${f.state})` : '';
      return `• **${f.name}**: ${pct}%${st}`;
    });
    if (evalRes.alerts.length > 0) {
      lines.push(...evalRes.alerts.slice(0, 4).map((a) => `⚠ **${a.kind.toUpperCase()}**: ${a.summary}`));
    }
    const headerSuffix = pin.watched_faction ? ` (${pin.watched_faction})` : '';
    fields.push({
      name: `System · ${evalRes.system.name}${headerSuffix}`,
      value: truncateField(lines.join('\n') || 'No faction standings recorded.'),
      inline: false,
    });
  }

  const cappedFields =
    fields.length > 24
      ? [
          ...fields.slice(0, 23),
          {
            name: 'Additional Pinned Targets',
            value: `+${fields.length - 23} more pinned items available on the dashboard.`,
            inline: false,
          },
        ]
      : fields;

  const tickLabel = tickDate
    ? `Tick confirmed <t:${Math.floor(new Date(tickDate).getTime() / 1000)}:R> · `
    : '';
  const color = alertCount === 0 ? 0x22c55e : hasCritical ? 0xd9534f : 0xe68a2e;

  const embed = {
    title: `BGS Tick Report — ${squadron.tag ? `[${squadron.tag}] ` : ''}${squadron.name}`,
    description: `${tickLabel}${validFacs.length} faction(s) · ${validSys.length} system(s) · ${alertCount} active alert(s)`,
    url: `${origin}/dashboard`,
    color,
    fields: cappedFields,
    footer: { text: 'Ornis Combined BGS Digest' },
    timestamp: new Date().toISOString(),
  };

  if (isValidCarrierImageUrl(squadron.avatar_url)) {
    embed.thumbnail = { url: squadron.avatar_url.trim() };
  }

  return { embed, pinnedCount, alertCount };
}

export async function dispatchSquadronTickDigest(squadron, origin, tickDate = null) {
  if (!squadron?.discord_webhook_url) {
    return { ok: false, error: 'No squadron Discord webhook is configured.' };
  }
  const { embed, pinnedCount, alertCount } = await buildSquadronTickDigestEmbed(
    squadron,
    origin,
    tickDate
  );
  if (pinnedCount === 0) {
    return { ok: false, error: 'Pin at least one faction or system before sending a tick report.' };
  }
  const sent = await sendSquadronDiscord(squadron.discord_webhook_url, squadron, embed);
  if (!sent.ok) return sent;
  return { ok: true, pinnedCount, alertCount };
}

export async function dispatchAllSquadronTickDigests(tickDate) {
  try {
    const [sqRows] = await pool.query(
      `SELECT id, name, tag, avatar_url, discord_webhook_url
         FROM squadrons
        WHERE discord_webhook_url <> '' AND discord_tick_digest = 1`
    );
    if (!sqRows.length) return;
    const origin = getPublicOrigin(null);
    for (const sq of sqRows) {
      await dispatchSquadronTickDigest(sq, origin, tickDate).catch(() => {});
    }
  } catch (err) {
    console.warn('[SquadronAlerts] Failed dispatching tick digests:', err?.message);
  }
}
