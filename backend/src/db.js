import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config();

const useSsl = process.env.DB_SSL === 'true';
const isServerless = process.env.VERCEL === '1';
const dbName = process.env.DB_NAME ?? 'ornis_bgs';

const baseConnectionConfig = {
  host: process.env.DB_HOST ?? '127.0.0.1',
  port: Number(process.env.DB_PORT ?? 3306),
  user: process.env.DB_USER ?? 'root',
  password: process.env.DB_PASSWORD ?? '',
  ssl: useSsl ? { rejectUnauthorized: true } : undefined,
  connectTimeout: 10000,
  timezone: 'Z',
};

export const pool = mysql.createPool({
  ...baseConnectionConfig,
  database: dbName,
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL_LIMIT ?? (isServerless ? 3 : 10)),
  queueLimit: 0,
  idleTimeout: 30000,
  enableKeepAlive: true,
  keepAliveInitialDelay: 30000,
  supportBigNumbers: true,
  bigNumberStrings: true,
});

pool.on('connection', (conn) => {
  conn.query("SET time_zone = '+00:00'");
});

function parseSchemaStatements(sql) {
  const withoutLineComments = sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  return withoutLineComments
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

async function ensureDatabaseExists() {
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    if (err?.code !== 'ER_BAD_DB_ERROR' && err?.errno !== 1049) {
      throw err;
    }
    const safeDbName = dbName.replace(/`/g, '``');
    const conn = await mysql.createConnection(baseConnectionConfig);
    try {
      await conn.query(
        `CREATE DATABASE IF NOT EXISTS \`${safeDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
      );
      console.log(`[DB] Created database \`${dbName}\``);
    } finally {
      await conn.end().catch(() => {});
    }
  }
}

async function ensureColumn(table, column, definition) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
     LIMIT 1`,
    [table, column]
  );
  if (rows.length > 0) return;
  try {
    await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
  } catch (err) {
    if (err?.code !== 'ER_DUP_FIELDNAME' && err?.errno !== 1060) throw err;
  }
}

async function ensureIndex(table, indexName, columnsSql) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
     LIMIT 1`,
    [table, indexName]
  );
  if (rows.length > 0) return;
  try {
    await pool.query(`CREATE INDEX \`${indexName}\` ON \`${table}\` (${columnsSql})`);
  } catch (err) {
    if (err?.code !== 'ER_DUP_KEYNAME' && err?.errno !== 1061) throw err;
  }
}

let initPromise = null;

export function ensureDatabaseInitialized() {
  if (!initPromise) {
    initPromise = initDatabase().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

async function isSchemaUpToDate() {
  try {
    // Single-query metadata-cache probe on 1 connection (avoids information_schema scans & extra handshakes)
    await pool.query(
      `SELECT 1 FROM
         (SELECT system_count FROM factions LIMIT 0) _f,
         (SELECT is_carrier FROM stations LIMIT 0) _s,
         (SELECT power, power_state FROM systems LIMIT 0) _sys,
         (SELECT discord_webhook_url, discord_notify_jumps, discord_alerts, carrier_image_url FROM carrier_settings LIMIT 0) _cs,
         (SELECT fuel_level FROM carrier_eddn_meta LIMIT 0) _cem,
         (SELECT verified_via FROM carrier_claims LIMIT 0) _cc,
         (SELECT user_id FROM user_edmc_tokens LIMIT 0) _et,
         (SELECT id FROM carrier_recovery_challenges LIMIT 0) _rc,
         (SELECT id, discord_tick_digest FROM squadrons LIMIT 0) _sq,
         (SELECT id FROM squadron_bgs_ops LIMIT 0) _sqo,
         (SELECT id FROM squadron_pinned_systems LIMIT 0) _sqp,
         (SELECT id FROM squadron_pinned_factions LIMIT 0) _sqpf,
         (SELECT id FROM carrier_jump_history LIMIT 0) _cjh,
         (SELECT body_id FROM bodies LIMIT 0) _b
       LIMIT 0`
    );
    return true;
  } catch (err) {
    if (
      err?.code === 'ER_BAD_DB_ERROR' ||
      err?.errno === 1049 ||
      err?.code === 'ER_NO_SUCH_TABLE' ||
      err?.errno === 1146 ||
      err?.code === 'ER_BAD_FIELD_ERROR' ||
      err?.errno === 1054
    ) {
      return false;
    }
    throw err;
  }
}

export async function initDatabase() {
  // Fast path: 1 query on 1 connection when DB, tables & latest columns already exist
  if (await isSchemaUpToDate()) {
    return;
  }

  await ensureDatabaseExists();

  const schemaPath = path.resolve(__dirname, '../../db/schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  const statements = parseSchemaStatements(sql);

  for (const stmt of statements) {
    await pool.query(stmt);
  }

  // Safe additive column & index checks for existing databases (MySQL & MariaDB compatible)
  await Promise.all([
    ensureColumn('factions', 'is_player_faction', 'TINYINT(1) DEFAULT NULL'),
    ensureColumn('factions', 'home_system_address', 'BIGINT UNSIGNED DEFAULT NULL'),
    ensureColumn('factions', 'system_count', 'INT UNSIGNED NOT NULL DEFAULT 0'),
    ensureColumn('stations', 'is_carrier', 'TINYINT(1) NOT NULL DEFAULT 0'),
    ensureColumn('carrier_settings', 'discord_webhook_url', "VARCHAR(255) DEFAULT ''"),
    ensureColumn('carrier_settings', 'discord_notify_jumps', 'TINYINT(1) NOT NULL DEFAULT 1'),
    ensureColumn('carrier_settings', 'discord_alerts', 'JSON DEFAULT NULL'),
    ensureColumn('carrier_settings', 'carrier_image_url', "VARCHAR(500) DEFAULT ''"),
    ensureColumn('carrier_eddn_meta', 'fuel_level', 'SMALLINT UNSIGNED DEFAULT NULL'),
    ensureColumn('carrier_eddn_meta', 'jump_range_curr', 'DOUBLE DEFAULT NULL'),
    ensureColumn('carrier_eddn_meta', 'cargo_used', 'INT UNSIGNED DEFAULT NULL'),
    ensureColumn('carrier_eddn_meta', 'cargo_capacity', 'INT UNSIGNED DEFAULT NULL'),
    ensureColumn('carrier_claims', 'verified_via', "VARCHAR(16) NOT NULL DEFAULT 'legacy'"),
    ensureColumn('squadrons', 'discord_tick_digest', 'TINYINT(1) NOT NULL DEFAULT 1'),
    ensureColumn('systems', 'power', 'VARCHAR(40) DEFAULT NULL'),
    ensureColumn('systems', 'power_state', 'VARCHAR(32) DEFAULT NULL'),
  ]);
  await Promise.all([
    ensureIndex('factions', 'idx_factions_sys_count', 'system_count'),
    ensureIndex('systems', 'idx_systems_coords', 'x, y, z'),
    ensureIndex('faction_presence', 'idx_presence_state_sys', 'state, system_address'),
    ensureIndex('conflicts', 'idx_conflicts_type_updated', 'war_type, updated_at'),
    ensureIndex('conflicts', 'idx_conflicts_f1', 'faction1_id'),
    ensureIndex('conflicts', 'idx_conflicts_f2', 'faction2_id'),
    ensureIndex('stations', 'idx_stations_carrier', 'is_carrier, system_address'),
  ]);

  const [countCheck] = await pool.query(
    'SELECT COUNT(*) AS nz FROM factions WHERE system_count > 0 LIMIT 1'
  );
  if (Number(countCheck[0]?.nz ?? 0) === 0) {
    await pool.query(
      `UPDATE factions f
       LEFT JOIN (
         SELECT faction_id, COUNT(*) AS cnt FROM faction_presence GROUP BY faction_id
       ) p ON p.faction_id = f.id
       SET f.system_count = COALESCE(p.cnt, 0)`
    );
  }

  console.log('[DB] Schema & indexes verified');
}

export function startHistoryRetentionJob() {
  const days = Math.max(7, Number(process.env.HISTORY_RETENTION_DAYS ?? 30) || 30);
  const marketDays = Math.max(1, Number(process.env.MARKET_RETENTION_DAYS ?? 2) || 2);
  const carrierDays = Math.max(2, Number(process.env.CARRIER_RETENTION_DAYS ?? 7) || 7);
  const batchSize = 2000;
  const maxBatches = 150;

  async function prune() {
    let totalPruned = 0;
    let marketsPruned = 0;
    let carriersPruned = 0;
    try {
      for (let i = 0; i < maxBatches; i++) {
        const [result] = await pool.query(
          'DELETE FROM faction_history WHERE recorded_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY) ORDER BY recorded_at ASC LIMIT ?',
          [days, batchSize]
        );
        const affected = Number(result.affectedRows ?? 0);
        totalPruned += affected;
        if (affected < batchSize) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      for (let i = 0; i < maxBatches; i++) {
        const [result] = await pool.query(
          'DELETE FROM station_markets WHERE updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY) ORDER BY updated_at ASC LIMIT ?',
          [marketDays, batchSize]
        );
        const affected = Number(result.affectedRows ?? 0);
        marketsPruned += affected;
        if (affected < batchSize) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      for (let i = 0; i < 20; i++) {
        const [result] = await pool.query(
          `DELETE FROM stations
           WHERE is_carrier = 1
             AND updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)
             AND market_id NOT IN (SELECT market_id FROM carrier_claims)
             AND market_id NOT IN (SELECT market_id FROM carrier_promotions WHERE expires_at > UTC_TIMESTAMP())
           LIMIT ?`,
          [carrierDays, batchSize]
        );
        const affected = Number(result.affectedRows ?? 0);
        carriersPruned += affected;
        if (affected < batchSize) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await pool.query('DELETE FROM sessions WHERE expires_at < UTC_TIMESTAMP()');
      await pool.query(
        'DELETE FROM carrier_recovery_challenges WHERE expires_at < UTC_TIMESTAMP()'
      );
      if (totalPruned > 0) {
        console.log(`[DB] Pruned ${totalPruned} faction_history rows older than ${days}d`);
      }
      if (marketsPruned > 0) {
        console.log(`[DB] Pruned ${marketsPruned} station_markets rows older than ${marketDays}d`);
      }
      if (carriersPruned > 0) {
        console.log(`[DB] Pruned ${carriersPruned} stale unclaimed carriers older than ${carrierDays}d`);
      }
    } catch (err) {
      console.error('[DB] Retention error:', err.message);
    }
  }

  async function optimizeTables() {
    const tables = [
      'station_markets',
      'faction_presence',
      'faction_history',
      'systems',
      'factions',
      'stations',
      'conflicts',
    ];
    for (const tbl of tables) {
      try {
        await pool.query(`OPTIMIZE TABLE ${tbl}`);
      } catch (err) {
        console.error(`[DB] Weekly OPTIMIZE TABLE ${tbl} error:`, err.message);
      }
    }
    console.log('[DB] Weekly OPTIMIZE TABLE complete');
  }

  void prune();
  const timer = setInterval(() => void prune(), 12 * 60 * 60 * 1000);
  timer.unref();
  const weeklyTimer = setInterval(() => void optimizeTables(), 7 * 24 * 60 * 60 * 1000);
  weeklyTimer.unref();
  return timer;
}
