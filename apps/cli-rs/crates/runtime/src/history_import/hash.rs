//! Turn identity shared with the TypeScript importer (`session-data/history-import.ts`).

use serde_json::{Map, Value, json};
use sha2::{Digest as _, Sha256};

/// Version of [`turn_hash`]. Data without a stored version was hashed by the older form.
pub const HASH_VERSION: u64 = 2;
/// Version of stored hashes that name none.
pub(super) const OLDEST_HASH_VERSION: u64 = 1;

/// Fields that differ between imports of one transcript, or that sealing a turn removes.
const VOLATILE_KEYS: [&str; 17] = [
    "toolCallId",
    "content",
    "rawInput",
    "rawOutput",
    "ref",
    "activityKind",
    "permissionRequest",
    "toolName",
    "schedulingTimeZone",
    "turnId",
    "isLatest",
    "startedAt",
    "endedAt",
    "startedAtMs",
    "endedAtMs",
    "startedAtEpochSeconds",
    "endedAtEpochSeconds",
];

pub(super) fn hash_text(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

pub(super) fn turn_hash(turn: &Value) -> String {
    let items: Vec<Value> = turn["items"]
        .as_array()
        .into_iter()
        .flatten()
        .map(canonical_item)
        .collect();
    let mut canonical = json!({
        "role": turn["role"],
        "items": items,
        "plan": turn.get("plan").cloned().unwrap_or_else(|| json!([])),
    });
    numbers_as_javascript(&mut canonical);
    // serde_json maps are ordered by key, which is the order the hash is defined over.
    hash_text(&canonical.to_string())
}

/// Hashes as an earlier import did, to compare with what it stored.
pub(super) fn turn_hash_for(turn: &Value, version: u64) -> Result<String, String> {
    match version {
        HASH_VERSION => Ok(turn_hash(turn)),
        OLDEST_HASH_VERSION => {
            let list = |key: &str| turn.get(key).cloned().unwrap_or_else(|| json!([]));
            let mut whole =
                json!({ "role": turn["role"], "items": list("items"), "plan": list("plan") });
            numbers_as_javascript(&mut whole);
            Ok(hash_text(&whole.to_string()))
        }
        other => Err(format!("Unsupported history hash version: {other}")),
    }
}

fn canonical_item(item: &Value) -> Value {
    let Some(fields) = item.as_object() else {
        return item.clone();
    };
    let pick = |keys: &[&str]| -> Map<String, Value> {
        keys.iter()
            .filter_map(|key| Some(((*key).to_owned(), fields.get(*key)?.clone())))
            .collect()
    };
    Value::Object(match item["type"].as_str() {
        Some("text" | "thought") => pick(&["type", "text"]),
        Some("tool_call") => {
            let mut kept = pick(&["type", "title", "kind", "status", "locations"]);
            if !item["title"].is_string() {
                kept.remove("title");
            }
            kept
        }
        _ => fields
            .iter()
            .filter(|(key, _)| !VOLATILE_KEYS.contains(&key.as_str()))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
    })
}

/// JavaScript has one number type, so a whole number never prints a fraction.
fn numbers_as_javascript(value: &mut Value) {
    match value {
        Value::Number(number) => {
            if let Some(float) = number.as_f64()
                && number.is_f64()
                && float.fract() == 0.0
                && float.abs() < 9e15
            {
                *value = json!(float as i64);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(numbers_as_javascript),
        Value::Object(fields) => fields.values_mut().for_each(numbers_as_javascript),
        _ => {}
    }
}
