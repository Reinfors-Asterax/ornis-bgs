import { initDatabase, pool, startHistoryRetentionJob } from './db.js';
import { startCarrierArrivalWatcher } from './carrier-discord.js';
import { startEddnListener } from './eddn.js';

async function main() {
  await initDatabase();
  startHistoryRetentionJob();
  startCarrierArrivalWatcher();
  await startEddnListener();
}

async function shutdown(signal) {
  console.log(`[EDDN] Received ${signal}, shutting down...`);
  await pool.end().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((err) => {
  console.error('[EDDN] Worker failed:', err.message);
  process.exit(1);
});
