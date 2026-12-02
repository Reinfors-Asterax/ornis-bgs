import zlib from 'node:zlib';
import { promisify } from 'node:util';
import * as zmq from 'zeromq';
import { pool } from './db.js';

const inflateAsync = promisify(zlib.inflate);

const EDDN_URL = process.env.EDDN_URL ?? 'tcp://eddn.edcd.io:9500';
const JOURNAL_SCHEMA = 'https://eddn.edcd.io/schemas/journal/1';
const BGS_EVENTS = new Set(['FSDJump', 'Location', 'CarrierJump']);
const STATION_EVENTS = new Set(['Docked', 'Location']);
const MIN_TICK_INTERVAL_MS = 20 * 60 * 60 * 1000;
const TICK_QUORUM_COUNT = 5;
const TICK_QUORUM_WINDOW_MS = 15 * 60 * 1000;
const UNCHANGED_THROTTLE_MS = 15 * 60 * 1000;

const MAX_SYSTEM_CACHE = 50000;
const MAX_FACTION_CACHE = 100000;
const WORKER_CONCURRENCY = Math.max(1, Number(process.env.EDDN_CONCURRENCY ?? 6) || 6);
const MAX_PENDING_QUEUE = 2000;

// LRU caches: Map iteration order is insertion order; cacheGet refreshes recency.
const systemCache = new Map(); // systemAddress(string) -> { updatedMs: number, hash: string | null }
const factionIdCache = new Map(); // factionName(string) -> id(number)

let lastRecordedTickMs = 0;
const recentShiftSystems = new Map(); // systemAddress(string) -> eventMs(number)

function cacheGet(map, key) {
  const val = map.get(key);
  if (val !== undefined) {
    map.delete(key);
    map.set(key, val);
  }
  return val;
}

function cacheSet(map, key, val, limit) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= limit) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, val);
}

function toBigIntString(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  return /^\d+$/.test(s) ? s : null;
}

function extractBigIntFromRawJson(raw, fieldName) {
  const re = new RegExp(`"${fieldName}"\\s*:\\s*(\\d+)`);
  const match = raw.match(re);
  return match ? match[1] : null;
}

async function maybeRecordTick(conn, systemAddress, eventTime) {
  const eventMs = eventTime.getTime();
  if (lastRecordedTickMs === 0) {
    const [rows] = await conn.execute(
      'SELECT tick_time FROM ticks ORDER BY tick_time DESC LIMIT 1'
    );
    if (rows.length > 0) {
      lastRecordedTickMs = new Date(rows[0].tick_time).getTime();
    }
  }

  if (eventMs - lastRecordedTickMs < MIN_TICK_INTERVAL_MS) return;

  // Evict stale shift samples outside quorum window
  for (const [addr, ts] of recentShiftSystems) {
    if (eventMs - ts > TICK_QUORUM_WINDOW_MS) {
      recentShiftSystems.delete(addr);
    }
  }
  recentShiftSystems.set(systemAddress, eventMs);

  if (recentShiftSystems.size >= TICK_QUORUM_COUNT) {
    const earliestMs = Math.min(...recentShiftSystems.values());
    const tickDate = new Date(earliestMs);
    await conn.execute('INSERT IGNORE INTO ticks (tick_time) VALUES (?)', [tickDate]);
    lastRecordedTickMs = earliestMs;
    recentShiftSystems.clear();
    console.log(`[EDDN] Confirmed daily tick at ${tickDate.toISOString()} (${TICK_QUORUM_COUNT}+ systems shifted)`);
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

function inferMaxPadSize(msg) {
  const pads = msg.LandingPads;
  if (pads && typeof pads === 'object') {
    if (Number(pads.Large) > 0) return 'L';
    if (Number(pads.Medium) > 0) return 'M';
    if (Number(pads.Small) > 0) return 'S';
  }
  const type = String(msg.StationType ?? '').toLowerCase();
  if (!type) return null;
  if (type.includes('outpost')) return 'M';
  if (
    type.includes('coriolis') ||
    type.includes('orbis') ||
    type.includes('ocellus') ||
    type.includes('asteroid') ||
    type.includes('mega') ||
    type.includes('crateroutpost') ||
    type.includes('craterport') ||
    type.includes('surface')
  ) {
    return 'L';
  }
  return null;
}

function computePayloadHash(msg, controllingName) {
  const factions = Array.isArray(msg.Factions)
    ? msg.Factions.map(
        (f) =>
          `${f.Name ?? ''}:${Number(f.Influence ?? 0).toFixed(5)}:${f.FactionState ?? 'None'}:${
            (f.PendingStates ?? []).length
          }:${(f.RecoveringStates ?? []).length}`
      )
        .sort()
        .join('|')
    : '';
  const conflicts = Array.isArray(msg.Conflicts)
    ? msg.Conflicts.map(
        (c) =>
          `${c.WarType ?? ''}:${c.Status ?? ''}:${c.Faction1?.Name ?? ''}:${c.Faction1?.WonDays ?? 0}:${
            c.Faction2?.Name ?? ''
          }:${c.Faction2?.WonDays ?? 0}`
      )
        .sort()
        .join('|')
    : '';
  return `${controllingName ?? ''}#${msg.Population ?? 0}#${factions}#${conflicts}`;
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
    const cached = cacheGet(factionIdCache, entry.name);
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

async function upsertStation(conn, systemAddress, marketId, msg, eventTime) {
  if (!marketId || !msg.StationName) return;
  if (msg.StationType === 'FleetCarrier') return;

  const stationFactionName =
    typeof msg.StationFaction === 'string'
      ? msg.StationFaction
      : (msg.StationFaction?.Name ?? null);

  let controllingFactionId = null;
  if (stationFactionName) {
    const resolved = await resolveFactionIds(conn, [], stationFactionName, eventTime);
    controllingFactionId = resolved.get(stationFactionName) ?? null;
  }

  await conn.execute(
    `INSERT INTO stations (
       market_id, system_address, name, station_type,
       controlling_faction_id, economy, max_pad_size, distance_ls, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       system_address = VALUES(system_address),
       name = VALUES(name),
       station_type = COALESCE(VALUES(station_type), station_type),
       controlling_faction_id = COALESCE(VALUES(controlling_faction_id), controlling_faction_id),
       economy = COALESCE(VALUES(economy), economy),
       max_pad_size = COALESCE(VALUES(max_pad_size), max_pad_size),
       distance_ls = COALESCE(VALUES(distance_ls), distance_ls),
       updated_at = GREATEST(updated_at, VALUES(updated_at))`,
    [
      marketId,
      systemAddress,
      String(msg.StationName).slice(0, 128),
      msg.StationType ? String(msg.StationType).slice(0, 48) : null,
      controllingFactionId,
      cleanEdToken(msg.StationEconomy),
      inferMaxPadSize(msg),
      typeof msg.DistFromStarLS === 'number' ? msg.DistFromStarLS : null,
      eventTime,
    ]
  );
}

async function processStationOnlyMessage(msg, systemAddress, marketId, eventTime) {
  if (!systemAddress || !marketId || !msg.StationName) return;
  if (msg.StationType === 'FleetCarrier') return;

  const conn = await pool.getConnection();
  try {
    const [exists] = await conn.execute(
      'SELECT 1 FROM systems WHERE system_address = ? LIMIT 1',
      [systemAddress]
    );
    if (exists.length === 0) return;
    await upsertStation(conn, systemAddress, marketId, msg, eventTime);
  } finally {
    conn.release();
  }
}

async function processBgsMessage(payload, rawText) {
  if (payload?.$schemaRef !== JOURNAL_SCHEMA) return;
  if (!isLiveGameVersion(payload.header?.gameversion)) return;

  const msg = payload.message;
  if (!msg || !msg.event) return;

  const isBgsEvent = BGS_EVENTS.has(msg.event);
  const isStationEvent = STATION_EVENTS.has(msg.event);
  if (!isBgsEvent && !isStationEvent) return;

  const systemAddress =
    extractBigIntFromRawJson(rawText, 'SystemAddress') ?? toBigIntString(msg.SystemAddress);
  const marketId =
    extractBigIntFromRawJson(rawText, 'MarketID') ?? toBigIntString(msg.MarketID);

  if (!systemAddress) return;

  const eventTime = msg.timestamp ? new Date(msg.timestamp) : new Date();
  const eventMs = eventTime.getTime();
  if (Number.isNaN(eventMs)) return;

  // Handle Docked events (station ownership/metadata only)
  if (!isBgsEvent) {
    await processStationOnlyMessage(msg, systemAddress, marketId, eventTime);
    return;
  }

  if (!msg.StarSystem || !Array.isArray(msg.StarPos)) return;

  // Drop uninhabited systems immediately to minimize DB size and I/O.
  if (!msg.Population || msg.Population <= 0) return;
  if (!Array.isArray(msg.Factions) || msg.Factions.length === 0) return;

  const controllingName =
    typeof msg.SystemFaction === 'string'
      ? msg.SystemFaction
      : (msg.SystemFaction?.Name ?? null);
  const payloadHash = computePayloadHash(msg, controllingName);

  // Fast in-memory stale & no-op check
  const cached = cacheGet(systemCache, systemAddress);
  if (cached !== undefined) {
    if (cached.updatedMs >= eventMs) {
      if (isStationEvent && marketId && msg.StationName) {
        await processStationOnlyMessage(msg, systemAddress, marketId, eventTime);
      }
      return;
    }
    if (cached.hash === payloadHash && eventMs - cached.updatedMs < UNCHANGED_THROTTLE_MS) {
      if (isStationEvent && marketId && msg.StationName) {
        await processStationOnlyMessage(msg, systemAddress, marketId, eventTime);
      }
      return;
    }
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    if (cached === undefined) {
      const [existingSys] = await conn.execute(
        'SELECT updated_at FROM systems WHERE system_address = ? LIMIT 1',
        [systemAddress]
      );
      if (existingSys.length > 0) {
        const dbMs = new Date(existingSys[0].updated_at).getTime();
        cacheSet(systemCache, systemAddress, { updatedMs: dbMs, hash: null }, MAX_SYSTEM_CACHE);
        if (dbMs >= eventMs) {
          await conn.rollback();
          return;
        }
      }
    }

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
        systemAddress,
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
      [systemAddress]
    );
    const currentByFaction = new Map();
    for (const row of currentRows) {
      currentByFaction.set(Number(row.faction_id), {
        influence: Number(row.influence),
        state: String(row.state),
      });
    }

    const presentIds = [];
    const addedFactionIds = [];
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
        systemAddress,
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
      if (!prev) {
        addedFactionIds.push(factionId);
      }

      const changed =
        !prev ||
        Math.abs(prev.influence - influence) > 0.000001 ||
        prev.state !== state;

      if (changed) {
        historyPlaceholders.push('(?, ?, ?, ?, ?, ?)');
        historyValues.push(systemAddress, factionId, influence, state, happiness, eventTime);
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
      await maybeRecordTick(conn, systemAddress, eventTime);
    }

    const removedFactionIds = [];
    if (presentIds.length > 0) {
      const presentSet = new Set(presentIds);
      for (const prevFid of currentByFaction.keys()) {
        if (!presentSet.has(prevFid)) removedFactionIds.push(prevFid);
      }
      if (removedFactionIds.length > 0) {
        const placeholders = removedFactionIds.map(() => '?').join(',');
        await conn.execute(
          `DELETE FROM faction_presence
           WHERE system_address = ? AND faction_id IN (${placeholders})`,
          [systemAddress, ...removedFactionIds]
        );
      }
    }

    if (addedFactionIds.length > 0) {
      const ph = addedFactionIds.map(() => '?').join(',');
      await conn.execute(
        `UPDATE factions SET system_count = system_count + 1 WHERE id IN (${ph})`,
        addedFactionIds
      );
    }
    if (removedFactionIds.length > 0) {
      const ph = removedFactionIds.map(() => '?').join(',');
      await conn.execute(
        `UPDATE factions SET system_count = GREATEST(0, system_count - 1) WHERE id IN (${ph})`,
        removedFactionIds
      );
    }

    await conn.execute('DELETE FROM conflicts WHERE system_address = ?', [systemAddress]);
    if (Array.isArray(msg.Conflicts) && msg.Conflicts.length > 0) {
      const conflictPlaceholders = [];
      const conflictValues = [];
      for (const c of msg.Conflicts) {
        const f1Id = factionIdByName.get(c.Faction1?.Name ?? '');
        const f2Id = factionIdByName.get(c.Faction2?.Name ?? '');
        if (!f1Id || !f2Id) continue;
        conflictPlaceholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        conflictValues.push(
          systemAddress,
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

    if (isStationEvent && marketId && msg.StationName) {
      await upsertStation(conn, systemAddress, marketId, msg, eventTime);
    }

    await conn.commit();
    cacheSet(systemCache, systemAddress, { updatedMs: eventMs, hash: payloadHash }, MAX_SYSTEM_CACHE);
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
      pool.query(
        'SELECT system_address, updated_at FROM systems ORDER BY updated_at DESC LIMIT ?',
        [MAX_SYSTEM_CACHE]
      ),
      pool.query('SELECT id, name FROM factions ORDER BY system_count DESC LIMIT ?', [
        MAX_FACTION_CACHE,
      ]),
    ]);
    for (const r of sysRows) {
      systemCache.set(String(r.system_address), {
        updatedMs: new Date(r.updated_at).getTime(),
        hash: null,
      });
    }
    for (const r of facRows) {
      factionIdCache.set(String(r.name), Number(r.id));
    }
    console.log(
      `[EDDN] Pre-warmed caches: ${systemCache.size} systems, ${factionIdCache.size} factions`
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
  console.log(`[EDDN] Subscribed to ${EDDN_URL} (concurrency=${WORKER_CONCURRENCY})`);

  let processed = 0;
  let activeWorkers = 0;
  const inFlightBySystem = new Map();
  const queue = [];

  function drainQueue() {
    while (activeWorkers < WORKER_CONCURRENCY && queue.length > 0) {
      const idx = queue.findIndex((job) => !job.sysKey || !inFlightBySystem.has(job.sysKey));
      if (idx === -1) break;
      const job = queue.splice(idx, 1)[0];
      activeWorkers += 1;
      if (job.sysKey) inFlightBySystem.set(job.sysKey, true);

      void processBgsMessage(job.payload, job.rawText)
        .then(() => {
          processed += 1;
          if (processed % 500 === 0) {
            console.log(
              `[EDDN] Processed ${processed} messages (cached ${systemCache.size} systems, ${factionIdCache.size} factions, queued ${queue.length})`
            );
          }
        })
        .catch((err) => {
          console.error('[EDDN] Failed to process message:', err.message);
        })
        .finally(() => {
          activeWorkers -= 1;
          if (job.sysKey) inFlightBySystem.delete(job.sysKey);
          drainQueue();
        });
    }
  }

  for await (const [msgBuf] of sock) {
    try {
      const rawText = (await inflateAsync(msgBuf)).toString('utf8');
      const payload = JSON.parse(rawText);
      if (payload?.$schemaRef !== JOURNAL_SCHEMA) continue;
      const evt = payload.message?.event;
      if (!BGS_EVENTS.has(evt) && !STATION_EVENTS.has(evt)) continue;

      if (queue.length >= MAX_PENDING_QUEUE) {
        queue.shift();
      }
      const sysKey =
        extractBigIntFromRawJson(rawText, 'SystemAddress') ??
        toBigIntString(payload.message?.SystemAddress);
      queue.push({ payload, rawText, sysKey });
      drainQueue();
    } catch (err) {
      console.error('[EDDN] Failed to decode message:', err.message);
    }
  }
}
