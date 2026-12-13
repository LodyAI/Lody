use super::{json_to_loro_value, loro_to_json};
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro::{LoroList, LoroMap, LoroValue, ValueOrContainer};
use serde_json::{Value, json};

fn loro_map_str(map: &LoroMap, key: &str) -> Option<String> {
    match map.get(key) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) => Some(s.to_string()),
        _ => None,
    }
}

fn item_is_system_notice(item: &Value, notice_name: &str) -> bool {
    item.get("type").and_then(Value::as_str) == Some("system_notice")
        && item.get("name").and_then(Value::as_str) == Some(notice_name)
}

fn json_entry_has_system_notice(entry: &Value, notice_name: &str) -> bool {
    entry.get("role").and_then(Value::as_str) == Some("system")
        && entry
            .get("items")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item_is_system_notice(item, notice_name))
            })
}

fn loro_map_has_system_notice(map: &LoroMap, notice_name: &str) -> bool {
    if loro_map_str(map, "role").as_deref() != Some("system") {
        return false;
    }
    match map.get("items") {
        Some(ValueOrContainer::Container(c)) => {
            let Ok(items) = c.into_list() else {
                return false;
            };
            for idx in 0..items.len() {
                let matched = match items.get(idx) {
                    Some(ValueOrContainer::Container(ic)) => ic.into_map().ok().is_some_and(|im| {
                        loro_map_str(&im, "type").as_deref() == Some("system_notice")
                            && loro_map_str(&im, "name").as_deref() == Some(notice_name)
                    }),
                    Some(ValueOrContainer::Value(v)) => {
                        item_is_system_notice(&loro_to_json(&v), notice_name)
                    }
                    None => false,
                };
                if matched {
                    return true;
                }
            }
            false
        }
        Some(ValueOrContainer::Value(v)) => {
            matches!(loro_to_json(&v), Value::Array(items) if items.iter().any(|item| item_is_system_notice(item, notice_name)))
        }
        None => false,
    }
}

fn normalized_optional_id(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

pub(super) fn roost_system_notice_exists(
    entries: &[Value],
    notice_id: &str,
    user_turn_id: Option<&str>,
    notice_name: &str,
) -> bool {
    if entries
        .iter()
        .any(|e| e.get("id").and_then(Value::as_str) == Some(notice_id))
    {
        return true;
    }
    let Some(uid) = normalized_optional_id(user_turn_id) else {
        return false;
    };
    if entries.iter().any(|e| {
        e.get("userTurnId").and_then(Value::as_str) == Some(uid)
            && json_entry_has_system_notice(e, notice_name)
    }) {
        return true;
    }
    let Some(user_idx) = entries.iter().rposition(|e| {
        e.get("role").and_then(Value::as_str) == Some("user")
            && e.get("id").and_then(Value::as_str) == Some(uid)
    }) else {
        return false;
    };
    for next in &entries[(user_idx + 1)..] {
        if next.get("role").and_then(Value::as_str) == Some("user") {
            break;
        }
        if json_entry_has_system_notice(next, notice_name) {
            return true;
        }
    }
    false
}

/// Checks whether an identical system notice already exists for `notice_id` or within the
/// `user_turn_id` turn slice, and computes the slice insertion index before any later user turn.
pub(super) fn loro_system_notice_duplicate_or_insert_pos(
    history: &LoroList,
    notice_id: &str,
    user_turn_id: Option<&str>,
    notice_name: &str,
) -> (bool, Option<usize>) {
    let uid = normalized_optional_id(user_turn_id);
    let mut user_idx: Option<usize> = None;
    let len = history.len();
    for idx in 0..len {
        let Some(ValueOrContainer::Container(c)) = history.get(idx) else {
            continue;
        };
        let Ok(map) = c.into_map() else {
            continue;
        };
        let id = loro_map_str(&map, "id");
        if id.as_deref() == Some(notice_id) {
            return (true, None);
        }
        let Some(target_uid) = uid else {
            continue;
        };
        if loro_map_str(&map, "role").as_deref() == Some("user")
            && id.as_deref() == Some(target_uid)
        {
            user_idx = Some(idx);
        } else if loro_map_str(&map, "userTurnId").as_deref() == Some(target_uid)
            && loro_map_has_system_notice(&map, notice_name)
        {
            return (true, None);
        }
    }
    let Some(start_idx) = user_idx else {
        return (false, None);
    };
    for idx in (start_idx + 1)..len {
        let Some(ValueOrContainer::Container(c)) = history.get(idx) else {
            continue;
        };
        let Ok(map) = c.into_map() else {
            continue;
        };
        if loro_map_str(&map, "role").as_deref() == Some("user") {
            return (false, Some(idx));
        }
        if loro_map_has_system_notice(&map, notice_name) {
            return (true, None);
        }
    }
    (false, None)
}

pub(super) fn build_system_notice_json(
    notice_id: &str,
    user_turn_id: Option<&str>,
    timestamp: &str,
    name: &str,
    meta: &Value,
) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("id".to_string(), json!(notice_id));
    obj.insert("role".to_string(), json!("system"));
    if let Some(uid) = normalized_optional_id(user_turn_id) {
        obj.insert("userTurnId".to_string(), json!(uid));
    }
    obj.insert("timestamp".to_string(), json!(timestamp));
    obj.insert("fileDiff".to_string(), json!([]));
    obj.insert(
        "items".to_string(),
        json!([{
            "type": "system_notice",
            "name": name,
            "meta": meta,
        }]),
    );
    Value::Object(obj)
}

pub(super) fn write_loro_system_notice_map(
    history: &LoroList,
    insert_at: Option<usize>,
    notice_id: &str,
    user_turn_id: Option<&str>,
    timestamp: &str,
    name: &str,
    meta: &Value,
) -> PortResult<()> {
    let map = match insert_at {
        Some(idx) => history.insert_container(idx, LoroMap::new()),
        None => history.push_container(LoroMap::new()),
    }
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    map.insert("id", notice_id)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    map.insert("role", "system")
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    if let Some(uid) = normalized_optional_id(user_turn_id) {
        map.insert("userTurnId", uid)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    }
    map.insert("timestamp", timestamp)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    map.insert_container("fileDiff", LoroList::new())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let items = map
        .insert_container("items", LoroList::new())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let item_map = items
        .push_container(LoroMap::new())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    item_map
        .insert("type", "system_notice")
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    item_map
        .insert("name", name)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    item_map
        .insert("meta", json_to_loro_value(meta))
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    Ok(())
}
