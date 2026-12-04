import zlib from 'node:zlib';
import { promisify } from 'node:util';
import * as zmq from 'zeromq';
import { pool } from './db.js';
import { confirmCarrierArrivalFromEddn } from './carrier-discord.js';
import {
  checkSquadronPinnedAlerts,
  dispatchAllSquadronTickDigests,
} from './squadron-alerts.js';
import { hasRetreatState, matchesSystemName } from './native-faction.js';

const inflateAsync = promisify(zlib.inflate);

const EDDN_URL = process.env.EDDN_URL ?? 'tcp://eddn.edcd.io:9500';
const JOURNAL_SCHEMA = 'https://eddn.edcd.io/schemas/journal/1';
const COMMODITY_SCHEMA = 'https://eddn.edcd.io/schemas/commodity/3';
const BGS_EVENTS = new Set(['FSDJump', 'Location', 'CarrierJump']);
const STATION_EVENTS = new Set(['Docked', 'Location']);
const BODY_EVENTS = new Set(['Scan', 'FSSBodySignals', 'SAASignalsFound']);
const MIN_TICK_INTERVAL_MS = 20 * 60 * 60 * 1000;
const TICK_QUORUM_COUNT = 5;
const TICK_QUORUM_WINDOW_MS = 15 * 60 * 1000;
const UNCHANGED_THROTTLE_MS = 15 * 60 * 1000;
const MARKET_THROTTLE_MS = 10 * 60 * 1000;

const MAX_SYSTEM_CACHE = 50000;
const MAX_FACTION_CACHE = 100000;
const MAX_MARKET_CACHE = 40000;
const WORKER_CONCURRENCY = Math.max(1, Number(process.env.EDDN_CONCURRENCY ?? 6) || 6);
const MAX_PENDING_QUEUE = 2000;

const CARRIER_CALLSIGN_RE = /^[A-Z0-9]{3}-[A-Z0-9]{3}$/;

// LRU caches: Map iteration order is insertion order; cacheGet refreshes recency.
const systemCache = new Map(); // systemAddress(string) -> { updatedMs: number, hash: string | null }
const systemNameToAddrCache = new Map(); // lowerSystemName -> systemAddress(string)
const factionIdCache = new Map(); // factionName(string) -> id(number)
const commodityIdCache = new Map(); // lowerSymbol -> id(number)
const marketCache = new Map(); // marketId(string) -> { updatedMs: number, hash: string }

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
    // Wait 15m after tick confirmation so commanders jumping through pinned space update standings first
    setTimeout(() => void dispatchAllSquadronTickDigests(tickDate), 15 * 60 * 1000);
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

function isCarrierStation(stationName, stationType) {
  if (stationType && String(stationType).toLowerCase() === 'fleetcarrier') return true;
  if (stationName && CARRIER_CALLSIGN_RE.test(String(stationName).trim())) return true;
  return false;
}

const KNOWN_COMMODITY_NAMES = {
  agronomictreatment: 'Agronomic Treatment',
  alexandrite: 'Alexandrite',
  bertrandite: 'Bertrandite',
  bauxite: 'Bauxite',
  biowaste: 'Biowaste',
  bromellite: 'Bromellite',
  cobalt: 'Cobalt',
  coltan: 'Coltan',
  computercomponents: 'Computer Components',
  consumertechnology: 'Consumer Technology',
  gallite: 'Gallite',
  gold: 'Gold',
  grandidierite: 'Grandidierite',
  indite: 'Indite',
  imperialslaves: 'Imperial Slaves',
  landmines: 'Landmines',
  lepidolite: 'Lepidolite',
  liquidoxygen: 'Liquid Oxygen',
  lowtemperaturediamond: 'Low Temperature Diamonds',
  medicaldiagnosticequipment: 'Medical Diagnostic Equipment',
  metaalloys: 'Meta-Alloys',
  monazite: 'Monazite',
  musgravite: 'Musgravite',
  osmium: 'Osmium',
  painite: 'Painite',
  palladium: 'Palladium',
  performanceenhancers: 'Performance Enhancers',
  platinum: 'Platinum',
  progenitorcells: 'Progenitor Cells',
  rhodplumsite: 'Rhodplumsite',
  rutile: 'Rutile',
  serendibite: 'Serendibite',
  silver: 'Silver',
  superconductors: 'Superconductors',
  tritium: 'Tritium',
  voidopals: 'Void Opals',
  waterpurifiers: 'Water Purifiers',
};

function formatCommodityName(symbol) {
  const clean = String(symbol)
    .trim()
    .replace(/^\$/, '')
    .replace(/_name;$/i, '')
    .replace(/;$/, '');
  const lower = clean.toLowerCase();
  if (KNOWN_COMMODITY_NAMES[lower]) return KNOWN_COMMODITY_NAMES[lower];
  const spaced = clean
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  return spaced.replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 96) || clean;
}

function inferMaxPadSize(msg) {
  if (isCarrierStation(msg.StationName, msg.StationType)) return 'L';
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

async function resolveFactionIds(
  conn,
  factions,
  controllingName,
  eventTime,
  systemAddress = null,
  systemName = null
) {
  const factionIdByName = new Map();
  const missing = [];

  const allEntries = [];
  for (const f of factions) {
    if (f?.Name) {
      const homeAddr =
        systemAddress &&
        systemName &&
        matchesSystemName(f.Name, systemName) &&
        !hasRetreatState(f.FactionState, f.ActiveStates, f.PendingStates)
          ? systemAddress
          : null;
      allEntries.push({
        name: f.Name,
        allegiance: f.Allegiance ?? null,
        government: cleanEdToken(f.Government),
        homeSystemAddress: homeAddr,
      });
    }
  }
  if (controllingName && !allEntries.some((e) => e.name === controllingName)) {
    const homeAddr =
      systemAddress && systemName && matchesSystemName(controllingName, systemName)
        ? systemAddress
        : null;
    allEntries.push({
      name: controllingName,
      allegiance: null,
      government: null,
      homeSystemAddress: homeAddr,
    });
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
    const placeholders = missing.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const values = [];
    for (const m of missing) {
      values.push(m.name, m.allegiance, m.government, m.homeSystemAddress, eventTime);
    }
    await conn.execute(
      `INSERT INTO factions (name, allegiance, government, home_system_address, updated_at)
       VALUES ${placeholders}
       ON DUPLICATE KEY UPDATE
         allegiance = COALESCE(VALUES(allegiance), allegiance),
         government = COALESCE(VALUES(government), government),
         home_system_address = COALESCE(home_system_address, VALUES(home_system_address)),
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

const CARRIER_SERVICE_MAP = {
  refuel: 'refuel',
  repair: 'repair',
  rearm: 'rearm',
  shipyard: 'shipyard',
  outfitting: 'outfitting',
  exploration: 'universal_cartographics',
  vistagenomics: 'vista_genomics',
  pioneersupplies: 'pioneer_supplies',
  facilitator: 'redemption',
  bartender: 'bartender',
  blackmarket: 'black_market',
};

let eddnMetaTableReady = false;
async function ensureCarrierEddnMetaTable(conn) {
  if (eddnMetaTableReady) return;
  await conn.execute(`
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
  eddnMetaTableReady = true;
}

async function getExistingStationSystemAddress(conn, marketId) {
  const [rows] = await conn.execute(
    'SELECT system_address FROM stations WHERE market_id = ? LIMIT 1',
    [marketId]
  );
  return rows.length > 0 ? String(rows[0].system_address) : null;
}

async function recordCarrierJumpIfMoved(conn, prevSystemAddress, marketId, systemAddress, systemName, eventTime) {
  if (!systemAddress || !systemName) return;
  if (prevSystemAddress && String(prevSystemAddress) === String(systemAddress)) return;
  await conn.execute(
    `INSERT INTO carrier_jump_history (market_id, system_address, system_name, jumped_at)
     VALUES (?, ?, ?, ?)`,
    [marketId, systemAddress, String(systemName).slice(0, 128), eventTime]
  );
}

async function upsertStation(conn, systemAddress, marketId, msg, eventTime) {
  if (!marketId || !msg.StationName) return;
  const carrier = isCarrierStation(msg.StationName, msg.StationType);
  const prevSystemAddress = carrier ? await getExistingStationSystemAddress(conn, marketId) : null;

  const stationFactionName =
    typeof msg.StationFaction === 'string'
      ? msg.StationFaction
      : (msg.StationFaction?.Name ?? null);

  let controllingFactionId = null;
  if (stationFactionName && !carrier) {
    const resolved = await resolveFactionIds(conn, [], stationFactionName, eventTime);
    controllingFactionId = resolved.get(stationFactionName) ?? null;
  }

  await conn.execute(
    `INSERT INTO stations (
       market_id, system_address, name, station_type, is_carrier,
       controlling_faction_id, economy, max_pad_size, distance_ls, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       system_address = VALUES(system_address),
       name = VALUES(name),
       station_type = COALESCE(VALUES(station_type), station_type),
       is_carrier = GREATEST(is_carrier, VALUES(is_carrier)),
       controlling_faction_id = COALESCE(VALUES(controlling_faction_id), controlling_faction_id),
       economy = COALESCE(VALUES(economy), economy),
       max_pad_size = COALESCE(VALUES(max_pad_size), max_pad_size),
       distance_ls = COALESCE(VALUES(distance_ls), distance_ls),
       updated_at = GREATEST(updated_at, VALUES(updated_at))`,
    [
      marketId,
      systemAddress,
      String(msg.StationName).slice(0, 128),
      msg.StationType ? String(msg.StationType).slice(0, 48) : carrier ? 'FleetCarrier' : null,
      carrier ? 1 : 0,
      controllingFactionId,
      cleanEdToken(msg.StationEconomy),
      inferMaxPadSize(msg),
      typeof msg.DistFromStarLS === 'number' ? msg.DistFromStarLS : null,
      eventTime,
    ]
  );

  if (carrier && Array.isArray(msg.StationServices) && msg.StationServices.length > 0) {
    const normalized = [
      ...new Set(
        msg.StationServices.map((s) => CARRIER_SERVICE_MAP[String(s).toLowerCase()]).filter(Boolean)
      ),
    ];
    if (normalized.length > 0) {
      await ensureCarrierEddnMetaTable(conn);
      await conn.execute(
        `INSERT INTO carrier_eddn_meta (market_id, services, updated_at)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE
           services = VALUES(services),
           updated_at = GREATEST(updated_at, VALUES(updated_at))`,
        [marketId, JSON.stringify(normalized), eventTime]
      );
    }
  }

  if (carrier && msg.StarSystem) {
    await recordCarrierJumpIfMoved(
      conn,
      prevSystemAddress,
      marketId,
      systemAddress,
      msg.StarSystem,
      eventTime
    );
    void confirmCarrierArrivalFromEddn(marketId, msg.StarSystem);
  }
}

async function processStationOnlyMessage(msg, systemAddress, marketId, eventTime) {
  if (!systemAddress || !marketId || !msg.StationName) return;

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

async function resolveCommodityIds(conn, items) {
  const idBySymbol = new Map();
  const missing = [];

  for (const item of items) {
    const sym = String(item.name ?? '').trim().toLowerCase().slice(0, 64);
    if (!sym) continue;
    const cached = commodityIdCache.get(sym);
    if (cached) {
      idBySymbol.set(sym, cached);
    } else if (!missing.some((m) => m.symbol === sym)) {
      missing.push({ symbol: sym, name: formatCommodityName(item.name) });
    }
  }

  if (missing.length > 0) {
    const ph = missing.map(() => '(?, ?)').join(', ');
    const vals = [];
    for (const m of missing) vals.push(m.symbol, m.name);
    await conn.execute(
      `INSERT IGNORE INTO commodities (symbol, name) VALUES ${ph}`,
      vals
    );
    const symPh = missing.map(() => '?').join(', ');
    const [rows] = await conn.execute(
      `SELECT id, symbol FROM commodities WHERE symbol IN (${symPh})`,
      missing.map((m) => m.symbol)
    );
    for (const r of rows) {
      const id = Number(r.id);
      commodityIdCache.set(String(r.symbol).toLowerCase(), id);
      idBySymbol.set(String(r.symbol).toLowerCase(), id);
    }
  }

  return idBySymbol;
}

async function processCommodityMessage(payload, rawText) {
  if (!isLiveGameVersion(payload.header?.gameversion)) return;
  const msg = payload.message;
  if (!msg || !msg.systemName || !msg.stationName || !Array.isArray(msg.commodities)) return;

  const marketId = extractBigIntFromRawJson(rawText, 'marketId') ?? toBigIntString(msg.marketId);
  if (!marketId) return;

  const eventTime = msg.timestamp ? new Date(msg.timestamp) : new Date();
  const eventMs = eventTime.getTime();
  if (Number.isNaN(eventMs)) return;

  const carrier = isCarrierStation(msg.stationName, msg.stationType);
  const minQty = carrier ? 1 : Math.max(1, Number(process.env.MIN_MARKET_QTY ?? 10) || 10);

  const activeItems = msg.commodities.filter((c) => {
    if (!c?.name) return false;
    const canBuy = Number(c.buyPrice ?? 0) > 0 && Number(c.stock ?? 0) >= minQty;
    const canSell = Number(c.sellPrice ?? 0) > 0 && Number(c.demand ?? 0) >= minQty;
    return canBuy || canSell;
  });

  const marketHash = activeItems
    .map((c) => `${c.name}:${c.buyPrice ?? 0}:${c.sellPrice ?? 0}:${c.stock ?? 0}:${c.demand ?? 0}`)
    .sort()
    .join('|');

  const cached = cacheGet(marketCache, marketId);
  if (cached !== undefined) {
    if (cached.updatedMs >= eventMs) return;
    if (cached.hash === marketHash && eventMs - cached.updatedMs < MARKET_THROTTLE_MS) return;
  }

  const sysLower = String(msg.systemName).trim().toLowerCase();
  let systemAddress = cacheGet(systemNameToAddrCache, sysLower);

  const conn = await pool.getConnection();
  try {
    if (!systemAddress) {
      const [sysRows] = await conn.execute(
        'SELECT system_address FROM systems WHERE name = ? LIMIT 1',
        [msg.systemName]
      );
      if (sysRows.length === 0) return;
      systemAddress = String(sysRows[0].system_address);
      cacheSet(systemNameToAddrCache, sysLower, systemAddress, MAX_SYSTEM_CACHE);
    }

    await conn.beginTransaction();
    const prevCarrierSystem = carrier ? await getExistingStationSystemAddress(conn, marketId) : null;

    await conn.execute(
      `INSERT INTO stations (
         market_id, system_address, name, station_type, is_carrier, max_pad_size, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         system_address = VALUES(system_address),
         name = VALUES(name),
         station_type = COALESCE(VALUES(station_type), station_type),
         is_carrier = GREATEST(is_carrier, VALUES(is_carrier)),
         max_pad_size = COALESCE(max_pad_size, VALUES(max_pad_size)),
         updated_at = GREATEST(updated_at, VALUES(updated_at))`,
      [
        marketId,
        systemAddress,
        String(msg.stationName).slice(0, 128),
        msg.stationType ? String(msg.stationType).slice(0, 48) : carrier ? 'FleetCarrier' : null,
        carrier ? 1 : 0,
        carrier ? 'L' : null,
        eventTime,
      ]
    );

    if (carrier && msg.systemName) {
      await recordCarrierJumpIfMoved(
        conn,
        prevCarrierSystem,
        marketId,
        systemAddress,
        msg.systemName,
        eventTime
      );
      void confirmCarrierArrivalFromEddn(marketId, msg.systemName);
    }

    if (activeItems.length === 0) {
      await conn.execute('DELETE FROM station_markets WHERE market_id = ?', [marketId]);
    } else {
      const idBySymbol = await resolveCommodityIds(conn, activeItems);
      const presentIds = [];
      const ph = [];
      const vals = [];

      for (const c of activeItems) {
        const sym = String(c.name).trim().toLowerCase().slice(0, 64);
        const cid = idBySymbol.get(sym);
        if (!cid) continue;
        presentIds.push(cid);
        const clampMed = (v) => Math.min(16777215, Math.max(0, Math.round(Number(v ?? 0) || 0)));
        ph.push('(?, ?, ?, ?, ?, ?, ?)');
        vals.push(
          marketId,
          cid,
          clampMed(c.buyPrice),
          clampMed(c.sellPrice),
          clampMed(c.stock),
          clampMed(c.demand),
          eventTime
        );
      }

      if (ph.length > 0) {
        await conn.execute(
          `INSERT INTO station_markets (
             market_id, commodity_id, buy_price, sell_price, stock, demand, updated_at
           ) VALUES ${ph.join(', ')}
           ON DUPLICATE KEY UPDATE
             buy_price = VALUES(buy_price),
             sell_price = VALUES(sell_price),
             stock = VALUES(stock),
             demand = VALUES(demand),
             updated_at = VALUES(updated_at)`,
          vals
        );
        const keepPh = presentIds.map(() => '?').join(',');
        await conn.execute(
          `DELETE FROM station_markets WHERE market_id = ? AND commodity_id NOT IN (${keepPh})`,
          [marketId, ...presentIds]
        );
      }
    }

    await conn.commit();
    cacheSet(marketCache, marketId, { updatedMs: eventMs, hash: marketHash }, MAX_MARKET_CACHE);
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function processBodyMessage(msg, systemAddress, eventTime) {
  const bodyId = Number(msg.BodyID);
  if (!Number.isInteger(bodyId) || bodyId < 0 || !msg.BodyName) return;

  const isScan = msg.event === 'Scan';
  const bodyType = isScan ? (msg.StarType ? 'Star' : msg.PlanetClass ? 'Planet' : null) : null;
  const subType = isScan ? (msg.StarType ?? msg.PlanetClass ?? null) : null;
  const isLandable = isScan && msg.Landable ? 1 : 0;
  const atmosphereType = isScan ? (msg.AtmosphereType ?? msg.Atmosphere ?? null) : null;
  const gravity =
    isScan && typeof msg.SurfaceGravity === 'number' ? msg.SurfaceGravity / 9.80665 : null;
  const surfaceTemp = isScan && typeof msg.SurfaceTemperature === 'number' ? msg.SurfaceTemperature : null;
  const surfacePress = isScan && typeof msg.SurfacePressure === 'number' ? msg.SurfacePressure : null;
  const volcanismType = isScan && msg.Volcanism ? String(msg.Volcanism).slice(0, 64) : null;
  const distanceLs =
    isScan && typeof msg.DistanceFromArrivalLS === 'number' ? msg.DistanceFromArrivalLS : null;
  const terraforming = isScan && msg.TerraformState ? String(msg.TerraformState).slice(0, 32) : null;

  let bioSignals = 0;
  let geoSignals = 0;
  if (Array.isArray(msg.Signals)) {
    for (const sig of msg.Signals) {
      if (sig?.Type === '$SAA_SignalType_Biological;') {
        bioSignals = Math.min(255, Math.max(0, Number(sig.Count ?? 0) || 0));
      } else if (sig?.Type === '$SAA_SignalType_Geological;') {
        geoSignals = Math.min(255, Math.max(0, Number(sig.Count ?? 0) || 0));
      }
    }
  }
  const bioGenus =
    Array.isArray(msg.Genuses) && msg.Genuses.length > 0
      ? JSON.stringify(msg.Genuses.map((g) => g?.Genus_Localised || g?.Genus).filter(Boolean))
      : null;

  const conn = await pool.getConnection();
  try {
    if (msg.StarSystem) {
      const pos = Array.isArray(msg.StarPos) ? msg.StarPos : [0, 0, 0];
      await conn.execute(
        `INSERT IGNORE INTO systems (system_address, name, x, y, z, population, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?)`,
        [
          systemAddress,
          String(msg.StarSystem).slice(0, 128),
          Number(pos[0] ?? 0),
          Number(pos[1] ?? 0),
          Number(pos[2] ?? 0),
          eventTime,
        ]
      );
    }

    await conn.execute(
      `INSERT INTO bodies (
         system_address, body_id, name, body_type, sub_type, is_landable,
         atmosphere_type, gravity, surface_temperature, surface_pressure,
         volcanism_type, distance_ls, terraforming_state,
         bio_signals, geo_signals, bio_genus, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         name = IF(VALUES(updated_at) >= updated_at, VALUES(name), name),
         body_type = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(body_type), body_type), body_type),
         sub_type = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(sub_type), sub_type), sub_type),
         is_landable = IF(VALUES(updated_at) >= updated_at, GREATEST(is_landable, VALUES(is_landable)), is_landable),
         atmosphere_type = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(atmosphere_type), atmosphere_type), atmosphere_type),
         gravity = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(gravity), gravity), gravity),
         surface_temperature = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(surface_temperature), surface_temperature), surface_temperature),
         surface_pressure = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(surface_pressure), surface_pressure), surface_pressure),
         volcanism_type = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(volcanism_type), volcanism_type), volcanism_type),
         distance_ls = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(distance_ls), distance_ls), distance_ls),
         terraforming_state = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(terraforming_state), terraforming_state), terraforming_state),
         bio_signals = IF(VALUES(updated_at) >= updated_at, GREATEST(bio_signals, VALUES(bio_signals)), bio_signals),
         geo_signals = IF(VALUES(updated_at) >= updated_at, GREATEST(geo_signals, VALUES(geo_signals)), geo_signals),
         bio_genus = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(bio_genus), bio_genus), bio_genus),
         updated_at = GREATEST(updated_at, VALUES(updated_at))`,
      [
        systemAddress,
        bodyId,
        String(msg.BodyName).slice(0, 128),
        bodyType,
        subType ? String(subType).slice(0, 48) : null,
        isLandable,
        atmosphereType ? String(atmosphereType).slice(0, 48) : null,
        gravity,
        surfaceTemp,
        surfacePress,
        volcanismType,
        distanceLs,
        terraforming,
        bioSignals,
        geoSignals,
        bioGenus,
        eventTime,
      ]
    );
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
  const isBodyEvent = BODY_EVENTS.has(msg.event);
  if (!isBgsEvent && !isStationEvent && !isBodyEvent) return;

  const systemAddress =
    extractBigIntFromRawJson(rawText, 'SystemAddress') ?? toBigIntString(msg.SystemAddress);
  const marketId =
    extractBigIntFromRawJson(rawText, 'MarketID') ?? toBigIntString(msg.MarketID);

  if (!systemAddress) return;

  const eventTime = msg.timestamp ? new Date(msg.timestamp) : new Date();
  const eventMs = eventTime.getTime();
  if (Number.isNaN(eventMs)) return;

  // Handle body scans & bio/geo signals
  if (isBodyEvent) {
    await processBodyMessage(msg, systemAddress, eventTime);
    return;
  }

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
      eventTime,
      systemAddress,
      msg.StarSystem
    );

    const controllingFactionId = controllingName
      ? (factionIdByName.get(controllingName) ?? null)
      : null;
    const power = cleanEdToken(
      msg.ControllingPower ||
        (Array.isArray(msg.Powers) && msg.Powers.length === 1 ? msg.Powers[0] : null)
    );
    const powerState = cleanEdToken(msg.PowerplayState);

    await conn.execute(
      `INSERT INTO systems (
         system_address, name, x, y, z, population,
         controlling_faction_id, allegiance, government, security, economy, power, power_state, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
         power = COALESCE(VALUES(power), power),
         power_state = COALESCE(VALUES(power_state), power_state),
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
        power,
        powerState,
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

      const activeJson =
        Array.isArray(f.ActiveStates) && f.ActiveStates.length > 0
          ? JSON.stringify(f.ActiveStates)
          : null;
      const pendingJson =
        Array.isArray(f.PendingStates) && f.PendingStates.length > 0
          ? JSON.stringify(f.PendingStates)
          : null;
      const recoveringJson =
        Array.isArray(f.RecoveringStates) && f.RecoveringStates.length > 0
          ? JSON.stringify(f.RecoveringStates)
          : null;

      presencePlaceholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?)');
      presenceValues.push(
        systemAddress,
        factionId,
        influence,
        state,
        happiness,
        activeJson,
        pendingJson,
        recoveringJson,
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
    void checkSquadronPinnedAlerts(systemAddress, [...factionIdByName.values()]);
    cacheSet(systemCache, systemAddress, { updatedMs: eventMs, hash: payloadHash }, MAX_SYSTEM_CACHE);
    cacheSet(
      systemNameToAddrCache,
      String(msg.StarSystem).trim().toLowerCase(),
      systemAddress,
      MAX_SYSTEM_CACHE
    );
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function warmCaches() {
  try {
    const [[sysRows], [facRows], [comRows]] = await Promise.all([
      pool.query(
        'SELECT system_address, name, updated_at FROM systems ORDER BY updated_at DESC LIMIT ?',
        [MAX_SYSTEM_CACHE]
      ),
      pool.query('SELECT id, name FROM factions ORDER BY system_count DESC LIMIT ?', [
        MAX_FACTION_CACHE,
      ]),
      pool.query('SELECT id, symbol FROM commodities').catch(() => [[]]),
    ]);
    for (const r of sysRows) {
      const addr = String(r.system_address);
      systemCache.set(addr, {
        updatedMs: new Date(r.updated_at).getTime(),
        hash: null,
      });
      if (r.name) {
        systemNameToAddrCache.set(String(r.name).trim().toLowerCase(), addr);
      }
    }
    for (const r of facRows) {
      factionIdCache.set(String(r.name), Number(r.id));
    }
    for (const r of comRows) {
      commodityIdCache.set(String(r.symbol).toLowerCase(), Number(r.id));
    }
    console.log(
      `[EDDN] Pre-warmed caches: ${systemCache.size} systems, ${factionIdCache.size} factions, ${commodityIdCache.size} commodities`
    );
  } catch (err) {
    console.error('[EDDN] Cache pre-warm skipped:', err.message);
  }
}

const eddnMetrics = {
  processed: 0,
  droppedBgs: 0,
  droppedMarkets: 0,
  activeWorkers: 0,
  bgsQueued: 0,
  marketQueued: 0,
  avgLatencyMs: 0,
  lastProcessedAt: null,
};

export function getEddnMetrics() {
  return { ...eddnMetrics };
}

export async function startEddnListener() {
  await warmCaches();

  const sock = new zmq.Subscriber();
  sock.connect(EDDN_URL);
  sock.subscribe('');
  console.log(`[EDDN] Subscribed to ${EDDN_URL} (concurrency=${WORKER_CONCURRENCY}, maxQueue=${MAX_PENDING_QUEUE})`);

  let lastOverloadWarnMs = 0;
  const inFlightBySystem = new Map();
  const bgsQueue = [];
  const marketQueue = [];

  function syncQueueMetrics() {
    eddnMetrics.bgsQueued = bgsQueue.length;
    eddnMetrics.marketQueued = marketQueue.length;
  }

  function warnIfOverloaded(droppedKind = null) {
    const now = Date.now();
    const total = bgsQueue.length + marketQueue.length;
    const highWater = Math.floor(MAX_PENDING_QUEUE * 0.75);
    if ((droppedKind || total >= highWater) && now - lastOverloadWarnMs >= 30_000) {
      lastOverloadWarnMs = now;
      console.warn(
        `[EDDN] Overload warning: queued=${bgsQueue.length} bgs + ${marketQueue.length} mkts / ${MAX_PENDING_QUEUE}, dropped=${eddnMetrics.droppedBgs} bgs + ${eddnMetrics.droppedMarkets} mkts, avgLatency=${eddnMetrics.avgLatencyMs}ms`
      );
    }
  }

  function enqueueJob(kind, job) {
    if (bgsQueue.length + marketQueue.length >= MAX_PENDING_QUEUE) {
      if (marketQueue.length > 0) {
        marketQueue.shift();
        eddnMetrics.droppedMarkets += 1;
        warnIfOverloaded('market');
      } else if (bgsQueue.length > 0) {
        bgsQueue.shift();
        eddnMetrics.droppedBgs += 1;
        warnIfOverloaded('bgs');
      }
    }
    if (kind === 'bgs') bgsQueue.push(job);
    else marketQueue.push(job);
    syncQueueMetrics();
    warnIfOverloaded(null);
  }

  function dequeueNextReady() {
    const bgsIdx = bgsQueue.findIndex((j) => !j.sysKey || !inFlightBySystem.has(j.sysKey));
    if (bgsIdx !== -1) return bgsQueue.splice(bgsIdx, 1)[0];
    const mktIdx = marketQueue.findIndex((j) => !j.sysKey || !inFlightBySystem.has(j.sysKey));
    if (mktIdx !== -1) return marketQueue.splice(mktIdx, 1)[0];
    return null;
  }

  function drainQueue() {
    while (eddnMetrics.activeWorkers < WORKER_CONCURRENCY && (bgsQueue.length > 0 || marketQueue.length > 0)) {
      const job = dequeueNextReady();
      if (!job) break;
      syncQueueMetrics();
      eddnMetrics.activeWorkers += 1;
      if (job.sysKey) inFlightBySystem.set(job.sysKey, true);
      const startedAt = Date.now();

      const runner =
        job.kind === 'commodity'
          ? processCommodityMessage(job.payload, job.rawText)
          : processBgsMessage(job.payload, job.rawText);

      void runner
        .then(() => {
          const elapsed = Date.now() - startedAt;
          eddnMetrics.processed += 1;
          eddnMetrics.avgLatencyMs =
            eddnMetrics.avgLatencyMs === 0
              ? elapsed
              : Math.round(eddnMetrics.avgLatencyMs * 0.85 + elapsed * 0.15);
          eddnMetrics.lastProcessedAt = new Date().toISOString();

          if (eddnMetrics.processed % 500 === 0) {
            console.log(
              `[EDDN] Processed ${eddnMetrics.processed} msgs (queued=${bgsQueue.length} bgs + ${marketQueue.length} mkts, dropped=${eddnMetrics.droppedBgs} bgs + ${eddnMetrics.droppedMarkets} mkts, avg=${eddnMetrics.avgLatencyMs}ms, cached ${systemCache.size} sys/${marketCache.size} mkts)`
            );
          }
        })
        .catch((err) => {
          console.error('[EDDN] Failed to process message:', err.message);
        })
        .finally(() => {
          eddnMetrics.activeWorkers -= 1;
          if (job.sysKey) inFlightBySystem.delete(job.sysKey);
          drainQueue();
        });
    }
  }

  for await (const [msgBuf] of sock) {
    try {
      const rawText = (await inflateAsync(msgBuf)).toString('utf8');
      const payload = JSON.parse(rawText);
      const schema = payload?.$schemaRef;

      if (schema === JOURNAL_SCHEMA) {
        const evt = payload.message?.event;
        if (!BGS_EVENTS.has(evt) && !STATION_EVENTS.has(evt) && !BODY_EVENTS.has(evt)) continue;
        const sysKey =
          extractBigIntFromRawJson(rawText, 'SystemAddress') ??
          toBigIntString(payload.message?.SystemAddress);
        enqueueJob('bgs', {
          kind: 'journal',
          payload,
          rawText,
          sysKey: sysKey ? `sys:${sysKey}` : null,
        });
        drainQueue();
      } else if (schema === COMMODITY_SCHEMA) {
        const marketId =
          extractBigIntFromRawJson(rawText, 'marketId') ??
          toBigIntString(payload.message?.marketId);
        enqueueJob('market', {
          kind: 'commodity',
          payload,
          rawText,
          sysKey: marketId ? `mkt:${marketId}` : null,
        });
        drainQueue();
      }
    } catch (err) {
      console.error('[EDDN] Failed to decode message:', err.message);
    }
  }
}
