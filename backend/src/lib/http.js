import { pool } from '../db.js';

const listCache = new Map();

export function getCached(key) {
  const hit = listCache.get(key);
  if (hit && Date.now() < hit.expiresAt) return hit.data;
  return null;
}

export function setCached(key, data, ttlMs = 15000) {
  if (listCache.size > 200) listCache.clear();
  listCache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

export function setPublicCache(res, maxAge = 10, sMaxAge = 15) {
  res.setHeader(
    'Cache-Control',
    `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=30`
  );
}

export function escapeLike(str) {
  return str.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function parsePagination(query, defaultLimit = 25, maxLimit = 100) {
  const limit = Math.min(Math.max(Number(query.limit ?? defaultLimit) || defaultLimit, 1), maxLimit);
  const offset = Math.max(Number(query.offset ?? 0) || 0, 0);
  return { limit, offset };
}

export function computeLastDeltas(historyRows, keyField) {
  const byKey = new Map();
  for (const h of historyRows) {
    const k = String(h[keyField]);
    const list = byKey.get(k);
    const val = Number(h.influence);
    if (list) list.push(val);
    else byKey.set(k, [val]);
  }
  const deltas = new Map();
  for (const [k, vals] of byKey) {
    if (vals.length >= 2) {
      const latest = vals[vals.length - 1];
      const prev = vals[vals.length - 2];
      deltas.set(k, Number((latest - prev).toFixed(6)));
    }
  }
  return deltas;
}

export function parseJsonArray(val) {
  if (Array.isArray(val)) return val.filter((v) => typeof v === 'string');
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

export async function resolveOriginSystem(near) {
  const [exact] = await pool.query(
    'SELECT system_address, name, x, y, z FROM systems WHERE name = ? LIMIT 1',
    [near]
  );
  if (exact.length > 0) return exact[0];
  const [prefix] = await pool.query(
    'SELECT system_address, name, x, y, z FROM systems WHERE name LIKE ? ORDER BY population DESC LIMIT 1',
    [`${escapeLike(near)}%`]
  );
  return prefix[0] ?? null;
}

export function padFilterSql(minPad) {
  const p = String(minPad || '').toUpperCase();
  if (p === 'L') return "st.max_pad_size = 'L'";
  if (p === 'M') return "st.max_pad_size IN ('M', 'L')";
  return null;
}

export const ALLOWED_DOCKING_ACCESS = new Set([
  'all',
  'squadronfriends',
  'squadron',
  'friends',
  'none',
]);

export const ALLOWED_CARRIER_SERVICES = new Set([
  'refuel',
  'repair',
  'rearm',
  'shipyard',
  'outfitting',
  'universal_cartographics',
  'vista_genomics',
  'pioneer_supplies',
  'redemption',
  'bartender',
  'black_market',
]);
