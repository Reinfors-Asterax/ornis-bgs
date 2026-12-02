import fs from 'node:fs';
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
    limit: 0,
    includeMarkets: true,
    includeCarriers: true,
  };

  for (const arg of argv) {
    if (arg.startsWith('--days=')) {
      opts.days = Math.max(0, Number(arg.slice(7)) || 2);
    } else if (arg.startsWith('--source=')) {
      opts.source = arg.slice(9).trim();
    } else if (arg.startsWith('--file=')) {
      opts.file = arg.slice(7).trim();
    } else if (arg.startsWith('--limit=')) {
      opts.limit = Math.max(0, Number(arg.slice(8)) || 0);
    } else if (arg === '--skip-markets') {
      opts.includeMarkets = false;
    } else if (arg === '--no-carriers') {
      opts.includeCarriers = false;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: npm run seed:spansh -- [options]
  --days=N          Only import systems updated within last N days (default: 2; 0 = no cutoff)
  --source=NAME     Spansh dump: 1day | 7days | populated (auto-selected from --days)
  --file=PATH       Read from a local .json or .json.gz file instead of downloading
  --limit=N         Stop after importing N populated systems (for quick tests)
  --skip-markets    Skip commodity market prices
  --no-carriers     Skip Fleet Carriers`);
      process.exit(0);
    }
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

async function warmCaches() {
  const [[facRows], [comRows]] = await Promise.all([
    pool.query('SELECT id, name FROM factions'),
    pool.query('SELECT id, symbol FROM commodities'),
  ]);
  for (const r of facRows) factionIdCache.set(String(r.name), Number(r.id));
  for (const r of comRows) commodityIdCache.set(String(r.symbol).toLowerCase(), Number(r.id));
  console.log(
    `[Seed] Loaded ${factionIdCache.size} factions, ${commodityIdCache.size} commodities into cache`
  );
}

async function resolveFactions(conn, entries, eventTime) {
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
    await conn.execute(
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
    const [rows] = await conn.execute(
      `SELECT id, name FROM factions WHERE name IN (${namePh})`,
      missing.map((m) => m.name.slice(0, 128))
    );
    for (const r of rows) {
      const id = Number(r.id);
      factionIdCache.set(String(r.name), id);
      idByName.set(String(r.name), id);
    }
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
    await conn.execute(`INSERT IGNORE INTO commodities (symbol, name) VALUES ${ph}`, vals);
    const symPh = missing.map(() => '?').join(', ');
    const [rows] = await conn.execute(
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
  if (!pop || pop <= 0) return false;
  if (!sys.name || !sys.coords) return false;

  const eventTime = normalizeDate(sys.date ?? sys.updateTime);
  if (cutoffMs > 0 && eventTime.getTime() < cutoffMs) return false;

  const systemAddress = extractRootId64(rawJson) ?? (sys.id64 ? String(sys.id64) : null);
  if (!systemAddress || !/^\d+$/.test(systemAddress)) return false;

  const factions = Array.isArray(sys.factions) ? sys.factions : [];
  if (factions.length === 0) return false;

  const controllingName =
    typeof sys.controllingFaction === 'string'
      ? sys.controllingFaction
      : (sys.controllingFaction?.name ?? null);

  const rawStationIds = extractStationIds(rawJson);
  const stations = Array.isArray(sys.stations) ? sys.stations : [];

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

    const factionIdByName = await resolveFactions(conn, factionEntries, eventTime);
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
      await conn.execute(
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
      await conn.execute(
        `INSERT INTO faction_history (
           system_address, faction_id, influence, state, happiness, recorded_at
         ) VALUES ${historyPh.join(', ')}`,
        historyVals
      );
    }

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
          String(st.name).slice(0, 128),
          st.type ? String(st.type).slice(0, 48) : carrier ? 'FleetCarrier' : null,
          carrier ? 1 : 0,
          stFacId,
          st.primaryEconomy ?? null,
          inferPadSize(st, carrier),
          typeof st.distanceToArrival === 'number' ? st.distanceToArrival : null,
          stTime,
        ]
      );
      stats.stations += 1;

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
          const mPh = [];
          const mVals = [];
          const mTime = normalizeDate(st.market.updateTime ?? stTime);

          for (const c of active) {
            const sym = String(c.symbol || c.name || '').trim().toLowerCase().slice(0, 64);
            const cid = cidBySym.get(sym);
            if (!cid) continue;
            mPh.push('(?, ?, ?, ?, ?, ?, ?)');
            mVals.push(
              marketId,
              cid,
              Math.max(0, Math.round(Number(c.buyPrice ?? 0))),
              Math.max(0, Math.round(Number(c.sellPrice ?? 0))),
              Math.max(0, Math.round(Number(c.supply ?? c.stock ?? 0))),
              Math.max(0, Math.round(Number(c.demand ?? 0))),
              mTime
            );
          }

          if (mPh.length > 0) {
            await conn.execute(
              `INSERT INTO station_markets (
                 market_id, commodity_id, buy_price, sell_price, stock, demand, updated_at
               ) VALUES ${mPh.join(', ')}
               ON DUPLICATE KEY UPDATE
                 buy_price = VALUES(buy_price),
                 sell_price = VALUES(sell_price),
                 stock = VALUES(stock),
                 demand = VALUES(demand),
                 updated_at = GREATEST(updated_at, VALUES(updated_at))`,
              mVals
            );
            stats.marketRows += mPh.length;
          }
        }
      }
    }

    await conn.commit();
    stats.systems += 1;
    return true;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function* streamTopLevelJsonObjects(readable) {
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

async function openInputStream(opts) {
  if (opts.file) {
    console.log(`[Seed] Reading local file: ${opts.file}`);
    const fileStream = fs.createReadStream(opts.file);
    return opts.file.endsWith('.gz') ? fileStream.pipe(zlib.createGunzip()) : fileStream;
  }

  const url = SPANSH_URLS[opts.source];
  if (!url) {
    throw new Error(`Unknown source "${opts.source}". Use 1day, 7days, or populated.`);
  }
  console.log(`[Seed] Streaming ${url} (days=${opts.days}, markets=${opts.includeMarkets}, carriers=${opts.includeCarriers})...`);
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Ornis-BGS-Seeder/1.0' },
  });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to fetch Spansh dump: HTTP ${res.status}`);
  }
  return Readable.fromWeb(res.body).pipe(zlib.createGunzip());
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await initDatabase();
  await warmCaches();

  const cutoffMs = opts.days > 0 ? Date.now() - opts.days * 24 * 60 * 60 * 1000 : 0;
  const stats = { scanned: 0, systems: 0, stations: 0, marketRows: 0, errors: 0 };
  const startedAt = Date.now();

  const stream = await openInputStream(opts);

  for await (const rawObj of streamTopLevelJsonObjects(stream)) {
    stats.scanned += 1;
    try {
      const sys = JSON.parse(rawObj);
      await importSystem(sys, rawObj, opts, cutoffMs, stats);
    } catch (err) {
      stats.errors += 1;
      if (stats.errors <= 5) {
        console.error('[Seed] Entry error:', err.message);
      }
    }

    if (stats.scanned % 1000 === 0) {
      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      console.log(
        `[Seed] Scanned ${stats.scanned} | Imported ${stats.systems} systems, ${stats.stations} stations, ${stats.marketRows} market rows (${elapsedSec}s)`
      );
    }

    if (opts.limit > 0 && stats.systems >= opts.limit) {
      console.log(`[Seed] Reached --limit=${opts.limit}, stopping early.`);
      stream.destroy();
      break;
    }
  }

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
    `[Seed] Done in ${totalSec}s — ${stats.systems} populated systems, ${stats.stations} stations/carriers, ${stats.marketRows} market rows (${stats.errors} errors)`
  );
  await pool.end();
}

main().catch((err) => {
  console.error('[Seed] Fatal error:', err.message);
  process.exit(1);
});
