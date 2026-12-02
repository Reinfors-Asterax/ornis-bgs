# Ornis — Elite Dangerous BGS & Market Tracker

Real-time Elite Dangerous Background Simulation (BGS), faction influence, conflict, expansion, trade route, and Fleet Carrier tracker powered by live EDDN streams, Spansh dumps, MariaDB, Express, and React.

![Ornis Overview](./docs/preview.jpg)

## Architecture

| Component | Path | Purpose |
| --- | --- | --- |
| **Frontend** | `frontend/` | React 19 + TypeScript + Vite SPA (Explorer, Trade, Carrier Dashboard, API Docs) |
| **Backend API** | `backend/src/server.js` | Express REST API (runs locally on Node or as a Vercel serverless function via `api/index.js`) |
| **EDDN Worker** | `backend/src/eddn-worker.js` | Persistent ZeroMQ subscriber ingesting live EDDN journal & commodity streams into MariaDB |
| **Spansh Seeder** | `backend/src/seed-spansh.js` | Bulk-imports populated systems, factions, stations, and markets from Spansh dumps |
| **DB Optimizer** | `backend/src/optimize-db.js` | Prunes stale markets/carriers, compacts empty JSON, compresses tables, and reclaims `.ibd` disk space |
| **Database** | `db/schema.sql` | MariaDB 10.11+ schema (auto-initialized on startup) |

---

## Prerequisites

- **Node.js** 20+
- **MariaDB** 10.11+ (recommended) or MySQL 8+ with `innodb_file_per_table=ON`

---

## 1. Installation

Install dependencies for the root, backend, and frontend in one command:

```bash
npm run install:all
```

---

## 2. Environment Configuration

Copy the example environment file and fill in your credentials:

```bash
cp backend/.env.example backend/.env
```

### Environment Variables (`backend/.env`)

```env
# Database
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=ornis
DB_PASSWORD=your-password
DB_NAME=ornis_bgs
DB_SSL=false
# DB_POOL_LIMIT=10

# API Server
API_PORT=4000
CORS_ORIGIN=http://localhost:5173

# EDDN Stream (set to false on Vercel / API-only instances)
ENABLE_EDDN=true
EDDN_URL=tcp://eddn.edcd.io:9500
# EDDN_CONCURRENCY=6

# Retention Policies (days)
# HISTORY_RETENTION_DAYS=30
# MARKET_RETENTION_DAYS=3
# CARRIER_RETENTION_DAYS=7

# Asterlyth (optional bot/captcha verification for accounts)
ASTERLYTH_BASE_URL=https://asterlyth.asterax.xyz
ASTERLYTH_SITE_KEY=your-site-key
ASTERLYTH_API_KEY=your-secret-api-key
```

---

## 3. Database Setup & Initial Seeding

Create the database in MariaDB:

```sql
CREATE DATABASE IF NOT EXISTS ornis_bgs CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```

Tables and indexes from `db/schema.sql` are created automatically the first time the server, worker, or seeder runs.

### Seed Populated Systems from Spansh

To populate the galaxy immediately instead of waiting for EDDN traffic:

```bash
# Quick seed: systems updated in the last 2 days (default)
npm run seed:spansh

# Last 7 days, skipping commodity markets for a smaller DB
npm run seed:spansh -- --days=7 --skip-markets

# Full populated galaxy dump
npm run seed:spansh -- --days=0 --source=populated
```

Options:
- `--days=N` — Only import systems updated within the last `N` days (`0` = no cutoff)
- `--source=1day|7days|populated` — Spansh dump to download
- `--file=PATH` — Load from a local `.json` or `.json.gz` file
- `--limit=N` — Stop after `N` systems (useful for testing)
- `--skip-markets` — Skip commodity prices
- `--no-carriers` — Skip Fleet Carriers

---

## 4. Running Locally (Development)

### Frontend (Vite Dev Server)

```bash
npm --prefix frontend run dev
```

Runs at `http://localhost:5173` and proxies `/api/*` to the backend.

### Backend API

```bash
# Watch mode (auto-reload)
npm --prefix backend run dev

# Or production mode from root
npm start
```

Runs on `http://localhost:4000` (or `API_PORT`). If `ENABLE_EDDN=true`, the server also runs the EDDN listener in-process; for production, run the worker separately.

### Standalone EDDN Worker

```bash
npm run start:eddn
```

---

## 5. Deploying to Vercel (Frontend + Serverless API)

This repo includes `vercel.json` and `api/index.js`, which build the Vite frontend into `frontend/dist` and route `/api/*` to the Express app as a Vercel serverless function.

1. Import the repository in **Vercel** (keep the root directory as `.`).
2. Vercel automatically reads `vercel.json`:
   - **Build Command:** `cd frontend && npm install --include=dev && npm run build`
   - **Output Directory:** `frontend/dist`
3. Add these **Environment Variables** in Vercel Project Settings:
   - `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL`
   - `DB_POOL_LIMIT=3` (recommended for serverless)
   - `ENABLE_EDDN=false` (**required** — serverless functions cannot hold persistent ZeroMQ sockets)
   - `CORS_ORIGIN=https://your-domain.vercel.app`
   - `ASTERLYTH_BASE_URL`, `ASTERLYTH_SITE_KEY`, `ASTERLYTH_API_KEY` (if using accounts)
4. Deploy. Ensure your MariaDB server allows connections from Vercel (or enable TLS with `DB_SSL=true`).

---

## 6. Running the EDDN Worker in Production (VPS)

Because Vercel is serverless, run the EDDN worker on a small always-on VPS (1 vCPU / 512 MB RAM is enough) pointing to the same MariaDB database.

### Using PM2

```bash
npm install -g pm2
pm2 start backend/src/eddn-worker.js --name ornis-eddn
pm2 save
pm2 startup
```

### Using systemd (`/etc/systemd/system/ornis-eddn.service`)

```ini
[Unit]
Description=Ornis EDDN Ingestion Worker
After=network.target mariadb.service

[Service]
Type=simple
WorkingDirectory=/path/to/Ornis-EliteDangerousBGS
ExecStart=/usr/bin/node backend/src/eddn-worker.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now ornis-eddn
```

---

## 7. Database Maintenance & Size Optimization

The worker automatically prunes old `station_markets` (`>3d`), `faction_history` (`>30d`), and stale unclaimed Fleet Carriers (`>7d`) every 12 hours. To reclaim InnoDB `.ibd` disk space on demand or enable page compression:

```bash
# Preview reclaimable rows and current table sizes (read-only)
node backend/src/optimize-db.js --dry-run

# Prune stale data, compact empty JSON arrays, and run OPTIMIZE TABLE
node backend/src/optimize-db.js

# Same as above + enable InnoDB ROW_FORMAT=COMPRESSED on large tables (~70-80% smaller)
node backend/src/optimize-db.js --compress
```

---

## Scripts Reference

| Command | Description |
| --- | --- |
| `npm run install:all` | Install dependencies for root, backend, and frontend |
| `npm run build` | Typecheck and build the frontend (`frontend/dist`) |
| `npm start` | Start the backend API server |
| `npm run start:eddn` | Start the standalone EDDN ingestion worker |
| `npm run seed:spansh` | Seed systems/factions/markets from Spansh |
| `npm run db:optimize` | Prune stale data and optimize MariaDB tables |
