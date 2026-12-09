# Ornis EDDN Worker (Rust)

Drop-in Rust replacement for `backend/src/eddn-worker.js`, built with pure-Rust dependencies (`zeromq`, `sqlx`, `reqwest` + `rustls`, `flate2`) so no `libzmq3-dev` or `libssl-dev` system packages are required.

## Build on VPS (Linux)

```bash
# 1. Install Rust if not already installed
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"

# 2. Build release binary
cd /root/ornis-bgs/eddn-rust
cargo build --release
```

Binary output: `/root/ornis-bgs/eddn-rust/target/release/ornis-eddn`

## Run with PM2

```bash
# Stop the old Node worker
pm2 delete eddn-worker

# Start the Rust binary (reads /root/ornis-bgs/backend/.env automatically)
cd /root/ornis-bgs
pm2 start /root/ornis-bgs/eddn-rust/target/release/ornis-eddn --name eddn-worker
pm2 save
```

## Environment Variables

Reads `backend/.env` (or `.env` in cwd) using the exact same variables as the Node worker:
- `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL`, `DB_POOL_LIMIT`
- `EDDN_URL`, `EDDN_CONCURRENCY`, `MIN_MARKET_QTY`
- `HISTORY_RETENTION_DAYS`, `MARKET_RETENTION_DAYS`, `CARRIER_RETENTION_DAYS`
- `PUBLIC_URL` / `APP_URL`
