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

export const pool = mysql.createPool({
  host: process.env.DB_HOST ?? '127.0.0.1',
  port: Number(process.env.DB_PORT ?? 3306),
  user: process.env.DB_USER ?? 'root',
  password: process.env.DB_PASSWORD ?? '',
  database: process.env.DB_NAME ?? 'ornis_bgs',
  ssl: useSsl ? { rejectUnauthorized: true } : undefined,
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL_LIMIT ?? (isServerless ? 3 : 10)),
  queueLimit: 0,
  connectTimeout: 10000,
  idleTimeout: 30000,
  enableKeepAlive: true,
  keepAliveInitialDelay: 30000,
  supportBigNumbers: true,
  bigNumberStrings: true,
  timezone: 'Z',
});

export async function initDatabase() {
  const schemaPath = path.resolve(__dirname, '../../db/schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  const statements = sql
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  for (const stmt of statements) {
    await pool.query(stmt);
  }

  // Safe additive column & index checks for existing databases
  await pool.query(
    'ALTER TABLE factions ADD COLUMN IF NOT EXISTS is_player_faction TINYINT(1) DEFAULT NULL'
  );
  await pool.query(
    'ALTER TABLE factions ADD COLUMN IF NOT EXISTS home_system_address BIGINT UNSIGNED DEFAULT NULL'
  );
  await pool.query(
    'ALTER TABLE factions ADD COLUMN IF NOT EXISTS system_count INT UNSIGNED NOT NULL DEFAULT 0'
  );
  await pool.query('CREATE INDEX IF NOT EXISTS idx_factions_sys_count ON factions (system_count)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_systems_coords ON systems (x, y, z)');
  await pool.query(
    'CREATE INDEX IF NOT EXISTS idx_systems_allegiance_updated ON systems (allegiance, updated_at)'
  );
  await pool.query(
    'CREATE INDEX IF NOT EXISTS idx_presence_state_sys ON faction_presence (state, system_address)'
  );
  await pool.query('CREATE INDEX IF NOT EXISTS idx_conflicts_updated ON conflicts (updated_at)');
  await pool.query(
    'CREATE INDEX IF NOT EXISTS idx_conflicts_type_updated ON conflicts (war_type, updated_at)'
  );
  await pool.query('CREATE INDEX IF NOT EXISTS idx_conflicts_f1 ON conflicts (faction1_id)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_conflicts_f2 ON conflicts (faction2_id)');
  await pool.query(
    'ALTER TABLE stations ADD COLUMN IF NOT EXISTS is_carrier TINYINT(1) NOT NULL DEFAULT 0'
  );
  await pool.query(
    'CREATE INDEX IF NOT EXISTS idx_stations_carrier ON stations (is_carrier, system_address)'
  );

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
  const marketDays = Math.max(1, Number(process.env.MARKET_RETENTION_DAYS ?? 3) || 3);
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

  void prune();
  const timer = setInterval(() => void prune(), 12 * 60 * 60 * 1000);
  timer.unref();
  return timer;
}
