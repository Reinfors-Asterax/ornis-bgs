use serde_json::Value;

pub fn matches_system_name(faction_name: &str, system_name: &str) -> bool {
    let sys = system_name.trim();
    if faction_name.is_empty() || sys.len() < 2 {
        return false;
    }
    let f_lower = faction_name.to_lowercase();
    let s_lower = sys.to_lowercase();
    let f_bytes = f_lower.as_bytes();
    let s_len = s_lower.len();

    let mut search_from = 0;
    while let Some(rel_idx) = f_lower[search_from..].find(&s_lower) {
        let start = search_from + rel_idx;
        let end = start + s_len;
        let left_ok = start == 0 || !f_bytes[start - 1].is_ascii_alphanumeric();
        let right_ok = end == f_bytes.len() || !f_bytes[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return true;
        }
        search_from = start + 1;
    }
    false
}

fn value_has_retreat(arr: Option<&Vec<Value>>) -> bool {
    let Some(items) = arr else { return false };
    for item in items {
        if let Some(s) = item.as_str() {
            if s.eq_ignore_ascii_case("retreat") {
                return true;
            }
        } else if let Some(obj) = item.as_object() {
            if let Some(s) = obj
                .get("State")
                .or_else(|| obj.get("state"))
                .and_then(|v| v.as_str())
            {
                if s.eq_ignore_ascii_case("retreat") {
                    return true;
                }
            }
        }
    }
    false
}

pub fn has_retreat_state(
    state: Option<&str>,
    active_states: Option<&Vec<Value>>,
    pending_states: Option<&Vec<Value>>,
) -> bool {
    if let Some(s) = state {
        if s.eq_ignore_ascii_case("retreat") {
            return true;
        }
    }
    value_has_retreat(active_states) || value_has_retreat(pending_states)
}
