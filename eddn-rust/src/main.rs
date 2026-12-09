mod carrier_discord;
mod db;
mod eddn;
mod native_faction;
mod squadron_alerts;

use anyhow::Result;
use reqwest::Client;
use squadron_alerts::SquadronAlertService;
use std::path::Path;
use std::time::Duration;

fn load_env() {
    // Load backend/.env first (matches Node eddn-worker.js), then fallback to local .env
    for candidate in ["backend/.env", "../backend/.env", ".env"] {
        if Path::new(candidate).exists() {
            let _ = dotenvy::from_path(candidate);
            break;
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    load_env();

    let pool = db::create_pool().await?;
    let http = Client::builder()
        .timeout(Duration::from_secs(10))
        .build()?;

    db::start_history_retention_job(pool.clone());
    carrier_discord::start_carrier_arrival_watcher(pool.clone(), http.clone());

    let alerts = SquadronAlertService::new(pool.clone(), http.clone());

    tokio::select! {
        res = eddn::start_eddn_listener(pool.clone(), http, alerts) => {
            if let Err(e) = res {
                eprintln!("[EDDN] Listener exited with error: {e}");
            }
        }
        _ = shutdown_signal() => {
            println!("[EDDN] Received shutdown signal, closing pool...");
        }
    }

    pool.close().await;
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
