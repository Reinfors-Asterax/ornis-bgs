import { pool } from './db.js';

function parseArgs(argv) {
  const opts = {
    marketDays: Math.max(1, Number(process.env.MARKET_RETENTION_DAYS ?? 2) || 2),
    historyDays: Math.max(7, Number(process.env.HISTORY_RETENTION_DAYS ?? 30) || 30),
    carrierDays: Math.max(2, Number(process.env.CARRIER_RETENTION_DAYS ?? 7) || 7),
    minMarketQty: Math.max(1, Number(process.env.MIN_MARKET_QTY ?? 10) || 10),
    compress: false,
    compactTypes: false,
    dryRun: false,
  };

  for (const arg of argv) {
    if (arg.startsWith('--market-days=')) {
      opts.marketDays = Math.max(1, Number(arg.slice(14)) || opts.marketDays);
    } else if (arg.startsWith('--history-days=')) {
      opts.historyDays = Math.max(7, Number(arg.slice(15)) || opts.historyDays);
    } else if (arg.startsWith('--carrier-days=')) {
      opts.carrierDays = Math.max(2, Number(arg.slice(15)) || opts.carrierDays);
    } else if (arg === '--compress') {
      opts.compress = true;
      opts.compactTypes = true;
    } else if (arg === '--compact-types') {
      opts.compactTypes = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: npm run db:optimize -- [options]
  --market-days=N   Prune station_markets older than N days (default: 2)
  --history-days=N  Prune faction_history older than N days (default: 30)
  --carrier-days=N  Prune unclaimed Fleet Carriers older than N days (default: 7)
  --compress        Apply ROW_FORMAT=COMPRESSED (KEY_BLOCK_SIZE=8) + compact column types
  --compact-types   Convert station_markets/faction_history columns to smaller types
  --dry-run         Report reclaimable rows & current sizes without modifying data`);
      process.exit(0);
    }
  }
  return opts;
}

async function getTableSizes() {
  const [rows] = await pool.query(
    `SELECT table_name, table_rows,
            ROUND(data_length / 1024 / 1024, 2) AS data_mb,
            ROUND(index_length / 1024 / 1024, 2) AS idx_mb,
            ROUND(data_free / 1024 / 1024, 2) AS free_mb,
            ROUND((data_length + index_length) / 1024 / 1024, 2) AS total_mb,
            row_format
     FROM information_schema.tables
     WHERE table_schema = DATABASE()
     ORDER BY (data_length + index_length) DESC`
  );
  const totalMb = rows.reduce((acc, r) => acc + Number(r.total_mb ?? 0), 0);
  const freeMb = rows.reduce((acc, r) => acc + Number(r.free_mb ?? 0), 0);
  return { rows, totalMb, freeMb };
}

async function queryWithRetry(sql, params, maxRetries = 5) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await pool.query(sql, params);
    } catch (err) {
      const isDeadlock = err?.code === 'ER_LOCK_DEADLOCK' || err?.errno === 1213 || err?.errno === 1205;
      if (!isDeadlock || attempt === maxRetries) throw err;
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
    }
  }
}

async function deleteInBatches(sql, params, batchSize = 25000, maxBatches = 50000) {
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const [res] = await queryWithRetry(sql, [...params, batchSize]);
    const affected = Number(res.affectedRows ?? 0);
    total += affected;
    if (affected < batchSize) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  return total;
}

async function dropIndexIfExists(table, indexName) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
     LIMIT 1`,
    [table, indexName]
  );
  if (rows.length === 0) return false;
  await pool.query(`DROP INDEX \`${indexName}\` ON \`${table}\``);
  return true;
}

async function compactColumnTypes() {
  const [marketCols] = await pool.query(
    `SELECT COLUMN_NAME, DATA_TYPE
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'station_markets'
       AND COLUMN_NAME IN ('buy_price', 'updated_at')`
  );
  const marketMap = Object.fromEntries(marketCols.map((c) => [c.COLUMN_NAME, String(c.DATA_TYPE).toLowerCase()]));
  if (marketMap.buy_price !== 'mediumint' || marketMap.updated_at !== 'timestamp') {
    await queryWithRetry(
      `UPDATE station_markets
       SET buy_price = LEAST(buy_price, 16777215),
           sell_price = LEAST(sell_price, 16777215),
           stock = LEAST(stock, 16777215),
           demand = LEAST(demand, 16777215)
       WHERE buy_price > 16777215 OR sell_price > 16777215 OR stock > 16777215 OR demand > 16777215`,
      []
    );
    console.log('[DB Optimize] Compacting station_markets columns (MEDIUMINT UNSIGNED + TIMESTAMP)...');
    await pool.query(
      `ALTER TABLE station_markets
         MODIFY COLUMN buy_price MEDIUMINT UNSIGNED NOT NULL DEFAULT 0,
         MODIFY COLUMN sell_price MEDIUMINT UNSIGNED NOT NULL DEFAULT 0,
         MODIFY COLUMN stock MEDIUMINT UNSIGNED NOT NULL DEFAULT 0,
         MODIFY COLUMN demand MEDIUMINT UNSIGNED NOT NULL DEFAULT 0,
         MODIFY COLUMN updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP`
    );
  }

  const [histCols] = await pool.query(
    `SELECT DATA_TYPE
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'faction_history' AND COLUMN_NAME = 'recorded_at'
     LIMIT 1`
  );
  if (histCols.length > 0 && String(histCols[0].DATA_TYPE).toLowerCase() !== 'timestamp') {
    console.log('[DB Optimize] Compacting faction_history.recorded_at (TIMESTAMP)...');
    await pool.query('ALTER TABLE faction_history MODIFY COLUMN recorded_at TIMESTAMP NOT NULL');
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const before = await getTableSizes();

  console.log(
    `[DB Optimize] Before: ${before.totalMb.toFixed(2)} MB allocated (${before.freeMb.toFixed(2)} MB fragmented free)`
  );
  console.table(before.rows.slice(0, 8));

  if (opts.dryRun) {
    const [[mCnt]] = await pool.query(
      'SELECT COUNT(*) AS cnt FROM station_markets WHERE updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)',
      [opts.marketDays]
    );
    const [[lowCnt]] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM station_markets sm
       INNER JOIN stations st ON st.market_id = sm.market_id
       WHERE st.is_carrier = 0 AND sm.stock < ? AND sm.demand < ?`,
      [opts.minMarketQty, opts.minMarketQty]
    );
    const [[hCnt]] = await pool.query(
      'SELECT COUNT(*) AS cnt FROM faction_history WHERE recorded_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)',
      [opts.historyDays]
    );
    const [[cCnt]] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM stations
       WHERE is_carrier = 1
         AND updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)
         AND market_id NOT IN (SELECT market_id FROM carrier_claims)
         AND market_id NOT IN (SELECT market_id FROM carrier_promotions WHERE expires_at > UTC_TIMESTAMP())`,
      [opts.carrierDays]
    );
    const [[jCnt]] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM faction_presence
       WHERE active_states = '[]' OR pending_states = '[]' OR recovering_states = '[]'`
    );
    console.log('[DB Optimize] Dry-run summary:', {
      stale_markets_to_prune: Number(mCnt.cnt),
      low_qty_markets_to_prune: Number(lowCnt.cnt),
      stale_history_to_prune: Number(hCnt.cnt),
      stale_carriers_to_prune: Number(cCnt.cnt),
      empty_json_presence_rows: Number(jCnt.cnt),
      compress: opts.compress,
      compact_types: opts.compactTypes,
    });
    return;
  }

  const marketsPruned = await deleteInBatches(
    'DELETE FROM station_markets WHERE updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY) ORDER BY updated_at ASC LIMIT ?',
    [opts.marketDays]
  );
  console.log(`[DB Optimize] Pruned ${marketsPruned} station_markets rows (>${opts.marketDays}d)`);

  const lowMarketsPruned = await deleteInBatches(
    `DELETE FROM station_markets
     WHERE stock < ? AND demand < ?
       AND market_id NOT IN (SELECT market_id FROM stations WHERE is_carrier = 1)
     LIMIT ?`,
    [opts.minMarketQty, opts.minMarketQty]
  );
  console.log(`[DB Optimize] Pruned ${lowMarketsPruned} low-value station_markets rows (<${opts.minMarketQty}t)`);

  const historyPruned = await deleteInBatches(
    'DELETE FROM faction_history WHERE recorded_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY) ORDER BY recorded_at ASC LIMIT ?',
    [opts.historyDays]
  );
  console.log(`[DB Optimize] Pruned ${historyPruned} faction_history rows (>${opts.historyDays}d)`);

  const carriersPruned = await deleteInBatches(
    `DELETE FROM stations
     WHERE is_carrier = 1
       AND updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)
       AND market_id NOT IN (SELECT market_id FROM carrier_claims)
       AND market_id NOT IN (SELECT market_id FROM carrier_promotions WHERE expires_at > UTC_TIMESTAMP())
     ORDER BY updated_at ASC
     LIMIT ?`,
    [opts.carrierDays]
  );
  console.log(`[DB Optimize] Pruned ${carriersPruned} stale unclaimed carriers (>${opts.carrierDays}d)`);

  await queryWithRetry('DELETE FROM sessions WHERE expires_at < UTC_TIMESTAMP()', []);
  await queryWithRetry('DELETE FROM carrier_recovery_challenges WHERE expires_at < UTC_TIMESTAMP()', []);

  const compactedPresence = await deleteInBatches(
    `UPDATE faction_presence
     SET active_states = NULLIF(active_states, '[]'),
         pending_states = NULLIF(pending_states, '[]'),
         recovering_states = NULLIF(recovering_states, '[]')
     WHERE active_states = '[]' OR pending_states = '[]' OR recovering_states = '[]'
     LIMIT ?`,
    [],
    5000,
    100
  );
  console.log(`[DB Optimize] Compacted ${compactedPresence} faction_presence rows ('[]' -> NULL)`);

  for (const [tbl, idx] of [
    ['systems', 'idx_systems_allegiance_updated'],
    ['conflicts', 'idx_conflicts_updated'],
  ]) {
    if (await dropIndexIfExists(tbl, idx)) {
      console.log(`[DB Optimize] Dropped redundant index ${tbl}.${idx}`);
    }
  }

  if (opts.compactTypes) {
    await compactColumnTypes();
  }

  if (opts.compress) {
    for (const tbl of ['station_markets', 'faction_presence', 'faction_history', 'systems', 'factions', 'stations']) {
      console.log(`[DB Optimize] Compressing ${tbl} (ROW_FORMAT=COMPRESSED KEY_BLOCK_SIZE=8)...`);
      await pool.query(`ALTER TABLE ${tbl} ROW_FORMAT=COMPRESSED KEY_BLOCK_SIZE=8`);
    }
  }

  const tablesToOptimize = [
    'station_markets',
    'faction_presence',
    'faction_history',
    'systems',
    'factions',
    'stations',
    'conflicts',
  ];
  for (const tbl of tablesToOptimize) {
    console.log(`[DB Optimize] Running OPTIMIZE TABLE ${tbl}...`);
    await pool.query(`OPTIMIZE TABLE ${tbl}`);
  }

  const after = await getTableSizes();
  const savedMb = before.totalMb - after.totalMb;
  console.log(
    `[DB Optimize] After: ${after.totalMb.toFixed(2)} MB allocated (${after.freeMb.toFixed(2)} MB free) — saved ${savedMb.toFixed(2)} MB`
  );
  console.table(after.rows.slice(0, 8));
}

main()
  .catch((err) => {
    console.error('[DB Optimize] Failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
