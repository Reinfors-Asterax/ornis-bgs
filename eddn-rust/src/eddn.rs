use crate::carrier_discord::confirm_carrier_arrival_from_eddn;
use crate::native_faction::{has_retreat_state, matches_system_name};
use crate::squadron_alerts::SquadronAlertService;
use anyhow::Result;
use chrono::{DateTime, NaiveDateTime, Utc};
use flate2::read::ZlibDecoder;
use lru::LruCache;
use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use sqlx::{MySql, MySqlConnection, MySqlPool, Row, Transaction};
use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::io::Read;
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use zeromq::{Socket, SocketRecv, SubSocket};

const JOURNAL_SCHEMA: &str = "https://eddn.edcd.io/schemas/journal/1";
const COMMODITY_SCHEMA: &str = "https://eddn.edcd.io/schemas/commodity/3";
const MIN_TICK_INTERVAL_MS: i64 = 20 * 60 * 60 * 1000;
const TICK_QUORUM_COUNT: usize = 5;
const TICK_QUORUM_WINDOW_MS: i64 = 15 * 60 * 1000;
const UNCHANGED_THROTTLE_MS: i64 = 15 * 60 * 1000;
const MARKET_THROTTLE_MS: i64 = 10 * 60 * 1000;

const MAX_SYSTEM_CACHE: usize = 50_000;
const MAX_FACTION_CACHE: usize = 100_000;
const MAX_MARKET_CACHE: usize = 40_000;
const MAX_PENDING_QUEUE: usize = 2000;

#[derive(Clone)]
struct SystemCacheEntry {
    updated_ms: i64,
    hash: Option<String>,
}

#[derive(Clone)]
struct MarketCacheEntry {
    updated_ms: i64,
    hash: String,
}

struct TickState {
    last_recorded_ms: i64,
    recent_shifts: HashMap<u64, i64>,
}

struct EddnCaches {
    systems: LruCache<u64, SystemCacheEntry>,
    sys_name_to_addr: LruCache<String, u64>,
    factions: LruCache<String, u32>,
    commodities: HashMap<String, u32>,
    markets: LruCache<u64, MarketCacheEntry>,
}

impl EddnCaches {
    fn new() -> Self {
        Self {
            systems: LruCache::new(NonZeroUsize::new(MAX_SYSTEM_CACHE).unwrap()),
            sys_name_to_addr: LruCache::new(NonZeroUsize::new(MAX_SYSTEM_CACHE).unwrap()),
            factions: LruCache::new(NonZeroUsize::new(MAX_FACTION_CACHE).unwrap()),
            commodities: HashMap::new(),
            markets: LruCache::new(NonZeroUsize::new(MAX_MARKET_CACHE).unwrap()),
        }
    }
}

enum JobKind {
    Journal,
    Commodity,
}

struct Job {
    kind: JobKind,
    payload: Value,
    sys_key: Option<String>,
}

struct QueueState {
    bgs: VecDeque<Job>,
    market: VecDeque<Job>,
    in_flight: HashSet<String>,
    dropped_bgs: u64,
    dropped_markets: u64,
    last_overload_warn: Option<Instant>,
}

#[derive(Clone)]
struct EddnState {
    pool: MySqlPool,
    http: Client,
    alerts: SquadronAlertService,
    caches: Arc<Mutex<EddnCaches>>,
    tick: Arc<Mutex<TickState>>,
    meta_table_ready: Arc<AtomicBool>,
    processed: Arc<AtomicU64>,
    avg_latency_ms: Arc<AtomicU64>,
    active_workers: Arc<AtomicUsize>,
    min_market_qty: i64,
}

fn carrier_callsign_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Z0-9]{3}-[A-Z0-9]{3}$").unwrap())
}

fn is_live_game_version(gameversion: Option<&str>) -> bool {
    match gameversion {
        None | Some("") => true,
        Some(v) => !v.starts_with("3."),
    }
}

fn clean_ed_token(value: Option<&str>) -> Option<String> {
    let s = value?.trim();
    if s.is_empty() {
        return None;
    }
    if s.starts_with('$') && s.ends_with(';') && s.len() > 2 {
        let mut inner = &s[1..s.len() - 1];
        for prefix in [
            "government_",
            "economy_",
            "SYSTEM_SECURITY_",
            "system_security_",
            "Faction_HappinessBand_",
        ] {
            if inner.len() >= prefix.len() && inner[..prefix.len()].eq_ignore_ascii_case(prefix) {
                inner = &inner[prefix.len()..];
                break;
            }
        }
        let mut out = String::with_capacity(inner.len() + 4);
        let mut prev_lower = false;
        for ch in inner.chars() {
            if ch == '_' {
                out.push(' ');
                prev_lower = false;
            } else {
                if prev_lower && ch.is_ascii_uppercase() {
                    out.push(' ');
                }
                out.push(ch);
                prev_lower = ch.is_ascii_lowercase();
            }
        }
        let mut chars = out.chars();
        return Some(match chars.next() {
            None => String::new(),
            Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
        });
    }
    Some(s.to_string())
}

fn is_carrier_station(station_name: Option<&str>, station_type: Option<&str>) -> bool {
    if let Some(st) = station_type {
        if st.eq_ignore_ascii_case("fleetcarrier") {
            return true;
        }
    }
    if let Some(name) = station_name {
        if carrier_callsign_re().is_match(name.trim()) {
            return true;
        }
    }
    false
}

fn format_commodity_name(symbol: &str) -> String {
    let mut clean = symbol.trim();
    if let Some(rest) = clean.strip_prefix('$') {
        clean = rest;
    }
    if clean.len() >= 6 && clean[clean.len() - 6..].eq_ignore_ascii_case("_name;") {
        clean = &clean[..clean.len() - 6];
    } else if let Some(rest) = clean.strip_suffix(';') {
        clean = rest;
    }
    let lower = clean.to_lowercase();
    let known = match lower.as_str() {
        "agronomictreatment" => Some("Agronomic Treatment"),
        "alexandrite" => Some("Alexandrite"),
        "bertrandite" => Some("Bertrandite"),
        "bauxite" => Some("Bauxite"),
        "biowaste" => Some("Biowaste"),
        "bromellite" => Some("Bromellite"),
        "cobalt" => Some("Cobalt"),
        "coltan" => Some("Coltan"),
        "computercomponents" => Some("Computer Components"),
        "consumertechnology" => Some("Consumer Technology"),
        "gallite" => Some("Gallite"),
        "gold" => Some("Gold"),
        "grandidierite" => Some("Grandidierite"),
        "indite" => Some("Indite"),
        "imperialslaves" => Some("Imperial Slaves"),
        "landmines" => Some("Landmines"),
        "lepidolite" => Some("Lepidolite"),
        "liquidoxygen" => Some("Liquid Oxygen"),
        "lowtemperaturediamond" => Some("Low Temperature Diamonds"),
        "medicaldiagnosticequipment" => Some("Medical Diagnostic Equipment"),
        "metaalloys" => Some("Meta-Alloys"),
        "monazite" => Some("Monazite"),
        "musgravite" => Some("Musgravite"),
        "osmium" => Some("Osmium"),
        "painite" => Some("Painite"),
        "palladium" => Some("Palladium"),
        "performanceenhancers" => Some("Performance Enhancers"),
        "platinum" => Some("Platinum"),
        "progenitorcells" => Some("Progenitor Cells"),
        "rhodplumsite" => Some("Rhodplumsite"),
        "rutile" => Some("Rutile"),
        "serendibite" => Some("Serendibite"),
        "silver" => Some("Silver"),
        "superconductors" => Some("Superconductors"),
        "tritium" => Some("Tritium"),
        "voidopals" => Some("Void Opals"),
        "waterpurifiers" => Some("Water Purifiers"),
        _ => None,
    };
    if let Some(k) = known {
        return k.to_string();
    }

    let mut spaced = String::with_capacity(clean.len() + 4);
    let mut prev_lower = false;
    for ch in clean.chars() {
        if ch == '_' || ch == '-' {
            spaced.push(' ');
            prev_lower = false;
        } else {
            if prev_lower && ch.is_ascii_uppercase() {
                spaced.push(' ');
            }
            spaced.push(ch);
            prev_lower = ch.is_ascii_lowercase();
        }
    }
    let mut titled = String::with_capacity(spaced.len());
    let mut cap_next = true;
    for ch in spaced.trim().chars() {
        if ch.is_whitespace() {
            titled.push(ch);
            cap_next = true;
        } else if cap_next {
            for uc in ch.to_uppercase() {
                titled.push(uc);
            }
            cap_next = false;
        } else {
            titled.push(ch);
        }
    }
    let res: String = titled.chars().take(96).collect();
    if res.is_empty() {
        clean.to_string()
    } else {
        res
    }
}

fn infer_max_pad_size(msg: &Value) -> Option<&'static str> {
    let station_name = msg.get("StationName").and_then(|v| v.as_str());
    let station_type = msg.get("StationType").and_then(|v| v.as_str());
    if is_carrier_station(station_name, station_type) {
        return Some("L");
    }
    if let Some(pads) = msg.get("LandingPads").and_then(|v| v.as_object()) {
        if pads.get("Large").and_then(|v| v.as_i64()).unwrap_or(0) > 0 {
            return Some("L");
        }
        if pads.get("Medium").and_then(|v| v.as_i64()).unwrap_or(0) > 0 {
            return Some("M");
        }
        if pads.get("Small").and_then(|v| v.as_i64()).unwrap_or(0) > 0 {
            return Some("S");
        }
    }
    let st = station_type?.to_lowercase();
    if st.contains("outpost") {
        return Some("M");
    }
    if st.contains("coriolis")
        || st.contains("orbis")
        || st.contains("ocellus")
        || st.contains("asteroid")
        || st.contains("mega")
        || st.contains("crateroutpost")
        || st.contains("craterport")
        || st.contains("surface")
    {
        return Some("L");
    }
    None
}

fn map_carrier_service(s: &str) -> Option<&'static str> {
    match s.to_lowercase().as_str() {
        "refuel" => Some("refuel"),
        "repair" => Some("repair"),
        "rearm" => Some("rearm"),
        "shipyard" => Some("shipyard"),
        "outfitting" => Some("outfitting"),
        "exploration" => Some("universal_cartographics"),
        "vistagenomics" => Some("vista_genomics"),
        "pioneersupplies" => Some("pioneer_supplies"),
        "facilitator" => Some("redemption"),
        "bartender" => Some("bartender"),
        "blackmarket" => Some("black_market"),
        _ => None,
    }
}

fn parse_event_time(val: Option<&str>) -> Option<DateTime<Utc>> {
    match val {
        Some(s) if !s.is_empty() => DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|dt| dt.with_timezone(&Utc)),
        _ => Some(Utc::now()),
    }
}

fn value_as_u64(v: Option<&Value>) -> Option<u64> {
    let val = v?;
    if let Some(n) = val.as_u64() {
        return Some(n);
    }
    if let Some(s) = val.as_str() {
        return s.trim().parse::<u64>().ok();
    }
    None
}

fn compute_payload_hash(msg: &Value, controlling_name: Option<&str>) -> String {
    let mut f_parts: Vec<String> = msg
        .get("Factions")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|f| {
                    let name = f.get("Name").and_then(|v| v.as_str()).unwrap_or("");
                    let inf = f.get("Influence").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let st = f
                        .get("FactionState")
                        .and_then(|v| v.as_str())
                        .unwrap_or("None");
                    let pend = f
                        .get("PendingStates")
                        .and_then(|v| v.as_array())
                        .map(|a| a.len())
                        .unwrap_or(0);
                    let rec = f
                        .get("RecoveringStates")
                        .and_then(|v| v.as_array())
                        .map(|a| a.len())
                        .unwrap_or(0);
                    format!("{name}:{inf:.5}:{st}:{pend}:{rec}")
                })
                .collect()
        })
        .unwrap_or_default();
    f_parts.sort();

    let mut c_parts: Vec<String> = msg
        .get("Conflicts")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|c| {
                    let wt = c.get("WarType").and_then(|v| v.as_str()).unwrap_or("");
                    let st = c.get("Status").and_then(|v| v.as_str()).unwrap_or("");
                    let f1n = c
                        .get("Faction1")
                        .and_then(|v| v.get("Name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let f1w = c
                        .get("Faction1")
                        .and_then(|v| v.get("WonDays"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    let f2n = c
                        .get("Faction2")
                        .and_then(|v| v.get("Name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let f2w = c
                        .get("Faction2")
                        .and_then(|v| v.get("WonDays"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    format!("{wt}:{st}:{f1n}:{f1w}:{f2n}:{f2w}")
                })
                .collect()
        })
        .unwrap_or_default();
    c_parts.sort();

    let pop = msg.get("Population").and_then(|v| v.as_u64()).unwrap_or(0);
    format!(
        "{}#{pop}#{}#{}",
        controlling_name.unwrap_or(""),
        f_parts.join("|"),
        c_parts.join("|")
    )
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn clamp_med(v: Option<&Value>) -> u32 {
    let n = v.and_then(|x| x.as_f64()).unwrap_or(0.0).round();
    if n <= 0.0 {
        0
    } else if n >= 16_777_215.0 {
        16_777_215
    } else {
        n as u32
    }
}

struct FactionEntry {
    name: String,
    allegiance: Option<String>,
    government: Option<String>,
    home_system_address: Option<u64>,
}

async fn resolve_faction_ids(
    conn: &mut MySqlConnection,
    caches: &Arc<Mutex<EddnCaches>>,
    factions: &[Value],
    controlling_name: Option<&str>,
    event_time: NaiveDateTime,
    system_address: Option<u64>,
    system_name: Option<&str>,
) -> Result<HashMap<String, u32>> {
    let mut id_by_name: HashMap<String, u32> = HashMap::new();
    let mut all_entries: Vec<FactionEntry> = Vec::new();

    for f in factions {
        if let Some(name) = f.get("Name").and_then(|v| v.as_str()) {
            let home_addr = match (system_address, system_name) {
                (Some(sa), Some(sn))
                    if matches_system_name(name, sn)
                        && !has_retreat_state(
                            f.get("FactionState").and_then(|v| v.as_str()),
                            f.get("ActiveStates").and_then(|v| v.as_array()),
                            f.get("PendingStates").and_then(|v| v.as_array()),
                        ) =>
                {
                    Some(sa)
                }
                _ => None,
            };
            all_entries.push(FactionEntry {
                name: name.to_string(),
                allegiance: f
                    .get("Allegiance")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                government: clean_ed_token(f.get("Government").and_then(|v| v.as_str())),
                home_system_address: home_addr,
            });
        }
    }

    if let Some(ctrl) = controlling_name {
        if !all_entries.iter().any(|e| e.name == ctrl) {
            let home_addr = match (system_address, system_name) {
                (Some(sa), Some(sn)) if matches_system_name(ctrl, sn) => Some(sa),
                _ => None,
            };
            all_entries.push(FactionEntry {
                name: ctrl.to_string(),
                allegiance: None,
                government: None,
                home_system_address: home_addr,
            });
        }
    }

    let mut missing: Vec<FactionEntry> = Vec::new();
    {
        let mut guard = caches.lock().unwrap();
        for entry in all_entries {
            if let Some(&id) = guard.factions.get(&entry.name) {
                id_by_name.insert(entry.name, id);
            } else {
                missing.push(entry);
            }
        }
    }

    if !missing.is_empty() {
        let ph = missing
            .iter()
            .map(|_| "(?, ?, ?, ?, ?)")
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "INSERT INTO factions (name, allegiance, government, home_system_address, updated_at)
             VALUES {ph}
             ON DUPLICATE KEY UPDATE
               allegiance = COALESCE(VALUES(allegiance), allegiance),
               government = COALESCE(VALUES(government), government),
               home_system_address = COALESCE(home_system_address, VALUES(home_system_address)),
               updated_at = GREATEST(updated_at, VALUES(updated_at))"
        );
        let mut q = sqlx::query(&sql);
        for m in &missing {
            q = q
                .bind(&m.name)
                .bind(&m.allegiance)
                .bind(&m.government)
                .bind(m.home_system_address)
                .bind(event_time);
        }
        q.execute(&mut *conn).await?;

        let name_ph = missing.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
        let sel_sql = format!("SELECT id, name FROM factions WHERE name IN ({name_ph})");
        let mut sq = sqlx::query(&sel_sql);
        for m in &missing {
            sq = sq.bind(&m.name);
        }
        let rows = sq.fetch_all(&mut *conn).await?;
        let mut guard = caches.lock().unwrap();
        for row in rows {
            let id: u32 = row.try_get("id")?;
            let name: String = row.try_get("name")?;
            id_by_name.insert(name.clone(), id);
            guard.factions.put(name, id);
        }
    }

    Ok(id_by_name)
}

async fn ensure_carrier_eddn_meta_table(
    conn: &mut MySqlConnection,
    ready: &AtomicBool,
) -> Result<()> {
    if ready.load(Ordering::Relaxed) {
        return Ok(());
    }
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS carrier_eddn_meta (
           market_id BIGINT UNSIGNED NOT NULL,
           services JSON DEFAULT NULL,
           updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
           PRIMARY KEY (market_id),
           CONSTRAINT fk_carrier_eddn_meta_station
             FOREIGN KEY (market_id) REFERENCES stations (market_id)
             ON DELETE CASCADE
         ) ENGINE=InnoDB",
    )
    .execute(&mut *conn)
    .await?;
    ready.store(true, Ordering::Relaxed);
    Ok(())
}

async fn get_existing_station_system_address(
    conn: &mut MySqlConnection,
    market_id: u64,
) -> Result<Option<u64>> {
    let row = sqlx::query("SELECT system_address FROM stations WHERE market_id = ? LIMIT 1")
        .bind(market_id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(row.and_then(|r| r.try_get::<u64, _>("system_address").ok()))
}

async fn record_carrier_jump_if_moved(
    conn: &mut MySqlConnection,
    prev_sys: Option<u64>,
    market_id: u64,
    system_address: u64,
    system_name: &str,
    event_time: NaiveDateTime,
) -> Result<()> {
    if system_name.is_empty() || prev_sys == Some(system_address) {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO carrier_jump_history (market_id, system_address, system_name, jumped_at)
         VALUES (?, ?, ?, ?)",
    )
    .bind(market_id)
    .bind(system_address)
    .bind(truncate_str(system_name, 128))
    .bind(event_time)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

async fn upsert_station(
    conn: &mut MySqlConnection,
    state: &EddnState,
    system_address: u64,
    market_id: u64,
    msg: &Value,
    event_time: NaiveDateTime,
) -> Result<()> {
    let Some(station_name) = msg.get("StationName").and_then(|v| v.as_str()) else {
        return Ok(());
    };
    let station_type = msg.get("StationType").and_then(|v| v.as_str());
    let carrier = is_carrier_station(Some(station_name), station_type);
    let prev_sys = if carrier {
        get_existing_station_system_address(conn, market_id).await?
    } else {
        None
    };

    let station_faction_name = msg.get("StationFaction").and_then(|v| {
        v.as_str()
            .or_else(|| v.get("Name").and_then(|n| n.as_str()))
    });

    let mut controlling_faction_id: Option<u32> = None;
    if let Some(sfn) = station_faction_name {
        if !carrier {
            let resolved =
                resolve_faction_ids(conn, &state.caches, &[], Some(sfn), event_time, None, None)
                    .await?;
            controlling_faction_id = resolved.get(sfn).copied();
        }
    }

    let st_type_val = station_type
        .map(|s| truncate_str(s, 48))
        .or_else(|| if carrier { Some("FleetCarrier".to_string()) } else { None });
    let economy = clean_ed_token(msg.get("StationEconomy").and_then(|v| v.as_str()));
    let max_pad = infer_max_pad_size(msg);
    let dist_ls = msg.get("DistFromStarLS").and_then(|v| v.as_f64());

    sqlx::query(
        "INSERT INTO stations (
           market_id, system_address, name, station_type, is_carrier,
           controlling_faction_id, economy, max_pad_size, distance_ls, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           system_address = VALUES(system_address),
           name = VALUES(name),
           station_type = COALESCE(VALUES(station_type), station_type),
           is_carrier = GREATEST(is_carrier, VALUES(is_carrier)),
           controlling_faction_id = COALESCE(VALUES(controlling_faction_id), controlling_faction_id),
           economy = COALESCE(VALUES(economy), economy),
           max_pad_size = COALESCE(VALUES(max_pad_size), max_pad_size),
           distance_ls = COALESCE(VALUES(distance_ls), distance_ls),
           updated_at = GREATEST(updated_at, VALUES(updated_at))",
    )
    .bind(market_id)
    .bind(system_address)
    .bind(truncate_str(station_name, 128))
    .bind(st_type_val)
    .bind(if carrier { 1u8 } else { 0u8 })
    .bind(controlling_faction_id)
    .bind(economy)
    .bind(max_pad)
    .bind(dist_ls)
    .bind(event_time)
    .execute(&mut *conn)
    .await?;

    if carrier {
        if let Some(services) = msg.get("StationServices").and_then(|v| v.as_array()) {
            let mut normalized: Vec<&'static str> = Vec::new();
            for s in services {
                if let Some(mapped) = s.as_str().and_then(map_carrier_service) {
                    if !normalized.contains(&mapped) {
                        normalized.push(mapped);
                    }
                }
            }
            if !normalized.is_empty() {
                ensure_carrier_eddn_meta_table(conn, &state.meta_table_ready).await?;
                let svc_json = serde_json::to_string(&normalized)?;
                sqlx::query(
                    "INSERT INTO carrier_eddn_meta (market_id, services, updated_at)
                     VALUES (?, ?, ?)
                     ON DUPLICATE KEY UPDATE
                       services = VALUES(services),
                       updated_at = GREATEST(updated_at, VALUES(updated_at))",
                )
                .bind(market_id)
                .bind(svc_json)
                .bind(event_time)
                .execute(&mut *conn)
                .await?;
            }
        }

        if let Some(star_sys) = msg.get("StarSystem").and_then(|v| v.as_str()) {
            record_carrier_jump_if_moved(
                conn,
                prev_sys,
                market_id,
                system_address,
                star_sys,
                event_time,
            )
            .await?;
            let pool_clone = state.pool.clone();
            let http_clone = state.http.clone();
            let sys_owned = star_sys.to_string();
            tokio::spawn(async move {
                confirm_carrier_arrival_from_eddn(pool_clone, http_clone, market_id, sys_owned)
                    .await;
            });
        }
    }

    Ok(())
}

async fn process_station_only_message(
    state: &EddnState,
    msg: &Value,
    system_address: u64,
    market_id: Option<u64>,
    event_time: NaiveDateTime,
) -> Result<()> {
    let Some(mid) = market_id else { return Ok(()) };
    if msg.get("StationName").and_then(|v| v.as_str()).is_none() {
        return Ok(());
    }
    let mut conn = state.pool.acquire().await?;
    let exists = sqlx::query("SELECT 1 FROM systems WHERE system_address = ? LIMIT 1")
        .bind(system_address)
        .fetch_optional(&mut *conn)
        .await?;
    if exists.is_none() {
        return Ok(());
    }
    if let Err(e) = upsert_station(&mut conn, state, system_address, mid, msg, event_time).await {
        // Ignore FK error 1452 (ER_NO_REFERENCED_ROW_2)
        if let Some(db_err) = e.downcast_ref::<sqlx::Error>() {
            if let sqlx::Error::Database(ref dbe) = db_err {
                if dbe.code().as_deref() == Some("23000") {
                    return Ok(());
                }
            }
        }
        return Err(e);
    }
    Ok(())
}

async fn resolve_commodity_ids(
    conn: &mut MySqlConnection,
    caches: &Arc<Mutex<EddnCaches>>,
    items: &[&Value],
) -> Result<HashMap<String, u32>> {
    let mut id_by_symbol: HashMap<String, u32> = HashMap::new();
    let mut missing: Vec<(String, String)> = Vec::new();

    {
        let guard = caches.lock().unwrap();
        for item in items {
            let raw_name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let sym = truncate_str(&raw_name.trim().to_lowercase(), 64);
            if sym.is_empty() {
                continue;
            }
            if let Some(&id) = guard.commodities.get(&sym) {
                id_by_symbol.insert(sym, id);
            } else if !missing.iter().any(|(s, _)| s == &sym) {
                missing.push((sym, format_commodity_name(raw_name)));
            }
        }
    }

    if !missing.is_empty() {
        let ph = missing.iter().map(|_| "(?, ?)").collect::<Vec<_>>().join(", ");
        let ins_sql = format!("INSERT IGNORE INTO commodities (symbol, name) VALUES {ph}");
        let mut q = sqlx::query(&ins_sql);
        for (sym, name) in &missing {
            q = q.bind(sym).bind(name);
        }
        q.execute(&mut *conn).await?;

        let sym_ph = missing.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
        let sel_sql = format!("SELECT id, symbol FROM commodities WHERE symbol IN ({sym_ph})");
        let mut sq = sqlx::query(&sel_sql);
        for (sym, _) in &missing {
            sq = sq.bind(sym);
        }
        let rows = sq.fetch_all(&mut *conn).await?;
        let mut guard = caches.lock().unwrap();
        for r in rows {
            let id: u32 = r.try_get("id")?;
            let sym: String = r.try_get::<String, _>("symbol")?.to_lowercase();
            guard.commodities.insert(sym.clone(), id);
            id_by_symbol.insert(sym, id);
        }
    }

    Ok(id_by_symbol)
}

async fn maybe_record_tick(
    tx: &mut Transaction<'_, MySql>,
    state: &EddnState,
    system_address: u64,
    event_time: DateTime<Utc>,
) -> Result<()> {
    let event_ms = event_time.timestamp_millis();

    let need_init = {
        let guard = state.tick.lock().unwrap();
        guard.last_recorded_ms == 0
    };
    if need_init {
        if let Some(row) = sqlx::query("SELECT tick_time FROM ticks ORDER BY tick_time DESC LIMIT 1")
            .fetch_optional(&mut **tx)
            .await?
        {
            if let Ok(dt) = row.try_get::<NaiveDateTime, _>("tick_time") {
                let mut guard = state.tick.lock().unwrap();
                if guard.last_recorded_ms == 0 {
                    guard.last_recorded_ms = dt.and_utc().timestamp_millis();
                }
            }
        }
    }

    let confirmed_tick: Option<DateTime<Utc>> = {
        let mut guard = state.tick.lock().unwrap();
        if event_ms - guard.last_recorded_ms < MIN_TICK_INTERVAL_MS {
            return Ok(());
        }
        guard
            .recent_shifts
            .retain(|_, ts| event_ms - *ts <= TICK_QUORUM_WINDOW_MS);
        guard.recent_shifts.insert(system_address, event_ms);

        if guard.recent_shifts.len() >= TICK_QUORUM_COUNT {
            let earliest_ms = *guard.recent_shifts.values().min().unwrap();
            guard.last_recorded_ms = earliest_ms;
            guard.recent_shifts.clear();
            DateTime::from_timestamp_millis(earliest_ms)
        } else {
            None
        }
    };

    if let Some(tick_date) = confirmed_tick {
        sqlx::query("INSERT IGNORE INTO ticks (tick_time) VALUES (?)")
            .bind(tick_date.naive_utc())
            .execute(&mut **tx)
            .await?;
        println!(
            "[EDDN] Confirmed daily tick at {} ({TICK_QUORUM_COUNT}+ systems shifted)",
            tick_date.to_rfc3339()
        );
        let alerts = state.alerts.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(15 * 60)).await;
            alerts.dispatch_all_squadron_tick_digests(tick_date).await;
        });
    }
    Ok(())
}

async fn process_commodity_message(state: &EddnState, payload: &Value) -> Result<()> {
    let gv = payload
        .get("header")
        .and_then(|h| h.get("gameversion"))
        .and_then(|v| v.as_str());
    if !is_live_game_version(gv) {
        return Ok(());
    }
    let Some(msg) = payload.get("message") else {
        return Ok(());
    };
    let Some(sys_name) = msg.get("systemName").and_then(|v| v.as_str()) else {
        return Ok(());
    };
    let Some(station_name) = msg.get("stationName").and_then(|v| v.as_str()) else {
        return Ok(());
    };
    let Some(commodities) = msg.get("commodities").and_then(|v| v.as_array()) else {
        return Ok(());
    };
    let Some(market_id) = value_as_u64(msg.get("marketId")) else {
        return Ok(());
    };
    let Some(event_time) = parse_event_time(msg.get("timestamp").and_then(|v| v.as_str())) else {
        return Ok(());
    };
    let event_ms = event_time.timestamp_millis();
    let event_naive = event_time.naive_utc();

    let station_type = msg.get("stationType").and_then(|v| v.as_str());
    let carrier = is_carrier_station(Some(station_name), station_type);
    let min_qty = if carrier { 1 } else { state.min_market_qty };

    let active_items: Vec<&Value> = commodities
        .iter()
        .filter(|c| {
            if c.get("name").and_then(|v| v.as_str()).is_none() {
                return false;
            }
            let buy = c.get("buyPrice").and_then(|v| v.as_i64()).unwrap_or(0);
            let sell = c.get("sellPrice").and_then(|v| v.as_i64()).unwrap_or(0);
            let stock = c.get("stock").and_then(|v| v.as_i64()).unwrap_or(0);
            let demand = c.get("demand").and_then(|v| v.as_i64()).unwrap_or(0);
            (buy > 0 && stock >= min_qty) || (sell > 0 && demand >= min_qty)
        })
        .collect();

    let mut hash_parts: Vec<String> = active_items
        .iter()
        .map(|c| {
            format!(
                "{}:{}:{}:{}:{}",
                c.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                c.get("buyPrice").and_then(|v| v.as_i64()).unwrap_or(0),
                c.get("sellPrice").and_then(|v| v.as_i64()).unwrap_or(0),
                c.get("stock").and_then(|v| v.as_i64()).unwrap_or(0),
                c.get("demand").and_then(|v| v.as_i64()).unwrap_or(0),
            )
        })
        .collect();
    hash_parts.sort();
    let market_hash = hash_parts.join("|");

    let sys_lower = sys_name.trim().to_lowercase();
    let mut system_address: Option<u64> = {
        let mut guard = state.caches.lock().unwrap();
        if let Some(cached) = guard.markets.get(&market_id) {
            if cached.updated_ms >= event_ms {
                return Ok(());
            }
            if cached.hash == market_hash && event_ms - cached.updated_ms < MARKET_THROTTLE_MS {
                return Ok(());
            }
        }
        guard.sys_name_to_addr.get(&sys_lower).copied()
    };

    let mut conn = state.pool.acquire().await?;
    if system_address.is_none() {
        let row = sqlx::query("SELECT system_address FROM systems WHERE name = ? LIMIT 1")
            .bind(sys_name)
            .fetch_optional(&mut *conn)
            .await?;
        let Some(r) = row else { return Ok(()) };
        let addr: u64 = r.try_get("system_address")?;
        state
            .caches
            .lock()
            .unwrap()
            .sys_name_to_addr
            .put(sys_lower, addr);
        system_address = Some(addr);
    }
    let system_address = system_address.unwrap();

    let mut tx = state.pool.begin().await?;
    let prev_carrier_sys = if carrier {
        get_existing_station_system_address(&mut tx, market_id).await?
    } else {
        None
    };

    let st_type_val = station_type
        .map(|s| truncate_str(s, 48))
        .or_else(|| if carrier { Some("FleetCarrier".to_string()) } else { None });

    sqlx::query(
        "INSERT INTO stations (
           market_id, system_address, name, station_type, is_carrier, max_pad_size, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           system_address = VALUES(system_address),
           name = VALUES(name),
           station_type = COALESCE(VALUES(station_type), station_type),
           is_carrier = GREATEST(is_carrier, VALUES(is_carrier)),
           max_pad_size = COALESCE(max_pad_size, VALUES(max_pad_size)),
           updated_at = GREATEST(updated_at, VALUES(updated_at))",
    )
    .bind(market_id)
    .bind(system_address)
    .bind(truncate_str(station_name, 128))
    .bind(st_type_val)
    .bind(if carrier { 1u8 } else { 0u8 })
    .bind(if carrier { Some("L") } else { None })
    .bind(event_naive)
    .execute(&mut *tx)
    .await?;

    if carrier {
        record_carrier_jump_if_moved(
            &mut tx,
            prev_carrier_sys,
            market_id,
            system_address,
            sys_name,
            event_naive,
        )
        .await?;
        let pool_clone = state.pool.clone();
        let http_clone = state.http.clone();
        let sys_owned = sys_name.to_string();
        tokio::spawn(async move {
            confirm_carrier_arrival_from_eddn(pool_clone, http_clone, market_id, sys_owned).await;
        });
    }

    if active_items.is_empty() {
        sqlx::query("DELETE FROM station_markets WHERE market_id = ?")
            .bind(market_id)
            .execute(&mut *tx)
            .await?;
    } else {
        let id_by_symbol = resolve_commodity_ids(&mut tx, &state.caches, &active_items).await?;
        let mut present_ids: Vec<u32> = Vec::with_capacity(active_items.len());
        let mut rows_data: Vec<(u32, u32, u32, u32, u32)> = Vec::with_capacity(active_items.len());

        for c in &active_items {
            let sym = truncate_str(
                &c.get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_lowercase(),
                64,
            );
            if let Some(&cid) = id_by_symbol.get(&sym) {
                present_ids.push(cid);
                rows_data.push((
                    cid,
                    clamp_med(c.get("buyPrice")),
                    clamp_med(c.get("sellPrice")),
                    clamp_med(c.get("stock")),
                    clamp_med(c.get("demand")),
                ));
            }
        }

        if !rows_data.is_empty() {
            let ph = rows_data
                .iter()
                .map(|_| "(?, ?, ?, ?, ?, ?, ?)")
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "INSERT INTO station_markets (
                   market_id, commodity_id, buy_price, sell_price, stock, demand, updated_at
                 ) VALUES {ph}
                 ON DUPLICATE KEY UPDATE
                   buy_price = VALUES(buy_price),
                   sell_price = VALUES(sell_price),
                   stock = VALUES(stock),
                   demand = VALUES(demand),
                   updated_at = VALUES(updated_at)"
            );
            let mut q = sqlx::query(&sql);
            for (cid, bp, sp, st, dem) in &rows_data {
                q = q
                    .bind(market_id)
                    .bind(cid)
                    .bind(bp)
                    .bind(sp)
                    .bind(st)
                    .bind(dem)
                    .bind(event_naive);
            }
            q.execute(&mut *tx).await?;

            let keep_ph = present_ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let del_sql = format!(
                "DELETE FROM station_markets WHERE market_id = ? AND commodity_id NOT IN ({keep_ph})"
            );
            let mut dq = sqlx::query(&del_sql).bind(market_id);
            for cid in &present_ids {
                dq = dq.bind(cid);
            }
            dq.execute(&mut *tx).await?;
        }
    }

    tx.commit().await?;
    state.caches.lock().unwrap().markets.put(
        market_id,
        MarketCacheEntry {
            updated_ms: event_ms,
            hash: market_hash,
        },
    );
    Ok(())
}

async fn process_bgs_message(state: &EddnState, payload: &Value) -> Result<()> {
    if payload.get("$schemaRef").and_then(|v| v.as_str()) != Some(JOURNAL_SCHEMA) {
        return Ok(());
    }
    let gv = payload
        .get("header")
        .and_then(|h| h.get("gameversion"))
        .and_then(|v| v.as_str());
    if !is_live_game_version(gv) {
        return Ok(());
    }
    let Some(msg) = payload.get("message") else {
        return Ok(());
    };
    let Some(evt) = msg.get("event").and_then(|v| v.as_str()) else {
        return Ok(());
    };

    let is_bgs_event = matches!(evt, "FSDJump" | "Location" | "CarrierJump");
    let is_station_event = matches!(evt, "Docked" | "Location");
    if !is_bgs_event && !is_station_event {
        return Ok(());
    }

    let Some(system_address) = value_as_u64(msg.get("SystemAddress")) else {
        return Ok(());
    };
    let market_id = value_as_u64(msg.get("MarketID"));
    let Some(event_time) = parse_event_time(msg.get("timestamp").and_then(|v| v.as_str())) else {
        return Ok(());
    };
    let event_ms = event_time.timestamp_millis();
    let event_naive = event_time.naive_utc();

    if !is_bgs_event {
        return process_station_only_message(state, msg, system_address, market_id, event_naive)
            .await;
    }

    let Some(star_system) = msg.get("StarSystem").and_then(|v| v.as_str()) else {
        return Ok(());
    };
    let Some(star_pos) = msg.get("StarPos").and_then(|v| v.as_array()) else {
        return Ok(());
    };
    if star_pos.len() < 3 {
        return Ok(());
    }
    let pop = msg.get("Population").and_then(|v| v.as_u64()).unwrap_or(0);
    if pop == 0 {
        return Ok(());
    }
    let Some(factions) = msg.get("Factions").and_then(|v| v.as_array()) else {
        return Ok(());
    };
    if factions.is_empty() {
        return Ok(());
    }

    let controlling_name = msg.get("SystemFaction").and_then(|v| {
        v.as_str()
            .or_else(|| v.get("Name").and_then(|n| n.as_str()))
    });
    let payload_hash = compute_payload_hash(msg, controlling_name);

    let cached_entry = {
        let mut guard = state.caches.lock().unwrap();
        guard.systems.get(&system_address).cloned()
    };

    if let Some(ref cached) = cached_entry {
        let skip = cached.updated_ms >= event_ms
            || (cached.hash.as_deref() == Some(payload_hash.as_str())
                && event_ms - cached.updated_ms < UNCHANGED_THROTTLE_MS);
        if skip {
            if is_station_event && market_id.is_some() && msg.get("StationName").is_some() {
                process_station_only_message(state, msg, system_address, market_id, event_naive)
                    .await?;
            }
            return Ok(());
        }
    }

    let mut tx = state.pool.begin().await?;

    if cached_entry.is_none() {
        if let Some(row) =
            sqlx::query("SELECT updated_at FROM systems WHERE system_address = ? LIMIT 1")
                .bind(system_address)
                .fetch_optional(&mut *tx)
                .await?
        {
            if let Ok(dt) = row.try_get::<NaiveDateTime, _>("updated_at") {
                let db_ms = dt.and_utc().timestamp_millis();
                state.caches.lock().unwrap().systems.put(
                    system_address,
                    SystemCacheEntry {
                        updated_ms: db_ms,
                        hash: None,
                    },
                );
                if db_ms >= event_ms {
                    tx.rollback().await?;
                    return Ok(());
                }
            }
        }
    }

    let faction_id_by_name = resolve_faction_ids(
        &mut tx,
        &state.caches,
        factions,
        controlling_name,
        event_naive,
        Some(system_address),
        Some(star_system),
    )
    .await?;

    let controlling_faction_id = controlling_name.and_then(|n| faction_id_by_name.get(n).copied());
    let power_raw = msg
        .get("ControllingPower")
        .and_then(|v| v.as_str())
        .or_else(|| {
            msg.get("Powers")
                .and_then(|v| v.as_array())
                .filter(|a| a.len() == 1)
                .and_then(|a| a[0].as_str())
        });
    let power = clean_ed_token(power_raw);
    let power_state = clean_ed_token(msg.get("PowerplayState").and_then(|v| v.as_str()));

    let x = star_pos[0].as_f64().unwrap_or(0.0);
    let y = star_pos[1].as_f64().unwrap_or(0.0);
    let z = star_pos[2].as_f64().unwrap_or(0.0);

    sqlx::query(
        "INSERT INTO systems (
           system_address, name, x, y, z, population,
           controlling_faction_id, allegiance, government, security, economy, power, power_state, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           name = VALUES(name),
           x = VALUES(x),
           y = VALUES(y),
           z = VALUES(z),
           population = VALUES(population),
           controlling_faction_id = VALUES(controlling_faction_id),
           allegiance = VALUES(allegiance),
           government = VALUES(government),
           security = VALUES(security),
           economy = VALUES(economy),
           power = COALESCE(VALUES(power), power),
           power_state = COALESCE(VALUES(power_state), power_state),
           updated_at = VALUES(updated_at)",
    )
    .bind(system_address)
    .bind(star_system)
    .bind(x)
    .bind(y)
    .bind(z)
    .bind(pop)
    .bind(controlling_faction_id)
    .bind(msg.get("SystemAllegiance").and_then(|v| v.as_str()))
    .bind(clean_ed_token(msg.get("SystemGovernment").and_then(|v| v.as_str())))
    .bind(clean_ed_token(msg.get("SystemSecurity").and_then(|v| v.as_str())))
    .bind(clean_ed_token(msg.get("SystemEconomy").and_then(|v| v.as_str())))
    .bind(power)
    .bind(power_state)
    .bind(event_naive)
    .execute(&mut *tx)
    .await?;

    let current_rows = sqlx::query(
        "SELECT faction_id, CAST(influence AS DOUBLE) AS influence, state FROM faction_presence WHERE system_address = ?",
    )
    .bind(system_address)
    .fetch_all(&mut *tx)
    .await?;

    let mut current_by_faction: HashMap<u32, (f64, String)> = HashMap::new();
    for row in current_rows {
        let fid: u32 = row.try_get("faction_id")?;
        let inf: f64 = row.try_get("influence").unwrap_or(0.0);
        let st: String = row.try_get("state").unwrap_or_else(|_| "None".to_string());
        current_by_faction.insert(fid, (inf, st));
    }

    let mut present_ids: Vec<u32> = Vec::new();
    let mut added_faction_ids: Vec<u32> = Vec::new();
    let mut presence_rows: Vec<(u32, f64, String, Option<String>, Option<String>, Option<String>, Option<String>)> = Vec::new();
    let mut history_rows: Vec<(u32, f64, String, Option<String>)> = Vec::new();
    let mut influence_shifted = false;

    for f in factions {
        let Some(fname) = f.get("Name").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(&fid) = faction_id_by_name.get(fname) else {
            continue;
        };
        present_ids.push(fid);

        let raw_inf = f.get("Influence").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let influence = (raw_inf * 1_000_000.0).round() / 1_000_000.0;
        let fstate = f
            .get("FactionState")
            .and_then(|v| v.as_str())
            .unwrap_or("None")
            .to_string();
        let happiness = f
            .get("Happiness")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        let active_json = f
            .get("ActiveStates")
            .and_then(|v| v.as_array())
            .filter(|a| !a.is_empty())
            .and_then(|a| serde_json::to_string(a).ok());
        let pending_json = f
            .get("PendingStates")
            .and_then(|v| v.as_array())
            .filter(|a| !a.is_empty())
            .and_then(|a| serde_json::to_string(a).ok());
        let recovering_json = f
            .get("RecoveringStates")
            .and_then(|v| v.as_array())
            .filter(|a| !a.is_empty())
            .and_then(|a| serde_json::to_string(a).ok());

        let prev = current_by_faction.get(&fid);
        if prev.is_none() {
            added_faction_ids.push(fid);
        }
        let changed = match prev {
            None => true,
            Some((p_inf, p_st)) => (p_inf - influence).abs() > 0.000001 || p_st != &fstate,
        };
        if changed {
            history_rows.push((fid, influence, fstate.clone(), happiness.clone()));
            if let Some((p_inf, _)) = prev {
                if (p_inf - influence).abs() > 0.0001 {
                    influence_shifted = true;
                }
            }
        }

        presence_rows.push((
            fid,
            influence,
            fstate,
            happiness,
            active_json,
            pending_json,
            recovering_json,
        ));
    }

    if !presence_rows.is_empty() {
        let ph = presence_rows
            .iter()
            .map(|_| "(?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "INSERT INTO faction_presence (
               system_address, faction_id, influence, state, happiness,
               active_states, pending_states, recovering_states, updated_at
             ) VALUES {ph}
             ON DUPLICATE KEY UPDATE
               influence = VALUES(influence),
               state = VALUES(state),
               happiness = VALUES(happiness),
               active_states = VALUES(active_states),
               pending_states = VALUES(pending_states),
               recovering_states = VALUES(recovering_states),
               updated_at = VALUES(updated_at)"
        );
        let mut q = sqlx::query(&sql);
        for (fid, inf, st, hap, act, pend, rec) in &presence_rows {
            q = q
                .bind(system_address)
                .bind(fid)
                .bind(inf)
                .bind(st)
                .bind(hap)
                .bind(act)
                .bind(pend)
                .bind(rec)
                .bind(event_naive);
        }
        q.execute(&mut *tx).await?;
    }

    if !history_rows.is_empty() {
        let ph = history_rows
            .iter()
            .map(|_| "(?, ?, ?, ?, ?, ?)")
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "INSERT INTO faction_history (
               system_address, faction_id, influence, state, happiness, recorded_at
             ) VALUES {ph}"
        );
        let mut q = sqlx::query(&sql);
        for (fid, inf, st, hap) in &history_rows {
            q = q
                .bind(system_address)
                .bind(fid)
                .bind(inf)
                .bind(st)
                .bind(hap)
                .bind(event_naive);
        }
        q.execute(&mut *tx).await?;
    }

    if influence_shifted {
        maybe_record_tick(&mut tx, state, system_address, event_time).await?;
    }

    let mut removed_faction_ids: Vec<u32> = Vec::new();
    if !present_ids.is_empty() {
        let present_set: HashSet<u32> = present_ids.iter().copied().collect();
        for &prev_fid in current_by_faction.keys() {
            if !present_set.contains(&prev_fid) {
                removed_faction_ids.push(prev_fid);
            }
        }
        if !removed_faction_ids.is_empty() {
            let ph = removed_faction_ids
                .iter()
                .map(|_| "?")
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "DELETE FROM faction_presence WHERE system_address = ? AND faction_id IN ({ph})"
            );
            let mut q = sqlx::query(&sql).bind(system_address);
            for fid in &removed_faction_ids {
                q = q.bind(fid);
            }
            q.execute(&mut *tx).await?;
        }
    }

    if !added_faction_ids.is_empty() {
        let ph = added_faction_ids
            .iter()
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!("UPDATE factions SET system_count = system_count + 1 WHERE id IN ({ph})");
        let mut q = sqlx::query(&sql);
        for fid in &added_faction_ids {
            q = q.bind(fid);
        }
        q.execute(&mut *tx).await?;
    }

    if !removed_faction_ids.is_empty() {
        let ph = removed_faction_ids
            .iter()
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "UPDATE factions SET system_count = GREATEST(0, system_count - 1) WHERE id IN ({ph})"
        );
        let mut q = sqlx::query(&sql);
        for fid in &removed_faction_ids {
            q = q.bind(fid);
        }
        q.execute(&mut *tx).await?;
    }

    sqlx::query("DELETE FROM conflicts WHERE system_address = ?")
        .bind(system_address)
        .execute(&mut *tx)
        .await?;

    if let Some(conflicts) = msg.get("Conflicts").and_then(|v| v.as_array()) {
        let mut conflict_rows: Vec<(String, String, u32, String, i64, u32, String, i64)> =
            Vec::new();
        for c in conflicts {
            let f1_name = c
                .get("Faction1")
                .and_then(|v| v.get("Name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let f2_name = c
                .get("Faction2")
                .and_then(|v| v.get("Name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let (Some(&f1_id), Some(&f2_id)) = (
                faction_id_by_name.get(f1_name),
                faction_id_by_name.get(f2_name),
            ) else {
                continue;
            };
            conflict_rows.push((
                c.get("WarType")
                    .and_then(|v| v.as_str())
                    .unwrap_or("war")
                    .to_string(),
                c.get("Status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("active")
                    .to_string(),
                f1_id,
                c.get("Faction1")
                    .and_then(|v| v.get("Stake"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                c.get("Faction1")
                    .and_then(|v| v.get("WonDays"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0),
                f2_id,
                c.get("Faction2")
                    .and_then(|v| v.get("Stake"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                c.get("Faction2")
                    .and_then(|v| v.get("WonDays"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0),
            ));
        }
        if !conflict_rows.is_empty() {
            let ph = conflict_rows
                .iter()
                .map(|_| "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "INSERT INTO conflicts (
                   system_address, war_type, status,
                   faction1_id, faction1_stake, faction1_won_days,
                   faction2_id, faction2_stake, faction2_won_days, updated_at
                 ) VALUES {ph}"
            );
            let mut q = sqlx::query(&sql);
            for (wt, st, f1, s1, w1, f2, s2, w2) in &conflict_rows {
                q = q
                    .bind(system_address)
                    .bind(wt)
                    .bind(st)
                    .bind(f1)
                    .bind(s1)
                    .bind(w1)
                    .bind(f2)
                    .bind(s2)
                    .bind(w2)
                    .bind(event_naive);
            }
            q.execute(&mut *tx).await?;
        }
    }

    if is_station_event && market_id.is_some() && msg.get("StationName").is_some() {
        upsert_station(
            &mut tx,
            state,
            system_address,
            market_id.unwrap(),
            msg,
            event_naive,
        )
        .await?;
    }

    tx.commit().await?;

    let updated_fids: Vec<u32> = faction_id_by_name.values().copied().collect();
    let alerts_svc = state.alerts.clone();
    tokio::spawn(async move {
        alerts_svc
            .check_squadron_pinned_alerts(system_address, updated_fids)
            .await;
    });

    {
        let mut guard = state.caches.lock().unwrap();
        guard.systems.put(
            system_address,
            SystemCacheEntry {
                updated_ms: event_ms,
                hash: Some(payload_hash),
            },
        );
        guard
            .sys_name_to_addr
            .put(star_system.trim().to_lowercase(), system_address);
    }

    Ok(())
}

async fn warm_caches(pool: &MySqlPool, caches: &Arc<Mutex<EddnCaches>>) {
    let sys_rows = sqlx::query(
        "SELECT system_address, name, updated_at FROM systems ORDER BY updated_at DESC LIMIT ?",
    )
    .bind(MAX_SYSTEM_CACHE as u64)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    let fac_rows =
        sqlx::query("SELECT id, name FROM factions ORDER BY system_count DESC LIMIT ?")
            .bind(MAX_FACTION_CACHE as u64)
            .fetch_all(pool)
            .await
            .unwrap_or_default();

    let com_rows = sqlx::query("SELECT id, symbol FROM commodities")
        .fetch_all(pool)
        .await
        .unwrap_or_default();

    let mut guard = caches.lock().unwrap();
    for r in sys_rows {
        if let Ok(addr) = r.try_get::<u64, _>("system_address") {
            let updated_ms = r
                .try_get::<NaiveDateTime, _>("updated_at")
                .map(|dt| dt.and_utc().timestamp_millis())
                .unwrap_or(0);
            guard.systems.put(
                addr,
                SystemCacheEntry {
                    updated_ms,
                    hash: None,
                },
            );
            if let Ok(name) = r.try_get::<String, _>("name") {
                if !name.is_empty() {
                    guard
                        .sys_name_to_addr
                        .put(name.trim().to_lowercase(), addr);
                }
            }
        }
    }
    for r in fac_rows {
        if let (Ok(id), Ok(name)) = (r.try_get::<u32, _>("id"), r.try_get::<String, _>("name")) {
            guard.factions.put(name, id);
        }
    }
    for r in com_rows {
        if let (Ok(id), Ok(sym)) = (
            r.try_get::<u32, _>("id"),
            r.try_get::<String, _>("symbol"),
        ) {
            guard.commodities.insert(sym.to_lowercase(), id);
        }
    }
    println!(
        "[EDDN] Pre-warmed caches: {} systems, {} factions, {} commodities",
        guard.systems.len(),
        guard.factions.len(),
        guard.commodities.len()
    );
}

pub async fn start_eddn_listener(
    pool: MySqlPool,
    http: Client,
    alerts: SquadronAlertService,
) -> Result<()> {
    let eddn_url =
        env::var("EDDN_URL").unwrap_or_else(|_| "tcp://eddn.edcd.io:9500".to_string());
    let concurrency: usize = env::var("EDDN_CONCURRENCY")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(6)
        .max(1);
    let min_market_qty: i64 = env::var("MIN_MARKET_QTY")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(10)
        .max(1);

    let caches = Arc::new(Mutex::new(EddnCaches::new()));
    warm_caches(&pool, &caches).await;

    let state = EddnState {
        pool,
        http,
        alerts,
        caches,
        tick: Arc::new(Mutex::new(TickState {
            last_recorded_ms: 0,
            recent_shifts: HashMap::new(),
        })),
        meta_table_ready: Arc::new(AtomicBool::new(false)),
        processed: Arc::new(AtomicU64::new(0)),
        avg_latency_ms: Arc::new(AtomicU64::new(0)),
        active_workers: Arc::new(AtomicUsize::new(0)),
        min_market_qty,
    };

    let queue = Arc::new(Mutex::new(QueueState {
        bgs: VecDeque::new(),
        market: VecDeque::new(),
        in_flight: HashSet::new(),
        dropped_bgs: 0,
        dropped_markets: 0,
        last_overload_warn: None,
    }));
    let notify = Arc::new(Notify::new());

    // Spawn worker pool
    for _ in 0..concurrency {
        let q_ref = queue.clone();
        let n_ref = notify.clone();
        let st = state.clone();
        tokio::spawn(async move {
            loop {
                let job_opt = {
                    let mut q = q_ref.lock().unwrap();
                    let next = if let Some(idx) = q
                        .bgs
                        .iter()
                        .position(|j| j.sys_key.as_ref().map_or(true, |k| !q.in_flight.contains(k)))
                    {
                        q.bgs.remove(idx)
                    } else if let Some(idx) = q
                        .market
                        .iter()
                        .position(|j| j.sys_key.as_ref().map_or(true, |k| !q.in_flight.contains(k)))
                    {
                        q.market.remove(idx)
                    } else {
                        None
                    };
                    if let Some(ref job) = next {
                        if let Some(ref k) = job.sys_key {
                            q.in_flight.insert(k.clone());
                        }
                    }
                    next
                };

                let Some(job) = job_opt else {
                    n_ref.notified().await;
                    continue;
                };

                st.active_workers.fetch_add(1, Ordering::Relaxed);
                let started = Instant::now();
                let res = match job.kind {
                    JobKind::Journal => process_bgs_message(&st, &job.payload).await,
                    JobKind::Commodity => process_commodity_message(&st, &job.payload).await,
                };
                let elapsed = started.elapsed().as_millis() as u64;

                match res {
                    Ok(()) => {
                        let count = st.processed.fetch_add(1, Ordering::Relaxed) + 1;
                        let prev_avg = st.avg_latency_ms.load(Ordering::Relaxed);
                        let new_avg = if prev_avg == 0 {
                            elapsed
                        } else {
                            ((prev_avg as f64) * 0.85 + (elapsed as f64) * 0.15).round() as u64
                        };
                        st.avg_latency_ms.store(new_avg, Ordering::Relaxed);

                        if count % 500 == 0 {
                            let (bq, mq, db, dm) = {
                                let q = q_ref.lock().unwrap();
                                (q.bgs.len(), q.market.len(), q.dropped_bgs, q.dropped_markets)
                            };
                            let (sc, mc) = {
                                let c = st.caches.lock().unwrap();
                                (c.systems.len(), c.markets.len())
                            };
                            println!(
                                "[EDDN] Processed {count} msgs (queued={bq} bgs + {mq} mkts, dropped={db} bgs + {dm} mkts, avg={new_avg}ms, cached {sc} sys/{mc} mkts)"
                            );
                        }
                    }
                    Err(e) => {
                        eprintln!("[EDDN] Failed to process message: {e}");
                    }
                }

                st.active_workers.fetch_sub(1, Ordering::Relaxed);
                if let Some(ref k) = job.sys_key {
                    q_ref.lock().unwrap().in_flight.remove(k);
                    n_ref.notify_one();
                }
            }
        });
    }

    let mut socket = SubSocket::new();
    socket.connect(&eddn_url).await?;
    socket.subscribe("").await?;
    println!(
        "[EDDN] Subscribed to {eddn_url} (concurrency={concurrency}, maxQueue={MAX_PENDING_QUEUE})"
    );

    loop {
        let msg = match socket.recv().await {
            Ok(m) => m,
            Err(e) => {
                eprintln!("[EDDN] ZMQ recv error: {e}");
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
        };
        let Some(frame) = msg.get(0) else { continue };

        let mut decoder = ZlibDecoder::new(frame.as_ref());
        let mut raw_text = String::new();
        if let Err(e) = decoder.read_to_string(&mut raw_text) {
            eprintln!("[EDDN] Failed to inflate message: {e}");
            continue;
        }

        let payload: Value = match serde_json::from_str(&raw_text) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[EDDN] Failed to parse JSON: {e}");
                continue;
            }
        };

        let schema = payload.get("$schemaRef").and_then(|v| v.as_str());
        let job_opt = if schema == Some(JOURNAL_SCHEMA) {
            let evt = payload
                .get("message")
                .and_then(|m| m.get("event"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !matches!(evt, "FSDJump" | "Location" | "CarrierJump" | "Docked") {
                continue;
            }
            let sys_key = value_as_u64(
                payload
                    .get("message")
                    .and_then(|m| m.get("SystemAddress")),
            )
            .map(|a| format!("sys:{a}"));
            Some((
                true,
                Job {
                    kind: JobKind::Journal,
                    payload,
                    sys_key,
                },
            ))
        } else if schema == Some(COMMODITY_SCHEMA) {
            let sys_key =
                value_as_u64(payload.get("message").and_then(|m| m.get("marketId")))
                    .map(|m| format!("mkt:{m}"));
            Some((
                false,
                Job {
                    kind: JobKind::Commodity,
                    payload,
                    sys_key,
                },
            ))
        } else {
            None
        };

        if let Some((is_bgs, job)) = job_opt {
            {
                let mut q = queue.lock().unwrap();
                let mut dropped = false;
                if q.bgs.len() + q.market.len() >= MAX_PENDING_QUEUE {
                    if q.market.pop_front().is_some() {
                        q.dropped_markets += 1;
                        dropped = true;
                    } else if q.bgs.pop_front().is_some() {
                        q.dropped_bgs += 1;
                        dropped = true;
                    }
                }
                if is_bgs {
                    q.bgs.push_back(job);
                } else {
                    q.market.push_back(job);
                }
                let total = q.bgs.len() + q.market.len();
                let high_water = (MAX_PENDING_QUEUE * 3) / 4;
                if dropped || total >= high_water {
                    let should_warn = q
                        .last_overload_warn
                        .map_or(true, |t| t.elapsed() >= Duration::from_secs(30));
                    if should_warn {
                        q.last_overload_warn = Some(Instant::now());
                        let avg = state.avg_latency_ms.load(Ordering::Relaxed);
                        eprintln!(
                            "[EDDN] Overload warning: queued={} bgs + {} mkts / {MAX_PENDING_QUEUE}, dropped={} bgs + {} mkts, avgLatency={avg}ms",
                            q.bgs.len(),
                            q.market.len(),
                            q.dropped_bgs,
                            q.dropped_markets
                        );
                    }
                }
            }
            notify.notify_one();
        }
    }
}
