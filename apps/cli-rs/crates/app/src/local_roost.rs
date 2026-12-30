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

/// Checks whether a flat session Meta row belongs to the local plaintext owner on `machine`.
/// Rejects deleted, private (`ps1_*` / `visibility: "private"`), fenced (`importFence`),
/// encrypted, mismatched-owner, and malformed rows.
pub fn visible(id: &str, obj: &Map<String, Value>, owner: &str, machine: &str) -> bool {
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
    if !owner_ok
        || obj.get("historyBackend").and_then(Value::as_str) != Some("roost")
        || obj.get("machineId").and_then(Value::as_str) != Some(machine)
    {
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

/// Archived conversations remain readable, including the legacy status representation.
pub fn archived(obj: &Map<String, Value>) -> bool {
    obj.get("isArchived").and_then(Value::as_bool) == Some(true)
        || status_str(obj.get("status")).is_some_and(|s| s.eq_ignore_ascii_case("archived"))
}
