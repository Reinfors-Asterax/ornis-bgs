use chrono::{DateTime, Utc};
use regex::Regex;
use reqwest::Client;
use serde_json::{json, Value};
use sqlx::{MySqlPool, Row};
use std::env;
use std::sync::OnceLock;
use std::time::Duration;

const ARRIVAL_DELAY_SECS: i64 = 75 + 25; // 1m 15s jump + 25s grace

fn webhook_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^https://(?:discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)/api/webhooks/\d+/[A-Za-z0-9._-]+$")
            .unwrap()
    })
}

pub fn is_valid_discord_webhook_url(url: &str) -> bool {
    webhook_regex().is_match(url.trim())
}

pub fn is_valid_carrier_image_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.len() > 500 {
        return false;
    }
    trimmed.starts_with("https://") && trimmed.len() > 8
}

pub fn get_public_origin() -> String {
    let configured = env::var("PUBLIC_URL")
        .or_else(|_| env::var("APP_URL"))
        .unwrap_or_default();
    let trimmed = configured.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return trimmed.trim_end_matches('/').to_string();
    }
    "https://ornis.asterax.xyz".to_string()
}

fn docking_label(code: &str) -> &str {
    match code {
        "all" => "All",
        "squadronfriends" => "Squadron & Friends",
        "squadron" => "Squadron Only",
        "friends" => "Friends Only",
        "none" => "None (Closed)",
        "" => "All",
        other => other,
    }
}

pub fn arrival_alert_enabled(discord_alerts: Option<&Value>, legacy_notify_jumps: i8) -> bool {
    let jump_default = legacy_notify_jumps != 0;
    if let Some(obj) = discord_alerts.and_then(|v| v.as_object()) {
        if let Some(val) = obj.get("arrival") {
            return val.as_bool().unwrap_or(jump_default);
        }
    }
    jump_default
}

fn parse_iso_epoch_seconds(value: &str) -> Option<i64> {
    let trimmed = value.trim();
    if trimmed.len() < 16 || trimmed.as_bytes().get(10) != Some(&b'T') {
        return None;
    }
    DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .map(|dt| dt.timestamp())
}

fn url_encode_simple(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub async fn send_discord_embed(http: &Client, webhook_url: &str, embed: Value) -> bool {
    if !is_valid_discord_webhook_url(webhook_url) {
        return false;
    }
    let body = json!({
        "username": "Ornis Fleet Carrier",
        "embeds": [embed],
    });
    match http
        .post(webhook_url.trim())
        .timeout(Duration::from_secs(8))
        .json(&body)
        .send()
        .await
    {
        Ok(resp) => resp.status().is_success(),
        Err(e) => {
            eprintln!("[CarrierArrival] Discord webhook error: {e}");
            false
        }
    }
}

fn build_carrier_arrived_embed(
    callsign: &str,
    display_name: &str,
    commander: &str,
    system_name: &str,
    docking_access: &str,
    public_note: &str,
    image_url: &str,
    confirmed_by_eddn: bool,
    origin: &str,
) -> Value {
    let label = if display_name.is_empty() {
        callsign.to_string()
    } else {
        format!("{callsign} · {display_name}")
    };
    let footer_text = if commander.is_empty() {
        "Ornis Fleet Carrier".to_string()
    } else {
        format!("CMDR {commander}")
    };

    let mut fields = vec![
        json!({
            "name": "Arrived In",
            "value": format!("**{}**", if system_name.is_empty() { "Unknown" } else { system_name }),
            "inline": true
        }),
        json!({
            "name": "Docking",
            "value": docking_label(docking_access),
            "inline": true
        }),
    ];
    if !public_note.is_empty() {
        fields.push(json!({
            "name": "Note",
            "value": public_note,
            "inline": false
        }));
    }

    let desc = if confirmed_by_eddn {
        "Capital class signature confirmed via live EDDN telemetry."
    } else {
        "Capital class signature detected (scheduled arrival completed)."
    };

    let mut embed = json!({
        "title": format!("Carrier Arrived — {label}"),
        "description": desc,
        "url": format!("{origin}/carrier/{}", url_encode_simple(callsign)),
        "color": 0x22c55e,
        "fields": fields,
        "footer": { "text": footer_text },
        "timestamp": Utc::now().to_rfc3339(),
    });

    if is_valid_carrier_image_url(image_url) {
        embed["image"] = json!({ "url": image_url.trim() });
    }
    embed
}

pub async fn confirm_carrier_arrival_from_eddn(
    pool: MySqlPool,
    http: Client,
    market_id: u64,
    system_name: String,
) {
    let sys_trimmed = system_name.trim();
    if sys_trimmed.is_empty() {
        return;
    }

    let row = match sqlx::query(
        "SELECT cs.market_id, cs.display_name, cs.docking_access, cs.jump_destination, cs.jump_eta,
                cs.public_note, cs.discord_webhook_url, cs.discord_notify_jumps, cs.discord_alerts,
                cs.carrier_image_url, u.username AS commander,
                COALESCE(st.name, cc.callsign) AS callsign
         FROM carrier_settings cs
         LEFT JOIN users u ON u.id = cs.user_id
         LEFT JOIN stations st ON st.market_id = cs.market_id
         LEFT JOIN carrier_claims cc ON cc.market_id = cs.market_id
         WHERE cs.market_id = ?
           AND cs.jump_destination <> ''
           AND LOWER(cs.jump_destination) = LOWER(?)
         LIMIT 1",
    )
    .bind(market_id)
    .bind(sys_trimmed)
    .fetch_optional(&pool)
    .await
    {
        Ok(Some(r)) => r,
        Ok(None) => return,
        Err(e) => {
            eprintln!("[CarrierArrival] EDDN confirmation query error: {e}");
            return;
        }
    };

    let jump_dest: String = row.try_get("jump_destination").unwrap_or_default();
    let upd = match sqlx::query(
        "UPDATE carrier_settings
         SET jump_destination = '', jump_eta = ''
         WHERE market_id = ? AND jump_destination = ?",
    )
    .bind(market_id)
    .bind(&jump_dest)
    .execute(&pool)
    .await
    {
        Ok(u) => u,
        Err(e) => {
            eprintln!("[CarrierArrival] EDDN confirmation update error: {e}");
            return;
        }
    };
    if upd.rows_affected() == 0 {
        return;
    }

    let webhook_url: String = row
        .try_get::<Option<String>, _>("discord_webhook_url")
        .unwrap_or(None)
        .unwrap_or_default();
    let legacy_notify: i8 = row.try_get("discord_notify_jumps").unwrap_or(1);
    let alerts_json: Option<Value> = row.try_get("discord_alerts").ok().flatten();

    if !webhook_url.is_empty() && arrival_alert_enabled(alerts_json.as_ref(), legacy_notify) {
        let mid_str = market_id.to_string();
        let fallback_callsign = format!(
            "FC-{}",
            &mid_str[mid_str.len().saturating_sub(6)..]
        );
        let callsign: String = row
            .try_get::<Option<String>, _>("callsign")
            .unwrap_or(None)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_callsign);
        let display_name: String = row
            .try_get::<Option<String>, _>("display_name")
            .unwrap_or(None)
            .unwrap_or_default();
        let commander: String = row
            .try_get::<Option<String>, _>("commander")
            .unwrap_or(None)
            .unwrap_or_default();
        let docking_access: String = row
            .try_get::<Option<String>, _>("docking_access")
            .unwrap_or(None)
            .unwrap_or_else(|| "all".to_string());
        let public_note: String = row
            .try_get::<Option<String>, _>("public_note")
            .unwrap_or(None)
            .unwrap_or_default();
        let image_url: String = row
            .try_get::<Option<String>, _>("carrier_image_url")
            .unwrap_or(None)
            .unwrap_or_default();

        let embed = build_carrier_arrived_embed(
            &callsign,
            &display_name,
            &commander,
            sys_trimmed,
            &docking_access,
            &public_note,
            &image_url,
            true,
            &get_public_origin(),
        );
        send_discord_embed(&http, &webhook_url, embed).await;
    }
}

pub async fn process_due_carrier_arrivals(pool: &MySqlPool, http: &Client, origin: &str) {
    let now_secs = Utc::now().timestamp();
    let rows = match sqlx::query(
        "SELECT cs.market_id, cs.display_name, cs.docking_access, cs.jump_destination, cs.jump_eta,
                cs.public_note, cs.discord_webhook_url, cs.discord_notify_jumps, cs.discord_alerts,
                cs.carrier_image_url, u.username AS commander,
                COALESCE(st.name, cc.callsign) AS callsign
         FROM carrier_settings cs
         LEFT JOIN users u ON u.id = cs.user_id
         LEFT JOIN stations st ON st.market_id = cs.market_id
         LEFT JOIN carrier_claims cc ON cc.market_id = cs.market_id
         WHERE cs.jump_destination <> '' AND cs.jump_eta <> ''",
    )
    .fetch_all(pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[CarrierArrival] Sweep error: {e}");
            return;
        }
    };

    for row in rows {
        let jump_eta: String = row.try_get("jump_eta").unwrap_or_default();
        let Some(dep_epoch) = parse_iso_epoch_seconds(&jump_eta) else {
            continue;
        };
        if now_secs < dep_epoch + ARRIVAL_DELAY_SECS {
            continue;
        }

        let market_id: u64 = row.try_get("market_id").unwrap_or(0);
        let jump_dest: String = row.try_get("jump_destination").unwrap_or_default();

        let upd = match sqlx::query(
            "UPDATE carrier_settings
             SET jump_destination = '', jump_eta = ''
             WHERE market_id = ? AND jump_destination = ? AND jump_eta = ?",
        )
        .bind(market_id)
        .bind(&jump_dest)
        .bind(&jump_eta)
        .execute(pool)
        .await
        {
            Ok(u) => u,
            Err(_) => continue,
        };
        if upd.rows_affected() == 0 {
            continue;
        }

        let mut arrived_sys_name = jump_dest.clone();
        if let Ok(Some(sys_row)) =
            sqlx::query("SELECT system_address, name FROM systems WHERE name = ? LIMIT 1")
                .bind(&jump_dest)
                .fetch_optional(pool)
                .await
        {
            let sys_addr: u64 = sys_row.try_get("system_address").unwrap_or(0);
            if let Ok(name) = sys_row.try_get::<String, _>("name") {
                arrived_sys_name = name;
            }
            let _ = sqlx::query(
                "UPDATE stations SET system_address = ?, updated_at = UTC_TIMESTAMP(3) WHERE market_id = ?",
            )
            .bind(sys_addr)
            .bind(market_id)
            .execute(pool)
            .await;
        }

        let webhook_url: String = row
            .try_get::<Option<String>, _>("discord_webhook_url")
            .unwrap_or(None)
            .unwrap_or_default();
        let legacy_notify: i8 = row.try_get("discord_notify_jumps").unwrap_or(1);
        let alerts_json: Option<Value> = row.try_get("discord_alerts").ok().flatten();

        if !webhook_url.is_empty() && arrival_alert_enabled(alerts_json.as_ref(), legacy_notify) {
            let mid_str = market_id.to_string();
            let fallback_callsign = format!(
                "FC-{}",
                &mid_str[mid_str.len().saturating_sub(6)..]
            );
            let callsign: String = row
                .try_get::<Option<String>, _>("callsign")
                .unwrap_or(None)
                .filter(|s| !s.is_empty())
                .unwrap_or(fallback_callsign);
            let display_name: String = row
                .try_get::<Option<String>, _>("display_name")
                .unwrap_or(None)
                .unwrap_or_default();
            let commander: String = row
                .try_get::<Option<String>, _>("commander")
                .unwrap_or(None)
                .unwrap_or_default();
            let docking_access: String = row
                .try_get::<Option<String>, _>("docking_access")
                .unwrap_or(None)
                .unwrap_or_else(|| "all".to_string());
            let public_note: String = row
                .try_get::<Option<String>, _>("public_note")
                .unwrap_or(None)
                .unwrap_or_default();
            let image_url: String = row
                .try_get::<Option<String>, _>("carrier_image_url")
                .unwrap_or(None)
                .unwrap_or_default();

            let embed = build_carrier_arrived_embed(
                &callsign,
                &display_name,
                &commander,
                &arrived_sys_name,
                &docking_access,
                &public_note,
                &image_url,
                false,
                origin,
            );
            send_discord_embed(http, &webhook_url, embed).await;
        }
    }
}

pub fn start_carrier_arrival_watcher(pool: MySqlPool, http: Client) {
    let origin = get_public_origin();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        loop {
            interval.tick().await;
            process_due_carrier_arrivals(&pool, &http, &origin).await;
        }
    });
}
