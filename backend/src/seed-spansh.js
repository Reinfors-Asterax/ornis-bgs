import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { initDatabase, pool } from './db.js';
import { hasRetreatState, matchesSystemName } from './native-faction.js';

const SPANSH_URLS = {
  '1day': 'https://downloads.spansh.co.uk/galaxy_1day.json.gz',
  '7days': 'https://downloads.spansh.co.uk/galaxy_7days.json.gz',
  populated: 'https://downloads.spansh.co.uk/galaxy_populated.json.gz',
};

const CARRIER_CALLSIGN_RE = /^[A-Z0-9]{3}-[A-Z0-9]{3}$/;

function parseArgs(argv) {
  const opts = {
    days: 2,
    source: null,
    file: null,
    dir: null,
    limit: 0,
    concurrency: Math.min(16, Math.max(8, Number(process.env.DB_POOL_LIMIT ?? 10))),
    batchSize: 100,
    scanner: 'line',
    force: false,
    populatedOnly: false,
    quiet: false,
    includeHistory: true,
    includeBodies: true,
    includeMarkets: true,
    marketDays: Math.max(0, Number(process.env.SPANSH_MARKET_DAYS ?? 7)),
    minMarketQty: Math.max(1, Number(process.env.MIN_MARKET_QTY ?? 10) || 10),
    includeCarriers: true,
  };

  for (const arg of argv) {
    if (arg.startsWith('--days=')) {
      opts.days = Math.max(0, Number(arg.slice(7)) || 2);
    } else if (arg.startsWith('--source=')) {
      opts.source = arg.slice(9).trim();
    } else if (arg.startsWith('--file=')) {
      opts.file = arg.slice(7).trim().replace(/^["']|["']$/g, '');
    } else if (arg.startsWith('--dir=')) {
      opts.dir = arg.slice(6).trim().replace(/^["']|["']$/g, '');
    } else if (arg.startsWith('--limit=')) {
      opts.limit = Math.max(0, Number(arg.slice(8)) || 0);
    } else if (arg.startsWith('--concurrency=')) {
      opts.concurrency = Math.min(32, Math.max(1, Number(arg.slice(14)) || 8));
    } else if (arg.startsWith('--batch=')) {
      opts.batchSize = Math.min(500, Math.max(1, Number(arg.slice(8)) || 100));
    } else if (arg.startsWith('--scanner=')) {
      const mode = arg.slice(10).trim();
      opts.scanner = mode === 'brace' ? 'brace' : 'line';
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--populated-only') {
      opts.populatedOnly = true;
    } else if (arg === '--quiet' || arg === '-q') {
      opts.quiet = true;
    } else if (arg === '--skip-history') {
      opts.includeHistory = false;
    } else if (arg === '--skip-bodies') {
      opts.includeBodies = false;
    } else if (arg === '--skip-markets') {
      opts.includeMarkets = false;
    } else if (arg.startsWith('--market-days=')) {
      const n = Number(arg.slice(14));
      opts.marketDays = Number.isFinite(n) && n >= 0 ? n : 7;
    } else if (arg.startsWith('--min-market-qty=')) {
      opts.minMarketQty = Math.max(1, Number(arg.slice(17)) || 10);
    } else if (arg === '--no-carriers') {
      opts.includeCarriers = false;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: npm run seed:spansh -- [options]
  --days=N          Selects dump (1day/7days/populated). Old systems are still imported when the DB is missing their stations/markets
  --source=NAME     Spansh dump: 1day | 7days | populated (auto-selected from --days)
  --file=PATH       Read from a local .json or .json.gz file instead of downloading
  --dir=PATH        Folder with Spansh dumps; picks the matching galaxy_<source>.json[.gz] (or newest galaxy*.json[.gz]). Also via SPANSH_DIR env
  --limit=N         Stop after importing N systems (for quick tests)
  --concurrency=N   Parallel DB batch workers (default 8; keep <= DB_POOL_LIMIT)
  --batch=N         Systems per DB transaction/batch (default 100; max 500)
  --scanner=MODE    Stream splitter: line (default) | brace
  --force           Re-import systems even if the DB already has newer/equal data
                    Skip reasons: unpopulated (only with --populated-only), up-to-date (DB already has equal/newer system, factions, stations & markets), invalid (missing name/coords/id)
  --populated-only  Only import populated systems (old behaviour; much faster)
  --quiet, -q       Suppress live progress output (only print startup, errors & summary)
  --skip-history    Skip faction_history snapshots (much faster initial seed)
  --skip-bodies     Skip astronomical bodies / exobiology data
  --skip-markets    Skip commodity market prices
  --market-days=N   Skip market rows older than N days (default: 7; 0 = keep all)
  --min-market-qty=N  Skip commodity rows with stock/demand below N (default: 10)
  --no-carriers     Skip Fleet Carriers`);
      process.exit(0);
    }
  }

  if (!opts.file && !opts.dir) {
    const envFile = process.env.SPANSH_FILE?.trim().replace(/^["']|["']$/g, '');
    const envDir = process.env.SPANSH_DIR?.trim().replace(/^["']|["']$/g, '');
    if (envFile) opts.file = envFile;
    else if (envDir) opts.dir = envDir;
  }

  if (!opts.source) {
    if (opts.days > 0 && opts.days <= 1) opts.source = '1day';
    else if (opts.days > 0 && opts.days <= 7) opts.source = '7days';
    else opts.source = 'populated';
  }
  return opts;
}

function isCarrierStation(name, type) {
  if (type && String(type).toLowerCase().includes('carrier')) return true;
  if (name && CARRIER_CALLSIGN_RE.test(String(name).trim())) return true;
  return false;
}

function inferPadSize(st, carrier) {
  if (carrier) return 'L';
  const pads = st.landingPads;
  if (pads && typeof pads === 'object') {
    if (Number(pads.large ?? pads.Large ?? 0) > 0) return 'L';
    if (Number(pads.medium ?? pads.Medium ?? 0) > 0) return 'M';
    if (Number(pads.small ?? pads.Small ?? 0) > 0) return 'S';
  }
  const type = String(st.type ?? '').toLowerCase();
  if (type.includes('outpost')) return 'M';
  if (
    type.includes('coriolis') ||
    type.includes('orbis') ||
    type.includes('ocellus') ||
    type.includes('asteroid') ||
    type.includes('mega') ||
    type.includes('planetary port') ||
    type.includes('surface')
  ) {
    return 'L';
  }
  return null;
}

function normalizeDate(val) {
  if (!val) return new Date();
  const s = String(val).trim();
  // Spansh dates look like "2026-12-01 14:22:10+00" or ISO strings
  const normalized = s.includes('T') ? s : s.replace(' ', 'T');
  const withTz =
    normalized.endsWith('Z') || /[+-]\d{2}(:\d{2})?$/.test(normalized)
      ? normalized.replace(/([+-]\d{2})$/, '$1:00')
      : `${normalized}Z`;
  const d = new Date(withTz);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function unpinString(s) {
  return Buffer.from(s, 'utf8').toString('utf8');
}

function extractRootId64(rawJson) {
  const m = rawJson.slice(0, 512).match(/"id64"\s*:\s*(\d+)/);
  return m ? unpinString(m[1]) : null;
}

function extractStationIds(rawJson) {
  // Map station name -> raw 64-bit id string when available
  const ids = new Map();
  const re = /"id"\s*:\s*(\d+)\s*,\s*"name"\s*:\s*"([^"]+)"/g;
  let match;
  while ((match = re.exec(rawJson)) !== null) {
    ids.set(unpinString(match[2]), unpinString(match[1]));
  }
  return ids;
}

function normalizeStateArray(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => {
      if (typeof item === 'string') return { State: item };
      if (item && typeof item === 'object') {
        const st = item.State ?? item.state ?? item.name;
        return st ? { State: String(st) } : null;
      }
      return null;
    })
    .filter(Boolean);
}

const factionIdCache = new Map();
const commodityIdCache = new Map();
const systemUpdatedMs = new Map();
const systemPresenceInfo = new Map();
const systemBodyInfo = new Map();
const stationUpdatedMs = new Map();
const marketUpdatedMs = new Map();

async function warmCaches() {
  const [[facRows], [comRows], [sysRows], [presRows], [bodyRows], [stRows], [mkRows]] = await Promise.all([
    pool.query('SELECT id, name FROM factions'),
    pool.query('SELECT id, symbol FROM commodities'),
    pool.query('SELECT system_address, UNIX_TIMESTAMP(updated_at) * 1000 AS ms FROM systems'),
    pool.query(
      'SELECT system_address, COUNT(*) AS cnt, UNIX_TIMESTAMP(MAX(updated_at)) * 1000 AS ms FROM faction_presence GROUP BY system_address'
    ),
    pool.query(
      'SELECT system_address, COUNT(*) AS cnt, UNIX_TIMESTAMP(MAX(updated_at)) * 1000 AS ms FROM bodies GROUP BY system_address'
    ),
    pool.query('SELECT market_id, UNIX_TIMESTAMP(updated_at) * 1000 AS ms FROM stations'),
    pool.query('SELECT market_id, UNIX_TIMESTAMP(MAX(updated_at)) * 1000 AS ms FROM station_markets GROUP BY market_id'),
  ]);
  for (const r of facRows) factionIdCache.set(String(r.name), Number(r.id));
  for (const r of comRows) commodityIdCache.set(String(r.symbol).toLowerCase(), Number(r.id));
  for (const r of sysRows) systemUpdatedMs.set(String(r.system_address), Number(r.ms ?? 0));
  for (const r of presRows) {
    systemPresenceInfo.set(String(r.system_address), {
      count: Number(r.cnt ?? 0),
      ms: Number(r.ms ?? 0),
    });
  }
  for (const r of bodyRows) {
    systemBodyInfo.set(String(r.system_address), {
      count: Number(r.cnt ?? 0),
      ms: Number(r.ms ?? 0),
    });
  }
  for (const r of stRows) stationUpdatedMs.set(String(r.market_id), Number(r.ms ?? 0));
  for (const r of mkRows) marketUpdatedMs.set(String(r.market_id), Number(r.ms ?? 0));
  console.log(
    `[Seed] Loaded ${factionIdCache.size} factions, ${commodityIdCache.size} commodities, ${systemUpdatedMs.size} systems (${systemPresenceInfo.size} pres, ${systemBodyInfo.size} bodies), ${stationUpdatedMs.size} stations, ${marketUpdatedMs.size} markets into cache`
  );
}

async function resolveFactions(conn, entries, eventTime, stats) {
  const idByName = new Map();
  const missing = [];

  for (const e of entries) {
    if (!e?.name) continue;
    const cached = factionIdCache.get(e.name);
    if (cached) {
      idByName.set(e.name, cached);
    } else if (!missing.some((m) => m.name === e.name)) {
      missing.push(e);
    }
  }

  if (missing.length > 0) {
    const ph = missing.map(() => '(?, ?, ?, ?, ?)').join(', ');
    const vals = [];
    for (const m of missing) {
      vals.push(
        m.name.slice(0, 128),
        m.allegiance ?? null,
        m.government ?? null,
        m.homeSystemAddress ?? null,
        eventTime
      );
    }
    await conn.query(
      `INSERT INTO factions (name, allegiance, government, home_system_address, updated_at)
       VALUES ${ph}
       ON DUPLICATE KEY UPDATE
         allegiance = COALESCE(VALUES(allegiance), allegiance),
         government = COALESCE(VALUES(government), government),
         home_system_address = COALESCE(home_system_address, VALUES(home_system_address)),
         updated_at = GREATEST(updated_at, VALUES(updated_at))`,
      vals
    );
    const namePh = missing.map(() => '?').join(', ');
    const [rows] = await conn.query(
      `SELECT id, name FROM factions WHERE name IN (${namePh})`,
      missing.map((m) => m.name.slice(0, 128))
    );
    for (const r of rows) {
      const id = Number(r.id);
      factionIdCache.set(String(r.name), id);
      idByName.set(String(r.name), id);
    }
    if (stats) stats.newFactions += missing.length;
  }

  return idByName;
}

async function resolveCommodities(conn, items) {
  const idBySymbol = new Map();
  const missing = [];

  for (const item of items) {
    const rawSym = item.symbol || item.name;
    if (!rawSym) continue;
    const sym = String(rawSym).trim().toLowerCase().slice(0, 64);
    const cached = commodityIdCache.get(sym);
    if (cached) {
      idBySymbol.set(sym, cached);
    } else if (!missing.some((m) => m.symbol === sym)) {
      missing.push({
        symbol: sym,
        name: String(item.name || rawSym).trim().slice(0, 96),
      });
    }
  }

  if (missing.length > 0) {
    const ph = missing.map(() => '(?, ?)').join(', ');
    const vals = [];
    for (const m of missing) vals.push(m.symbol, m.name);
    await conn.query(`INSERT IGNORE INTO commodities (symbol, name) VALUES ${ph}`, vals);
    const symPh = missing.map(() => '?').join(', ');
    const [rows] = await conn.query(
      `SELECT id, symbol FROM commodities WHERE symbol IN (${symPh})`,
      missing.map((m) => m.symbol)
    );
    for (const r of rows) {
      const id = Number(r.id);
      const sym = String(r.symbol).toLowerCase();
      commodityIdCache.set(sym, id);
      idBySymbol.set(sym, id);
    }
  }

  return idBySymbol;
}

function prepareSystemWork(sys, rawJson, opts, stats, marketCutoffMs = 0) {
  const pop = Math.max(0, Number(sys.population ?? 0) || 0);
  if (opts.populatedOnly && pop <= 0) {
    stats.skipped.unpopulated += 1;
    return null;
  }
  if (!sys.name || !sys.coords) {
    stats.skipped.invalid += 1;
    return null;
  }

  const eventTime = normalizeDate(sys.date ?? sys.updateTime);

  const systemAddress = extractRootId64(rawJson) ?? (sys.id64 ? String(sys.id64) : null);
  if (!systemAddress || !/^\d+$/.test(systemAddress)) {
    stats.skipped.invalid += 1;
    return null;
  }

  const factions = Array.isArray(sys.factions) ? sys.factions : [];

  const controllingName =
    typeof sys.controllingFaction === 'string'
      ? sys.controllingFaction
      : (sys.controllingFaction?.name ?? null);

  const stations = Array.isArray(sys.stations) ? sys.stations : [];
  const rawStationIds = stations.length > 0 ? extractStationIds(rawJson) : null;

  const sysMs = eventTime.getTime();
  const storedSysMs = systemUpdatedMs.get(systemAddress) ?? -1;
  const sysNewer = !systemUpdatedMs.has(systemAddress) || sysMs > storedSysMs;

  const eligibleStations = [];
  let anyStationNewer = false;
  let anyMarketNewer = false;

  for (const st of stations) {
    if (!st?.name) continue;
    const carrier = isCarrierStation(st.name, st.type);
    if (carrier && !opts.includeCarriers) continue;

    const marketId = rawStationIds?.get(st.name) ?? (st.id ? String(st.id) : null);
    if (!marketId || !/^\d+$/.test(marketId)) continue;

    const stTime = normalizeDate(st.updateTime ?? st.market?.updateTime ?? eventTime);
    const stMs = stTime.getTime();
    const storedStMs = stationUpdatedMs.get(marketId) ?? -1;
    const stNewer = !stationUpdatedMs.has(marketId) || stMs > storedStMs;

    const rawHasMarket =
      opts.includeMarkets &&
      Array.isArray(st.market?.commodities) &&
      st.market.commodities.length > 0;
    const mTime = rawHasMarket ? normalizeDate(st.market.updateTime ?? stTime) : stTime;
    const mTimeMs = mTime.getTime();
    const hasMarket = rawHasMarket && (marketCutoffMs === 0 || mTimeMs >= marketCutoffMs);
    const storedMkMs = marketUpdatedMs.get(marketId) ?? -1;
    const mkNewer = hasMarket && (!marketUpdatedMs.has(marketId) || mTimeMs > storedMkMs);

    if (stNewer) anyStationNewer = true;
    if (mkNewer) anyMarketNewer = true;

    eligibleStations.push({
      st,
      carrier,
      marketId,
      stTime,
      stMs,
      storedStMs,
      stNewer,
      hasMarket,
      mTime,
      mTimeMs,
      storedMkMs,
      mkNewer,
    });
  }

  const storedPres = systemPresenceInfo.get(systemAddress);
  const factionsNeedWork =
    factions.length > 0 &&
    (!storedPres || storedPres.count < factions.length || sysMs > storedPres.ms);

  const rawBodies = opts.includeBodies && Array.isArray(sys.bodies) ? sys.bodies : [];
  const storedBodies = systemBodyInfo.get(systemAddress);
  const bodiesNeedWork =
    rawBodies.length > 0 &&
    (!storedBodies || storedBodies.count < rawBodies.length || sysMs > storedBodies.ms);

  const writeSystem = opts.force || sysNewer;
  const writeFactions = (opts.force && factions.length > 0) || factionsNeedWork;
  const writeBodies = (opts.force && rawBodies.length > 0) || bodiesNeedWork;
  const needsWork = writeSystem || writeFactions || writeBodies || anyStationNewer || anyMarketNewer;
  if (!needsWork) {
    stats.skipped.upToDate += 1;
    return null;
  }

  const factionEntries = [];
  if (writeSystem || writeFactions) {
    for (const f of factions) {
      if (!f?.name) continue;
      factionEntries.push({
        name: String(f.name),
        allegiance: f.allegiance ?? null,
        government: f.government ?? null,
        homeSystemAddress:
          matchesSystemName(f.name, sys.name) &&
          !hasRetreatState(f.state, f.activeStates, f.pendingStates)
            ? systemAddress
            : null,
      });
    }
    if (writeSystem && controllingName) {
      factionEntries.push({ name: controllingName, allegiance: null, government: null });
    }
  }

  const stationsToWrite = [];
  const marketsToWrite = [];
  const commodityItems = [];

  for (const item of eligibleStations) {
    const stFac =
      typeof item.st.controllingFaction === 'string'
        ? item.st.controllingFaction
        : (item.st.controllingFaction?.name ?? null);
    if ((writeSystem || item.stNewer || opts.force) && stFac) {
      factionEntries.push({ name: stFac, allegiance: null, government: null });
    }

    if (opts.force || item.stNewer) {
      stationsToWrite.push({
        marketId: item.marketId,
        name: String(item.st.name).slice(0, 128),
        stationType: item.st.type
          ? String(item.st.type).slice(0, 48)
          : item.carrier
            ? 'FleetCarrier'
            : null,
        carrier: item.carrier,
        stFacName: stFac,
        primaryEconomy: item.st.primaryEconomy ?? null,
        maxPadSize: inferPadSize(item.st, item.carrier),
        distanceLs: typeof item.st.distanceToArrival === 'number' ? item.st.distanceToArrival : null,
        stTime: item.stTime,
        stMs: item.stMs,
        storedStMs: item.storedStMs,
      });
    }

    if (item.hasMarket && (opts.force || item.mkNewer)) {
      const active = [];
      const minQty = opts.minMarketQty;
      for (const c of item.st.market.commodities) {
        const buyPrice = Number(c.buyPrice ?? 0);
        const sellPrice = Number(c.sellPrice ?? 0);
        const stock = Number(c.supply ?? c.stock ?? 0);
        const demand = Number(c.demand ?? 0);
        if ((buyPrice > 0 && stock >= minQty) || (sellPrice > 0 && demand >= minQty)) {
          const row = {
            symbol: c.symbol || c.name,
            name: c.name,
            buyPrice,
            sellPrice,
            stock,
            demand,
          };
          active.push(row);
          commodityItems.push(row);
        }
      }
      if (active.length > 0) {
        marketsToWrite.push({
          marketId: item.marketId,
          mTime: item.mTime,
          mTimeMs: item.mTimeMs,
          storedMkMs: item.storedMkMs,
          active,
        });
      }
    }
  }

  const slimFactions = writeFactions
    ? factions
        .filter((f) => f?.name)
        .map((f) => ({
          name: String(f.name),
          influence: f.influence,
          state: f.state,
          happiness: f.happiness,
          activeStates: f.activeStates,
          pendingStates: f.pendingStates,
          recoveringStates: f.recoveringStates,
        }))
    : [];

  const bodiesToWrite = [];
  if (writeBodies) {
    for (const b of rawBodies) {
      if (!b || !b.name) continue;
      const bodyId = Number(b.bodyId ?? b.id);
      if (!Number.isInteger(bodyId) || bodyId < 0) continue;
      const sigMap = b.signals?.signals;
      const bioSignals = Math.min(255, Math.max(0, Number(sigMap?.['$SAA_SignalType_Biological;'] ?? 0) || 0));
      const geoSignals = Math.min(255, Math.max(0, Number(sigMap?.['$SAA_SignalType_Geological;'] ?? 0) || 0));
      const genuses =
        Array.isArray(b.signals?.genuses) && b.signals.genuses.length > 0
          ? JSON.stringify(b.signals.genuses)
          : null;
      bodiesToWrite.push([
        systemAddress,
        bodyId,
        String(b.name).slice(0, 128),
        b.type ? String(b.type).slice(0, 24) : null,
        b.subType ? String(b.subType).slice(0, 48) : null,
        b.isLandable ? 1 : 0,
        b.atmosphereType ? String(b.atmosphereType).slice(0, 48) : null,
        typeof b.gravity === 'number' ? b.gravity : null,
        typeof b.surfaceTemperature === 'number' ? b.surfaceTemperature : null,
        typeof b.surfacePressure === 'number' ? b.surfacePressure : null,
        b.volcanismType ? String(b.volcanismType).slice(0, 64) : null,
        typeof b.distanceToArrival === 'number' ? b.distanceToArrival : null,
        b.terraformingState ? String(b.terraformingState).slice(0, 32) : null,
        bioSignals,
        geoSignals,
        genuses,
        normalizeDate(b.updateTime ?? eventTime),
      ]);
    }
  }

  return {
    systemAddress,
    sysMeta: writeSystem
      ? {
          name: String(sys.name).slice(0, 128),
          x: Number(sys.coords.x ?? 0),
          y: Number(sys.coords.y ?? 0),
          z: Number(sys.coords.z ?? 0),
          allegiance: sys.allegiance ?? null,
          government: sys.government ?? null,
          security: sys.security ?? null,
          economy: sys.primaryEconomy ?? sys.economy ?? null,
        }
      : null,
    pop,
    eventTime,
    sysMs,
    storedSysMs,
    controllingName,
    factionCount: factions.length,
    factions: slimFactions,
    storedPres,
    storedBodies,
    writeSystem,
    writeFactions,
    writeBodies,
    sysNewer,
    factionEntries,
    bodiesToWrite,
    stationsToWrite,
    marketsToWrite,
    commodityItems,
  };
}

async function flushBatch(batch, opts, stats) {
  if (batch.length === 0) return 0;

  const allFactionEntries = [];
  const allCommodityItems = [];
  for (const w of batch) {
    for (const fe of w.factionEntries) allFactionEntries.push(fe);
    for (const ci of w.commodityItems) allCommodityItems.push(ci);
  }

  const conn = await pool.getConnection();
  try {
    const [, factionIdByName, cidBySym] = await Promise.all([
      conn.query('START TRANSACTION'),
      allFactionEntries.length > 0
        ? resolveFactions(conn, allFactionEntries, batch[0].eventTime, stats)
        : Promise.resolve(new Map()),
      allCommodityItems.length > 0
        ? resolveCommodities(conn, allCommodityItems)
        : Promise.resolve(new Map()),
    ]);

    const sysMap = new Map();
    const presMap = new Map();
    const historyPh = [];
    const historyVals = [];
    const bodyRows = [];
    const stMap = new Map();
    const mkMap = new Map();

    for (const w of batch) {
      if (w.writeSystem && w.sysMeta) {
        const prev = sysMap.get(w.systemAddress);
        if (!prev || w.sysMs >= prev.sysMs) {
          const controllingFactionId = w.controllingName
            ? (factionIdByName.get(w.controllingName) ?? null)
            : null;
          sysMap.set(w.systemAddress, {
            sysMs: w.sysMs,
            vals: [
              w.systemAddress,
              w.sysMeta.name,
              w.sysMeta.x,
              w.sysMeta.y,
              w.sysMeta.z,
              w.pop,
              controllingFactionId,
              w.sysMeta.allegiance,
              w.sysMeta.government,
              w.sysMeta.security,
              w.sysMeta.economy,
              w.eventTime,
            ],
          });
        }
      }

      if (w.writeFactions) {
        for (const f of w.factions) {
          const fid = factionIdByName.get(f.name);
          if (!fid) continue;
          const inf = Number(Number(f.influence ?? 0).toFixed(6));
          const state = f.state ?? 'None';
          const happiness = f.happiness ?? null;

          const activeNorm = normalizeStateArray(f.activeStates);
          const pendingNorm = normalizeStateArray(f.pendingStates);
          const recoveringNorm = normalizeStateArray(f.recoveringStates);

          const pk = `${w.systemAddress}:${fid}`;
          const prevPres = presMap.get(pk);
          if (!prevPres || w.sysMs >= prevPres.sysMs) {
            presMap.set(pk, {
              sysMs: w.sysMs,
              vals: [
                w.systemAddress,
                fid,
                inf,
                state,
                happiness,
                activeNorm.length > 0 ? JSON.stringify(activeNorm) : null,
                pendingNorm.length > 0 ? JSON.stringify(pendingNorm) : null,
                recoveringNorm.length > 0 ? JSON.stringify(recoveringNorm) : null,
                w.eventTime,
              ],
            });
          }

          if (opts.includeHistory) {
            historyPh.push('(?, ?, ?, ?, ?, ?)');
            historyVals.push(w.systemAddress, fid, inf, state, happiness, w.eventTime);
          }
        }
      }

      if (w.writeBodies && w.bodiesToWrite.length > 0) {
        for (const br of w.bodiesToWrite) {
          bodyRows.push(br);
        }
      }

      for (const item of w.stationsToWrite) {
        const {
          marketId,
          name,
          stationType,
          carrier,
          stFacName,
          primaryEconomy,
          maxPadSize,
          distanceLs,
          stTime,
          stMs,
          storedStMs,
        } = item;
        const prevSt = stMap.get(marketId);
        if (!prevSt || stMs >= prevSt.stMs) {
          const stFacId = !carrier && stFacName ? (factionIdByName.get(stFacName) ?? null) : null;
          stMap.set(marketId, {
            marketId,
            stMs,
            ms: Math.max(storedStMs, stMs),
            vals: [
              marketId,
              w.systemAddress,
              name,
              stationType,
              carrier ? 1 : 0,
              stFacId,
              primaryEconomy,
              maxPadSize,
              distanceLs,
              stTime,
            ],
          });
        }
      }

      for (const mk of w.marketsToWrite) {
        const prevMk = mkMap.get(mk.marketId);
        if (!prevMk || mk.mTimeMs >= prevMk.mTimeMs) {
          mkMap.set(mk.marketId, mk);
        }
      }
    }

    const CHUNK_ROWS = 2000;

    if (sysMap.size > 0) {
      const sysEntries = [...sysMap.values()];
      for (let i = 0; i < sysEntries.length; i += CHUNK_ROWS) {
        const slice = sysEntries.slice(i, i + CHUNK_ROWS);
        const ph = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
        const vals = slice.flatMap((e) => e.vals);
        await conn.query(
          `INSERT INTO systems (
             system_address, name, x, y, z, population,
             controlling_faction_id, allegiance, government, security, economy, updated_at
           ) VALUES ${ph}
           ON DUPLICATE KEY UPDATE
             name = IF(VALUES(updated_at) >= updated_at, VALUES(name), name),
             x = IF(VALUES(updated_at) >= updated_at, VALUES(x), x),
             y = IF(VALUES(updated_at) >= updated_at, VALUES(y), y),
             z = IF(VALUES(updated_at) >= updated_at, VALUES(z), z),
             population = IF(VALUES(updated_at) >= updated_at, VALUES(population), population),
             controlling_faction_id = IF(VALUES(updated_at) >= updated_at, VALUES(controlling_faction_id), controlling_faction_id),
             allegiance = IF(VALUES(updated_at) >= updated_at, VALUES(allegiance), allegiance),
             government = IF(VALUES(updated_at) >= updated_at, VALUES(government), government),
             security = IF(VALUES(updated_at) >= updated_at, VALUES(security), security),
             economy = IF(VALUES(updated_at) >= updated_at, VALUES(economy), economy),
             updated_at = GREATEST(updated_at, VALUES(updated_at))`,
          vals
        );
      }
    }

    const stage2Queries = [];

    if (presMap.size > 0) {
      const presEntries = [...presMap.values()];
      for (let i = 0; i < presEntries.length; i += CHUNK_ROWS) {
        const slice = presEntries.slice(i, i + CHUNK_ROWS);
        const ph = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
        const vals = slice.flatMap((e) => e.vals);
        stage2Queries.push(
          conn.query(
            `INSERT INTO faction_presence (
               system_address, faction_id, influence, state, happiness,
               active_states, pending_states, recovering_states, updated_at
             ) VALUES ${ph}
             ON DUPLICATE KEY UPDATE
               influence = IF(VALUES(updated_at) >= updated_at, VALUES(influence), influence),
               state = IF(VALUES(updated_at) >= updated_at, VALUES(state), state),
               happiness = IF(VALUES(updated_at) >= updated_at, VALUES(happiness), happiness),
               active_states = IF(VALUES(updated_at) >= updated_at, VALUES(active_states), active_states),
               pending_states = IF(VALUES(updated_at) >= updated_at, VALUES(pending_states), pending_states),
               recovering_states = IF(VALUES(updated_at) >= updated_at, VALUES(recovering_states), recovering_states),
               updated_at = GREATEST(updated_at, VALUES(updated_at))`,
            vals
          )
        );
      }
      if (opts.includeHistory && historyPh.length > 0) {
        for (let i = 0; i < historyPh.length; i += CHUNK_ROWS) {
          const phSlice = historyPh.slice(i, i + CHUNK_ROWS);
          const valSlice = historyVals.slice(i * 6, (i + CHUNK_ROWS) * 6);
          stage2Queries.push(
            conn.query(
              `INSERT INTO faction_history (
                 system_address, faction_id, influence, state, happiness, recorded_at
               ) VALUES ${phSlice.join(', ')}`,
              valSlice
            )
          );
        }
      }
    }

    const stEntries = [...stMap.values()];
    if (stEntries.length > 0) {
      for (let i = 0; i < stEntries.length; i += CHUNK_ROWS) {
        const slice = stEntries.slice(i, i + CHUNK_ROWS);
        const ph = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
        const vals = slice.flatMap((e) => e.vals);
        stage2Queries.push(
          conn.query(
            `INSERT INTO stations (
               market_id, system_address, name, station_type, is_carrier,
               controlling_faction_id, economy, max_pad_size, distance_ls, updated_at
             ) VALUES ${ph}
             ON DUPLICATE KEY UPDATE
               system_address = IF(VALUES(updated_at) >= updated_at, VALUES(system_address), system_address),
               name = IF(VALUES(updated_at) >= updated_at, VALUES(name), name),
               station_type = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(station_type), station_type), station_type),
               is_carrier = GREATEST(is_carrier, VALUES(is_carrier)),
               controlling_faction_id = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(controlling_faction_id), controlling_faction_id), controlling_faction_id),
               economy = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(economy), economy), economy),
               max_pad_size = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(max_pad_size), max_pad_size), max_pad_size),
               distance_ls = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(distance_ls), distance_ls), distance_ls),
               updated_at = GREATEST(updated_at, VALUES(updated_at))`,
            vals
          )
        );
      }
    }

    if (bodyRows.length > 0) {
      for (let i = 0; i < bodyRows.length; i += CHUNK_ROWS) {
        const slice = bodyRows.slice(i, i + CHUNK_ROWS);
        const ph = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
        const vals = slice.flat();
        stage2Queries.push(
          conn.query(
            `INSERT INTO bodies (
               system_address, body_id, name, body_type, sub_type, is_landable,
               atmosphere_type, gravity, surface_temperature, surface_pressure,
               volcanism_type, distance_ls, terraforming_state,
               bio_signals, geo_signals, bio_genus, updated_at
             ) VALUES ${ph}
             ON DUPLICATE KEY UPDATE
               name = IF(VALUES(updated_at) >= updated_at, VALUES(name), name),
               body_type = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(body_type), body_type), body_type),
               sub_type = IF(VALUES(updated_at) >= updated_at, COALESCE(VALUES(sub_type), sub_type), sub_type),
               is_landable = IF(VALUES(updated_at) >= updated_at, VALUES(is_landable), is_landable),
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
            vals
          )
        );
      }
    }

    if (stage2Queries.length > 0) {
      await Promise.all(stage2Queries);
    }

    const mPh = [];
    const mVals = [];
    const writtenMarkets = [];
    const MAX_MED = 16777215;
    const clampMed = (v) => Math.min(MAX_MED, Math.max(0, Math.round(Number(v) || 0)));

    for (const mk of mkMap.values()) {
      let addedRows = 0;
      for (const c of mk.active) {
        const sym = String(c.symbol || c.name || '').trim().toLowerCase().slice(0, 64);
        const cid = cidBySym.get(sym);
        if (!cid) continue;
        mPh.push('(?, ?, ?, ?, ?, ?, ?)');
        mVals.push(
          mk.marketId,
          cid,
          clampMed(c.buyPrice),
          clampMed(c.sellPrice),
          clampMed(c.supply ?? c.stock),
          clampMed(c.demand),
          mk.mTime
        );
        addedRows += 1;
      }
      if (addedRows > 0) {
        writtenMarkets.push({ marketId: mk.marketId, ms: Math.max(mk.storedMkMs, mk.mTimeMs) });
      }
    }

    if (mPh.length > 0) {
      const MK_CHUNK = 4000;
      const marketQueries = [];
      for (let i = 0; i < mPh.length; i += MK_CHUNK) {
        const phSlice = mPh.slice(i, i + MK_CHUNK);
        const valSlice = mVals.slice(i * 7, (i + MK_CHUNK) * 7);
        marketQueries.push(
          conn.query(
            `INSERT INTO station_markets (
               market_id, commodity_id, buy_price, sell_price, stock, demand, updated_at
             ) VALUES ${phSlice.join(', ')}
             ON DUPLICATE KEY UPDATE
               buy_price = IF(VALUES(updated_at) >= updated_at, VALUES(buy_price), buy_price),
               sell_price = IF(VALUES(updated_at) >= updated_at, VALUES(sell_price), sell_price),
               stock = IF(VALUES(updated_at) >= updated_at, VALUES(stock), stock),
               demand = IF(VALUES(updated_at) >= updated_at, VALUES(demand), demand),
               updated_at = GREATEST(updated_at, VALUES(updated_at))`,
            valSlice
          )
        );
      }
      await Promise.all(marketQueries);
    }

    await conn.commit();

    let wroteSystems = 0;
    for (const w of batch) {
      if (w.writeSystem) {
        systemUpdatedMs.set(w.systemAddress, Math.max(w.storedSysMs, w.sysMs));
      }
      if (w.writeFactions) {
        systemPresenceInfo.set(w.systemAddress, {
          count: Math.max(w.storedPres?.count ?? 0, w.factionCount),
          ms: Math.max(w.storedPres?.ms ?? -1, w.sysMs),
        });
      }
      if (w.writeBodies) {
        systemBodyInfo.set(w.systemAddress, {
          count: Math.max(w.storedBodies?.count ?? 0, w.bodiesToWrite.length),
          ms: Math.max(w.storedBodies?.ms ?? -1, w.sysMs),
        });
      }
      const wroteAnything =
        w.writeSystem ||
        w.writeFactions ||
        w.writeBodies ||
        w.stationsToWrite.length > 0 ||
        w.marketsToWrite.length > 0;
      if (wroteAnything) {
        wroteSystems += 1;
        if (
          !w.sysNewer &&
          (w.writeFactions || w.writeBodies || w.stationsToWrite.length > 0 || w.marketsToWrite.length > 0)
        ) {
          stats.gapFills += 1;
        }
      }
    }
    for (const s of stEntries) {
      stationUpdatedMs.set(s.marketId, s.ms);
    }
    for (const m of writtenMarkets) {
      marketUpdatedMs.set(m.marketId, m.ms);
    }

    stats.systems += wroteSystems;
    stats.factionRows += presMap.size;
    stats.bodies += bodyRows.length;
    stats.stations += stEntries.length;
    stats.marketRows += mPh.length;
    return wroteSystems;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function* streamJsonLines(readable) {
  let leftover = null;
  for await (const rawChunk of readable) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    const buf = leftover && leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
    let start = 0;
    while (true) {
      const idx = buf.indexOf(10, start);
      if (idx === -1) break;
      let line = buf.toString('utf8', start, idx).trim();
      if (line.endsWith(',')) line = line.slice(0, -1).trimEnd();
      if (line.length > 0 && line !== '[' && line !== ']' && line.startsWith('{')) {
        yield line;
      }
      start = idx + 1;
    }
    leftover = start < buf.length ? Buffer.from(buf.subarray(start)) : null;
  }
  if (leftover && leftover.length > 0) {
    let tail = leftover.toString('utf8').trim();
    if (tail.endsWith(',')) tail = tail.slice(0, -1).trimEnd();
    if (tail.length > 0 && tail !== '[' && tail !== ']' && tail.startsWith('{')) {
      yield tail;
    }
  }
}

async function* streamTopLevelJsonObjectsBrace(readable) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let buffer = '';
  let collecting = false;

  for await (const chunk of readable) {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let objStart = -1;

    for (let i = 0; i < str.length; i++) {
      const ch = str[i];

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        if (depth === 0) {
          collecting = true;
          objStart = i;
          buffer = '';
        }
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0 && collecting) {
          const piece = objStart >= 0 ? str.slice(objStart, i + 1) : str.slice(0, i + 1);
          const raw = buffer + piece;
          buffer = '';
          collecting = false;
          objStart = -1;
          yield raw;
        }
      }
    }

    if (collecting) {
      buffer += objStart >= 0 ? str.slice(objStart) : str;
    }
  }
}

function resolveDumpFromDir(dir, source) {
  const resolvedDir = path.resolve(dir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new Error(`Spansh dir not found: ${resolvedDir}`);
  }
  const entries = fs
    .readdirSync(resolvedDir, { withFileTypes: true })
    .filter((e) => e.isFile() && /^galaxy.*\.json(\.gz)?$/i.test(e.name))
    .map((e) => e.name);

  if (entries.length === 0) {
    throw new Error(`No galaxy*.json(.gz) files in ${resolvedDir}`);
  }

  const preferred = [`galaxy_${source}.json.gz`, `galaxy_${source}.json`];
  if (source === 'populated') {
    preferred.push('galaxy_populated.json.gz');
  }
  for (const name of preferred) {
    const hit = entries.find((e) => e.toLowerCase() === name.toLowerCase());
    if (hit) return path.join(resolvedDir, hit);
  }

  let newestPath = null;
  let newestMtime = -1;
  for (const name of entries) {
    const full = path.join(resolvedDir, name);
    const mtime = fs.statSync(full).mtimeMs;
    if (mtime > newestMtime) {
      newestMtime = mtime;
      newestPath = full;
    }
  }
  return newestPath;
}

function formatEta(totalSec) {
  const s = Math.max(0, Math.round(totalSec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m${String(remS).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h${String(remM).padStart(2, '0')}m`;
}

async function openInputStream(opts, progress) {
  if (opts.file) {
    if (!fs.existsSync(opts.file)) {
      throw new Error(`Local dump not found: ${opts.file}`);
    }
    progress.totalBytes = fs.statSync(opts.file).size;
    console.log(`[Seed] Reading local file: ${opts.file} (${(progress.totalBytes / (1024 * 1024)).toFixed(1)} MB)`);
    const fileStream = fs.createReadStream(opts.file, { highWaterMark: 4 * 1024 * 1024 });
    fileStream.on('data', (chunk) => {
      progress.bytesRead += chunk.length;
    });
    return opts.file.endsWith('.gz')
      ? fileStream.pipe(zlib.createGunzip({ chunkSize: 1024 * 1024 }))
      : fileStream;
  }

  const url = SPANSH_URLS[opts.source];
  if (!url) {
    throw new Error(`Unknown source "${opts.source}". Use 1day, 7days, or populated.`);
  }
  console.log(`[Seed] Streaming ${url} (days=${opts.days}, markets=${opts.includeMarkets}, carriers=${opts.includeCarriers}, concurrency=${opts.concurrency}, scanner=${opts.scanner})...`);
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Ornis-BGS-Seeder/1.0' },
  });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to fetch Spansh dump: HTTP ${res.status}`);
  }
  const contentLength = Number(res.headers.get('content-length') ?? 0);
  if (contentLength > 0) progress.totalBytes = contentLength;
  const bodyStream = Readable.fromWeb(res.body);
  bodyStream.on('data', (chunk) => {
    progress.bytesRead += chunk.length;
  });
  return bodyStream.pipe(zlib.createGunzip({ chunkSize: 1024 * 1024 }));
}

const POP_RE = /"population":\s*[1-9]/;
const DATE_RE = /"date":\s*"([^"]+)"/;

async function flushBatchWithRetry(batch, opts, stats) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await flushBatch(batch, opts, stats);
    } catch (err) {
      const retryable = err?.code === 'ER_LOCK_DEADLOCK' || err?.code === 'ER_LOCK_WAIT_TIMEOUT';
      if (retryable && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
        continue;
      }
      if (batch.length > 1) {
        for (const item of batch) {
          try {
            await flushBatch([item], opts, stats);
          } catch (singleErr) {
            stats.errors += 1;
            if (stats.errors <= 5) {
              console.error('[Seed] Entry error:', singleErr.message);
            }
          }
        }
        return 0;
      }
      throw err;
    }
  }
  return 0;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const poolLimit = Number(process.env.DB_POOL_LIMIT ?? 10);
  if (opts.concurrency > poolLimit) {
    console.warn(
      `[Seed] Warning: --concurrency=${opts.concurrency} exceeds DB_POOL_LIMIT=${poolLimit}`
    );
  }
  if (!opts.file && opts.dir) {
    opts.file = resolveDumpFromDir(opts.dir, opts.source);
    console.log(`[Seed] Using local dump: ${opts.file}`);
  }

  const progress = { bytesRead: 0, totalBytes: 0 };
  const [, stream] = await Promise.all([
    initDatabase().then(() => warmCaches()),
    openInputStream(opts, progress),
  ]);

  const stats = {
    scanned: 0,
    systems: 0,
    gapFills: 0,
    bodies: 0,
    stations: 0,
    marketRows: 0,
    factionRows: 0,
    newFactions: 0,
    errors: 0,
    skipped: { unpopulated: 0, upToDate: 0, invalid: 0 },
  };
  const fmtSkip = () =>
    `skipped: ${stats.skipped.unpopulated} unpopulated, ${stats.skipped.upToDate} up-to-date, ${stats.skipped.invalid} invalid`;
  const startedAt = Date.now();
  const marketCutoffMs =
    opts.marketDays > 0 ? Date.now() - opts.marketDays * 24 * 60 * 60 * 1000 : 0;
  const objectStream =
    opts.scanner === 'brace' ? streamTopLevelJsonObjectsBrace(stream) : streamJsonLines(stream);
  const inFlight = new Set();
  let pendingBatch = [];
  let pendingMarketRows = 0;
  const isTty = Boolean(process.stdout.isTTY);
  let lastProgressAt = 0;
  let hasInlineProgress = false;

  const clearProgressLine = () => {
    if (hasInlineProgress) {
      process.stdout.write('\n');
      hasInlineProgress = false;
    }
  };

  const maybePrintProgress = (force = false) => {
    if (opts.quiet) return;
    const now = Date.now();
    const pctTag =
      progress.totalBytes > 0 && progress.bytesRead > 0
        ? (() => {
            const pct = Math.min(100, (progress.bytesRead / progress.totalBytes) * 100);
            const elapsed = (now - startedAt) / 1000;
            const etaSec = (elapsed * (progress.totalBytes - progress.bytesRead)) / progress.bytesRead;
            return `${pct.toFixed(1)}% ETA ${formatEta(etaSec)} | `;
          })()
        : '';
    if (isTty) {
      if (!force && now - lastProgressAt < 1000) return;
      lastProgressAt = now;
      const elapsedSec = Math.max(1, Math.round((now - startedAt) / 1000));
      const rate = Math.round(stats.scanned / elapsedSec);
      const line = `[Seed] ${pctTag}${stats.scanned} (${rate}/s) | +${stats.systems} sys (${stats.gapFills} gap) | +${stats.factionRows} pres | +${stats.bodies} body | +${stats.stations} stn | +${stats.marketRows} mkt | ${fmtSkip()} (${elapsedSec}s)`;
      const maxCols = Math.max(40, (process.stdout.columns || 120) - 1);
      process.stdout.write(`\r\x1b[K${line.slice(0, maxCols)}`);
      hasInlineProgress = true;
    } else if (force || stats.scanned % 25000 === 0) {
      lastProgressAt = now;
      const elapsedSec = Math.max(1, Math.round((now - startedAt) / 1000));
      console.log(
        `[Seed] ${pctTag}Scanned ${stats.scanned} | Imported ${stats.systems} systems (${stats.gapFills} gap-filled), ${stats.factionRows} faction presences (${stats.newFactions} new/updated factions), ${stats.bodies} bodies, ${stats.stations} stations, ${stats.marketRows} market rows | ${fmtSkip()} (${elapsedSec}s)`
      );
    }
  };

  const dispatchBatch = async (batchToRun) => {
    const p = flushBatchWithRetry(batchToRun, opts, stats)
      .catch((err) => {
        stats.errors += 1;
        if (stats.errors <= 5) {
          clearProgressLine();
          console.error('[Seed] Entry error:', err.message);
        }
      })
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
    if (inFlight.size >= opts.concurrency) {
      await Promise.race(inFlight);
    }
  };

  for await (const rawObj of objectStream) {
    stats.scanned += 1;
    if (stats.scanned % 500 === 0) {
      maybePrintProgress();
    }

    if (opts.populatedOnly && !POP_RE.test(rawObj)) {
      stats.skipped.unpopulated += 1;
      continue;
    }

    let sys;
    try {
      sys = JSON.parse(rawObj);
    } catch (err) {
      stats.errors += 1;
      if (stats.errors <= 5) {
        clearProgressLine();
        console.error('[Seed] Entry error:', err.message);
      }
      continue;
    }

    const work = prepareSystemWork(sys, rawObj, opts, stats, marketCutoffMs);
    if (!work) continue;

    pendingBatch.push(work);
    pendingMarketRows += work.commodityItems.length;

    const hitLimit = opts.limit > 0 && stats.systems + pendingBatch.length >= opts.limit;
    if (hitLimit || pendingBatch.length >= opts.batchSize || pendingMarketRows >= 12000) {
      const batchToRun = pendingBatch;
      pendingBatch = [];
      pendingMarketRows = 0;
      await dispatchBatch(batchToRun);
    }

    if (hitLimit || (opts.limit > 0 && stats.systems >= opts.limit)) {
      clearProgressLine();
      console.log(`[Seed] Reached --limit=${opts.limit}, stopping early.`);
      stream.destroy();
      break;
    }
  }

  if (pendingBatch.length > 0) {
    await dispatchBatch(pendingBatch);
    pendingBatch = [];
  }

  await Promise.allSettled([...inFlight]);
  clearProgressLine();

  console.log('[Seed] Updating faction system_count totals...');
  await pool.query(
    `UPDATE factions f
     LEFT JOIN (
       SELECT faction_id, COUNT(*) AS cnt FROM faction_presence GROUP BY faction_id
     ) p ON p.faction_id = f.id
     SET f.system_count = COALESCE(p.cnt, 0)`
  );

  const totalSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
  console.log(
    `[Seed] Done in ${totalSec}s — ${stats.systems} systems (${stats.gapFills} gap-filled), ${stats.factionRows} faction presences (${stats.newFactions} new/updated factions), ${stats.bodies} bodies, ${stats.stations} stations/carriers, ${stats.marketRows} market rows | ${fmtSkip()} | ${stats.errors} errors`
  );
  await pool.end();
}

main().catch((err) => {
  console.error('[Seed] Fatal error:', err.message);
  process.exit(1);
});
