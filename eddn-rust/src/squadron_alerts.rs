use crate::carrier_discord::{
    get_public_origin, is_valid_carrier_image_url, is_valid_discord_webhook_url,
};
use crate::native_faction::matches_system_name;
use chrono::{DateTime, Utc};
use reqwest::Client;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use sqlx::{MySqlPool, Row};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;

const PINNED_CACHE_TTL: Duration = Duration::from_secs(60);

struct PinnedCache {
    addresses: HashSet<u64>,
    faction_ids: HashSet<u32>,
    expires_at: Option<Instant>,
}

#[derive(Clone)]
pub struct SquadronAlertService {
    pool: MySqlPool,
    http: Client,
    cache: Arc<RwLock<PinnedCache>>,
}

struct SquadronInfo {
    id: u32,
    name: String,
    tag: String,
    avatar_url: String,
    webhook_url: String,
}

struct AlertItem {
    kind: &'static str,
    severity: &'static str,
    summary: String,
}

struct SystemSnap {
    system_address: u64,
    name: String,
    controlling_faction: Option<String>,
    factions: Vec<SysFactionRow>,
    conflicts: Vec<ConflictRow>,
    delta_by_faction: HashMap<u32, f64>,
}

struct SysFactionRow {
    faction_id: u32,
    name: String,
    home_system_address: Option<u64>,
    influence: f64,
    state: String,
    active_states: Option<Value>,
}

struct ConflictRow {
    system_name: Option<String>,
    war_type: String,
    status: String,
    faction1_won_days: i32,
    faction2_won_days: i32,
    faction1_name: String,
    faction2_name: String,
}

struct FactionEval {
    faction_id: u32,
    faction_name: String,
    allegiance: Option<String>,
    system_count: usize,
    top_systems: Vec<FacPresRow>,
    alerts: Vec<AlertItem>,
    alert_hash: String,
}

struct FacPresRow {
    system_name: String,
    influence: f64,
    state: String,
}

fn has_state(state: &str, active_states: Option<&Value>, target: &str) -> bool {
    if state == target {
        return true;
    }
    if let Some(arr) = active_states.and_then(|v| v.as_array()) {
        for item in arr {
            let s = item
                .as_str()
                .or_else(|| item.get("State").and_then(|v| v.as_str()));
            if s == Some(target) {
                return true;
            }
        }
    }
    false
}

fn compute_alert_hash(alerts: &[AlertItem]) -> String {
    if alerts.is_empty() {
        return String::new();
    }
    let mut parts: Vec<String> = alerts
        .iter()
        .map(|a| format!("{}:{}", a.kind, a.summary))
        .collect();
    parts.sort();
    let joined = parts.join("|");
    let mut hasher = Sha1::new();
    hasher.update(joined.as_bytes());
    let hex_str = hex::encode(hasher.finalize());
    hex_str[..16.min(hex_str.len())].to_string()
}

fn truncate_field(text: &str, max: usize) -> String {
    if text.is_empty() {
        return "—".to_string();
    }
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut s: String = text.chars().take(max.saturating_sub(3)).collect();
    s.push_str("...");
    s
}

fn capitalize_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        None => "Active".to_string(),
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
    }
}

impl SquadronAlertService {
    pub fn new(pool: MySqlPool, http: Client) -> Self {
        Self {
            pool,
            http,
            cache: Arc::new(RwLock::new(PinnedCache {
                addresses: HashSet::new(),
                faction_ids: HashSet::new(),
                expires_at: None,
            })),
        }
    }

    async fn ensure_pinned_caches(&self) -> (HashSet<u64>, HashSet<u32>) {
        {
            let guard = self.cache.read().await;
            if let Some(exp) = guard.expires_at {
                if Instant::now() < exp {
                    return (guard.addresses.clone(), guard.faction_ids.clone());
                }
            }
        }

        let sys_rows = sqlx::query(
            "SELECT DISTINCT p.system_address
             FROM squadron_pinned_systems p
             JOIN squadrons sq ON sq.id = p.squadron_id
             WHERE sq.discord_webhook_url <> ''",
        )
        .fetch_all(&self.pool)
        .await
        .unwrap_or_default();

        let fac_rows = sqlx::query(
            "SELECT DISTINCT pf.faction_id
             FROM squadron_pinned_factions pf
             JOIN squadrons sq ON sq.id = pf.squadron_id
             WHERE sq.discord_webhook_url <> ''",
        )
        .fetch_all(&self.pool)
        .await
        .unwrap_or_default();

        let addresses: HashSet<u64> = sys_rows
            .iter()
            .filter_map(|r| r.try_get::<u64, _>("system_address").ok())
            .collect();
        let faction_ids: HashSet<u32> = fac_rows
            .iter()
            .filter_map(|r| r.try_get::<u32, _>("faction_id").ok())
            .collect();

        let mut guard = self.cache.write().await;
        guard.addresses = addresses.clone();
        guard.faction_ids = faction_ids.clone();
        guard.expires_at = Some(Instant::now() + PINNED_CACHE_TTL);

        (addresses, faction_ids)
    }

    async fn send_squadron_discord(&self, sq: &SquadronInfo, embed: Value) -> bool {
        if !is_valid_discord_webhook_url(&sq.webhook_url) {
            return false;
        }
        let username = if sq.tag.is_empty() {
            sq.name.clone()
        } else {
            format!("[{}] {}", sq.tag, sq.name)
        };
        let mut payload = json!({
            "username": username,
            "embeds": [embed],
        });
        if is_valid_carrier_image_url(&sq.avatar_url) {
            payload["avatar_url"] = json!(sq.avatar_url.trim());
        }
        match self
            .http
            .post(sq.webhook_url.trim())
            .timeout(Duration::from_secs(8))
            .json(&payload)
            .send()
            .await
        {
            Ok(resp) => resp.status().is_success(),
            Err(_) => false,
        }
    }

    async fn fetch_system_bgs_snapshot(&self, system_address: u64) -> Option<SystemSnap> {
        let sys_row = sqlx::query(
            "SELECT s.system_address, s.name, f.name AS controlling_faction
             FROM systems s
             LEFT JOIN factions f ON f.id = s.controlling_faction_id
             WHERE s.system_address = ?
             LIMIT 1",
        )
        .bind(system_address)
        .fetch_optional(&self.pool)
        .await
        .ok()??;

        let fac_rows = sqlx::query(
            "SELECT fp.faction_id, f.name, f.home_system_address, CAST(fp.influence AS DOUBLE) AS influence, fp.state, fp.active_states
             FROM faction_presence fp
             JOIN factions f ON f.id = fp.faction_id
             WHERE fp.system_address = ?
             ORDER BY fp.influence DESC",
        )
        .bind(system_address)
        .fetch_all(&self.pool)
        .await
        .unwrap_or_default();

        let con_rows = sqlx::query(
            "SELECT c.war_type, c.status, c.faction1_won_days, c.faction2_won_days,
                    f1.name AS faction1_name, f2.name AS faction2_name
             FROM conflicts c
             JOIN factions f1 ON f1.id = c.faction1_id
             JOIN factions f2 ON f2.id = c.faction2_id
             WHERE c.system_address = ?",
        )
        .bind(system_address)
        .fetch_all(&self.pool)
        .await
        .unwrap_or_default();

        let hist_rows = sqlx::query(
            "SELECT faction_id, CAST(influence AS DOUBLE) AS influence
             FROM faction_history
             WHERE system_address = ?
               AND recorded_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 72 HOUR)
             ORDER BY faction_id ASC, recorded_at DESC
             LIMIT 80",
        )
        .bind(system_address)
        .fetch_all(&self.pool)
        .await
        .unwrap_or_default();

        let mut delta_by_faction: HashMap<u32, f64> = HashMap::new();
        let mut seen: HashMap<u32, f64> = HashMap::new();
        for h in hist_rows {
            let fid: u32 = h.try_get("faction_id").unwrap_or(0);
            let inf: f64 = h.try_get("influence").unwrap_or(0.0);
            if let Some(&latest) = seen.get(&fid) {
                delta_by_faction.entry(fid).or_insert_with(|| {
                    ((latest - inf) * 1_000_000.0).round() / 1_000_000.0
                });
            } else {
                seen.insert(fid, inf);
            }
        }

        let factions = fac_rows
            .into_iter()
            .map(|r| SysFactionRow {
                faction_id: r.try_get("faction_id").unwrap_or(0),
                name: r.try_get("name").unwrap_or_default(),
                home_system_address: r.try_get("home_system_address").ok().flatten(),
                influence: r.try_get("influence").unwrap_or(0.0),
                state: r.try_get("state").unwrap_or_else(|_| "None".to_string()),
                active_states: r.try_get("active_states").ok().flatten(),
            })
            .collect();

        let conflicts = con_rows
            .into_iter()
            .map(|r| ConflictRow {
                system_name: None,
                war_type: r.try_get("war_type").unwrap_or_else(|_| "Conflict".to_string()),
                status: r.try_get("status").unwrap_or_else(|_| "active".to_string()),
                faction1_won_days: r.try_get("faction1_won_days").unwrap_or(0),
                faction2_won_days: r.try_get("faction2_won_days").unwrap_or(0),
                faction1_name: r.try_get("faction1_name").unwrap_or_default(),
                faction2_name: r.try_get("faction2_name").unwrap_or_default(),
            })
            .collect();

        Some(SystemSnap {
            system_address: sys_row.try_get("system_address").unwrap_or(system_address),
            name: sys_row.try_get("name").unwrap_or_default(),
            controlling_faction: sys_row.try_get("controlling_faction").ok().flatten(),
            factions,
            conflicts,
            delta_by_faction,
        })
    }

    fn evaluate_system_alerts(
        snap: &SystemSnap,
        watched_faction: &str,
        check_conflicts: bool,
        check_expansion: bool,
        check_retreat: bool,
    ) -> (Vec<AlertItem>, String) {
        let watched_lower = watched_faction.trim().to_lowercase();
        let matches_watched = |name: &str| -> bool {
            watched_lower.is_empty() || name.to_lowercase().contains(&watched_lower)
        };

        let mut alerts = Vec::new();
        let mut active_conflict_factions: HashSet<String> = HashSet::new();

        for c in &snap.conflicts {
            let status_lower = c.status.to_lowercase();
            if status_lower == "ended" || status_lower == "concluded" {
                continue;
            }
            active_conflict_factions.insert(c.faction1_name.to_lowercase());
            active_conflict_factions.insert(c.faction2_name.to_lowercase());
            if !check_conflicts {
                continue;
            }
            if !matches_watched(&c.faction1_name) && !matches_watched(&c.faction2_name) {
                continue;
            }
            let type_label = if c.war_type.is_empty() {
                "Conflict"
            } else {
                &c.war_type
            };
            let status_label = capitalize_first(&c.status);
            alerts.push(AlertItem {
                kind: "conflict",
                severity: if status_lower == "active" {
                    "critical"
                } else {
                    "high"
                },
                summary: format!(
                    "{type_label} ({status_label} {}-{}): {} vs {}",
                    c.faction1_won_days, c.faction2_won_days, c.faction1_name, c.faction2_name
                ),
            });
        }

        for f in &snap.factions {
            if !matches_watched(&f.name) {
                continue;
            }
            let pct = format!("{:.1}%", f.influence * 100.0);

            if check_expansion
                && (f.influence >= 0.7 || has_state(&f.state, f.active_states.as_ref(), "Expansion"))
            {
                let tag = if has_state(&f.state, f.active_states.as_ref(), "Expansion") {
                    "Expansion active"
                } else {
                    "Expansion Watch (>=70%)"
                };
                alerts.push(AlertItem {
                    kind: "expansion",
                    severity: "high",
                    summary: format!("{} at {pct} — {tag}", f.name),
                });
            }

            let is_native = f.home_system_address == Some(snap.system_address)
                || matches_system_name(&f.name, &snap.name);

            if check_retreat
                && !is_native
                && (f.influence <= 0.05 || has_state(&f.state, f.active_states.as_ref(), "Retreat"))
            {
                let tag = if has_state(&f.state, f.active_states.as_ref(), "Retreat") {
                    "Retreat active"
                } else {
                    "Retreat Risk (<=5%)"
                };
                alerts.push(AlertItem {
                    kind: "retreat",
                    severity: "critical",
                    summary: format!("{} at {pct} — {tag}", f.name),
                });
            }

            if !active_conflict_factions.contains(&f.name.to_lowercase()) {
                if let Some(&delta) = snap.delta_by_faction.get(&f.faction_id) {
                    if delta <= -0.05 {
                        alerts.push(AlertItem {
                            kind: "anomaly",
                            severity: "critical",
                            summary: format!(
                                "{} dropped {:.1}% (now {pct}) — Possible BGS Attack",
                                f.name,
                                delta * 100.0
                            ),
                        });
                    }
                }
            }
        }

        let hash = compute_alert_hash(&alerts);
        (alerts, hash)
    }

    async fn evaluate_faction_bgs_alerts(
        &self,
        faction_id: u32,
        check_conflicts: bool,
        check_expansion: bool,
        check_retreat: bool,
    ) -> Option<FactionEval> {
        let fac_row = sqlx::query(
            "SELECT id, name, allegiance, home_system_address
             FROM factions WHERE id = ? LIMIT 1",
        )
        .bind(faction_id)
        .fetch_optional(&self.pool)
        .await
        .ok()??;

        let faction_name: String = fac_row.try_get("name").unwrap_or_default();
        let allegiance: Option<String> = fac_row.try_get("allegiance").ok().flatten();
        let home_sys_addr: Option<u64> = fac_row.try_get("home_system_address").ok().flatten();

        let pres_rows = sqlx::query(
            "SELECT fp.system_address, s.name AS system_name, CAST(fp.influence AS DOUBLE) AS influence, fp.state, fp.active_states
             FROM faction_presence fp
             JOIN systems s ON s.system_address = fp.system_address
             WHERE fp.faction_id = ?
             ORDER BY fp.influence DESC",
        )
        .bind(faction_id)
        .fetch_all(&self.pool)
        .await
        .unwrap_or_default();

        let con_rows = sqlx::query(
            "SELECT s.name AS system_name, c.war_type, c.status,
                    c.faction1_won_days, c.faction2_won_days,
                    f1.name AS faction1_name, f2.name AS faction2_name
             FROM conflicts c
             JOIN systems s ON s.system_address = c.system_address
             JOIN factions f1 ON f1.id = c.faction1_id
             JOIN factions f2 ON f2.id = c.faction2_id
             WHERE c.faction1_id = ? OR c.faction2_id = ?",
        )
        .bind(faction_id)
        .bind(faction_id)
        .fetch_all(&self.pool)
        .await
        .unwrap_or_default();

        let mut alerts = Vec::new();
        if check_conflicts {
            for r in &con_rows {
                let status: String = r.try_get("status").unwrap_or_else(|_| "active".to_string());
                let status_lower = status.to_lowercase();
                if status_lower == "ended" || status_lower == "concluded" {
                    continue;
                }
                let sys_name: String = r.try_get("system_name").unwrap_or_default();
                let war_type: String = r
                    .try_get("war_type")
                    .unwrap_or_else(|_| "Conflict".to_string());
                let w1: i32 = r.try_get("faction1_won_days").unwrap_or(0);
                let w2: i32 = r.try_get("faction2_won_days").unwrap_or(0);
                let f1: String = r.try_get("faction1_name").unwrap_or_default();
                let f2: String = r.try_get("faction2_name").unwrap_or_default();
                alerts.push(AlertItem {
                    kind: "conflict",
                    severity: if status_lower == "active" {
                        "critical"
                    } else {
                        "high"
                    },
                    summary: format!(
                        "{sys_name} — {war_type} ({} {w1}-{w2}): {f1} vs {f2}",
                        capitalize_first(&status)
                    ),
                });
            }
        }

        let mut top_systems = Vec::new();
        let system_count = pres_rows.len();

        for (idx, r) in pres_rows.iter().enumerate() {
            let sys_addr: u64 = r.try_get("system_address").unwrap_or(0);
            let sys_name: String = r.try_get("system_name").unwrap_or_default();
            let inf: f64 = r.try_get("influence").unwrap_or(0.0);
            let state: String = r.try_get("state").unwrap_or_else(|_| "None".to_string());
            let active_states: Option<Value> = r.try_get("active_states").ok().flatten();
            let pct = format!("{:.1}%", inf * 100.0);

            if check_expansion && (inf >= 0.7 || has_state(&state, active_states.as_ref(), "Expansion"))
            {
                let tag = if has_state(&state, active_states.as_ref(), "Expansion") {
                    "Expansion active"
                } else {
                    "Expansion Watch (>=70%)"
                };
                alerts.push(AlertItem {
                    kind: "expansion",
                    severity: "high",
                    summary: format!("{sys_name} at {pct} — {tag}"),
                });
            }

            let is_native = home_sys_addr == Some(sys_addr)
                || matches_system_name(&faction_name, &sys_name);
            if check_retreat
                && !is_native
                && (inf <= 0.05 || has_state(&state, active_states.as_ref(), "Retreat"))
            {
                let tag = if has_state(&state, active_states.as_ref(), "Retreat") {
                    "Retreat active"
                } else {
                    "Retreat Risk (<=5%)"
                };
                alerts.push(AlertItem {
                    kind: "retreat",
                    severity: "critical",
                    summary: format!("{sys_name} at {pct} — {tag}"),
                });
            }

            if idx < 8 {
                top_systems.push(FacPresRow {
                    system_name: sys_name,
                    influence: inf,
                    state,
                });
            }
        }

        let alert_hash = compute_alert_hash(&alerts);
        Some(FactionEval {
            faction_id,
            faction_name,
            allegiance,
            system_count,
            top_systems,
            alerts,
            alert_hash,
        })
    }

    fn build_pinned_system_embed(
        sq: &SquadronInfo,
        watched_faction: &str,
        snap: &SystemSnap,
        alerts: &[AlertItem],
        origin: &str,
    ) -> Value {
        let has_critical = alerts.iter().any(|a| a.severity == "critical");
        let color = if alerts.is_empty() {
            0x22c55e
        } else if has_critical {
            0xd9534f
        } else {
            0xe68a2e
        };

        let top_standings: String = snap
            .factions
            .iter()
            .take(6)
            .map(|f| {
                let state_tag = if !f.state.is_empty() && f.state != "None" {
                    format!(" ({})", f.state)
                } else {
                    String::new()
                };
                format!("• **{}**: {:.1}%{state_tag}", f.name, f.influence * 100.0)
            })
            .collect::<Vec<_>>()
            .join("\n");

        let mut fields = Vec::new();
        if let Some(ref ctrl) = snap.controlling_faction {
            fields.push(json!({ "name": "Controlling Faction", "value": ctrl, "inline": true }));
        }
        if !watched_faction.is_empty() {
            fields.push(json!({ "name": "Watched Faction", "value": watched_faction, "inline": true }));
        }
        let alert_val = if alerts.is_empty() {
            "All clear — no conflict, expansion, or retreat thresholds triggered.".to_string()
        } else {
            alerts
                .iter()
                .map(|a| format!("• **{}**: {}", a.kind.to_uppercase(), a.summary))
                .collect::<Vec<_>>()
                .join("\n")
        };
        fields.push(json!({
            "name": if alerts.is_empty() { "BGS Status".to_string() } else { format!("BGS Alerts ({})", alerts.len()) },
            "value": truncate_field(&alert_val, 1000),
            "inline": false
        }));
        if !top_standings.is_empty() {
            fields.push(json!({
                "name": "Influence Standings",
                "value": truncate_field(&top_standings, 1000),
                "inline": false
            }));
        }

        let footer_text = if sq.tag.is_empty() {
            format!("{} · Pinned System", sq.name)
        } else {
            format!("[{}] {} · Pinned System", sq.tag, sq.name)
        };

        let mut embed = json!({
            "title": if alerts.is_empty() {
                format!("Pinned System Report — {}", snap.name)
            } else {
                format!("BGS Alert — {}", snap.name)
            },
            "url": format!("{origin}/system/{}", snap.system_address),
            "color": color,
            "fields": fields,
            "footer": { "text": footer_text },
            "timestamp": Utc::now().to_rfc3339(),
        });
        if is_valid_carrier_image_url(&sq.avatar_url) {
            embed["thumbnail"] = json!({ "url": sq.avatar_url.trim() });
        }
        embed
    }

    fn build_pinned_faction_embed(sq: &SquadronInfo, eval: &FactionEval, origin: &str) -> Value {
        let has_critical = eval.alerts.iter().any(|a| a.severity == "critical");
        let color = if eval.alerts.is_empty() {
            0x22c55e
        } else if has_critical {
            0xd9534f
        } else {
            0xe68a2e
        };

        let standings: String = eval
            .top_systems
            .iter()
            .map(|s| {
                let state_tag = if !s.state.is_empty() && s.state != "None" {
                    format!(" ({})", s.state)
                } else {
                    String::new()
                };
                format!("• **{}**: {:.1}%{state_tag}", s.system_name, s.influence * 100.0)
            })
            .collect::<Vec<_>>()
            .join("\n");

        let mut fields = vec![json!({
            "name": "Presence",
            "value": format!("{} systems", eval.system_count),
            "inline": true
        })];
        if let Some(ref alg) = eval.allegiance {
            if !alg.is_empty() {
                fields.push(json!({ "name": "Allegiance", "value": alg, "inline": true }));
            }
        }
        let alert_val = if eval.alerts.is_empty() {
            "All clear — no conflict, expansion, or retreat thresholds triggered across watched systems.".to_string()
        } else {
            eval.alerts
                .iter()
                .take(12)
                .map(|a| format!("• **{}**: {}", a.kind.to_uppercase(), a.summary))
                .collect::<Vec<_>>()
                .join("\n")
        };
        fields.push(json!({
            "name": if eval.alerts.is_empty() { "BGS Status".to_string() } else { format!("BGS Alerts ({})", eval.alerts.len()) },
            "value": truncate_field(&alert_val, 1000),
            "inline": false
        }));
        if !standings.is_empty() {
            fields.push(json!({
                "name": "Top Systems",
                "value": truncate_field(&standings, 1000),
                "inline": false
            }));
        }

        let footer_text = if sq.tag.is_empty() {
            format!("{} · Pinned Faction", sq.name)
        } else {
            format!("[{}] {} · Pinned Faction", sq.tag, sq.name)
        };

        let mut embed = json!({
            "title": if eval.alerts.is_empty() {
                format!("Pinned Faction Report — {}", eval.faction_name)
            } else {
                format!("Faction BGS Alert — {}", eval.faction_name)
            },
            "url": format!("{origin}/faction/{}", eval.faction_id),
            "color": color,
            "fields": fields,
            "footer": { "text": footer_text },
            "timestamp": Utc::now().to_rfc3339(),
        });
        if is_valid_carrier_image_url(&sq.avatar_url) {
            embed["thumbnail"] = json!({ "url": sq.avatar_url.trim() });
        }
        embed
    }

    pub async fn check_squadron_pinned_alerts(
        &self,
        system_address: u64,
        updated_faction_ids: Vec<u32>,
    ) {
        let (addresses, faction_ids) = self.ensure_pinned_caches().await;
        let origin = get_public_origin();

        if addresses.contains(&system_address) {
            if let Ok(pin_rows) = sqlx::query(
                "SELECT p.id, p.watched_faction, p.alert_conflicts, p.alert_expansion, p.alert_retreat, p.last_alert_hash,
                        sq.id AS sq_id, sq.name AS sq_name, sq.tag AS sq_tag,
                        sq.avatar_url AS sq_avatar_url, sq.discord_webhook_url AS sq_webhook_url
                 FROM squadron_pinned_systems p
                 JOIN squadrons sq ON sq.id = p.squadron_id
                 WHERE p.system_address = ? AND sq.discord_webhook_url <> ''",
            )
            .bind(system_address)
            .fetch_all(&self.pool)
            .await
            {
                if !pin_rows.is_empty() {
                    if let Some(snap) = self.fetch_system_bgs_snapshot(system_address).await {
                        for pin in pin_rows {
                            let pin_id: u32 = pin.try_get("id").unwrap_or(0);
                            let watched: String = pin
                                .try_get::<Option<String>, _>("watched_faction")
                                .unwrap_or(None)
                                .unwrap_or_default();
                            let c_conf: bool = pin.try_get::<i8, _>("alert_conflicts").unwrap_or(1) != 0;
                            let c_exp: bool = pin.try_get::<i8, _>("alert_expansion").unwrap_or(1) != 0;
                            let c_ret: bool = pin.try_get::<i8, _>("alert_retreat").unwrap_or(1) != 0;
                            let last_hash: String = pin
                                .try_get::<Option<String>, _>("last_alert_hash")
                                .unwrap_or(None)
                                .unwrap_or_default();

                            let (alerts, hash) =
                                Self::evaluate_system_alerts(&snap, &watched, c_conf, c_exp, c_ret);
                            if alerts.is_empty() {
                                if !last_hash.is_empty() {
                                    let _ = sqlx::query(
                                        "UPDATE squadron_pinned_systems SET last_alert_hash = '' WHERE id = ?",
                                    )
                                    .bind(pin_id)
                                    .execute(&self.pool)
                                    .await;
                                }
                                continue;
                            }
                            if hash == last_hash {
                                continue;
                            }

                            let sq = SquadronInfo {
                                id: pin.try_get("sq_id").unwrap_or(0),
                                name: pin.try_get("sq_name").unwrap_or_default(),
                                tag: pin
                                    .try_get::<Option<String>, _>("sq_tag")
                                    .unwrap_or(None)
                                    .unwrap_or_default(),
                                avatar_url: pin
                                    .try_get::<Option<String>, _>("sq_avatar_url")
                                    .unwrap_or(None)
                                    .unwrap_or_default(),
                                webhook_url: pin.try_get("sq_webhook_url").unwrap_or_default(),
                            };
                            let embed =
                                Self::build_pinned_system_embed(&sq, &watched, &snap, &alerts, &origin);
                            if self.send_squadron_discord(&sq, embed).await {
                                let _ = sqlx::query(
                                    "UPDATE squadron_pinned_systems
                                     SET last_alert_hash = ?, last_alerted_at = NOW(3)
                                     WHERE id = ?",
                                )
                                .bind(&hash)
                                .bind(pin_id)
                                .execute(&self.pool)
                                .await;
                            }
                        }
                    }
                }
            }
        }

        let matching: Vec<u32> = updated_faction_ids
            .into_iter()
            .filter(|id| faction_ids.contains(id))
            .collect();
        if !matching.is_empty() {
            let ph = matching.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
            let sql = format!(
                "SELECT pf.id, pf.faction_id, pf.alert_conflicts, pf.alert_expansion, pf.alert_retreat, pf.last_alert_hash,
                        sq.id AS sq_id, sq.name AS sq_name, sq.tag AS sq_tag,
                        sq.avatar_url AS sq_avatar_url, sq.discord_webhook_url AS sq_webhook_url
                 FROM squadron_pinned_factions pf
                 JOIN squadrons sq ON sq.id = pf.squadron_id
                 WHERE pf.faction_id IN ({ph}) AND sq.discord_webhook_url <> ''"
            );
            let mut q = sqlx::query(&sql);
            for id in &matching {
                q = q.bind(id);
            }
            if let Ok(fac_pins) = q.fetch_all(&self.pool).await {
                for pin in fac_pins {
                    let pin_id: u32 = pin.try_get("id").unwrap_or(0);
                    let fid: u32 = pin.try_get("faction_id").unwrap_or(0);
                    let c_conf: bool = pin.try_get::<i8, _>("alert_conflicts").unwrap_or(1) != 0;
                    let c_exp: bool = pin.try_get::<i8, _>("alert_expansion").unwrap_or(1) != 0;
                    let c_ret: bool = pin.try_get::<i8, _>("alert_retreat").unwrap_or(1) != 0;
                    let last_hash: String = pin
                        .try_get::<Option<String>, _>("last_alert_hash")
                        .unwrap_or(None)
                        .unwrap_or_default();

                    let Some(eval) = self
                        .evaluate_faction_bgs_alerts(fid, c_conf, c_exp, c_ret)
                        .await
                    else {
                        continue;
                    };
                    if eval.alerts.is_empty() {
                        if !last_hash.is_empty() {
                            let _ = sqlx::query(
                                "UPDATE squadron_pinned_factions SET last_alert_hash = '' WHERE id = ?",
                            )
                            .bind(pin_id)
                            .execute(&self.pool)
                            .await;
                        }
                        continue;
                    }
                    if eval.alert_hash == last_hash {
                        continue;
                    }

                    let sq = SquadronInfo {
                        id: pin.try_get("sq_id").unwrap_or(0),
                        name: pin.try_get("sq_name").unwrap_or_default(),
                        tag: pin
                            .try_get::<Option<String>, _>("sq_tag")
                            .unwrap_or(None)
                            .unwrap_or_default(),
                        avatar_url: pin
                            .try_get::<Option<String>, _>("sq_avatar_url")
                            .unwrap_or(None)
                            .unwrap_or_default(),
                        webhook_url: pin.try_get("sq_webhook_url").unwrap_or_default(),
                    };
                    let embed = Self::build_pinned_faction_embed(&sq, &eval, &origin);
                    if self.send_squadron_discord(&sq, embed).await {
                        let _ = sqlx::query(
                            "UPDATE squadron_pinned_factions
                             SET last_alert_hash = ?, last_alerted_at = NOW(3)
                             WHERE id = ?",
                        )
                        .bind(&eval.alert_hash)
                        .bind(pin_id)
                        .execute(&self.pool)
                        .await;
                    }
                }
            }
        }
    }

    pub async fn dispatch_all_squadron_tick_digests(&self, tick_date: DateTime<Utc>) {
        let sq_rows = match sqlx::query(
            "SELECT id, name, tag, avatar_url, discord_webhook_url
             FROM squadrons
             WHERE discord_webhook_url <> '' AND discord_tick_digest = 1",
        )
        .fetch_all(&self.pool)
        .await
        {
            Ok(r) => r,
            Err(e) => {
                eprintln!("[SquadronAlerts] Failed fetching tick digest squadrons: {e}");
                return;
            }
        };

        let origin = get_public_origin();
        for row in sq_rows {
            let sq = SquadronInfo {
                id: row.try_get("id").unwrap_or(0),
                name: row.try_get("name").unwrap_or_default(),
                tag: row
                    .try_get::<Option<String>, _>("tag")
                    .unwrap_or(None)
                    .unwrap_or_default(),
                avatar_url: row
                    .try_get::<Option<String>, _>("avatar_url")
                    .unwrap_or(None)
                    .unwrap_or_default(),
                webhook_url: row.try_get("discord_webhook_url").unwrap_or_default(),
            };

            let fac_pins = sqlx::query(
                "SELECT faction_id, alert_conflicts, alert_expansion, alert_retreat
                 FROM squadron_pinned_factions WHERE squadron_id = ? ORDER BY faction_name ASC LIMIT 25",
            )
            .bind(sq.id)
            .fetch_all(&self.pool)
            .await
            .unwrap_or_default();

            let sys_pins = sqlx::query(
                "SELECT system_address, watched_faction, alert_conflicts, alert_expansion, alert_retreat
                 FROM squadron_pinned_systems WHERE squadron_id = ? ORDER BY system_name ASC LIMIT 25",
            )
            .bind(sq.id)
            .fetch_all(&self.pool)
            .await
            .unwrap_or_default();

            let mut fields = Vec::new();
            let mut alert_count = 0usize;
            let mut has_critical = false;
            let mut valid_facs = 0usize;
            let mut valid_sys = 0usize;

            for pin in &fac_pins {
                let fid: u32 = pin.try_get("faction_id").unwrap_or(0);
                let c_conf = pin.try_get::<i8, _>("alert_conflicts").unwrap_or(1) != 0;
                let c_exp = pin.try_get::<i8, _>("alert_expansion").unwrap_or(1) != 0;
                let c_ret = pin.try_get::<i8, _>("alert_retreat").unwrap_or(1) != 0;
                if let Some(eval) = self
                    .evaluate_faction_bgs_alerts(fid, c_conf, c_exp, c_ret)
                    .await
                {
                    valid_facs += 1;
                    alert_count += eval.alerts.len();
                    if eval.alerts.iter().any(|a| a.severity == "critical") {
                        has_critical = true;
                    }
                    let mut lines: Vec<String> = eval
                        .top_systems
                        .iter()
                        .take(6)
                        .map(|s| {
                            let st = if !s.state.is_empty() && s.state != "None" {
                                format!(" ({})", s.state)
                            } else {
                                String::new()
                            };
                            format!("• **{}**: {:.1}%{st}", s.system_name, s.influence * 100.0)
                        })
                        .collect();
                    for a in eval.alerts.iter().take(4) {
                        lines.push(format!("⚠ **{}**: {}", a.kind.to_uppercase(), a.summary));
                    }
                    let val = if lines.is_empty() {
                        "No presence data recorded.".to_string()
                    } else {
                        truncate_field(&lines.join("\n"), 1000)
                    };
                    fields.push(json!({
                        "name": format!("Faction · {} ({} sys)", eval.faction_name, eval.system_count),
                        "value": val,
                        "inline": false
                    }));
                }
            }

            for pin in &sys_pins {
                let saddr: u64 = pin.try_get("system_address").unwrap_or(0);
                let watched: String = pin
                    .try_get::<Option<String>, _>("watched_faction")
                    .unwrap_or(None)
                    .unwrap_or_default();
                let c_conf = pin.try_get::<i8, _>("alert_conflicts").unwrap_or(1) != 0;
                let c_exp = pin.try_get::<i8, _>("alert_expansion").unwrap_or(1) != 0;
                let c_ret = pin.try_get::<i8, _>("alert_retreat").unwrap_or(1) != 0;
                if let Some(snap) = self.fetch_system_bgs_snapshot(saddr).await {
                    valid_sys += 1;
                    let (alerts, _) =
                        Self::evaluate_system_alerts(&snap, &watched, c_conf, c_exp, c_ret);
                    alert_count += alerts.len();
                    if alerts.iter().any(|a| a.severity == "critical") {
                        has_critical = true;
                    }
                    let mut lines: Vec<String> = snap
                        .factions
                        .iter()
                        .take(6)
                        .map(|f| {
                            let st = if !f.state.is_empty() && f.state != "None" {
                                format!(" ({})", f.state)
                            } else {
                                String::new()
                            };
                            format!("• **{}**: {:.1}%{st}", f.name, f.influence * 100.0)
                        })
                        .collect();
                    for a in alerts.iter().take(4) {
                        lines.push(format!("⚠ **{}**: {}", a.kind.to_uppercase(), a.summary));
                    }
                    let val = if lines.is_empty() {
                        "No faction standings recorded.".to_string()
                    } else {
                        truncate_field(&lines.join("\n"), 1000)
                    };
                    let suffix = if watched.is_empty() {
                        String::new()
                    } else {
                        format!(" ({watched})")
                    };
                    fields.push(json!({
                        "name": format!("System · {}{suffix}", snap.name),
                        "value": val,
                        "inline": false
                    }));
                }
            }

            if valid_facs + valid_sys == 0 {
                continue;
            }

            if fields.len() > 24 {
                let extra = fields.len() - 23;
                fields.truncate(23);
                fields.push(json!({
                    "name": "Additional Pinned Targets",
                    "value": format!("+{extra} more pinned items available on the dashboard."),
                    "inline": false
                }));
            }

            let color = if alert_count == 0 {
                0x22c55e
            } else if has_critical {
                0xd9534f
            } else {
                0xe68a2e
            };
            let title_prefix = if sq.tag.is_empty() {
                sq.name.clone()
            } else {
                format!("[{}] {}", sq.tag, sq.name)
            };
            let mut embed = json!({
                "title": format!("BGS Tick Report — {title_prefix}"),
                "description": format!(
                    "Tick confirmed <t:{}:R> · {valid_facs} faction(s) · {valid_sys} system(s) · {alert_count} active alert(s)",
                    tick_date.timestamp()
                ),
                "url": format!("{origin}/dashboard"),
                "color": color,
                "fields": fields,
                "footer": { "text": "Ornis Combined BGS Digest" },
                "timestamp": Utc::now().to_rfc3339(),
            });
            if is_valid_carrier_image_url(&sq.avatar_url) {
                embed["thumbnail"] = json!({ "url": sq.avatar_url.trim() });
            }
            self.send_squadron_discord(&sq, embed).await;
        }
    }
}
