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
    concurrency: 8,
    scanner: 'line',
    force: false,
    includeMarkets: true,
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
    } else if (arg.startsWith('--scanner=')) {
      const mode = arg.slice(10).trim();
      opts.scanner = mode === 'brace' ? 'brace' : 'line';
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--skip-markets') {
      opts.includeMarkets = false;
    } else if (arg === '--no-carriers') {
      opts.includeCarriers = false;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: npm run seed:spansh -- [options]
  --days=N          Only import systems updated within last N days (default: 2; 0 = no cutoff)
  --source=NAME     Spansh dump: 1day | 7days | populated (auto-selected from --days)
  --file=PATH       Read from a local .json or .json.gz file instead of downloading
  --dir=PATH        Folder with Spansh dumps; picks the matching galaxy_<source>.json[.gz] (or newest galaxy*.json[.gz]). Also via SPANSH_DIR env
  --limit=N         Stop after importing N populated systems (for quick tests)
  --concurrency=N   Parallel DB imports (default 8; keep <= DB_POOL_LIMIT)
  --scanner=MODE    Stream splitter: line (default) | brace
  --force           Re-import systems even if the DB already has newer/equal data
                    Skip reasons: unpopulated (pop 0), too old (outside --days), unchanged (DB already newer), invalid (missing name/coords/id/factions)
  --skip-markets    Skip commodity market prices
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

function extractRootId64(rawJson) {
  const m = rawJson.match(/"id64"\s*:\s*(\d+)/);
  return m ? m[1] : null;
}

function extractStationIds(rawJson) {
  // Map station name -> raw 64-bit id string when available
  const ids = new Map();
  const re = /"id"\s*:\s*(\d+)\s*,\s*"name"\s*:\s*"([^"]+)"/g;
  let match;
  while ((match = re.exec(rawJson)) !== null) {
    ids.set(match[2], match[1]);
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

async function warmCaches() {
  const [[facRows], [comRows], [sysRows]] = await Promise.all([
    pool.query('SELECT id, name FROM factions'),
    pool.query('SELECT id, symbol FROM commodities'),
    pool.query('SELECT system_address, UNIX_TIMESTAMP(updated_at) * 1000 AS ms FROM systems'),
  ]);
  for (const r of facRows) factionIdCache.set(String(r.name), Number(r.id));
  for (const r of comRows) commodityIdCache.set(String(r.symbol).toLowerCase(), Number(r.id));
  for (const r of sysRows) systemUpdatedMs.set(String(r.system_address), Number(r.ms ?? 0));
  console.log(
    `[Seed] Loaded ${factionIdCache.size} factions, ${commodityIdCache.size} commodities, ${systemUpdatedMs.size} systems into cache`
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

async function importSystem(sys, rawJson, opts, cutoffMs, stats) {
  const pop = Number(sys.population ?? 0);
  if (!pop || pop <= 0) {
    stats.skipped.unpopulated += 1;
    return false;
  }
  if (!sys.name || !sys.coords) {
    stats.skipped.invalid += 1;
    return false;
  }

  const eventTime = normalizeDate(sys.date ?? sys.updateTime);
  if (cutoffMs > 0 && eventTime.getTime() < cutoffMs) {
    stats.skipped.old += 1;
    return false;
  }

  const systemAddress = extractRootId64(rawJson) ?? (sys.id64 ? String(sys.id64) : null);
  if (!systemAddress || !/^\d+$/.test(systemAddress)) {
    stats.skipped.invalid += 1;
    return false;
  }

  const factions = Array.isArray(sys.factions) ? sys.factions : [];
  if (factions.length === 0) {
    stats.skipped.invalid += 1;
    return false;
  }

  const controllingName =
    typeof sys.controllingFaction === 'string'
      ? sys.controllingFaction
      : (sys.controllingFaction?.name ?? null);

  const rawStationIds = extractStationIds(rawJson);
  const stations = Array.isArray(sys.stations) ? sys.stations : [];

  const sysMs = eventTime.getTime();
  let latestMs = sysMs;
  for (const st of stations) {
    if (!st?.name) continue;
    const carrier = isCarrierStation(st.name, st.type);
    if (carrier && !opts.includeCarriers) continue;
    const stMs = normalizeDate(st.updateTime ?? st.market?.updateTime ?? eventTime).getTime();
    if (stMs > latestMs) latestMs = stMs;
  }
  const storedMs = systemUpdatedMs.get(systemAddress) ?? -1;
  if (!opts.force && storedMs >= latestMs) {
    stats.skipped.unchanged += 1;
    return false;
  }

  const factionEntries = factions
    .filter((f) => f?.name)
    .map((f) => ({
      name: String(f.name),
      allegiance: f.allegiance ?? null,
      government: f.government ?? null,
      homeSystemAddress:
        matchesSystemName(f.name, sys.name) &&
        !hasRetreatState(f.state, f.activeStates, f.pendingStates)
          ? systemAddress
          : null,
    }));
  if (controllingName) {
    factionEntries.push({ name: controllingName, allegiance: null, government: null });
  }
  for (const st of stations) {
    const stFac =
      typeof st.controllingFaction === 'string'
        ? st.controllingFaction
        : (st.controllingFaction?.name ?? null);
    if (stFac) factionEntries.push({ name: stFac, allegiance: null, government: null });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const factionIdByName = await resolveFactions(conn, factionEntries, eventTime, stats);
    const controllingFactionId = controllingName
      ? (factionIdByName.get(controllingName) ?? null)
      : null;

    await conn.query(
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
         updated_at = GREATEST(updated_at, VALUES(updated_at))`,
      [
        systemAddress,
        String(sys.name).slice(0, 128),
        Number(sys.coords.x ?? 0),
        Number(sys.coords.y ?? 0),
        Number(sys.coords.z ?? 0),
        pop,
        controllingFactionId,
        sys.allegiance ?? null,
        sys.government ?? null,
        sys.security ?? null,
        sys.primaryEconomy ?? sys.economy ?? null,
        eventTime,
      ]
    );

    const presentIds = [];
    const presencePh = [];
    const presenceVals = [];
    const historyPh = [];
    const historyVals = [];

    for (const f of factions) {
      const fid = factionIdByName.get(f.name);
      if (!fid) continue;
      presentIds.push(fid);
      const inf = Number(Number(f.influence ?? 0).toFixed(6));
      const state = f.state ?? 'None';
      const happiness = f.happiness ?? null;

      const activeNorm = normalizeStateArray(f.activeStates);
      const pendingNorm = normalizeStateArray(f.pendingStates);
      const recoveringNorm = normalizeStateArray(f.recoveringStates);

      presencePh.push('(?, ?, ?, ?, ?, ?, ?, ?, ?)');
      presenceVals.push(
        systemAddress,
        fid,
        inf,
        state,
        happiness,
        activeNorm.length > 0 ? JSON.stringify(activeNorm) : null,
        pendingNorm.length > 0 ? JSON.stringify(pendingNorm) : null,
        recoveringNorm.length > 0 ? JSON.stringify(recoveringNorm) : null,
        eventTime
      );

      historyPh.push('(?, ?, ?, ?, ?, ?)');
      historyVals.push(systemAddress, fid, inf, state, happiness, eventTime);
    }

    if (presencePh.length > 0) {
      await conn.query(
        `INSERT INTO faction_presence (
           system_address, faction_id, influence, state, happiness,
           active_states, pending_states, recovering_states, updated_at
         ) VALUES ${presencePh.join(', ')}
         ON DUPLICATE KEY UPDATE
           influence = VALUES(influence),
           state = VALUES(state),
           happiness = VALUES(happiness),
           active_states = VALUES(active_states),
           pending_states = VALUES(pending_states),
           recovering_states = VALUES(recovering_states),
           updated_at = GREATEST(updated_at, VALUES(updated_at))`,
        presenceVals
      );
      await conn.query(
        `INSERT INTO faction_history (
           system_address, faction_id, influence, state, happiness, recorded_at
         ) VALUES ${historyPh.join(', ')}`,
        historyVals
      );
      stats.factionRows += presencePh.length;
    }

    const stPh = [];
    const stVals = [];
    const mPh = [];
    const mVals = [];
    const MAX_MED = 16777215;
    const clampMed = (v) => Math.min(MAX_MED, Math.max(0, Math.round(Number(v) || 0)));

    for (const st of stations) {
      if (!st?.name) continue;
      const carrier = isCarrierStation(st.name, st.type);
      if (carrier && !opts.includeCarriers) continue;

      const marketId = rawStationIds.get(st.name) ?? (st.id ? String(st.id) : null);
      if (!marketId || !/^\d+$/.test(marketId)) continue;

      const stTime = normalizeDate(st.updateTime ?? st.market?.updateTime ?? eventTime);
      const stFacName =
        typeof st.controllingFaction === 'string'
          ? st.controllingFaction
          : (st.controllingFaction?.name ?? null);
      const stFacId = !carrier && stFacName ? (factionIdByName.get(stFacName) ?? null) : null;

      stPh.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      stVals.push(
        marketId,
        systemAddress,
        String(st.name).slice(0, 128),
        st.type ? String(st.type).slice(0, 48) : carrier ? 'FleetCarrier' : null,
        carrier ? 1 : 0,
        stFacId,
        st.primaryEconomy ?? null,
        inferPadSize(st, carrier),
        typeof st.distanceToArrival === 'number' ? st.distanceToArrival : null,
        stTime
      );

      if (opts.includeMarkets && Array.isArray(st.market?.commodities) && st.market.commodities.length > 0) {
        const active = st.market.commodities.filter((c) => {
          const buyPrice = Number(c.buyPrice ?? 0);
          const sellPrice = Number(c.sellPrice ?? 0);
          const stock = Number(c.supply ?? c.stock ?? 0);
          const demand = Number(c.demand ?? 0);
          return (buyPrice > 0 && stock > 0) || (sellPrice > 0 && demand > 0);
        });

        if (active.length > 0) {
          const cidBySym = await resolveCommodities(conn, active);
          const mTime = normalizeDate(st.market.updateTime ?? stTime);

          for (const c of active) {
            const sym = String(c.symbol || c.name || '').trim().toLowerCase().slice(0, 64);
            const cid = cidBySym.get(sym);
            if (!cid) continue;
            mPh.push('(?, ?, ?, ?, ?, ?, ?)');
            mVals.push(
              marketId,
              cid,
              clampMed(c.buyPrice),
              clampMed(c.sellPrice),
              clampMed(c.supply ?? c.stock),
              clampMed(c.demand),
              mTime
            );
          }
        }
      }
    }

    if (stPh.length > 0) {
      await conn.query(
        `INSERT INTO stations (
           market_id, system_address, name, station_type, is_carrier,
           controlling_faction_id, economy, max_pad_size, distance_ls, updated_at
         ) VALUES ${stPh.join(', ')}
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
        stVals
      );
      stats.stations += stPh.length;
    }

    if (mPh.length > 0) {
      const CHUNK_ROWS = 1000;
      for (let i = 0; i < mPh.length; i += CHUNK_ROWS) {
        const phSlice = mPh.slice(i, i + CHUNK_ROWS);
        const valSlice = mVals.slice(i * 7, (i + CHUNK_ROWS) * 7);
        await conn.query(
          `INSERT INTO station_markets (
             market_id, commodity_id, buy_price, sell_price, stock, demand, updated_at
           ) VALUES ${phSlice.join(', ')}
           ON DUPLICATE KEY UPDATE
             buy_price = VALUES(buy_price),
             sell_price = VALUES(sell_price),
             stock = VALUES(stock),
             demand = VALUES(demand),
             updated_at = GREATEST(updated_at, VALUES(updated_at))`,
          valSlice
        );
      }
      stats.marketRows += mPh.length;
    }

    await conn.commit();
    systemUpdatedMs.set(systemAddress, Math.max(storedMs, sysMs));
    stats.systems += 1;
    return true;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function* streamJsonLines(readable) {
  let rest = '';
  for await (const chunk of readable) {
    rest += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let start = 0;
    while (true) {
      const idx = rest.indexOf('\n', start);
      if (idx === -1) break;
      let line = rest.slice(start, idx).trim();
      if (line.endsWith(',')) line = line.slice(0, -1).trimEnd();
      if (line.length > 0 && line !== '[' && line !== ']' && line.startsWith('{')) {
        yield line;
      }
      start = idx + 1;
    }
    rest = start > 0 ? rest.slice(start) : rest;
  }
  let tail = rest.trim();
  if (tail.endsWith(',')) tail = tail.slice(0, -1).trimEnd();
  if (tail.length > 0 && tail !== '[' && tail !== ']' && tail.startsWith('{')) {
    yield tail;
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

async function openInputStream(opts) {
  if (opts.file) {
    if (!fs.existsSync(opts.file)) {
      throw new Error(`Local dump not found: ${opts.file}`);
    }
    console.log(`[Seed] Reading local file: ${opts.file}`);
    const fileStream = fs.createReadStream(opts.file, { highWaterMark: 4 * 1024 * 1024 });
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
  return Readable.fromWeb(res.body).pipe(zlib.createGunzip({ chunkSize: 1024 * 1024 }));
}

const POP_RE = /"population":\s*[1-9]/;
const DATE_RE = /"date":\s*"([^"]+)"/;

async function importWithRetry(sys, rawObj, opts, cutoffMs, stats) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await importSystem(sys, rawObj, opts, cutoffMs, stats);
    } catch (err) {
      const retryable = err?.code === 'ER_LOCK_DEADLOCK' || err?.code === 'ER_LOCK_WAIT_TIMEOUT';
      if (!retryable || attempt === 3) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
  return false;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const poolLimit = Number(process.env.DB_POOL_LIMIT ?? 10);
  if (opts.concurrency > poolLimit) {
    console.warn(
      `[Seed] Warning: --concurrency=${opts.concurrency} exceeds DB_POOL_LIMIT=${poolLimit}`
    );
  }
  await initDatabase();
  await warmCaches();

  const cutoffMs = opts.days > 0 ? Date.now() - opts.days * 24 * 60 * 60 * 1000 : 0;
  const stats = {
    scanned: 0,
    systems: 0,
    stations: 0,
    marketRows: 0,
    factionRows: 0,
    newFactions: 0,
    errors: 0,
    skipped: { unpopulated: 0, old: 0, unchanged: 0, invalid: 0 },
  };
  const fmtSkip = () =>
    `skipped: ${stats.skipped.unpopulated} unpopulated, ${stats.skipped.old} too old, ${stats.skipped.unchanged} unchanged, ${stats.skipped.invalid} invalid`;
  const startedAt = Date.now();

  if (!opts.file && opts.dir) {
    opts.file = resolveDumpFromDir(opts.dir, opts.source);
    console.log(`[Seed] Using local dump: ${opts.file}`);
  }

  const stream = await openInputStream(opts);
  const objectStream =
    opts.scanner === 'brace' ? streamTopLevelJsonObjectsBrace(stream) : streamJsonLines(stream);
  const inFlight = new Set();

  for await (const rawObj of objectStream) {
    stats.scanned += 1;
    if (stats.scanned % 1000 === 0) {
      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      console.log(
        `[Seed] Scanned ${stats.scanned} | Imported ${stats.systems} systems, ${stats.factionRows} faction presences (${stats.newFactions} new/updated factions), ${stats.stations} stations, ${stats.marketRows} market rows | ${fmtSkip()} (${elapsedSec}s)`
      );
    }

    if (!POP_RE.test(rawObj)) {
      stats.skipped.unpopulated += 1;
      continue;
    }
    if (cutoffMs > 0) {
      const dateMatch = DATE_RE.exec(rawObj.slice(0, 2000));
      if (dateMatch) {
        const ms = normalizeDate(dateMatch[1]).getTime();
        if (Number.isFinite(ms) && ms < cutoffMs) {
          stats.skipped.old += 1;
          continue;
        }
      }
    }

    let sys;
    try {
      sys = JSON.parse(rawObj);
    } catch (err) {
      stats.errors += 1;
      if (stats.errors <= 5) {
        console.error('[Seed] Entry error:', err.message);
      }
      continue;
    }

    const p = importWithRetry(sys, rawObj, opts, cutoffMs, stats)
      .catch((err) => {
        stats.errors += 1;
        if (stats.errors <= 5) {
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

    if (opts.limit > 0 && stats.systems >= opts.limit) {
      console.log(`[Seed] Reached --limit=${opts.limit}, stopping early.`);
      stream.destroy();
      break;
    }
  }

  await Promise.allSettled([...inFlight]);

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
    `[Seed] Done in ${totalSec}s — ${stats.systems} systems, ${stats.factionRows} faction presences (${stats.newFactions} new/updated factions), ${stats.stations} stations/carriers, ${stats.marketRows} market rows | ${fmtSkip()} | ${stats.errors} errors`
  );
  await pool.end();
}

main().catch((err) => {
  console.error('[Seed] Fatal error:', err.message);
  process.exit(1);
});
