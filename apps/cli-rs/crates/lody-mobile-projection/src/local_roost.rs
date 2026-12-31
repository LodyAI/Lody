//! Ownership policy shared by local Desktop reads and daemon turn admission.
//! Keep this check independent of the caller's cached list or selection.
use serde_json::{Map, Value};

fn is_optional_bool_false(val: Option<&Value>) -> bool {
    matches!(val, None | Some(Value::Null) | Some(Value::Bool(false)))
}

fn is_optional_bool(val: Option<&Value>) -> bool {
    matches!(val, None | Some(Value::Null) | Some(Value::Bool(_)))
}

fn is_optional_str(val: Option<&Value>) -> bool {
    matches!(val, None | Some(Value::Null) | Some(Value::String(_)))
}

fn is_optional_ts(val: Option<&Value>) -> bool {
    matches!(
        val,
        None | Some(Value::Null) | Some(Value::String(_)) | Some(Value::Number(_))
    )
}

pub fn status_str(val: Option<&Value>) -> Option<&str> {
    match val {
        Some(Value::String(s)) => Some(s.trim()).filter(|s| !s.is_empty()),
        Some(Value::Object(obj)) => obj
            .get("type")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        _ => None,
    }
}

fn visible_for_backend(
    id: &str,
    obj: &Map<String, Value>,
    owner: &str,
    machine: &str,
    allow_loro: bool,
) -> bool {
    let id_trimmed = id.trim();
    if id_trimmed.is_empty()
        || owner.trim().is_empty()
        || machine.trim().is_empty()
        || id_trimmed.starts_with("ps1_")
    {
        return false;
    }
    if let Some(meta_id) = obj.get("id")
        && !meta_id.is_null()
        && meta_id.as_str() != Some(id)
    {
        return false;
    }
    let owner_ok = match (obj.get("userId"), obj.get("ownerUserId")) {
        (Some(Value::String(u)), None | Some(Value::Null)) => u == owner,
        (Some(Value::String(u)), Some(Value::String(ou))) => u == owner && ou == owner,
        _ => false,
    };
    let backend_ok = match obj.get("historyBackend").and_then(Value::as_str) {
        Some("roost") => true,
        Some("loro") => allow_loro,
        _ => false,
    };
    if !owner_ok || !backend_ok || obj.get("machineId").and_then(Value::as_str) != Some(machine) {
        return false;
    }
    if !is_optional_bool_false(obj.get("deleted"))
        || !is_optional_bool_false(obj.get("isDeleted"))
        || obj.get("importFence").is_some_and(|v| !v.is_null())
        || !is_optional_bool_false(obj.get("encrypted"))
        || !is_optional_bool_false(obj.get("isPrivate"))
        || !is_optional_bool_false(obj.get("private"))
    {
        return false;
    }
    match obj.get("contentMode") {
        None | Some(Value::Null) => {}
        Some(Value::String(mode)) if mode == "plaintext" => {}
        Some(_) => return false,
    }
    match obj.get("visibility") {
        None | Some(Value::Null) => {}
        Some(Value::String(v))
            if matches!(v.as_str(), "workspace" | "public" | "shared" | "team") => {}
        Some(_) => return false,
    }
    if !is_optional_bool(obj.get("isArchived"))
        || !is_optional_str(obj.get("title"))
        || !is_optional_str(obj.get("parentSessionId"))
        || !is_optional_str(obj.get("parentConversationId"))
        || !is_optional_str(obj.get("processingUserMsgId"))
        || !matches!(
            obj.get("project"),
            None | Some(Value::Null) | Some(Value::Object(_))
        )
        || !matches!(
            obj.get("status"),
            None | Some(Value::Null) | Some(Value::String(_)) | Some(Value::Object(_))
        )
        || !is_optional_ts(obj.get("createdAt"))
        || !is_optional_ts(obj.get("updatedAt"))
        || !is_optional_ts(obj.get("lastMessageAt"))
        || !is_optional_ts(obj.get("lastActivityAt"))
        || !is_optional_ts(obj.get("lastRunningSeen"))
    {
        return false;
    }
    if status_str(obj.get("status")).is_some_and(|s| s.eq_ignore_ascii_case("deleted")) {
        return false;
    }
    true
}

/// Checks whether a flat session Meta row belongs to the local plaintext owner on `machine`
/// with explicit `historyBackend: "roost"`.
/// Rejects deleted, private (`ps1_*` / `visibility: "private"`), fenced (`importFence`),
/// encrypted, mismatched-owner, and malformed rows.
pub fn visible(id: &str, obj: &Map<String, Value>, owner: &str, machine: &str) -> bool {
    visible_for_backend(id, obj, owner, machine, false)
}

/// Checks whether a flat session Meta row belongs to the local plaintext owner on `machine`
/// for read-only history projection, allowing explicit `historyBackend: "roost"` or `"loro"`.
/// Missing, null, or unknown `historyBackend` values remain rejected, along with all other
/// ownership, privacy, fencing, deletion, and shape checks enforced by [`visible`].
pub fn visible_history(id: &str, obj: &Map<String, Value>, owner: &str, machine: &str) -> bool {
    visible_for_backend(id, obj, owner, machine, true)
}

/// Archived conversations remain readable, including the legacy status representation.
pub fn archived(obj: &Map<String, Value>) -> bool {
    obj.get("isArchived").and_then(Value::as_bool) == Some(true)
        || status_str(obj.get("status")).is_some_and(|s| s.eq_ignore_ascii_case("archived"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base() -> Map<String, Value> {
        json!({
            "userId": "local:owner",
            "machineId": "m-1",
            "historyBackend": "roost",
            "status": { "type": "idle" },
            "isArchived": false,
        })
        .as_object()
        .expect("base meta")
        .clone()
    }

    #[test]
    fn visible_stays_roost_only_while_visible_history_allows_explicit_loro() {
        let roost = base();
        assert!(visible("s-1", &roost, "local:owner", "m-1"));
        assert!(visible_history("s-1", &roost, "local:owner", "m-1"));

        let mut loro = base();
        loro.insert("historyBackend".into(), json!("loro"));
        assert!(!visible("s-1", &loro, "local:owner", "m-1"));
        assert!(visible_history("s-1", &loro, "local:owner", "m-1"));

        let mut missing = base();
        missing.remove("historyBackend");
        assert!(!visible("s-1", &missing, "local:owner", "m-1"));
        assert!(!visible_history("s-1", &missing, "local:owner", "m-1"));

        for bad_backend in [
            Value::Null,
            json!(""),
            json!("LORO"),
            json!("ROOST"),
            json!("other"),
            json!(42),
            json!(true),
        ] {
            let mut row = base();
            row.insert("historyBackend".into(), bad_backend);
            assert!(!visible("s-1", &row, "local:owner", "m-1"));
            assert!(!visible_history("s-1", &row, "local:owner", "m-1"));
        }

        // Loro rows still enforce every owner, privacy, fence, deletion, and shape check.
        assert!(!visible_history("", &loro, "local:owner", "m-1"));
        assert!(!visible_history("ps1_secret", &loro, "local:owner", "m-1"));
        assert!(!visible_history("s-1", &loro, "local:other", "m-1"));
        assert!(!visible_history("s-1", &loro, "local:owner", "m-other"));
        for (key, value) in [
            ("id", json!("s-other")),
            ("ownerUserId", json!("local:other")),
            ("deleted", json!(true)),
            ("isDeleted", json!(true)),
            ("importFence", json!({ "workspaceId": "ws-1" })),
            ("encrypted", json!(true)),
            ("contentMode", json!("e2ee")),
            ("visibility", json!("private")),
            ("isPrivate", json!(true)),
            ("private", json!(true)),
            ("status", json!("deleted")),
            ("isArchived", json!("false")),
            ("project", json!("invalid")),
            ("createdAt", json!(true)),
        ] {
            let mut bad = loro.clone();
            bad.insert(key.into(), value);
            assert!(
                !visible_history("s-1", &bad, "local:owner", "m-1"),
                "expected visible_history to reject {key}"
            );
        }
    }
}
