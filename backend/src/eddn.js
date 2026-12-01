import zlib from 'node:zlib';
import { promisify } from 'node:util';
import * as zmq from 'zeromq';
import { pool } from './db.js';

const inflateAsync = promisify(zlib.inflate);

const EDDN_URL = process.env.EDDN_URL ?? 'tcp://eddn.edcd.io:9500';
const JOURNAL_SCHEMA = 'https://eddn.edcd.io/schemas/journal/1';
const BGS_EVENTS = new Set(['FSDJump', 'Location', 'CarrierJump']);
const MIN_TICK_INTERVAL_MS = 20 * 60 * 60 * 1000;

const MAX_SYSTEM_CACHE = 50000;
const MAX_FACTION_CACHE = 100000;

const systemUpdatedCache = new Map();
const factionIdCache = new Map();

let lastRecordedTickMs = 0;

function cacheSet(map, key, val, limit) {
  if (map.size >= limit) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, val);
}

async function maybeRecordTick(conn, eventTime) {
  const eventMs = eventTime.getTime();
  if (lastRecordedTickMs === 0) {
    const [rows] = await conn.execute(
      'SELECT tick_time FROM ticks ORDER BY tick_time DESC LIMIT 1'
    );
    if (rows.length > 0) {
      lastRecordedTickMs = new Date(rows[0].tick_time).getTime();
    }
  }
  if (eventMs - lastRecordedTickMs >= MIN_TICK_INTERVAL_MS) {
    await conn.execute('INSERT IGNORE INTO ticks (tick_time) VALUES (?)', [eventTime]);
    lastRecordedTickMs = eventMs;
  }
}

function isLiveGameVersion(gameversion) {
  if (!gameversion) return true;
  return !String(gameversion).startsWith('3.');
}

function cleanEdToken(value) {
  if (!value) return null;
  let s = String(value).trim();
  if (!s) return null;
  if (s.startsWith('$') && s.endsWith(';')) {
    s = s.slice(1, -1);
    s = s.replace(/^(government|economy|SYSTEM_SECURITY|system_security|Faction_HappinessBand)_/i, '');
    s = s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  return s;
}

async function resolveFactionIds(conn, factions, controllingName, eventTime) {
  const factionIdByName = new Map();
  const missing = [];

  const allEntries = [];
  for (const f of factions) {
    if (f?.Name) {
      allEntries.push({
        name: f.Name,
        allegiance: f.Allegiance ?? null,
        government: cleanEdToken(f.Government),
      });
    }
  }
  if (controllingName && !allEntries.some((e) => e.name === controllingName)) {
    allEntries.push({ name: controllingName, allegiance: null, government: null });
  }

  for (const entry of allEntries) {
    const cached = factionIdCache.get(entry.name);
    if (cached) {
      factionIdByName.set(entry.name, cached);
    } else {
      missing.push(entry);
    }
  }

  if (missing.length > 0) {
    const placeholders = missing.map(() => '(?, ?, ?, ?)').join(', ');
    const values = [];
    for (const m of missing) {
      values.push(m.name, m.allegiance, m.government, eventTime);
    }
    await conn.execute(
      `INSERT INTO factions (name, allegiance, government, updated_at)
       VALUES ${placeholders}
       ON DUPLICATE KEY UPDATE
         allegiance = COALESCE(VALUES(allegiance), allegiance),
         government = COALESCE(VALUES(government), government),
         updated_at = GREATEST(updated_at, VALUES(updated_at))`,
      values
    );

    const namePlaceholders = missing.map(() => '?').join(', ');
    const [rows] = await conn.execute(
      `SELECT id, name FROM factions WHERE name IN (${namePlaceholders})`,
      missing.map((m) => m.name)
    );
    for (const row of rows) {
      const id = Number(row.id);
      factionIdByName.set(row.name, id);
      cacheSet(factionIdCache, row.name, id, MAX_FACTION_CACHE);
    }
  }

  return factionIdByName;
}

async function processBgsMessage(payload) {
  if (payload?.$schemaRef !== JOURNAL_SCHEMA) return;
  if (!isLiveGameVersion(payload.header?.gameversion)) return;

  const msg = payload.message;
  if (!msg || !msg.event || !BGS_EVENTS.has(msg.event)) return;
  if (!msg.SystemAddress || !msg.StarSystem || !Array.isArray(msg.StarPos)) return;

  // Drop uninhabited systems immediately to minimize DB size and I/O.
  if (!msg.Population || msg.Population <= 0) return;
  if (!Array.isArray(msg.Factions) || msg.Factions.length === 0) return;

  const eventTime = msg.timestamp ? new Date(msg.timestamp) : new Date();
  const eventMs = eventTime.getTime();
  if (Number.isNaN(eventMs)) return;

  // Fast in-memory stale check (avoids external DB round-trip for duplicate jumps)
  const cachedUpdatedMs = systemUpdatedCache.get(msg.SystemAddress);
  if (cachedUpdatedMs !== undefined && cachedUpdatedMs >= eventMs) {
    return;
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    if (cachedUpdatedMs === undefined) {
      const [existingSys] = await conn.execute(
        'SELECT updated_at FROM systems WHERE system_address = ? LIMIT 1',
        [msg.SystemAddress]
      );
      if (existingSys.length > 0) {
        const dbMs = new Date(existingSys[0].updated_at).getTime();
        cacheSet(systemUpdatedCache, msg.SystemAddress, dbMs, MAX_SYSTEM_CACHE);
        if (dbMs >= eventMs) {
          await conn.rollback();
          return;
        }
      }
    }

    const controllingName =
      typeof msg.SystemFaction === 'string'
        ? msg.SystemFaction
        : (msg.SystemFaction?.Name ?? null);

    const factionIdByName = await resolveFactionIds(
      conn,
      msg.Factions,
      controllingName,
      eventTime
    );

    const controllingFactionId = controllingName
      ? (factionIdByName.get(controllingName) ?? null)
      : null;

    await conn.execute(
      `INSERT INTO systems (
         system_address, name, x, y, z, population,
         controlling_faction_id, allegiance, government, security, economy, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         name = VALUES(name),
         x = VALUES(x),
         y = VALUES(y),
         z = VALUES(z),
         population = VALUES(population),
         controlling_faction_id = VALUES(controlling_faction_id),
         allegiance = VALUES(allegiance),
         government = VALUES(government),
         security = VALUES(security),
         economy = VALUES(economy),
         updated_at = VALUES(updated_at)`,
      [
        msg.SystemAddress,
        msg.StarSystem,
        msg.StarPos[0],
        msg.StarPos[1],
        msg.StarPos[2],
        msg.Population,
        controllingFactionId,
        msg.SystemAllegiance ?? null,
        cleanEdToken(msg.SystemGovernment),
        cleanEdToken(msg.SystemSecurity),
        cleanEdToken(msg.SystemEconomy),
        eventTime,
      ]
    );

    const [currentRows] = await conn.execute(
      'SELECT faction_id, influence, state FROM faction_presence WHERE system_address = ?',
      [msg.SystemAddress]
    );
    const currentByFaction = new Map();
    for (const row of currentRows) {
      currentByFaction.set(Number(row.faction_id), {
        influence: Number(row.influence),
        state: String(row.state),
      });
    }

    const presentIds = [];
    const presencePlaceholders = [];
    const presenceValues = [];
    const historyPlaceholders = [];
    const historyValues = [];
    let influenceShifted = false;

    for (const f of msg.Factions) {
      const factionId = factionIdByName.get(f.Name);
      if (!factionId) continue;
      presentIds.push(factionId);

      const influence = Number((f.Influence ?? 0).toFixed(6));
      const state = f.FactionState ?? 'None';
      const happiness = f.Happiness ?? null;

      presencePlaceholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?)');
      presenceValues.push(
        msg.SystemAddress,
        factionId,
        influence,
        state,
        happiness,
        JSON.stringify(f.ActiveStates ?? []),
        JSON.stringify(f.PendingStates ?? []),
        JSON.stringify(f.RecoveringStates ?? []),
        eventTime
      );

      const prev = currentByFaction.get(factionId);
      const changed =
        !prev ||
        Math.abs(prev.influence - influence) > 0.000001 ||
        prev.state !== state;

      if (changed) {
        historyPlaceholders.push('(?, ?, ?, ?, ?, ?)');
        historyValues.push(msg.SystemAddress, factionId, influence, state, happiness, eventTime);
        if (prev && Math.abs(prev.influence - influence) > 0.0001) {
          influenceShifted = true;
        }
      }
    }

    if (presencePlaceholders.length > 0) {
      await conn.execute(
        `INSERT INTO faction_presence (
           system_address, faction_id, influence, state, happiness,
           active_states, pending_states, recovering_states, updated_at
         ) VALUES ${presencePlaceholders.join(', ')}
         ON DUPLICATE KEY UPDATE
           influence = VALUES(influence),
           state = VALUES(state),
           happiness = VALUES(happiness),
           active_states = VALUES(active_states),
           pending_states = VALUES(pending_states),
           recovering_states = VALUES(recovering_states),
           updated_at = VALUES(updated_at)`,
        presenceValues
      );
    }

    if (historyPlaceholders.length > 0) {
      await conn.execute(
        `INSERT INTO faction_history (
           system_address, faction_id, influence, state, happiness, recorded_at
         ) VALUES ${historyPlaceholders.join(', ')}`,
        historyValues
      );
    }

    if (influenceShifted) {
      await maybeRecordTick(conn, eventTime);
    }

    if (presentIds.length > 0) {
      const placeholders = presentIds.map(() => '?').join(',');
      await conn.execute(
        `DELETE FROM faction_presence
         WHERE system_address = ? AND faction_id NOT IN (${placeholders})`,
        [msg.SystemAddress, ...presentIds]
      );
    }

    await conn.execute('DELETE FROM conflicts WHERE system_address = ?', [msg.SystemAddress]);
    if (Array.isArray(msg.Conflicts) && msg.Conflicts.length > 0) {
      const conflictPlaceholders = [];
      const conflictValues = [];
      for (const c of msg.Conflicts) {
        const f1Id = factionIdByName.get(c.Faction1?.Name ?? '');
        const f2Id = factionIdByName.get(c.Faction2?.Name ?? '');
        if (!f1Id || !f2Id) continue;
        conflictPlaceholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        conflictValues.push(
          msg.SystemAddress,
          c.WarType ?? 'war',
          c.Status ?? 'active',
          f1Id,
          c.Faction1.Stake ?? '',
          c.Faction1.WonDays ?? 0,
          f2Id,
          c.Faction2.Stake ?? '',
          c.Faction2.WonDays ?? 0,
          eventTime
        );
      }
      if (conflictPlaceholders.length > 0) {
        await conn.execute(
          `INSERT INTO conflicts (
             system_address, war_type, status,
             faction1_id, faction1_stake, faction1_won_days,
             faction2_id, faction2_stake, faction2_won_days, updated_at
           ) VALUES ${conflictPlaceholders.join(', ')}`,
          conflictValues
        );
      }
    }

    await conn.commit();
    cacheSet(systemUpdatedCache, msg.SystemAddress, eventMs, MAX_SYSTEM_CACHE);
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function warmCaches() {
  try {
    const [[sysRows], [facRows]] = await Promise.all([
      pool.query('SELECT system_address, updated_at FROM systems LIMIT ?', [MAX_SYSTEM_CACHE]),
      pool.query('SELECT id, name FROM factions LIMIT ?', [MAX_FACTION_CACHE]),
    ]);
    for (const r of sysRows) {
      systemUpdatedCache.set(Number(r.system_address), new Date(r.updated_at).getTime());
    }
    for (const r of facRows) {
      factionIdCache.set(String(r.name), Number(r.id));
    }
    console.log(
      `[EDDN] Pre-warmed caches: ${systemUpdatedCache.size} systems, ${factionIdCache.size} factions`
    );
  } catch (err) {
    console.error('[EDDN] Cache pre-warm skipped:', err.message);
  }
}

export async function startEddnListener() {
  await warmCaches();

  const sock = new zmq.Subscriber();
  sock.connect(EDDN_URL);
  sock.subscribe('');
  console.log(`[EDDN] Subscribed to ${EDDN_URL}`);

  let processed = 0;
  for await (const [msgBuf] of sock) {
    try {
      const inflated = (await inflateAsync(msgBuf)).toString('utf8');
      const payload = JSON.parse(inflated);
      await processBgsMessage(payload);
      processed += 1;
      if (processed % 500 === 0) {
        console.log(
          `[EDDN] Processed ${processed} messages (cached ${systemUpdatedCache.size} systems, ${factionIdCache.size} factions)`
        );
      }
    } catch (err) {
      console.error('[EDDN] Failed to process message:', err.message);
    }
  }
}
