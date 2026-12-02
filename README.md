# Ornis

Ornis tracks Elite Dangerous BGS states, faction influence, conflicts, expansion targets, trade routes, and Fleet Carriers. It ingests live EDDN streams and Spansh dumps into MariaDB, served through an Express API and a React frontend.

![Ornis Overview](./docs/preview.jpg)

## Architecture

| Component | Path | Purpose |
| --- | --- | --- |
| Frontend | `frontend/` | React 19, TypeScript, and Vite SPA (Explorer, Trade, Carrier Dashboard, API Docs) |
| Backend API | `backend/src/server.js` | Express REST API (runs locally on Node or as a Vercel serverless function via `api/index.js`) |
| EDDN worker | `backend/src/eddn-worker.js` | Persistent ZeroMQ subscriber ingesting live EDDN journal and commodity streams into MariaDB |
| Spansh seeder | `backend/src/seed-spansh.js` | Bulk-imports populated systems, factions, stations, and markets from Spansh dumps |
| DB optimizer | `backend/src/optimize-db.js` | Prunes stale markets and carriers, compacts empty JSON, compresses tables, and reclaims `.ibd` disk space |
| Database | `db/schema.sql` | MariaDB 10.11+ schema (auto-initialized on startup) |

## Prerequisites

- Node.js 20+
- MariaDB 10.11+ (recommended) or MySQL 8+ with `innodb_file_per_table=ON`

## 1. Installation

Install dependencies for the root, backend, and frontend in one command:

```bash
npm run install:all
```

## 2. Environment configuration

Copy the example environment file and fill in your credentials:

```bash
cp backend/.env.example backend/.env
```

### Environment variables (`backend/.env`)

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

## 3. Database setup and initial seeding

Create the database in MariaDB:

```sql
CREATE DATABASE IF NOT EXISTS ornis_bgs CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```

The server, worker, or seeder creates the tables and indexes from `db/schema.sql` automatically on first run.

### Seed populated systems from Spansh

If you want galaxy data right away instead of waiting for EDDN traffic to trickle in, run the Spansh seeder:

```bash
# Quick seed: systems updated in the last 2 days (default)
npm run seed:spansh

# Last 7 days, skipping commodity markets for a smaller DB
npm run seed:spansh -- --days=7 --skip-markets

# Full populated galaxy dump
npm run seed:spansh -- --days=0 --source=populated
```

Options:
- `--days=N`: only import systems updated within the last `N` days (`0` means no cutoff)
- `--source=1day|7days|populated`: Spansh dump to download
- `--file=PATH`: load from a local `.json` or `.json.gz` file
- `--limit=N`: stop after `N` systems (useful for testing)
- `--skip-markets`: skip commodity prices
- `--no-carriers`: skip Fleet Carriers

## 4. Running locally

### Frontend (Vite dev server)

```bash
npm --prefix frontend run dev
```

Starts on `http://localhost:5173` and proxies `/api/*` requests to the backend.

### Backend API

```bash
# Watch mode (auto-reload)
npm --prefix backend run dev

# Or production mode from root
npm start
```

Starts on `http://localhost:4000` (or `API_PORT`). When `ENABLE_EDDN=true`, the server also runs the EDDN listener in-process. In production, run the worker as a separate process.

### Standalone EDDN worker

```bash
npm run start:eddn
```

## 5. Deploying to Vercel (frontend and serverless API)

`vercel.json` and `api/index.js` build the Vite frontend into `frontend/dist` and route `/api/*` to the Express app as a Vercel serverless function.

1. Import the repository in Vercel and keep the root directory as `.`.
2. Vercel reads `vercel.json` automatically:
   - Build command: `cd frontend && npm install --include=dev && npm run build`
   - Output directory: `frontend/dist`
3. Add these environment variables in Vercel Project Settings:
   - `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL`
   - `DB_POOL_LIMIT=3` (recommended for serverless)
   - `ENABLE_EDDN=false` (required, since serverless functions cannot hold persistent ZeroMQ sockets)
   - `CORS_ORIGIN=https://your-domain.vercel.app`
   - `ASTERLYTH_BASE_URL`, `ASTERLYTH_SITE_KEY`, `ASTERLYTH_API_KEY` (if using accounts)
4. Deploy, and make sure your MariaDB server accepts connections from Vercel (or enable TLS with `DB_SSL=true`).

## 6. Running the EDDN worker in production (VPS)

Because Vercel is serverless, run the EDDN worker on a small always-on VPS (1 vCPU and 512 MB RAM is enough) pointed at the same MariaDB database.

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

## 7. Database maintenance and size optimization

The worker prunes old `station_markets` (`>3d`), `faction_history` (`>30d`), and stale unclaimed Fleet Carriers (`>7d`) every 12 hours. To reclaim InnoDB `.ibd` disk space on demand or turn on page compression:

```bash
# Preview reclaimable rows and current table sizes (read-only)
node backend/src/optimize-db.js --dry-run

# Prune stale data, compact empty JSON arrays, and run OPTIMIZE TABLE
node backend/src/optimize-db.js

# Same as above + enable InnoDB ROW_FORMAT=COMPRESSED on large tables (~70-80% smaller)
node backend/src/optimize-db.js --compress
```

## Scripts reference

| Command | Description |
| --- | --- |
| `npm run install:all` | Install dependencies for root, backend, and frontend |
| `npm run build` | Typecheck and build the frontend (`frontend/dist`) |
| `npm start` | Start the backend API server |
| `npm run start:eddn` | Start the standalone EDDN ingestion worker |
| `npm run seed:spansh` | Seed systems, factions, and markets from Spansh |
| `npm run db:optimize` | Prune stale data and optimize MariaDB tables |

## License

Copyright (C) 2026 Reinfors-Asterax (Asterax.xyz).

Licensed under the GNU Affero General Public License v3.0.
See [LICENSE](./LICENSE) for the full license text.

## Contact

- Website: https://asterax.xyz
- GitHub: https://github.com/Reinfors-Asterax
- Email: support@asterax.xyz
