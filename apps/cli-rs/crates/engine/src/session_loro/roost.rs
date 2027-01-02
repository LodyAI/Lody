use super::{LoroEngineHub, map_v2_err, wire_to_value};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_engine::{ClientRequest, RepoError, RoomKey, RoomKind, RpcResult};
use loro_repo_types::{
    RoostBatchWrite, RoostBatchWriteOp, RoostErrorKind, RoostParentRef, RoostPathSegment,
    RoostQuery,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};

#[path = "roost_cas.rs"]
mod roost_cas;
#[path = "roost_copy.rs"]
mod roost_copy;
#[path = "roost_index.rs"]
mod roost_index;
#[path = "roost_repair.rs"]
mod roost_repair;
#[path = "roost_tail.rs"]
mod roost_tail;

#[cfg(test)]
pub(in crate::session_loro) use roost_cas::roost_test_update_entry_with_after_read_hook;
pub(in crate::session_loro) use roost_cas::{
    retry_roost_locked_write, roost_promote_pending_apply_user_turn_locked,
    roost_update_entry_by_id_locked,
};
pub(crate) use roost_copy::roost_copy_history;
pub(crate) use roost_index::ReplyBackfillRegistry;
pub(in crate::session_loro) use roost_repair::repair_roost_user_turn_status_if_matches;
#[cfg(test)]
pub(in crate::session_loro) use roost_repair::roost_test_take_projection_count;
pub(crate) use roost_repair::{
    RoostPendingDelta, enter_projection_reason, roost_has_completed_assistant_ended_at,
    roost_read_event_cursor, roost_read_pending_delta,
};
#[cfg(test)]
pub(in crate::session_loro) use roost_repair::{
    roost_test_append_cancel_state_with_owner, roost_test_create_turn_with_owner,
    roost_test_edit_turn_at_seq, roost_test_repair_with_after_read_hook,
    roost_test_repair_with_conditional_write_override,
};
pub(in crate::session_loro) use roost_tail::roost_replace_tail_locked;

pub(crate) struct RoostStoredEntry {
    pub(crate) roost_turn_id: String,
    pub(crate) entry: Value,
}

pub(super) const ROOST_READ_PAGE_LIMIT: usize = 256;
const MAX_STREAM_ID_BYTES: usize = 512;
const MAX_IDENTITY_TEXT_BYTES: usize = 1024;
const MAX_SUPERSESSION_TARGETS: usize = 4096;

fn is_valid_space_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_alphanumeric() || first == b'-') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

fn is_valid_session_segment(id: &str) -> bool {
    !id.is_empty()
        && id.bytes().all(|b| (0x21..=0x7e).contains(&b))
        && !id.contains(':')
        && !id.contains('/')
        && !id.contains("..")
}

/// Canonical Roost session history room key (`{workspaceId}:sh:{sessionId}`).
pub(super) fn canonical_roost_room(
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<RoomKey> {
    if !is_valid_space_id(&workspace_id.0) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid Loro Streams workspaceId: {:?}", workspace_id.0),
        ));
    }
    if !is_valid_session_segment(session_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid Loro Streams sessionId: {session_id:?}"),
        ));
    }
    let stream_id = format!("{}:sh:{session_id}", workspace_id.0);
    if stream_id.len() > MAX_STREAM_ID_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid Loro Streams session history streamId: {stream_id:?}"),
        ));
    }
    Ok(RoomKey::new(RoomKind::RoostStream, stream_id))
}

fn roost_owner_hex(owner_b64: &str) -> PortResult<String> {
    let owner = STANDARD.decode(owner_b64).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid roost owner: {e}"),
        )
    })?;
    if owner.len() != 32 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "roost owner must be 32 bytes",
        ));
    }
    Ok(hex::encode(owner))
}

fn entry_business_id(entry: &Value) -> Option<&str> {
    entry
        .get("id")
        .or_else(|| entry.get("lodyTurnId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn is_hex_bytes(s: &str, expected_bytes: usize) -> bool {
    s.len() == expected_bytes * 2 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_primary_segment_id(segment_id: &str) -> bool {
    segment_id == "primary" || segment_id.starts_with("primary:")
}

fn parse_state_segment_id(segment_id: &str) -> Option<(&str, &str, Option<&str>)> {
    let rest = segment_id.strip_prefix("state:")?;
    let (primary_hex, tail) = rest.split_once(':')?;
    if !is_hex_bytes(primary_hex, 16) {
        return None;
    }
    match tail.split_once(':') {
        Some((owner_hex, suffix)) => {
            if !is_hex_bytes(owner_hex, 32)
                || suffix.is_empty()
                || suffix.len() > 64
                || suffix.contains(':')
            {
                return None;
            }
            Some((primary_hex, owner_hex, Some(suffix)))
        }
        None => {
            if !is_hex_bytes(tail, 32) {
                return None;
            }
            Some((primary_hex, tail, None))
        }
    }
}

fn parse_response_segment_id(segment_id: &str) -> Option<&str> {
    let owner_hex = segment_id.strip_prefix("response:")?;
    is_hex_bytes(owner_hex, 32).then_some(owner_hex)
}

fn lody_message_binding_key_b64(kind: &str, business_id: &str, segment_id: &str) -> String {
    let key_json = json!([kind, business_id, segment_id]).to_string();
    STANDARD.encode(key_json.as_bytes())
}

fn build_lody_message_envelope(business_id: &str, segment_id: &str, content: &Value) -> Value {
    json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": business_id,
            "segmentId": segment_id,
        },
        "content": content,
        "attachments": [],
    })
}

const MAX_PATCH_PATH_DEPTH: usize = 128;
const MAX_PATCHES_PER_DELTA: usize = 4096;

/// Iteratively detects `"__proto__"` keys on payloads (matching TS `hasUnsafePrototypeOrProtoKey`).
/// Legitimate `"constructor"` / `"prototype"` keys are allowed on both payloads and `PatchSegment::Key`.
fn has_unsafe_proto_keys(value: &Value) -> bool {
    let mut stack = vec![value];
    while let Some(curr) = stack.pop() {
        match curr {
            Value::Object(map) => {
                if map.contains_key("__proto__") {
                    return true;
                }
                stack.extend(map.values());
            }
            Value::Array(arr) => stack.extend(arr.iter()),
            _ => {}
        }
    }
    false
}

/// Computes JSON container nesting depth iteratively (0 for primitives, 1 for flat `{}`/`[]`).
fn value_nesting_depth(value: &Value) -> usize {
    let mut max_depth = 0usize;
    let mut stack = vec![(value, 0usize)];
    while let Some((curr, depth)) = stack.pop() {
        let next = depth.saturating_add(1);
        match curr {
            Value::Object(map) => {
                max_depth = max_depth.max(next);
                stack.extend(
                    map.values()
                        .filter(|v| v.is_object() || v.is_array())
                        .map(|v| (v, next)),
                );
            }
            Value::Array(arr) => {
                max_depth = max_depth.max(next);
                stack.extend(
                    arr.iter()
                        .filter(|v| v.is_object() || v.is_array())
                        .map(|v| (v, next)),
                );
            }
            _ => {}
        }
    }
    max_depth
}

fn parse_depth_checked_json(
    raw: &str,
    path_depth: usize,
    invalid_msg: &str,
) -> Result<Value, String> {
    let val: Value = serde_json::from_str(raw).map_err(|_| invalid_msg.to_string())?;
    if path_depth
        .checked_add(value_nesting_depth(&val))
        .is_none_or(|d| d > MAX_PATCH_PATH_DEPTH)
    {
        return Err("Roost state patch exceeds maximum nesting depth".to_string());
    }
    Ok(val)
}

#[derive(Clone, Debug)]
struct RawTurnRecord {
    turn_id: String,
    owner_hex: String,
    parents: Vec<(String, String)>,
    next_seq: u64,
    sealed: bool,
    sealed_hash: Option<String>,
    body_verified: bool,
    content: Value,
}

#[derive(Clone, Debug)]
enum ParsedEnvelope {
    Message {
        business_id: String,
        segment_id: String,
        content: Value,
    },
    PermissionResponse {
        request_id: String,
        content: Value,
    },
    Supersession {
        supersedes: Vec<String>,
    },
}

fn parse_lody_envelope(turn: &RawTurnRecord) -> Result<Option<ParsedEnvelope>, String> {
    let Some(obj) = turn.content.as_object() else {
        return Err(format!(
            "Roost turn {} has non-object content",
            turn.turn_id
        ));
    };
    let Some(meta_val) = obj.get("lodyHistory") else {
        return Ok(None);
    };
    let Some(meta) = meta_val.as_object() else {
        return Err(format!(
            "Roost turn {} has non-object lodyHistory metadata",
            turn.turn_id
        ));
    };
    if meta.get("version").and_then(Value::as_str) != Some("1") {
        return Err(format!(
            "Roost turn {} has unsupported lodyHistory version",
            turn.turn_id
        ));
    }
    let Some(kind) = meta.get("kind").and_then(Value::as_str) else {
        return Err(format!(
            "Roost turn {} lodyHistory is missing kind",
            turn.turn_id
        ));
    };
    let Some(business_id) = meta
        .get("businessId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= MAX_IDENTITY_TEXT_BYTES)
    else {
        return Err(format!(
            "Roost turn {} lodyHistory is missing valid businessId",
            turn.turn_id
        ));
    };
    let Some(segment_id) = meta
        .get("segmentId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= MAX_IDENTITY_TEXT_BYTES)
    else {
        return Err(format!(
            "Roost turn {} lodyHistory is missing valid segmentId",
            turn.turn_id
        ));
    };
    let Some(inner) = obj.get("content") else {
        return Err(format!(
            "Roost turn {} lodyHistory envelope is missing content",
            turn.turn_id
        ));
    };
    if let Some(atts) = obj.get("attachments")
        && !atts.is_array()
    {
        return Err(format!(
            "Roost turn {} lodyHistory attachments must be an array",
            turn.turn_id
        ));
    }

    match kind {
        "message" => {
            if segment_id.starts_with("state:") {
                let Some((_, owner_hex, _)) = parse_state_segment_id(segment_id) else {
                    return Err(format!(
                        "Roost turn {} has malformed state segmentId",
                        turn.turn_id
                    ));
                };
                if owner_hex != turn.owner_hex {
                    return Err(format!(
                        "Roost turn {} state segmentId owner mismatch",
                        turn.turn_id
                    ));
                }
            }
            Ok(Some(ParsedEnvelope::Message {
                business_id: business_id.to_string(),
                segment_id: segment_id.to_string(),
                content: inner.clone(),
            }))
        }
        "permission_response" => {
            let Some(owner_hex) = parse_response_segment_id(segment_id) else {
                return Err(format!(
                    "Roost turn {} permission_response segmentId must be response:<ownerHex>",
                    turn.turn_id
                ));
            };
            if owner_hex != turn.owner_hex {
                return Err(format!(
                    "Roost turn {} permission_response owner mismatch",
                    turn.turn_id
                ));
            }
            Ok(Some(ParsedEnvelope::PermissionResponse {
                request_id: business_id.to_string(),
                content: inner.clone(),
            }))
        }
        "supersession" => {
            if segment_id != "supersession" {
                return Err(format!(
                    "Roost turn {} supersession segmentId must be supersession",
                    turn.turn_id
                ));
            }
            let Some(payload) = inner.as_object() else {
                return Err(format!(
                    "Roost turn {} supersession content must be an object",
                    turn.turn_id
                ));
            };
            if payload.get("version").and_then(Value::as_str) != Some("1") {
                return Err(format!(
                    "Roost turn {} supersession version must be '1'",
                    turn.turn_id
                ));
            }
            let Some(raw_targets) = payload.get("supersedes").and_then(Value::as_array) else {
                return Err(format!(
                    "Roost turn {} supersession missing supersedes array",
                    turn.turn_id
                ));
            };
            if raw_targets.is_empty() || raw_targets.len() > MAX_SUPERSESSION_TARGETS {
                return Err(format!(
                    "Roost turn {} supersession targets out of bounds",
                    turn.turn_id
                ));
            }
            let parent_ids: HashSet<&str> =
                turn.parents.iter().map(|(id, _)| id.as_str()).collect();
            let mut prev: Option<&str> = None;
            let mut supersedes = Vec::with_capacity(raw_targets.len());
            for item in raw_targets {
                let Some(hex_id) = item.as_str().filter(|s| is_hex_bytes(s, 16)) else {
                    return Err(format!(
                        "Roost turn {} supersession contains invalid TurnId",
                        turn.turn_id
                    ));
                };
                if let Some(p) = prev
                    && hex_id <= p
                {
                    return Err(format!(
                        "Roost turn {} supersession targets must be strictly sorted and unique",
                        turn.turn_id
                    ));
                }
                prev = Some(hex_id);
                if !parent_ids.contains(hex_id) {
                    return Err(format!(
                        "Roost turn {} superseded target {hex_id} is not declared in parents",
                        turn.turn_id
                    ));
                }
                supersedes.push(hex_id.to_string());
            }
            Ok(Some(ParsedEnvelope::Supersession { supersedes }))
        }
        other => Err(format!(
            "Roost turn {} has unknown lodyHistory kind '{other}'",
            turn.turn_id
        )),
    }
}

#[derive(Clone, Debug)]
enum PatchSegment {
    Key(String),
    Index(usize),
}

#[derive(Clone, Debug)]
enum StatePatch {
    Set {
        path: Vec<PatchSegment>,
        content_json: String,
    },
    Remove {
        path: Vec<PatchSegment>,
    },
    AppendText {
        path: Vec<PatchSegment>,
        text: String,
    },
    SpliceText {
        path: Vec<PatchSegment>,
        index: usize,
        delete: usize,
        text: String,
    },
    SpliceArray {
        path: Vec<PatchSegment>,
        index: usize,
        delete: usize,
        values_json: String,
    },
}

fn parse_patch_path(val: &Value) -> Result<Vec<PatchSegment>, String> {
    let Some(arr) = val.as_array() else {
        return Err("Roost state patch path must be an array".to_string());
    };
    if arr.len() > MAX_PATCH_PATH_DEPTH {
        return Err("Roost state patch path exceeds maximum nesting depth".to_string());
    }
    let mut out = Vec::with_capacity(arr.len());
    for seg in arr {
        let Some(obj) = seg.as_object() else {
            return Err("Roost state patch path segment must be an object".to_string());
        };
        if obj.len() != 1 {
            return Err("Roost state patch path segment must have exactly one field".to_string());
        }
        if let Some(key) = obj.get("key").and_then(Value::as_str) {
            out.push(PatchSegment::Key(key.to_string()));
        } else if let Some(idx) = obj.get("index").and_then(Value::as_u64) {
            let idx_usize = usize::try_from(idx)
                .map_err(|_| "Roost state patch index overflows usize".to_string())?;
            out.push(PatchSegment::Index(idx_usize));
        } else {
            return Err("Roost state patch path segment must have key or index".to_string());
        }
    }
    Ok(out)
}

fn parse_state_patch(val: &Value) -> Result<StatePatch, String> {
    let Some(obj) = val.as_object() else {
        return Err("Roost state patch must be an object".to_string());
    };
    let Some(kind) = obj.get("kind").and_then(Value::as_str) else {
        return Err("Roost state patch missing kind".to_string());
    };
    let path = parse_patch_path(obj.get("path").ok_or("Roost state patch missing path")?)?;
    match kind {
        "set" => {
            let content_json = obj
                .get("contentJson")
                .and_then(Value::as_str)
                .ok_or("Roost set patch missing contentJson")?
                .to_string();
            Ok(StatePatch::Set { path, content_json })
        }
        "remove" => Ok(StatePatch::Remove { path }),
        "appendText" => {
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or("Roost appendText patch missing text")?
                .to_string();
            Ok(StatePatch::AppendText { path, text })
        }
        "spliceText" => {
            let index = obj
                .get("index")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .ok_or("Roost spliceText patch missing valid index")?;
            let delete = obj
                .get("delete")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .ok_or("Roost spliceText patch missing valid delete")?;
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or("Roost spliceText patch missing text")?
                .to_string();
            Ok(StatePatch::SpliceText {
                path,
                index,
                delete,
                text,
            })
        }
        "spliceArray" => {
            let index = obj
                .get("index")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .ok_or("Roost spliceArray patch missing valid index")?;
            let delete = obj
                .get("delete")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .ok_or("Roost spliceArray patch missing valid delete")?;
            let values_json = obj
                .get("valuesJson")
                .and_then(Value::as_str)
                .ok_or("Roost spliceArray patch missing valuesJson")?
                .to_string();
            Ok(StatePatch::SpliceArray {
                path,
                index,
                delete,
                values_json,
            })
        }
        other => Err(format!("Unsupported Roost state patch kind '{other}'")),
    }
}

fn apply_state_patch_at_leaf(
    node: &mut Value,
    path_depth: usize,
    patch: &StatePatch,
) -> Result<(), String> {
    match patch {
        StatePatch::Set { content_json, .. } => {
            *node = parse_depth_checked_json(
                content_json,
                path_depth,
                "Roost state content operation is invalid",
            )?;
            Ok(())
        }
        StatePatch::Remove { .. } => Err("Roost state patch cannot remove root".to_string()),
        StatePatch::SpliceArray {
            index,
            delete,
            values_json,
            ..
        } => {
            let arr = node
                .as_array_mut()
                .ok_or("Roost spliceArray target is not an array")?;
            let replacement = parse_depth_checked_json(
                values_json,
                path_depth,
                "Roost spliceArray valuesJson is invalid",
            )?;
            let rep_arr = replacement
                .as_array()
                .ok_or("Roost spliceArray valuesJson must be an array")?;
            let end = index
                .checked_add(*delete)
                .ok_or("Roost spliceArray bounds out of range")?;
            if *index > arr.len() || end > arr.len() {
                return Err("Roost spliceArray bounds out of range".to_string());
            }
            arr.splice(*index..end, rep_arr.iter().cloned());
            Ok(())
        }
        StatePatch::AppendText { text, .. } => {
            let s = node
                .as_str()
                .ok_or("Roost appendText target is not a string")?;
            let cap = s
                .len()
                .checked_add(text.len())
                .ok_or("Roost appendText size overflow")?;
            let mut updated = String::with_capacity(cap);
            updated.push_str(s);
            updated.push_str(text);
            *node = Value::String(updated);
            Ok(())
        }
        StatePatch::SpliceText {
            index,
            delete,
            text,
            ..
        } => {
            let s = node
                .as_str()
                .ok_or("Roost spliceText target is not a string")?;
            let scalar_len = s.chars().count();
            let end_scalar = index
                .checked_add(*delete)
                .ok_or("Roost spliceText bounds out of range")?;
            if *index > scalar_len || end_scalar > scalar_len {
                return Err("Roost spliceText bounds out of range".to_string());
            }
            let start_byte = s
                .char_indices()
                .nth(*index)
                .map(|(b, _)| b)
                .unwrap_or(s.len());
            let end_byte = s
                .char_indices()
                .nth(end_scalar)
                .map(|(b, _)| b)
                .unwrap_or(s.len());
            let prefix = s
                .get(..start_byte)
                .ok_or("Roost spliceText bounds out of range")?;
            let suffix = s
                .get(end_byte..)
                .ok_or("Roost spliceText bounds out of range")?;
            let mut updated = String::with_capacity(
                prefix
                    .len()
                    .saturating_add(text.len())
                    .saturating_add(suffix.len()),
            );
            updated.push_str(prefix);
            updated.push_str(text);
            updated.push_str(suffix);
            *node = Value::String(updated);
            Ok(())
        }
    }
}

fn apply_state_patch_iterative(
    root: &mut Value,
    path: &[PatchSegment],
    patch: &StatePatch,
) -> Result<(), String> {
    let Some((last, parents)) = path.split_last() else {
        return apply_state_patch_at_leaf(root, 0, patch);
    };
    let mut curr = root;
    for seg in parents {
        curr = match (curr, seg) {
            (Value::Object(map), PatchSegment::Key(key)) => {
                if key == "__proto__" {
                    return Err("Roost state patch targets unsafe object key".to_string());
                }
                map.get_mut(key)
                    .ok_or_else(|| format!("Roost patch target key '{key}' does not exist"))?
            }
            (Value::Array(arr), PatchSegment::Index(idx)) => arr
                .get_mut(*idx)
                .ok_or_else(|| format!("Roost patch array index {idx} out of bounds"))?,
            _ => return Err("Roost state patch path container mismatch".to_string()),
        };
    }
    match (curr, last) {
        (Value::Object(map), PatchSegment::Key(key)) => {
            if key == "__proto__" {
                return Err("Roost state patch targets unsafe object key".to_string());
            }
            if matches!(patch, StatePatch::Remove { .. }) {
                return map
                    .remove(key)
                    .map(|_| ())
                    .ok_or_else(|| format!("Roost remove target key '{key}' does not exist"));
            }
            if !map.contains_key(key) {
                if let StatePatch::Set { content_json, .. } = patch {
                    let val = parse_depth_checked_json(
                        content_json,
                        path.len(),
                        "Roost state content operation is invalid",
                    )?;
                    map.insert(key.clone(), val);
                    return Ok(());
                }
                return Err(format!("Roost patch target key '{key}' does not exist"));
            }
            let child = map.get_mut(key).ok_or("missing key")?;
            apply_state_patch_at_leaf(child, path.len(), patch)
        }
        (Value::Array(arr), PatchSegment::Index(idx)) => {
            if matches!(patch, StatePatch::Remove { .. }) {
                return Err("Roost state patch cannot remove array element".to_string());
            }
            let child = arr
                .get_mut(*idx)
                .ok_or_else(|| format!("Roost patch array index {idx} out of bounds"))?;
            apply_state_patch_at_leaf(child, path.len(), patch)
        }
        _ => Err("Roost state patch path container mismatch".to_string()),
    }
}

fn apply_roost_message_state(
    primary: &Value,
    primary_turn_id: &str,
    stored: &Value,
) -> Result<Value, String> {
    let Some(obj) = stored.as_object() else {
        return Err("Roost state content must be an object".to_string());
    };
    if obj.get("id").and_then(Value::as_str).is_some() {
        return Ok(stored.clone());
    }
    if obj.get("format").and_then(Value::as_str) != Some("lody-message-state") {
        return Err("Roost state format must be lody-message-state".to_string());
    }
    if obj.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("Roost state version must be 1".to_string());
    }
    if obj.get("primaryTurnId").and_then(Value::as_str) != Some(primary_turn_id) {
        return Err("Roost state primary mismatch".to_string());
    }
    let Some(raw_patches) = obj.get("patches").and_then(Value::as_array) else {
        return Err("Roost state patches must be an array".to_string());
    };
    if raw_patches.len() > MAX_PATCHES_PER_DELTA {
        return Err("Roost state patch count exceeds limit".to_string());
    }
    let mut current = primary.clone();
    for raw_patch in raw_patches {
        let patch = parse_state_patch(raw_patch)?;
        let path = match &patch {
            StatePatch::Set { path, .. }
            | StatePatch::Remove { path }
            | StatePatch::AppendText { path, .. }
            | StatePatch::SpliceText { path, .. }
            | StatePatch::SpliceArray { path, .. } => path.as_slice(),
        };
        apply_state_patch_iterative(&mut current, path, &patch)?;
    }
    Ok(current)
}

fn patch_path_json(path: &[PatchSegment]) -> Value {
    Value::Array(
        path.iter()
            .map(|seg| match seg {
                PatchSegment::Key(k) => json!({ "key": k }),
                PatchSegment::Index(i) => json!({ "index": i }),
            })
            .collect(),
    )
}

fn collect_state_patches(
    before: &Value,
    after: &Value,
    path: &mut Vec<PatchSegment>,
    out: &mut Vec<Value>,
) {
    if before == after {
        return;
    }
    match (before, after) {
        (Value::Object(b_map), Value::Object(a_map)) => {
            for k in b_map.keys() {
                if !a_map.contains_key(k) {
                    path.push(PatchSegment::Key(k.clone()));
                    out.push(json!({
                        "kind": "remove",
                        "path": patch_path_json(path),
                    }));
                    path.pop();
                }
            }
            for (k, a_val) in a_map {
                path.push(PatchSegment::Key(k.clone()));
                match b_map.get(k) {
                    None => {
                        out.push(json!({
                            "kind": "set",
                            "path": patch_path_json(path),
                            "contentJson": a_val.to_string(),
                        }));
                    }
                    Some(b_val) => collect_state_patches(b_val, a_val, path, out),
                }
                path.pop();
            }
        }
        (Value::String(b_str), Value::String(a_str)) => {
            if let Some(suffix) = a_str.strip_prefix(b_str.as_str())
                && !suffix.is_empty()
            {
                out.push(json!({
                    "kind": "appendText",
                    "path": patch_path_json(path),
                    "text": suffix,
                }));
            } else {
                out.push(json!({
                    "kind": "set",
                    "path": patch_path_json(path),
                    "contentJson": after.to_string(),
                }));
            }
        }
        (Value::Array(b_arr), Value::Array(a_arr)) => {
            if a_arr.len() > b_arr.len() && a_arr[..b_arr.len()] == b_arr[..] {
                let tail = Value::Array(a_arr[b_arr.len()..].to_vec());
                out.push(json!({
                    "kind": "spliceArray",
                    "path": patch_path_json(path),
                    "index": b_arr.len(),
                    "delete": 0,
                    "valuesJson": tail.to_string(),
                }));
            } else if a_arr.len() == b_arr.len() {
                for (idx, (b_item, a_item)) in b_arr.iter().zip(a_arr.iter()).enumerate() {
                    if b_item != a_item {
                        path.push(PatchSegment::Index(idx));
                        collect_state_patches(b_item, a_item, path, out);
                        path.pop();
                    }
                }
            } else {
                out.push(json!({
                    "kind": "set",
                    "path": patch_path_json(path),
                    "contentJson": after.to_string(),
                }));
            }
        }
        _ => {
            out.push(json!({
                "kind": "set",
                "path": patch_path_json(path),
                "contentJson": after.to_string(),
            }));
        }
    }
}

fn build_roost_message_state_content(
    primary_entry: &Value,
    primary_turn_id: &str,
    expected_business_id: Option<&str>,
    next_entry: &Value,
) -> Value {
    if !primary_entry.is_object() || !next_entry.is_object() {
        return next_entry.clone();
    }
    let target: Cow<'_, Value> = match expected_business_id {
        Some(biz_id) if next_entry.get("id").and_then(Value::as_str) != Some(biz_id) => {
            let mut cloned = next_entry.clone();
            if let Some(obj) = cloned.as_object_mut() {
                obj.insert("id".to_string(), json!(biz_id));
            }
            Cow::Owned(cloned)
        }
        _ => Cow::Borrowed(next_entry),
    };
    let mut path = Vec::new();
    let mut patches = Vec::new();
    collect_state_patches(primary_entry, target.as_ref(), &mut path, &mut patches);
    json!({
        "format": "lody-message-state",
        "version": 1,
        "primaryTurnId": primary_turn_id,
        "patches": patches,
    })
}

fn overlay_permission_responses(entry: &mut Value, responses: &HashMap<(String, String), Value>) {
    if responses.is_empty() {
        return;
    }
    let Some(obj) = entry.as_object_mut() else {
        return;
    };
    if obj.get("role").and_then(Value::as_str) != Some("assistant") {
        return;
    }
    let Some(assistant_id) = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
    else {
        return;
    };
    let Some(items) = obj.get_mut("items").and_then(Value::as_array_mut) else {
        return;
    };
    for item in items {
        let Some(item_obj) = item.as_object_mut() else {
            continue;
        };
        if item_obj.get("type").and_then(Value::as_str) == Some("permission_request") {
            if item_obj.get("outcome").is_some_and(|v| !v.is_null()) {
                continue;
            }
            let Some(req_id) = item_obj
                .get("requestId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if let Some(outcome) = responses.get(&(assistant_id.clone(), req_id.to_string())) {
                item_obj.insert("outcome".to_string(), outcome.clone());
            }
            continue;
        }
        if item_obj.get("type").and_then(Value::as_str) != Some("tool_call") {
            continue;
        }
        let Some(pr_obj) = item_obj
            .get_mut("permissionRequest")
            .and_then(Value::as_object_mut)
        else {
            continue;
        };
        if pr_obj.get("outcome").is_some_and(|v| !v.is_null()) {
            continue;
        }
        let Some(req_id) = pr_obj
            .get("requestId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if let Some(outcome) = responses.get(&(assistant_id.clone(), req_id.to_string())) {
            pr_obj.insert("outcome".to_string(), outcome.clone());
        }
    }
}

#[derive(Clone, Debug)]
struct StateSegmentHandle {
    turn_id: String,
    owner_hex: String,
    next_seq: u64,
    sealed: bool,
    content: Value,
}

#[derive(Clone, Debug)]
struct PrimaryTurnCandidate {
    turn_id: String,
    owner_hex: String,
    next_seq: u64,
    sealed: bool,
    sealed_hash: Option<String>,
    business_id: Option<String>,
    uses_lody_envelope: bool,
    uses_raw_entry: bool,
    primary_entry: Value,
}

#[derive(Clone, Debug)]
struct ProjectedRoostEntry {
    roost_turn_id: String,
    owner_hex: String,
    next_seq: u64,
    sealed: bool,
    sealed_hash: Option<String>,
    uses_lody_envelope: bool,
    uses_raw_entry: bool,
    primary_entry: Value,
    latest_state: Option<StateSegmentHandle>,
    entry: Value,
}

#[derive(Default)]
struct RoomProjectionState {
    visible: Vec<ProjectedRoostEntry>,
    used_segments_by_business: HashMap<String, HashSet<String>>,
    latest_sealed_primary: Option<(String, String)>,
}

fn decode_raw_turn_record(item: &Value, strict: bool) -> Result<Option<RawTurnRecord>, String> {
    let status = item.get("status").and_then(Value::as_str);
    if status == Some("not_found") {
        if strict {
            let tid = item
                .get("turn_id")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            return Err(format!(
                "Roost turn {tid} is not_found and cannot be exported completely"
            ));
        }
        return Ok(None);
    }
    if strict && status != Some("found") {
        let tid = item
            .get("turn_id")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        return Err(format!(
            "Roost turn {tid} is {} and cannot be exported completely",
            status.unwrap_or("malformed")
        ));
    }
    let Some(turn) = item.get("turn").filter(|t| t.is_object()) else {
        if strict {
            return Err("Roost turn is missing turn payload".to_string());
        }
        return Ok(None);
    };
    let turn_id = turn
        .get("turn_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if turn_id.is_empty() {
        if strict {
            return Err("Roost turn response missing turn_id".to_string());
        }
        return Ok(None);
    }
    let owner_hex = turn
        .get("owner")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let next_seq = turn
        .get("next_seq")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
        })
        .unwrap_or(1);
    let sealed = turn.get("sealed").and_then(Value::as_bool).unwrap_or(false);
    let flag = |k| turn.get(k).and_then(Value::as_bool).unwrap_or(true);
    let body_verified = flag("body_verified");
    let sealed_hash = (sealed && body_verified && flag("hash_verified"))
        .then(|| turn.get("sealed_hash").and_then(Value::as_str))
        .flatten()
        .filter(|s| is_hex_bytes(s, 32))
        .map(ToOwned::to_owned);
    let mut parents = Vec::new();
    if let Some(arr) = turn.get("parents").and_then(Value::as_array) {
        for p in arr {
            if let (Some(pid), Some(phash)) = (
                p.get("id").and_then(Value::as_str),
                p.get("hash").and_then(Value::as_str),
            ) {
                parents.push((pid.to_string(), phash.to_string()));
            }
        }
    }
    let content = if let Some(raw_json_val) = turn.get("content_json") {
        let Some(raw_json) = raw_json_val.as_str() else {
            return if strict {
                Err(format!("Roost turn {turn_id} has non-string content_json"))
            } else {
                Ok(None)
            };
        };
        match serde_json::from_str::<Value>(raw_json) {
            Ok(v) => v,
            Err(e) => {
                return if strict {
                    Err(format!(
                        "Roost turn {turn_id} has corrupted content_json: {e}"
                    ))
                } else {
                    Ok(None)
                };
            }
        }
    } else if let Some(direct) = turn.get("content") {
        direct.clone()
    } else {
        return if strict {
            Err(format!("Roost turn {turn_id} is missing content"))
        } else {
            Ok(None)
        };
    };

    Ok(Some(RawTurnRecord {
        turn_id,
        owner_hex,
        parents,
        next_seq,
        sealed,
        sealed_hash,
        body_verified,
        content,
    }))
}

fn classify_non_envelope_primary(
    turn: RawTurnRecord,
    strict_export: bool,
) -> Result<Option<PrimaryTurnCandidate>, String> {
    if let Some(raw_entry) = turn.content.get("rawEntry") {
        if !raw_entry.is_object() {
            return if strict_export {
                Err(format!(
                    "Roost turn {} has non-object rawEntry",
                    turn.turn_id
                ))
            } else {
                Ok(None)
            };
        }
        let biz = entry_business_id(raw_entry).map(ToOwned::to_owned);
        return Ok(Some(PrimaryTurnCandidate {
            turn_id: turn.turn_id,
            owner_hex: turn.owner_hex,
            next_seq: turn.next_seq,
            sealed: turn.sealed,
            sealed_hash: turn.sealed_hash,
            business_id: biz,
            uses_lody_envelope: false,
            uses_raw_entry: true,
            primary_entry: raw_entry.clone(),
        }));
    }
    if (turn.content.get("id").is_some() && turn.content.get("role").is_some())
        || turn.content.get("lodyTurnId").is_some()
    {
        let biz = entry_business_id(&turn.content).map(ToOwned::to_owned);
        return Ok(Some(PrimaryTurnCandidate {
            turn_id: turn.turn_id,
            owner_hex: turn.owner_hex,
            next_seq: turn.next_seq,
            sealed: turn.sealed,
            sealed_hash: turn.sealed_hash,
            business_id: biz,
            uses_lody_envelope: false,
            uses_raw_entry: false,
            primary_entry: turn.content,
        }));
    }
    if strict_export {
        Err(format!(
            "Roost turn {} has unrecognized content payload",
            turn.turn_id
        ))
    } else {
        Ok(None)
    }
}

fn apply_latest_valid_state<'a>(
    primary: &PrimaryTurnCandidate,
    expected_role: Option<&str>,
    states_newest_first: impl Iterator<Item = &'a Value>,
) -> Value {
    let expected_business_id = primary.business_id.as_deref();
    for state_content in states_newest_first {
        let Ok(candidate) =
            apply_roost_message_state(&primary.primary_entry, &primary.turn_id, state_content)
        else {
            continue;
        };
        if !candidate.is_object() {
            continue;
        }
        if let Some(expected_biz) = expected_business_id {
            let matches_id = if primary.uses_lody_envelope {
                candidate.get("id").and_then(Value::as_str) == Some(expected_biz)
            } else {
                entry_business_id(&candidate) == Some(expected_biz)
            };
            if !matches_id {
                continue;
            }
        }
        if let Some(expected_role) = expected_role
            && candidate.get("role").and_then(Value::as_str) != Some(expected_role)
        {
            continue;
        }
        return candidate;
    }
    primary.primary_entry.clone()
}

/// Applies valid state segments, overlays verified permission outcomes onto
/// entries with an explicit raw `id`, and finally normalizes the envelope
/// `businessId` as `id` (matching TS `projectVisibleEntries` + `normalizeRoostSessionEntry`).
fn project_roost_candidate<'a>(
    primary: &PrimaryTurnCandidate,
    states_newest_first: impl Iterator<Item = &'a Value>,
    permission_responses: Option<&HashMap<(String, String), Value>>,
) -> Value {
    let primary_role = primary
        .primary_entry
        .get("role")
        .and_then(Value::as_str)
        .filter(|r| matches!(*r, "user" | "assistant" | "system"));
    let mut projected_entry = apply_latest_valid_state(primary, primary_role, states_newest_first);
    if let Some(perms) = permission_responses {
        overlay_permission_responses(&mut projected_entry, perms);
    }
    if primary.uses_lody_envelope
        && let Some(biz_id) = primary.business_id.as_deref()
        && let Some(obj) = projected_entry.as_object_mut()
    {
        obj.insert("id".to_string(), json!(biz_id));
    }
    projected_entry
}

fn project_raw_turns(
    raw_turns: Vec<RawTurnRecord>,
    strict_export: bool,
) -> Result<RoomProjectionState, String> {
    let mut superseded_turn_ids: HashSet<String> = HashSet::new();
    let mut states_by_primary: HashMap<String, Vec<StateSegmentHandle>> = HashMap::new();
    let mut permission_responses: HashMap<(String, String), Value> = HashMap::new();
    let mut used_segments_by_business: HashMap<String, HashSet<String>> = HashMap::new();
    let mut primaries: Vec<PrimaryTurnCandidate> = Vec::new();

    for turn in raw_turns {
        match parse_lody_envelope(&turn) {
            Ok(Some(ParsedEnvelope::Supersession { supersedes })) => {
                if turn.sealed && turn.body_verified {
                    for target in supersedes {
                        superseded_turn_ids.insert(target);
                    }
                } else if strict_export && !turn.body_verified {
                    return Err(format!(
                        "Roost supersession turn {} failed body verification",
                        turn.turn_id
                    ));
                }
            }
            Ok(Some(ParsedEnvelope::PermissionResponse {
                request_id,
                content,
            })) => {
                if !turn.sealed || !turn.body_verified {
                    continue;
                }
                if let Some(obj) = content.as_object()
                    && let Some(asst_id) = obj
                        .get("assistantBusinessId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    && let Some(outcome) = obj.get("outcome").filter(|v| v.is_object())
                    && !has_unsafe_proto_keys(outcome)
                    && outcome.get("outcome").and_then(Value::as_str).is_some()
                {
                    permission_responses
                        .entry((asst_id.to_string(), request_id))
                        .or_insert_with(|| outcome.clone());
                }
            }
            Ok(Some(ParsedEnvelope::Message {
                business_id,
                segment_id,
                content,
            })) => {
                used_segments_by_business
                    .entry(business_id.clone())
                    .or_default()
                    .insert(segment_id.clone());
                if is_primary_segment_id(&segment_id) {
                    if !content.is_object() {
                        if strict_export {
                            return Err(format!(
                                "Roost primary turn {} has non-object content",
                                turn.turn_id
                            ));
                        }
                        continue;
                    }
                    primaries.push(PrimaryTurnCandidate {
                        turn_id: turn.turn_id,
                        owner_hex: turn.owner_hex,
                        next_seq: turn.next_seq,
                        sealed: turn.sealed,
                        sealed_hash: turn.sealed_hash,
                        business_id: Some(business_id),
                        uses_lody_envelope: true,
                        uses_raw_entry: false,
                        primary_entry: content,
                    });
                } else if let Some((primary_hex, _, _)) = parse_state_segment_id(&segment_id) {
                    states_by_primary
                        .entry(primary_hex.to_string())
                        .or_default()
                        .push(StateSegmentHandle {
                            turn_id: turn.turn_id,
                            owner_hex: turn.owner_hex,
                            next_seq: turn.next_seq,
                            sealed: turn.sealed,
                            content,
                        });
                }
            }
            Ok(None) => {
                if let Some(candidate) = classify_non_envelope_primary(turn, strict_export)? {
                    primaries.push(candidate);
                }
            }
            Err(err) => {
                if strict_export {
                    return Err(err);
                }
            }
        }
    }

    let mut visible = Vec::with_capacity(primaries.len());
    let mut latest_sealed_primary: Option<(String, String)> = None;

    for primary in primaries {
        if superseded_turn_ids.contains(&primary.turn_id) {
            continue;
        }
        let states = states_by_primary
            .remove(&primary.turn_id)
            .unwrap_or_default();
        let latest_state = states.last().cloned();
        let projected_entry = project_roost_candidate(
            &primary,
            states.iter().rev().map(|s| &s.content),
            Some(&permission_responses),
        );

        if primary.sealed
            && let Some(hash) = &primary.sealed_hash
        {
            latest_sealed_primary = Some((primary.turn_id.clone(), hash.clone()));
        }

        visible.push(ProjectedRoostEntry {
            roost_turn_id: primary.turn_id,
            owner_hex: primary.owner_hex,
            next_seq: primary.next_seq,
            sealed: primary.sealed,
            sealed_hash: primary.sealed_hash,
            uses_lody_envelope: primary.uses_lody_envelope,
            uses_raw_entry: primary.uses_raw_entry,
            primary_entry: primary.primary_entry,
            latest_state,
            entry: projected_entry,
        });
    }

    Ok(RoomProjectionState {
        visible,
        used_segments_by_business,
        latest_sealed_primary,
    })
}

fn roost_read_query_engine(
    engine: &loro_repo_engine::RepoEngine,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    query: RoostQuery,
) -> PortResult<Option<Value>> {
    match engine.execute(ClientRequest::RoostRead {
        namespace: workspace_id.0.clone(),
        room: room.clone(),
        query,
    }) {
        Ok(RpcResult::DocSnapshot { value, .. }) => {
            let val = wire_to_value(&value)?;
            Ok(Some(val.get("data").cloned().unwrap_or(val)))
        }
        Ok(_) => Ok(None),
        Err(RepoError::RoomNotFound(_)) => Ok(None),
        Err(err) => Err(map_v2_err(err)),
    }
}

fn roost_read_query(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    query: RoostQuery,
) -> PortResult<Option<Value>> {
    roost_read_query_engine(hub.engine(), workspace_id, room, query)
}

fn read_raw_turn_batch_engine(
    engine: &loro_repo_engine::RepoEngine,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_ids: &[String],
    out: &mut Vec<RawTurnRecord>,
) -> PortResult<()> {
    read_raw_turn_batch_with_engine(engine, workspace_id, room, turn_ids, out, false)
}

fn read_raw_turn_batch(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_ids: &[String],
    out: &mut Vec<RawTurnRecord>,
) -> PortResult<()> {
    read_raw_turn_batch_with_engine(hub.engine(), workspace_id, room, turn_ids, out, false)
}

/// `strict` turns a missing or undecodable turn into an error instead of
/// skipping it; workspace export uses it so a bundle never silently drops turns.
fn read_raw_turn_batch_with(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_ids: &[String],
    out: &mut Vec<RawTurnRecord>,
    strict: bool,
) -> PortResult<()> {
    read_raw_turn_batch_with_engine(hub.engine(), workspace_id, room, turn_ids, out, strict)
}

fn read_raw_turn_batch_with_engine(
    engine: &loro_repo_engine::RepoEngine,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_ids: &[String],
    out: &mut Vec<RawTurnRecord>,
    strict: bool,
) -> PortResult<()> {
    if turn_ids.is_empty() {
        return Ok(());
    }
    let snapshot = match roost_read_query_engine(
        engine,
        workspace_id,
        room,
        RoostQuery::Turns {
            turn_ids: turn_ids.to_vec(),
        },
    ) {
        Ok(Some(v)) => v,
        Ok(None) if strict => {
            return Err(strict_read_error(
                "Roost conversation stream does not exist",
            ));
        }
        Ok(None) => return Ok(()),
        Err(err) if turn_ids.len() > 1 && err.kind == PortErrorKind::InvalidInput => {
            let mid = turn_ids.len() / 2;
            read_raw_turn_batch_with_engine(
                engine,
                workspace_id,
                room,
                &turn_ids[..mid],
                out,
                strict,
            )?;
            read_raw_turn_batch_with_engine(
                engine,
                workspace_id,
                room,
                &turn_ids[mid..],
                out,
                strict,
            )?;
            return Ok(());
        }
        Err(err) => return Err(err),
    };
    let Some(items) = snapshot.get("turns").and_then(Value::as_array) else {
        return if strict {
            Err(strict_read_error("Malformed Roost turns response"))
        } else {
            Ok(())
        };
    };
    if strict && items.len() != turn_ids.len() {
        return Err(strict_read_error(format!(
            "Roost turns response length mismatch: expected {}, got {}",
            turn_ids.len(),
            items.len()
        )));
    }
    for item in items {
        match decode_raw_turn_record(item, strict) {
            Ok(Some(record)) => out.push(record),
            Ok(None) if strict => {
                return Err(strict_read_error("Roost turn is missing turn payload"));
            }
            Err(reason) if strict => return Err(strict_read_error(reason)),
            _ => {}
        }
    }
    Ok(())
}

fn strict_read_error(reason: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Internal, reason.into())
}

/// Walks Roost headers newest-first to determine whether `queued_turn_id`
/// exists (`user_exists`), its latest projected `status` (`user_status`), and
/// whether a finished assistant reply already references it (`assistant_ended`).
/// Stops as soon as a match is found on the newest page without scanning older turns.
pub(super) fn roost_find_queued_turn_status(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    queued_turn_id: &str,
) -> PortResult<(bool, Option<String>, bool)> {
    let Some(entry) = roost_find_queued_entry(
        hub,
        workspace_id,
        session_id,
        queued_turn_id,
        QueueLookup::InputOrReply,
    )?
    else {
        return Ok((false, None, false));
    };
    if entry["role"] == "assistant" {
        return Ok((false, None, true));
    }
    Ok((true, entry["status"].as_str().map(ToOwned::to_owned), false))
}

pub(super) enum QueueLookup {
    /// A linked finished reply vetoes fresh dispatch.
    InputOrReply,
    /// Verify an existing submission against the original body, even
    /// when a newer reply arrived before the executor's terminal record.
    SubmittedInput,
}

pub(super) fn roost_find_queued_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    queued_turn_id: &str,
    lookup: QueueLookup,
) -> PortResult<Option<Value>> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    let mut before: Option<String> = None;
    let mut superseded: HashSet<String> = HashSet::new();
    let mut states_newest_first: HashMap<String, Vec<Value>> = HashMap::new();

    loop {
        let Some(snapshot) = roost_read_query(
            hub,
            workspace_id,
            &room,
            RoostQuery::Headers {
                before: before.clone(),
                after: None,
                limit: ROOST_READ_PAGE_LIMIT,
            },
        )?
        else {
            return Ok(None);
        };
        let Some(headers) = snapshot.get("headers").and_then(Value::as_array) else {
            break;
        };
        if headers.is_empty() {
            break;
        }
        let mut turn_ids = Vec::with_capacity(headers.len());
        let mut last_id: Option<String> = None;
        for item in headers {
            if let Some(id) = item
                .get("header")
                .and_then(|h| h.get("turn_id"))
                .or_else(|| item.get("turn_id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let owned = id.to_string();
                last_id = Some(owned.clone());
                turn_ids.push(owned);
            }
        }
        if !turn_ids.is_empty() {
            let mut raw_turns = Vec::with_capacity(turn_ids.len());
            read_raw_turn_batch(hub, workspace_id, &room, &turn_ids, &mut raw_turns)?;
            let mut page_primaries = Vec::new();
            for turn in raw_turns {
                let Ok(envelope_opt) = parse_lody_envelope(&turn) else {
                    continue;
                };
                match envelope_opt {
                    Some(ParsedEnvelope::Supersession { supersedes }) => {
                        if turn.sealed && turn.body_verified {
                            superseded.extend(supersedes);
                        }
                    }
                    Some(ParsedEnvelope::Message {
                        business_id,
                        segment_id,
                        content,
                    }) => {
                        if is_primary_segment_id(&segment_id) {
                            if content.is_object() {
                                page_primaries.push(PrimaryTurnCandidate {
                                    turn_id: turn.turn_id,
                                    owner_hex: turn.owner_hex,
                                    next_seq: turn.next_seq,
                                    sealed: turn.sealed,
                                    sealed_hash: turn.sealed_hash,
                                    business_id: Some(business_id),
                                    uses_lody_envelope: true,
                                    uses_raw_entry: false,
                                    primary_entry: content,
                                });
                            }
                        } else if let Some((primary_hex, _, _)) =
                            parse_state_segment_id(&segment_id)
                        {
                            states_newest_first
                                .entry(primary_hex.to_string())
                                .or_default()
                                .push(content);
                        }
                    }
                    Some(ParsedEnvelope::PermissionResponse { .. }) => {}
                    None => {
                        if let Ok(Some(candidate)) = classify_non_envelope_primary(turn, false) {
                            page_primaries.push(candidate);
                        }
                    }
                }
            }
            for primary in page_primaries {
                if superseded.contains(&primary.turn_id) {
                    continue;
                }
                let states = states_newest_first
                    .get(&primary.turn_id)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                let projected = project_roost_candidate(&primary, states.iter(), None);
                let role = projected.get("role").and_then(Value::as_str);
                if matches!(lookup, QueueLookup::InputOrReply)
                    && role == Some("assistant")
                    && projected.get("userTurnId").and_then(Value::as_str) == Some(queued_turn_id)
                    && (projected.get("endedAt").is_some_and(Value::is_number)
                        || projected.get("finished").and_then(Value::as_bool) == Some(true))
                {
                    return Ok(Some(projected));
                }
                if role == Some("user") && entry_business_id(&projected) == Some(queued_turn_id) {
                    return Ok(Some(projected));
                }
            }
        }
        if headers.len() < ROOST_READ_PAGE_LIMIT {
            break;
        }
        match last_id {
            Some(next_before) if before.as_deref() != Some(next_before.as_str()) => {
                before = Some(next_before);
            }
            _ => break,
        }
    }
    Ok(None)
}

fn read_room_projection(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> PortResult<RoomProjectionState> {
    read_room_projection_with(hub, workspace_id, room, false)
}

fn read_room_projection_with(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    strict: bool,
) -> PortResult<RoomProjectionState> {
    #[cfg(test)]
    roost_repair::count_projection_call();
    let (proj_caller, proj_reason) = roost_repair::current_projection_reason();
    let mut before: Option<String> = None;
    let mut turn_ids: Vec<String> = Vec::new();
    let mut seen_turn_ids: HashSet<String> = HashSet::new();
    loop {
        let Some(snapshot) = roost_read_query(
            hub,
            workspace_id,
            room,
            RoostQuery::Headers {
                before: before.clone(),
                after: None,
                limit: ROOST_READ_PAGE_LIMIT,
            },
        )?
        else {
            if strict {
                return Err(strict_read_error(
                    "Roost conversation stream does not exist",
                ));
            }
            return Ok(RoomProjectionState::default());
        };
        let Some(headers) = snapshot.get("headers").and_then(Value::as_array) else {
            if strict {
                return Err(strict_read_error("Malformed Roost headers response"));
            }
            break;
        };
        if headers.is_empty() {
            break;
        }
        let mut last_id: Option<String> = None;
        for item in headers {
            if strict {
                let status = item.get("status").and_then(Value::as_str);
                if status != Some("found") {
                    return Err(strict_read_error(format!(
                        "Roost turn header is unavailable or incomplete (status: {})",
                        status.unwrap_or("malformed")
                    )));
                }
            }
            let id = item
                .get("header")
                .and_then(|h| h.get("turn_id"))
                .or_else(|| item.get("turn_id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let Some(id) = id else {
                if strict {
                    return Err(strict_read_error(
                        "Malformed Roost turn header missing turn_id",
                    ));
                }
                continue;
            };
            if strict && !seen_turn_ids.insert(id.to_string()) {
                return Err(strict_read_error(format!(
                    "Duplicate Roost turn header encountered while paging ({id})"
                )));
            }
            last_id = Some(id.to_string());
            turn_ids.push(id.to_string());
        }
        if headers.len() < ROOST_READ_PAGE_LIMIT {
            break;
        }
        match last_id {
            Some(next_before) if before.as_deref() != Some(next_before.as_str()) => {
                before = Some(next_before);
            }
            _ if strict => {
                return Err(strict_read_error(
                    "Roost header pagination stalled without advancing cursor",
                ));
            }
            _ => break,
        }
    }
    if turn_ids.is_empty() {
        return Ok(RoomProjectionState::default());
    }
    turn_ids.reverse();

    let mut raw_turns = Vec::with_capacity(turn_ids.len());
    for chunk in turn_ids.chunks(ROOST_READ_PAGE_LIMIT) {
        read_raw_turn_batch_with(hub, workspace_id, room, chunk, &mut raw_turns, strict)?;
    }
    lody_telemetry::tracing::debug!(room_id = %room.id, strict, turns = turn_ids.len(), caller = proj_caller, reason = proj_reason, "Roost full room projection");
    project_raw_turns(raw_turns, strict).map_err(strict_read_error)
}

pub(crate) fn roost_read_stored_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Vec<RoostStoredEntry>> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    let projection = read_room_projection(hub, workspace_id, &room)?;
    Ok(projection
        .visible
        .into_iter()
        .map(|p| RoostStoredEntry {
            roost_turn_id: p.roost_turn_id,
            entry: p.entry,
        })
        .collect())
}

#[cfg(test)]
fn roost_test_turn_header(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    roost_turn_id: &str,
) -> PortResult<(u64, bool)> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    let Some(val) = roost_read_query(
        hub,
        workspace_id,
        &room,
        RoostQuery::Header {
            turn_id: roost_turn_id.to_string(),
        },
    )?
    else {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("Roost turn '{roost_turn_id}' not found"),
        ));
    };
    if val.get("status").and_then(Value::as_str) != Some("found") {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("Roost turn '{roost_turn_id}' not found"),
        ));
    }
    let next_seq = val
        .pointer("/header/next_seq")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
        })
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                format!("Roost turn '{roost_turn_id}' header missing next_seq"),
            )
        })?;
    let sealed = val
        .pointer("/header/sealed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok((next_seq, sealed))
}

#[cfg(test)]
pub(super) fn roost_test_turn_next_seq(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    roost_turn_id: &str,
) -> PortResult<u64> {
    Ok(roost_test_turn_header(hub, workspace_id, session_id, roost_turn_id)?.0)
}

#[cfg(test)]
pub(super) fn roost_test_turn_sealed(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    roost_turn_id: &str,
) -> PortResult<bool> {
    Ok(roost_test_turn_header(hub, workspace_id, session_id, roost_turn_id)?.1)
}

pub(crate) fn roost_read_raw_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Vec<Value>> {
    Ok(roost_read_stored_entries(hub, workspace_id, session_id)?
        .into_iter()
        .map(|s| s.entry)
        .collect())
}

/// Semantically equivalent to
/// `roost_read_raw_entries(hub, workspace_id, session_id)?.into_iter().rev().find(|e| e.get("id").and_then(Value::as_str) == Some(entry_id))`,
/// using the caught-up Roost index on unique hits and confirmed misses without scanning history.
pub(crate) fn roost_read_raw_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry_id: &str,
) -> PortResult<Option<Value>> {
    let find_in_full = || {
        Ok(roost_read_raw_entries(hub, workspace_id, session_id)?
            .into_iter()
            .rev()
            .find(|e| e.get("id").and_then(Value::as_str) == Some(entry_id)))
    };
    if entry_id.is_empty() || entry_id.trim() != entry_id {
        return find_in_full();
    }
    let room = canonical_roost_room(workspace_id, session_id)?;
    match roost_index::read_raw_entry_indexed(hub, workspace_id, &room, entry_id)? {
        roost_index::IndexedRawEntry::Found(entry) => Ok(Some(entry)),
        roost_index::IndexedRawEntry::Missing => Ok(None),
        roost_index::IndexedRawEntry::Fallback => find_in_full(),
    }
}

pub(crate) enum RoostRpcTurnLookup {
    Completed,
    Found(Value),
    Missing,
    Fallback,
}

/// Indexed point lookup for `admission::rpc_turn_state` on Roost sessions.
pub(crate) fn roost_read_rpc_turn_lookup(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry_id: &str,
) -> PortResult<RoostRpcTurnLookup> {
    if entry_id.is_empty() || entry_id.trim() != entry_id {
        return Ok(RoostRpcTurnLookup::Fallback);
    }
    let room = canonical_roost_room(workspace_id, session_id)?;
    Ok(
        match roost_index::read_rpc_turn_lookup_indexed(hub, workspace_id, &room, entry_id)? {
            roost_index::IndexedRpcTurnLookup::Completed => RoostRpcTurnLookup::Completed,
            roost_index::IndexedRpcTurnLookup::Found(entry) => RoostRpcTurnLookup::Found(entry),
            roost_index::IndexedRpcTurnLookup::Missing => RoostRpcTurnLookup::Missing,
            roost_index::IndexedRpcTurnLookup::Fallback => RoostRpcTurnLookup::Fallback,
        },
    )
}

pub(crate) fn roost_read_raw_entry_records(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Vec<lody_ports::RoostRawEntryRecord>> {
    Ok(roost_read_stored_entries(hub, workspace_id, session_id)?
        .into_iter()
        .map(|s| lody_ports::RoostRawEntryRecord {
            roost_turn_id: s.roost_turn_id,
            entry: s.entry,
        })
        .collect())
}

pub(crate) enum RoostExportRead {
    Entries(Vec<Value>),
    Gap { reason: String },
}

fn validate_export_entry_fields(expected_id: &str, entry: &Value) -> Result<(), String> {
    let has_id = entry
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if !has_id {
        return Err(format!(
            "Roost turn {expected_id} entry is missing a non-empty id"
        ));
    }
    if !matches!(
        entry.get("role").and_then(Value::as_str),
        Some("user" | "assistant" | "system")
    ) {
        return Err(format!(
            "Roost turn {expected_id} entry is missing a valid role"
        ));
    }
    if !entry.get("timestamp").is_some_and(Value::is_string) {
        return Err(format!(
            "Roost turn {expected_id} entry is missing a string timestamp"
        ));
    }
    Ok(())
}

/// Reads a Roost conversation's visible turns for a workspace bundle. Like the
/// TS exporter, any read failure becomes a gap instead of failing the export;
/// unlike ordinary history reads, missing or malformed turns are failures.
pub(crate) fn roost_export_visible_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> RoostExportRead {
    let projection = canonical_roost_room(workspace_id, session_id)
        .and_then(|room| read_room_projection_with(hub, workspace_id, &room, true));
    let projection = match projection {
        Ok(p) => p,
        Err(err) => {
            return RoostExportRead::Gap {
                reason: err.message().to_string(),
            };
        }
    };
    let mut entries = Vec::with_capacity(projection.visible.len());
    for item in projection.visible {
        if let Err(reason) = validate_export_entry_fields(&item.roost_turn_id, &item.entry) {
            return RoostExportRead::Gap { reason };
        }
        entries.push(item.entry);
    }
    RoostExportRead::Entries(entries)
}

fn choose_primary_segment_id(
    used_segments: Option<&HashSet<String>>,
    business_id: &str,
    entry: &Value,
) -> String {
    let Some(used) = used_segments else {
        return "primary".to_string();
    };
    if !used.contains("primary") {
        return "primary".to_string();
    }
    let mut hasher = Sha256::new();
    hasher.update(business_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(entry.to_string().as_bytes());
    let digest_hex = hex::encode(hasher.finalize());
    let base = format!("primary:{}", &digest_hex[..16]);
    if !used.contains(&base) {
        return base;
    }
    for attempt in 1usize.. {
        let candidate = format!("{base}:{attempt}");
        if !used.contains(&candidate) {
            return candidate;
        }
    }
    unreachable!()
}

fn choose_state_segment_id(
    used_segments: Option<&HashSet<String>>,
    primary_turn_id: &str,
    owner_hex: &str,
) -> String {
    let base = format!("state:{primary_turn_id}:{owner_hex}");
    let Some(used) = used_segments else {
        return base;
    };
    if !used.contains(&base) {
        return base;
    }
    for attempt in 1usize.. {
        let candidate = format!("{base}:{attempt}");
        if !used.contains(&candidate) {
            return candidate;
        }
    }
    unreachable!()
}

fn execute_batch_raw(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    owner_b64: &str,
    writes: Vec<RoostBatchWrite>,
    expected_event_cursor: Option<u64>,
) -> Result<RpcResult, RepoError> {
    hub.engine().execute(ClientRequest::RoostWriteBatch {
        namespace: workspace_id.0.clone(),
        room: room.clone(),
        owner_b64: owner_b64.to_string(),
        writes,
        index_puts: Vec::new(),
        expected_event_cursor: expected_event_cursor.map(|cursor| cursor.to_string()),
        expected_indexes: Vec::new(),
        receipt_checks: Vec::new(),
        commit_metadata: None,
        derived_indexes: None,
        exclusive: false,
        writer: None,
    })
}

fn parse_batch_commit_result(res: RpcResult) -> PortResult<(String, u64, bool, u64, u64)> {
    let RpcResult::RoostBatch {
        updates,
        before,
        through,
        once_results,
        ..
    } = res
    else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected rpc result for roost_write_batch",
        ));
    };
    let before_cursor = before.parse::<u64>().map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("invalid roost_write_batch before cursor: {e}"),
        )
    })?;
    let through_cursor = through.parse::<u64>().map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("invalid roost_write_batch through cursor: {e}"),
        )
    })?;
    let turn_id_hex = once_results
        .first()
        .map(|r| r.turn_id_hex.clone())
        .or_else(|| updates.first().map(|u| u.turn_id_hex.clone()))
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "roost_write_batch returned no turn_id",
            )
        })?;
    let next_seq = updates
        .iter()
        .filter(|u| u.turn_id_hex == turn_id_hex)
        .map(|u| u.seq.saturating_add(1))
        .max()
        .unwrap_or(1);
    let sealed = updates
        .iter()
        .any(|u| u.turn_id_hex == turn_id_hex && u.seq > 0);
    Ok((turn_id_hex, next_seq, sealed, before_cursor, through_cursor))
}

fn execute_batch_with_cursor(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    owner_b64: &str,
    writes: Vec<RoostBatchWrite>,
) -> PortResult<(String, u64, bool, u64, u64)> {
    let res =
        execute_batch_raw(hub, workspace_id, room, owner_b64, writes, None).map_err(map_v2_err)?;
    parse_batch_commit_result(res)
}

fn execute_batch(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    owner_b64: &str,
    writes: Vec<RoostBatchWrite>,
) -> PortResult<(String, u64, bool)> {
    let (turn_id_hex, next_seq, sealed, _before, _through) =
        execute_batch_with_cursor(hub, workspace_id, room, owner_b64, writes)?;
    Ok((turn_id_hex, next_seq, sealed))
}

#[derive(Clone, Copy)]
struct RoostRoomWriter<'a> {
    hub: &'a LoroEngineHub,
    workspace_id: &'a WorkspaceId,
    room: &'a RoomKey,
    owner_b64: &'a str,
}

fn create_lody_turn_with_cursor(
    writer: RoostRoomWriter<'_>,
    business_id: &str,
    segment_id: &str,
    parents: Vec<RoostParentRef>,
    content: &Value,
    seal: bool,
) -> PortResult<(String, u64, bool, u64, u64)> {
    let envelope = build_lody_message_envelope(business_id, segment_id, content);
    let key_b64 = lody_message_binding_key_b64("message", business_id, segment_id);
    let content_json = serde_json::to_string(&envelope)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let mut writes = vec![RoostBatchWrite::CreateOnce {
        key_b64: key_b64.clone(),
        parents,
        content_json,
    }];
    if seal {
        writes.push(RoostBatchWrite::SealOnce {
            key_b64,
            expected_next_seq: 1,
        });
    }
    let (turn_id_hex, next_seq, sealed_in_batch, before, through) = execute_batch_with_cursor(
        writer.hub,
        writer.workspace_id,
        writer.room,
        writer.owner_b64,
        writes,
    )?;
    Ok((
        turn_id_hex,
        next_seq,
        seal && sealed_in_batch,
        before,
        through,
    ))
}

fn create_lody_turn(
    writer: RoostRoomWriter<'_>,
    business_id: &str,
    segment_id: &str,
    parents: Vec<RoostParentRef>,
    content: &Value,
    seal: bool,
) -> PortResult<(String, u64, bool)> {
    let (turn_id_hex, next_seq, sealed, _before, _through) =
        create_lody_turn_with_cursor(writer, business_id, segment_id, parents, content, seal)?;
    Ok((turn_id_hex, next_seq, sealed))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ConditionalTurnEdit {
    Applied,
    PreconditionUnmet,
}

fn is_roost_precondition_err(err: &RepoError) -> bool {
    match err {
        RepoError::PreconditionFailed { .. } | RepoError::CursorStale(_) => true,
        RepoError::RoostError {
            kind: RoostErrorKind::Stale | RoostErrorKind::Conflict | RoostErrorKind::Sealed,
            ..
        } => true,
        RepoError::InvalidPatch(msg) => {
            msg.starts_with("roost:stale:")
                || msg == "roost:conflict"
                || msg.starts_with("roost:sealed:")
        }
        _ => false,
    }
}

fn classify_conditional_roost_edit_result(
    res: Result<RpcResult, RepoError>,
) -> PortResult<ConditionalTurnEdit> {
    match res {
        Ok(rpc) => {
            let _parsed = parse_batch_commit_result(rpc)?;
            Ok(ConditionalTurnEdit::Applied)
        }
        Err(err) if is_roost_precondition_err(&err) => Ok(ConditionalTurnEdit::PreconditionUnmet),
        Err(err) => Err(map_v2_err(err)),
    }
}

fn build_edit_and_seal_writes(
    turn_id_hex: &str,
    expected_next_seq: u64,
    ops: Vec<RoostBatchWriteOp>,
    seal: bool,
) -> Vec<RoostBatchWrite> {
    let mut writes = Vec::new();
    let seal_seq = if ops.is_empty() {
        expected_next_seq
    } else {
        writes.push(RoostBatchWrite::Edit {
            turn_id_hex: turn_id_hex.to_string(),
            expected_next_seq,
            ops,
        });
        expected_next_seq.saturating_add(1)
    };
    if seal {
        writes.push(RoostBatchWrite::Seal {
            turn_id_hex: turn_id_hex.to_string(),
            expected_next_seq: seal_seq,
        });
    }
    writes
}

fn edit_existing_turn_with_cursor(
    writer: RoostRoomWriter<'_>,
    turn_id_hex: &str,
    expected_next_seq: u64,
    ops: Vec<RoostBatchWriteOp>,
    seal: bool,
) -> PortResult<(u64, bool, u64, u64)> {
    let writes = build_edit_and_seal_writes(turn_id_hex, expected_next_seq, ops, seal);
    if writes.is_empty() {
        return Ok((expected_next_seq, false, 0, 0));
    }
    let (_, next_seq, _, before, through) = execute_batch_with_cursor(
        writer.hub,
        writer.workspace_id,
        writer.room,
        writer.owner_b64,
        writes,
    )?;
    Ok((next_seq, seal, before, through))
}

fn edit_existing_turn_at_cursor(
    writer: RoostRoomWriter<'_>,
    turn_id_hex: &str,
    expected_next_seq: u64,
    expected_event_cursor: u64,
    ops: Vec<RoostBatchWriteOp>,
) -> PortResult<ConditionalTurnEdit> {
    let writes = build_edit_and_seal_writes(turn_id_hex, expected_next_seq, ops, false);
    if writes.is_empty() {
        return Ok(ConditionalTurnEdit::PreconditionUnmet);
    }
    classify_conditional_roost_edit_result(execute_batch_raw(
        writer.hub,
        writer.workspace_id,
        writer.room,
        writer.owner_b64,
        writes,
        Some(expected_event_cursor),
    ))
}

fn edit_existing_turn(
    writer: RoostRoomWriter<'_>,
    turn_id_hex: &str,
    expected_next_seq: u64,
    ops: Vec<RoostBatchWriteOp>,
    seal: bool,
) -> PortResult<(u64, bool)> {
    let (next_seq, sealed, _before, _through) =
        edit_existing_turn_with_cursor(writer, turn_id_hex, expected_next_seq, ops, seal)?;
    Ok((next_seq, sealed))
}

fn build_direct_object_edit_ops(
    current: &Value,
    next: &Value,
) -> PortResult<Vec<RoostBatchWriteOp>> {
    let (Some(cur_obj), Some(next_obj)) = (current.as_object(), next.as_object()) else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Roost turn content must be a JSON object",
        ));
    };
    let mut ops = Vec::new();
    for k in cur_obj.keys() {
        if !next_obj.contains_key(k) {
            ops.push(RoostBatchWriteOp::Remove {
                path: vec![RoostPathSegment::Key(k.clone())],
            });
        }
    }
    for (k, val) in next_obj {
        if cur_obj.get(k) != Some(val) {
            ops.push(RoostBatchWriteOp::Set {
                path: vec![RoostPathSegment::Key(k.clone())],
                value_json: serde_json::to_string(val)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
            });
        }
    }
    Ok(ops)
}

fn resolve_parents_for_new_turn(
    projection: &RoomProjectionState,
    entry: &Value,
) -> Vec<RoostParentRef> {
    if entry.get("role").and_then(Value::as_str) == Some("assistant") {
        if let Some(user_turn_id) = entry
            .get("userTurnId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && let Some(user_primary) = projection
                .visible
                .iter()
                .rev()
                .find(|p| entry_business_id(&p.entry) == Some(user_turn_id))
            && let Some(hash) = &user_primary.sealed_hash
        {
            return vec![RoostParentRef {
                id: user_primary.roost_turn_id.clone(),
                hash_hex: hash.clone(),
            }];
        }
        return Vec::new();
    }
    if let Some((id, hash)) = &projection.latest_sealed_primary {
        return vec![RoostParentRef {
            id: id.clone(),
            hash_hex: hash.clone(),
        }];
    }
    Vec::new()
}

fn append_with_projection(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    projection: &RoomProjectionState,
    entry: &Value,
    seal: bool,
) -> PortResult<RoostStoredEntry> {
    if !entry.is_object() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Roost turn entry must be a JSON object",
        ));
    }
    let owner_b64 = hub.roost_owner_b64().to_string();
    let local_owner_hex = roost_owner_hex(&owner_b64)?;
    let target_id = entry_business_id(entry);

    if let Some(tid) = target_id
        && let Some(existing) = projection
            .visible
            .iter()
            .rev()
            .find(|p| entry_business_id(&p.entry) == Some(tid))
    {
        if existing.entry == *entry {
            if seal
                && !existing.sealed
                && existing.latest_state.is_none()
                && existing.owner_hex == local_owner_hex
            {
                let (_next_seq, _sealed) = edit_existing_turn(
                    RoostRoomWriter {
                        hub,
                        workspace_id,
                        room,
                        owner_b64: &owner_b64,
                    },
                    &existing.roost_turn_id,
                    existing.next_seq,
                    Vec::new(),
                    true,
                )?;
                return Ok(RoostStoredEntry {
                    roost_turn_id: existing.roost_turn_id.clone(),
                    entry: entry.clone(),
                });
            }
            return Ok(RoostStoredEntry {
                roost_turn_id: existing.roost_turn_id.clone(),
                entry: existing.entry.clone(),
            });
        }
        return Err(PortError::with_code(
            lody_ports::ErrorCode::RoostIdentityConflict,
            format!("Roost turn '{tid}' already exists with different content"),
        ));
    }

    let Some(business_id) = target_id else {
        let content_json = serde_json::to_string(&json!({ "rawEntry": entry }))
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let parents = resolve_parents_for_new_turn(projection, entry);
        let (turn_id_hex, next_seq, _) = execute_batch(
            hub,
            workspace_id,
            room,
            &owner_b64,
            vec![RoostBatchWrite::Create {
                parents,
                content_json,
            }],
        )?;
        if seal {
            let (_next_seq, _sealed) = edit_existing_turn(
                RoostRoomWriter {
                    hub,
                    workspace_id,
                    room,
                    owner_b64: &owner_b64,
                },
                &turn_id_hex,
                next_seq,
                Vec::new(),
                true,
            )?;
        }
        return Ok(RoostStoredEntry {
            roost_turn_id: turn_id_hex,
            entry: entry.clone(),
        });
    };

    let segment_id = choose_primary_segment_id(
        projection.used_segments_by_business.get(business_id),
        business_id,
        entry,
    );
    let parents = resolve_parents_for_new_turn(projection, entry);
    let (turn_id_hex, _next_seq, _sealed) = create_lody_turn(
        RoostRoomWriter {
            hub,
            workspace_id,
            room,
            owner_b64: &owner_b64,
        },
        business_id,
        &segment_id,
        parents,
        entry,
        seal,
    )?;
    Ok(RoostStoredEntry {
        roost_turn_id: turn_id_hex,
        entry: entry.clone(),
    })
}

pub(super) fn roost_append_raw_entry_with_seal_locked(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    seal: bool,
    doc_guard: &parking_lot::MutexGuard<'_, ()>,
) -> PortResult<RoostStoredEntry> {
    roost_cas::retry_roost_locked_write(
        || roost_append_raw_entry_with_seal_once(hub, workspace_id, session_id, entry, seal),
        doc_guard,
    )
}

fn roost_append_raw_entry_with_seal_once(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    seal: bool,
) -> PortResult<RoostStoredEntry> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
    let (meta, expected_meta_bytes) =
        match roost_index::ensure_roost_index_caught_up(hub, workspace_id, &room)? {
            roost_index::IndexCatchupOutcome::Ready {
                meta,
                expected_meta_bytes,
            } => (meta, expected_meta_bytes),
            roost_index::IndexCatchupOutcome::UseFullProjection => {
                let projection = read_room_projection(hub, workspace_id, &room)?;
                return append_with_projection(hub, workspace_id, &room, &projection, entry, seal);
            }
        };
    let lookup = match entry_business_id(entry) {
        Some(tid) => Some(roost_index::lookup_indexed_business(
            hub,
            workspace_id,
            &room,
            tid,
        )?),
        None => None,
    };
    let (existing_opt, used_segments, preloaded_biz) = match &lookup {
        Some(found) => (
            found.existing.clone(),
            found.used_segments.clone(),
            Some(found.biz_index.as_ref()),
        ),
        None => (None, HashSet::new(), None),
    };
    roost_index::append_indexed_entry_with_preloaded_biz(
        hub,
        workspace_id,
        &room,
        roost_index::IndexedAppendState {
            meta: &meta,
            expected_meta_bytes: &expected_meta_bytes,
            existing_opt,
            used_segments: &used_segments,
        },
        preloaded_biz,
        entry,
        seal,
    )
}

pub(super) fn roost_append_raw_entry_with_seal(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    seal: bool,
) -> PortResult<RoostStoredEntry> {
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let doc_guard = doc_lock.lock();
    roost_append_raw_entry_with_seal_locked(hub, workspace_id, session_id, entry, seal, &doc_guard)
}

pub(super) fn roost_append_raw_entry_locked(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    doc_guard: &parking_lot::MutexGuard<'_, ()>,
) -> PortResult<()> {
    let _stored = roost_append_raw_entry_with_seal_locked(
        hub,
        workspace_id,
        session_id,
        entry,
        false,
        doc_guard,
    )?;
    Ok(())
}

pub(crate) fn roost_append_raw_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
) -> PortResult<()> {
    let _stored = roost_append_raw_entry_with_seal(hub, workspace_id, session_id, entry, false)?;
    Ok(())
}

#[cfg(test)]
pub(super) fn roost_seed_raw_entries_batch(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entries: &[Value],
) -> PortResult<()> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
    let owner_b64 = hub.roost_owner_b64().to_string();
    for chunk in entries.chunks(512) {
        let mut writes = Vec::with_capacity(chunk.len());
        for entry in chunk {
            let business_id = entry_business_id(entry).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "roost_seed_raw_entries_batch requires entry id",
                )
            })?;
            let envelope = build_lody_message_envelope(business_id, "primary", entry);
            let key_b64 = lody_message_binding_key_b64("message", business_id, "primary");
            let content_json = serde_json::to_string(&envelope)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            writes.push(RoostBatchWrite::CreateOnce {
                key_b64,
                parents: Vec::new(),
                content_json,
            });
        }
        execute_batch(hub, workspace_id, &room, &owner_b64, writes)?;
    }
    Ok(())
}

pub(super) fn roost_upsert_raw_entry_with_seal_locked(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    seal: bool,
    doc_guard: &parking_lot::MutexGuard<'_, ()>,
) -> PortResult<RoostStoredEntry> {
    roost_cas::retry_roost_locked_write(
        || roost_upsert_raw_entry_with_seal_once(hub, workspace_id, session_id, entry, seal),
        doc_guard,
    )
}

fn roost_upsert_raw_entry_with_seal_once(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    seal: bool,
) -> PortResult<RoostStoredEntry> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
    let (found, used_segments, tid) =
        match roost_index::ensure_roost_index_caught_up(hub, workspace_id, &room)? {
            roost_index::IndexCatchupOutcome::Ready {
                meta,
                expected_meta_bytes,
            } => {
                let Some(tid) = entry_business_id(entry) else {
                    return roost_index::append_indexed_entry(
                        hub,
                        workspace_id,
                        &room,
                        roost_index::IndexedAppendState {
                            meta: &meta,
                            expected_meta_bytes: &expected_meta_bytes,
                            existing_opt: None,
                            used_segments: &HashSet::new(),
                        },
                        entry,
                        seal,
                    );
                };
                let roost_index::IndexedBusinessLookup {
                    existing,
                    used_segments,
                    biz_index,
                } = roost_index::lookup_indexed_business(hub, workspace_id, &room, tid)?;
                let Some(found) = existing else {
                    return roost_index::append_indexed_entry_with_preloaded_biz(
                        hub,
                        workspace_id,
                        &room,
                        roost_index::IndexedAppendState {
                            meta: &meta,
                            expected_meta_bytes: &expected_meta_bytes,
                            existing_opt: None,
                            used_segments: &used_segments,
                        },
                        Some(biz_index.as_ref()),
                        entry,
                        seal,
                    );
                };
                (found, used_segments, tid)
            }
            roost_index::IndexCatchupOutcome::UseFullProjection => {
                let projection = read_room_projection(hub, workspace_id, &room)?;
                let Some(tid) = entry_business_id(entry) else {
                    return append_with_projection(
                        hub,
                        workspace_id,
                        &room,
                        &projection,
                        entry,
                        seal,
                    );
                };
                let Some(found) = projection
                    .visible
                    .iter()
                    .rev()
                    .find(|p| entry_business_id(&p.entry) == Some(tid))
                    .cloned()
                else {
                    return append_with_projection(
                        hub,
                        workspace_id,
                        &room,
                        &projection,
                        entry,
                        seal,
                    );
                };
                let used_segments = projection
                    .used_segments_by_business
                    .get(tid)
                    .cloned()
                    .unwrap_or_default();
                (found, used_segments, tid)
            }
        };

    let owner_b64 = hub.roost_owner_b64().to_string();
    let local_owner_hex = roost_owner_hex(&owner_b64)?;

    if found.entry == *entry {
        if seal
            && !found.sealed
            && found.latest_state.is_none()
            && found.owner_hex == local_owner_hex
        {
            let (_next_seq, _sealed) = edit_existing_turn(
                RoostRoomWriter {
                    hub,
                    workspace_id,
                    room: &room,
                    owner_b64: &owner_b64,
                },
                &found.roost_turn_id,
                found.next_seq,
                Vec::new(),
                true,
            )?;
            return Ok(RoostStoredEntry {
                roost_turn_id: found.roost_turn_id.clone(),
                entry: entry.clone(),
            });
        }
        if seal
            && let Some(st) = &found.latest_state
            && !st.sealed
            && st.owner_hex == local_owner_hex
        {
            let (_next_seq, _sealed) = edit_existing_turn(
                RoostRoomWriter {
                    hub,
                    workspace_id,
                    room: &room,
                    owner_b64: &owner_b64,
                },
                &st.turn_id,
                st.next_seq,
                Vec::new(),
                true,
            )?;
        }
        return Ok(RoostStoredEntry {
            roost_turn_id: found.roost_turn_id.clone(),
            entry: found.entry.clone(),
        });
    }

    // In-place primary edit when unsealed, locally owned, and no state segment overlays it.
    if !found.sealed && found.latest_state.is_none() && found.owner_hex == local_owner_hex {
        let ops = roost_repair::build_primary_inplace_edit_ops(&found, entry)?;
        let (_next_seq, _sealed) = edit_existing_turn(
            RoostRoomWriter {
                hub,
                workspace_id,
                room: &room,
                owner_b64: &owner_b64,
            },
            &found.roost_turn_id,
            found.next_seq,
            ops,
            seal,
        )?;
        return Ok(RoostStoredEntry {
            roost_turn_id: found.roost_turn_id.clone(),
            entry: entry.clone(),
        });
    }

    // Sealed or foreign-owned primary: write or update a writer-scoped `state` segment.
    let state_content = build_roost_message_state_content(
        &found.primary_entry,
        &found.roost_turn_id,
        found.uses_lody_envelope.then_some(tid),
        entry,
    );
    if let Some(st) = &found.latest_state
        && !st.sealed
        && st.owner_hex == local_owner_hex
    {
        let ops = if st.content == state_content {
            Vec::new()
        } else {
            vec![RoostBatchWriteOp::Set {
                path: vec![RoostPathSegment::Key("content".to_string())],
                value_json: serde_json::to_string(&state_content)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
            }]
        };
        let (_next_seq, _sealed) = edit_existing_turn(
            RoostRoomWriter {
                hub,
                workspace_id,
                room: &room,
                owner_b64: &owner_b64,
            },
            &st.turn_id,
            st.next_seq,
            ops,
            seal,
        )?;
        return Ok(RoostStoredEntry {
            roost_turn_id: found.roost_turn_id.clone(),
            entry: entry.clone(),
        });
    }

    let seg_opt = (!used_segments.is_empty()).then_some(&used_segments);
    let segment_id = choose_state_segment_id(seg_opt, &found.roost_turn_id, &local_owner_hex);
    let parents = found
        .sealed_hash
        .as_ref()
        .map(|h| {
            vec![RoostParentRef {
                id: found.roost_turn_id.clone(),
                hash_hex: h.clone(),
            }]
        })
        .unwrap_or_default();
    let (_state_turn_id, _next_seq, _sealed) = create_lody_turn(
        RoostRoomWriter {
            hub,
            workspace_id,
            room: &room,
            owner_b64: &owner_b64,
        },
        tid,
        &segment_id,
        parents,
        &state_content,
        seal,
    )?;
    Ok(RoostStoredEntry {
        roost_turn_id: found.roost_turn_id.clone(),
        entry: entry.clone(),
    })
}

pub(crate) fn roost_upsert_raw_entry_with_seal(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    seal: bool,
) -> PortResult<RoostStoredEntry> {
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let doc_guard = doc_lock.lock();
    roost_upsert_raw_entry_with_seal_locked(hub, workspace_id, session_id, entry, seal, &doc_guard)
}

pub(super) fn roost_upsert_raw_entry_locked(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    doc_guard: &parking_lot::MutexGuard<'_, ()>,
) -> PortResult<()> {
    let _stored = roost_upsert_raw_entry_with_seal_locked(
        hub,
        workspace_id,
        session_id,
        entry,
        false,
        doc_guard,
    )?;
    Ok(())
}

pub(crate) fn roost_upsert_raw_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
) -> PortResult<()> {
    let _stored = roost_upsert_raw_entry_with_seal(hub, workspace_id, session_id, entry, false)?;
    Ok(())
}

pub(crate) fn roost_replace_raw_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entries: &[Value],
) -> PortResult<()> {
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let doc_guard = doc_lock.lock();
    for entry in entries {
        roost_upsert_raw_entry_locked(hub, workspace_id, session_id, entry, &doc_guard)?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "../../tests/support/roost_tests.rs"]
mod tests;
