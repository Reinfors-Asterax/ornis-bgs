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
let pinnedCacheExpiresAt = 0;

export function invalidatePinnedSystemsCache() {
  pinnedAddressSet = null;
  pinnedCacheExpiresAt = 0;
}

async function getPinnedAddressSet() {
  const now = Date.now();
  if (pinnedAddressSet && now < pinnedCacheExpiresAt) {
    return pinnedAddressSet;
  }
  const [rows] = await pool.query(
    `SELECT DISTINCT p.system_address
       FROM squadron_pinned_systems p
       JOIN squadrons sq ON sq.id = p.squadron_id
      WHERE sq.discord_webhook_url <> ''`
  );
  pinnedAddressSet = new Set(rows.map((r) => String(r.system_address)));
  pinnedCacheExpiresAt = now + PINNED_CACHE_TTL_MS;
  return pinnedAddressSet;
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

export function evaluateAlertsFromRows(system, factions, conflicts, watchedFaction = '', opts = {}) {
  const checkConflicts = opts.alert_conflicts !== undefined ? Boolean(opts.alert_conflicts) : true;
  const checkExpansion = opts.alert_expansion !== undefined ? Boolean(opts.alert_expansion) : true;
  const checkRetreat = opts.alert_retreat !== undefined ? Boolean(opts.alert_retreat) : true;
  const watchedLower = String(watchedFaction || '').trim().toLowerCase();

  const matchesWatched = (name) =>
    !watchedLower || String(name || '').toLowerCase().includes(watchedLower);

  const alerts = [];

  if (checkConflicts) {
    for (const c of conflicts) {
      const statusLower = String(c.status || '').toLowerCase();
      if (statusLower === 'ended' || statusLower === 'concluded') continue;
      if (!matchesWatched(c.faction1_name) && !matchesWatched(c.faction2_name)) continue;
      const typeLabel = c.war_type || 'Conflict';
      const statusLabel = c.status ? c.status[0].toUpperCase() + c.status.slice(1) : 'Active';
      alerts.push({
        kind: 'conflict',
        severity: statusLower === 'active' ? 'critical' : 'high',
        summary: `${typeLabel} (${statusLabel} ${c.faction1_won_days}-${c.faction2_won_days}): ${c.faction1_name} vs ${c.faction2_name}`,
      });
    }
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
  const [[sysRows], [facRows], [conRows]] = await Promise.all([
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
  ]);

  if (!sysRows.length) return null;
  return {
    system: sysRows[0],
    factions: facRows,
    conflicts: conRows,
  };
}

export async function evaluateSystemBgsAlerts(systemAddress, watchedFaction = '', opts = {}) {
  const snap = await fetchSystemBgsSnapshot(systemAddress);
  if (!snap) return null;
  return evaluateAlertsFromRows(snap.system, snap.factions, snap.conflicts, watchedFaction, opts);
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

export async function checkSquadronPinnedAlerts(systemAddress) {
  try {
    const pinnedSet = await getPinnedAddressSet();
    if (!pinnedSet.has(String(systemAddress))) return;

    const [pinRows] = await pool.query(
      `SELECT p.*, sq.id AS sq_id, sq.name AS sq_name, sq.tag AS sq_tag,
              sq.avatar_url AS sq_avatar_url, sq.discord_webhook_url AS sq_webhook_url
         FROM squadron_pinned_systems p
         JOIN squadrons sq ON sq.id = p.squadron_id
        WHERE p.system_address = ? AND sq.discord_webhook_url <> ''`,
      [systemAddress]
    );
    if (!pinRows.length) return;

    const snap = await fetchSystemBgsSnapshot(systemAddress);
    if (!snap) return;

    const origin = getPublicOrigin(null);

    for (const pin of pinRows) {
      const evaluation = evaluateAlertsFromRows(
        snap.system,
        snap.factions,
        snap.conflicts,
        pin.watched_faction,
        pin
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

      if (evaluation.alertHash === pin.last_alert_hash) {
        continue;
      }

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
  } catch (err) {
    console.warn(`[SquadronAlerts] Failed checking pinned system ${systemAddress}:`, err?.message);
  }
}
