import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config();

const useSsl = process.env.DB_SSL === 'true';

export const pool = mysql.createPool({
  host: process.env.DB_HOST ?? '127.0.0.1',
  port: Number(process.env.DB_PORT ?? 3306),
  user: process.env.DB_USER ?? 'root',
  password: process.env.DB_PASSWORD ?? '',
  database: process.env.DB_NAME ?? 'ornis_bgs',
  ssl: useSsl ? { rejectUnauthorized: true } : undefined,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  connectTimeout: 10000,
  enableKeepAlive: true,
  keepAliveInitialDelay: 30000,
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
  await pool.query('CREATE INDEX IF NOT EXISTS idx_systems_coords ON systems (x, y, z)');
  await pool.query(
    'CREATE INDEX IF NOT EXISTS idx_systems_allegiance_updated ON systems (allegiance, updated_at)'
  );
  await pool.query('CREATE INDEX IF NOT EXISTS idx_conflicts_f1 ON conflicts (faction1_id)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_conflicts_f2 ON conflicts (faction2_id)');
  console.log('[DB] Schema & indexes verified');
}

export function startHistoryRetentionJob() {
  const days = Math.max(7, Number(process.env.HISTORY_RETENTION_DAYS ?? 90) || 90);

  async function prune() {
    try {
      const [result] = await pool.query(
        'DELETE FROM faction_history WHERE recorded_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY) LIMIT 50000',
        [days]
      );
      if (result.affectedRows > 0) {
        console.log(`[DB] Pruned ${result.affectedRows} faction_history rows older than ${days}d`);
      }
    } catch (err) {
      console.error('[DB] History retention error:', err.message);
    }
  }

  void prune();
  const timer = setInterval(() => void prune(), 24 * 60 * 60 * 1000);
  timer.unref();
  return timer;
}
