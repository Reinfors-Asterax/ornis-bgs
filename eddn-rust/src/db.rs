use anyhow::Result;
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlSslMode};
use sqlx::{Executor, MySqlPool};
use std::env;
use std::time::Duration;

pub async fn create_pool() -> Result<MySqlPool> {
    let host = env::var("DB_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let port: u16 = env::var("DB_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3306);
    let user = env::var("DB_USER").unwrap_or_else(|_| "root".to_string());
    let password = env::var("DB_PASSWORD").unwrap_or_default();
    let database = env::var("DB_NAME").unwrap_or_else(|_| "ornis_bgs".to_string());
    let use_ssl = env::var("DB_SSL").map(|v| v == "true").unwrap_or(false);
    let pool_limit: u32 = env::var("DB_POOL_LIMIT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(10);

    let ssl_mode = if use_ssl {
        MySqlSslMode::Required
    } else {
        MySqlSslMode::Disabled
    };

    let opts = MySqlConnectOptions::new()
        .host(&host)
        .port(port)
        .username(&user)
        .password(&password)
        .database(&database)
        .ssl_mode(ssl_mode);

    let pool = MySqlPoolOptions::new()
        .max_connections(pool_limit)
        .acquire_timeout(Duration::from_secs(10))
        .idle_timeout(Duration::from_secs(30))
        .after_connect(|conn, _meta| {
            Box::pin(async move {
                conn.execute("SET time_zone = '+00:00'").await?;
                Ok(())
            })
        })
        .connect_with(opts)
        .await?;

    // Verify connectivity
    sqlx::query("SELECT 1").execute(&pool).await?;
    println!("[DB] Connected to {host}:{port}/{database} (pool={pool_limit})");
    Ok(pool)
}

pub fn start_history_retention_job(pool: MySqlPool) {
    let days: u32 = env::var("HISTORY_RETENTION_DAYS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(30)
        .max(7);
    let market_days: u32 = env::var("MARKET_RETENTION_DAYS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(2)
        .max(1);
    let carrier_days: u32 = env::var("CARRIER_RETENTION_DAYS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(7)
        .max(2);

    let prune_pool = pool.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(12 * 60 * 60));
        loop {
            interval.tick().await;
            run_prune(&prune_pool, days, market_days, carrier_days).await;
        }
    });

    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(7 * 24 * 60 * 60));
        // Skip immediate tick on startup
        interval.tick().await;
        loop {
            interval.tick().await;
            run_optimize_tables(&pool).await;
        }
    });
}

async fn run_prune(pool: &MySqlPool, days: u32, market_days: u32, carrier_days: u32) {
    let batch_size: u64 = 2000;
    let max_batches = 150;
    let mut total_pruned: u64 = 0;
    let mut markets_pruned: u64 = 0;
    let mut carriers_pruned: u64 = 0;

    for _ in 0..max_batches {
        match sqlx::query(
            "DELETE FROM faction_history WHERE recorded_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY) ORDER BY recorded_at ASC LIMIT ?",
        )
        .bind(days)
        .bind(batch_size)
        .execute(pool)
        .await
        {
            Ok(res) => {
                let n = res.rows_affected();
                total_pruned += n;
                if n < batch_size {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(e) => {
                eprintln!("[DB] Retention error (faction_history): {e}");
                break;
            }
        }
    }

    for _ in 0..max_batches {
        match sqlx::query(
            "DELETE FROM station_markets WHERE updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY) ORDER BY updated_at ASC LIMIT ?",
        )
        .bind(market_days)
        .bind(batch_size)
        .execute(pool)
        .await
        {
            Ok(res) => {
                let n = res.rows_affected();
                markets_pruned += n;
                if n < batch_size {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(e) => {
                eprintln!("[DB] Retention error (station_markets): {e}");
                break;
            }
        }
    }

    for _ in 0..20 {
        match sqlx::query(
            "DELETE FROM stations
             WHERE is_carrier = 1
               AND updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)
               AND market_id NOT IN (SELECT market_id FROM carrier_claims)
               AND market_id NOT IN (SELECT market_id FROM carrier_promotions WHERE expires_at > UTC_TIMESTAMP())
             LIMIT ?",
        )
        .bind(carrier_days)
        .bind(batch_size)
        .execute(pool)
        .await
        {
            Ok(res) => {
                let n = res.rows_affected();
                carriers_pruned += n;
                if n < batch_size {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(e) => {
                eprintln!("[DB] Retention error (stations): {e}");
                break;
            }
        }
    }

    let _ = sqlx::query("DELETE FROM sessions WHERE expires_at < UTC_TIMESTAMP()")
        .execute(pool)
        .await;
    let _ = sqlx::query(
        "DELETE FROM carrier_recovery_challenges WHERE expires_at < UTC_TIMESTAMP()",
    )
    .execute(pool)
    .await;

    if total_pruned > 0 {
        println!("[DB] Pruned {total_pruned} faction_history rows older than {days}d");
    }
    if markets_pruned > 0 {
        println!("[DB] Pruned {markets_pruned} station_markets rows older than {market_days}d");
    }
    if carriers_pruned > 0 {
        println!("[DB] Pruned {carriers_pruned} stale unclaimed carriers older than {carrier_days}d");
    }
}

async fn run_optimize_tables(pool: &MySqlPool) {
    let tables = [
        "station_markets",
        "faction_presence",
        "faction_history",
        "systems",
        "factions",
        "stations",
        "conflicts",
    ];
    for tbl in tables {
        let sql = format!("OPTIMIZE TABLE {tbl}");
        if let Err(e) = sqlx::query(&sql).execute(pool).await {
            eprintln!("[DB] Weekly OPTIMIZE TABLE {tbl} error: {e}");
        }
    }
    println!("[DB] Weekly OPTIMIZE TABLE complete");
}
