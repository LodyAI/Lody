use super::{LoroEngineHub, map_v2_err, wire_to_value};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_engine::{
    ClientRequest, LodyKeyringProtector, RepoError, RoomKey, RoomKind, RpcResult,
};
use loro_repo_types::{
    RoostBatchWrite, RoostBatchWriteOp, RoostParentRef, RoostPathSegment, RoostQuery,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

pub(crate) struct RoostStoredEntry {
    pub(crate) roost_turn_id: String,
    pub(crate) next_seq: u64,
    pub(crate) sealed: bool,
    pub(crate) entry: Value,
}

const ROOST_READ_PAGE_LIMIT: usize = 256;
const MAX_STREAM_ID_BYTES: usize = 512;
const MAX_IDENTITY_TEXT_BYTES: usize = 1024;
const MAX_SUPERSESSION_TARGETS: usize = 4096;

static OWNER_HEX_CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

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
fn canonical_roost_room(workspace_id: &WorkspaceId, session_id: &str) -> PortResult<RoomKey> {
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

fn legacy_roost_room(session_id: &str) -> RoomKey {
    RoomKey::new(RoomKind::RoostStream, format!("session-{session_id}"))
}

fn derive_roost_owner_hex(writer_seed_b64: &str) -> PortResult<String> {
    let cache = OWNER_HEX_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(cached) = cache.lock().get(writer_seed_b64) {
        return Ok(cached.clone());
    }
    let raw = STANDARD.decode(writer_seed_b64).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid roost writer seed: {e}"),
        )
    })?;
    let seed: [u8; 32] = raw.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "roost writer seed must be 32 bytes",
        )
    })?;
    let protector = LodyKeyringProtector::new();
    let pubkey = protector
        .configure_namespace("__roost_owner_derive", [0u8; 32], Some(seed))
        .map_err(map_v2_err)?
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "failed to derive roost writer owner public key",
            )
        })?;
    let owner_hex = hex::encode(pubkey);
    cache
        .lock()
        .insert(writer_seed_b64.to_string(), owner_hex.clone());
    Ok(owner_hex)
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

fn has_unsafe_proto_keys(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(k, v)| {
            matches!(k.as_str(), "__proto__" | "constructor" | "prototype")
                || has_unsafe_proto_keys(v)
        }),
        Value::Array(arr) => arr.iter().any(has_unsafe_proto_keys),
        _ => false,
    }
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

fn apply_state_patch_visit(
    node: &mut Value,
    path: &[PatchSegment],
    patch: &StatePatch,
) -> Result<(), String> {
    if path.is_empty() {
        match patch {
            StatePatch::Set { content_json, .. } => {
                *node = serde_json::from_str(content_json)
                    .map_err(|_| "Roost state content operation is invalid".to_string())?;
                return Ok(());
            }
            StatePatch::Remove { .. } => {
                return Err("Roost state patch cannot remove root".to_string());
            }
            StatePatch::SpliceArray {
                index,
                delete,
                values_json,
                ..
            } => {
                let Some(arr) = node.as_array_mut() else {
                    return Err("Roost spliceArray target is not an array".to_string());
                };
                let replacement: Value = serde_json::from_str(values_json)
                    .map_err(|_| "Roost spliceArray valuesJson is invalid".to_string())?;
                let Some(rep_arr) = replacement.as_array() else {
                    return Err("Roost spliceArray valuesJson must be an array".to_string());
                };
                if *index > arr.len() || *delete > arr.len().saturating_sub(*index) {
                    return Err("Roost spliceArray bounds out of range".to_string());
                }
                arr.splice(*index..(*index + *delete), rep_arr.iter().cloned());
                return Ok(());
            }
            StatePatch::AppendText { text, .. } => {
                let Some(s) = node.as_str() else {
                    return Err("Roost appendText target is not a string".to_string());
                };
                let mut updated = String::with_capacity(s.len() + text.len());
                updated.push_str(s);
                updated.push_str(text);
                *node = Value::String(updated);
                return Ok(());
            }
            StatePatch::SpliceText {
                index,
                delete,
                text,
                ..
            } => {
                let Some(s) = node.as_str() else {
                    return Err("Roost spliceText target is not a string".to_string());
                };
                // Offsets in lody-message-state count Unicode scalar values.
                let scalar_len = s.chars().count();
                if *index > scalar_len || *delete > scalar_len.saturating_sub(*index) {
                    return Err("Roost spliceText bounds out of range".to_string());
                }
                let start_byte = s
                    .char_indices()
                    .nth(*index)
                    .map(|(b, _)| b)
                    .unwrap_or(s.len());
                let end_byte = s
                    .char_indices()
                    .nth(*index + *delete)
                    .map(|(b, _)| b)
                    .unwrap_or(s.len());
                let mut updated =
                    String::with_capacity(s.len() - (end_byte - start_byte) + text.len());
                updated.push_str(&s[..start_byte]);
                updated.push_str(text);
                updated.push_str(&s[end_byte..]);
                *node = Value::String(updated);
                return Ok(());
            }
        }
    }

    let (head, tail) = (&path[0], &path[1..]);
    match (node, head) {
        (Value::Object(map), PatchSegment::Key(key)) => {
            if matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
                return Err("Roost state patch targets unsafe object key".to_string());
            }
            if tail.is_empty() && matches!(patch, StatePatch::Remove { .. }) {
                if !map.contains_key(key) {
                    return Err(format!("Roost remove target key '{key}' does not exist"));
                }
                map.remove(key);
                return Ok(());
            }
            if !map.contains_key(key) {
                if tail.is_empty() && matches!(patch, StatePatch::Set { .. }) {
                    let StatePatch::Set { content_json, .. } = patch else {
                        unreachable!();
                    };
                    let val: Value = serde_json::from_str(content_json)
                        .map_err(|_| "Roost state content operation is invalid".to_string())?;
                    map.insert(key.clone(), val);
                    return Ok(());
                }
                return Err(format!("Roost patch target key '{key}' does not exist"));
            }
            let child = map.get_mut(key).ok_or("missing key")?;
            apply_state_patch_visit(child, tail, patch)
        }
        (Value::Array(arr), PatchSegment::Index(idx)) => {
            if tail.is_empty() && matches!(patch, StatePatch::Remove { .. }) {
                return Err("Roost state patch cannot remove array element".to_string());
            }
            let child = arr
                .get_mut(*idx)
                .ok_or_else(|| format!("Roost patch array index {idx} out of bounds"))?;
            apply_state_patch_visit(child, tail, patch)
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
        apply_state_patch_visit(&mut current, path, &patch)?;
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
    next_entry: &Value,
) -> Value {
    if !primary_entry.is_object() || !next_entry.is_object() {
        return next_entry.clone();
    }
    let mut path = Vec::new();
    let mut patches = Vec::new();
    collect_state_patches(primary_entry, next_entry, &mut path, &mut patches);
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
    let sealed_hash = turn
        .get("sealed_hash")
        .and_then(Value::as_str)
        .filter(|s| is_hex_bytes(s, 32))
        .map(ToOwned::to_owned);
    let body_verified = turn
        .get("body_verified")
        .and_then(Value::as_bool)
        .unwrap_or(true);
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
    primary_entry: &Value,
    primary_turn_id: &str,
    expected_business_id: Option<&str>,
    expected_role: Option<&str>,
    states_newest_first: impl Iterator<Item = &'a Value>,
) -> Value {
    for state_content in states_newest_first {
        let Ok(candidate) =
            apply_roost_message_state(primary_entry, primary_turn_id, state_content)
        else {
            continue;
        };
        if !candidate.is_object() {
            continue;
        }
        if let Some(expected_biz) = expected_business_id
            && entry_business_id(&candidate) != Some(expected_biz)
        {
            continue;
        }
        if let Some(expected_role) = expected_role
            && candidate.get("role").and_then(Value::as_str) != Some(expected_role)
        {
            continue;
        }
        return candidate;
    }
    primary_entry.clone()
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
        let primary_role = primary
            .primary_entry
            .get("role")
            .and_then(Value::as_str)
            .filter(|r| matches!(*r, "user" | "assistant" | "system"))
            .map(ToOwned::to_owned);

        let states = states_by_primary
            .remove(&primary.turn_id)
            .unwrap_or_default();
        let latest_state = states.last().cloned();
        let mut projected_entry = apply_latest_valid_state(
            &primary.primary_entry,
            &primary.turn_id,
            primary.business_id.as_deref(),
            primary_role.as_deref(),
            states.iter().rev().map(|s| &s.content),
        );

        overlay_permission_responses(&mut projected_entry, &permission_responses);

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

fn roost_read_query(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    query: RoostQuery,
) -> PortResult<Option<Value>> {
    match hub.engine().execute(ClientRequest::RoostRead {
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

fn read_raw_turn_batch(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_ids: &[String],
    out: &mut Vec<RawTurnRecord>,
) -> PortResult<()> {
    if turn_ids.is_empty() {
        return Ok(());
    }
    let snapshot = match roost_read_query(
        hub,
        workspace_id,
        room,
        RoostQuery::Turns {
            turn_ids: turn_ids.to_vec(),
        },
    ) {
        Ok(Some(v)) => v,
        Ok(None) => return Ok(()),
        Err(err) if turn_ids.len() > 1 && err.kind == PortErrorKind::InvalidInput => {
            let mid = turn_ids.len() / 2;
            read_raw_turn_batch(hub, workspace_id, room, &turn_ids[..mid], out)?;
            read_raw_turn_batch(hub, workspace_id, room, &turn_ids[mid..], out)?;
            return Ok(());
        }
        Err(err) => return Err(err),
    };
    let Some(items) = snapshot.get("turns").and_then(Value::as_array) else {
        return Ok(());
    };
    for item in items {
        if let Ok(Some(record)) = decode_raw_turn_record(item, false) {
            out.push(record);
        }
    }
    Ok(())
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
            return Ok((false, None, false));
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
                match parse_lody_envelope(&turn) {
                    Ok(Some(ParsedEnvelope::Supersession { supersedes })) => {
                        if turn.sealed && turn.body_verified {
                            superseded.extend(supersedes);
                        }
                    }
                    Ok(Some(ParsedEnvelope::Message {
                        business_id,
                        segment_id,
                        content,
                    })) => {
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
                    Ok(Some(ParsedEnvelope::PermissionResponse { .. })) | Err(_) => {}
                    Ok(None) => {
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
                let expected_role = primary
                    .primary_entry
                    .get("role")
                    .and_then(Value::as_str)
                    .filter(|r| matches!(*r, "user" | "assistant" | "system"));
                let projected = match states_newest_first.get(&primary.turn_id) {
                    Some(states) => apply_latest_valid_state(
                        &primary.primary_entry,
                        &primary.turn_id,
                        primary.business_id.as_deref(),
                        expected_role,
                        states.iter(),
                    ),
                    None => primary.primary_entry,
                };
                let role = projected.get("role").and_then(Value::as_str);
                if role == Some("assistant")
                    && projected.get("userTurnId").and_then(Value::as_str) == Some(queued_turn_id)
                    && (projected.get("endedAt").is_some_and(Value::is_number)
                        || projected.get("finished").and_then(Value::as_bool) == Some(true))
                {
                    return Ok((false, None, true));
                }
                if role == Some("user") && entry_business_id(&projected) == Some(queued_turn_id) {
                    let status = projected
                        .get("status")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    return Ok((true, status, false));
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
    Ok((false, None, false))
}

fn read_room_projection(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> PortResult<RoomProjectionState> {
    let mut before: Option<String> = None;
    let mut turn_ids: Vec<String> = Vec::new();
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
            return Ok(RoomProjectionState::default());
        };
        let Some(headers) = snapshot.get("headers").and_then(Value::as_array) else {
            break;
        };
        if headers.is_empty() {
            break;
        }
        let mut last_id: Option<String> = None;
        for item in headers {
            if let Some(id) = item
                .get("header")
                .and_then(|h| h.get("turn_id"))
                .or_else(|| item.get("turn_id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let id_owned = id.to_string();
                last_id = Some(id_owned.clone());
                turn_ids.push(id_owned);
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
    if turn_ids.is_empty() {
        return Ok(RoomProjectionState::default());
    }
    turn_ids.reverse();

    let mut raw_turns = Vec::with_capacity(turn_ids.len());
    for chunk in turn_ids.chunks(ROOST_READ_PAGE_LIMIT) {
        read_raw_turn_batch(hub, workspace_id, room, chunk, &mut raw_turns)?;
    }
    project_raw_turns(raw_turns, false).map_err(|msg| PortError::new(PortErrorKind::Internal, msg))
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
            next_seq: p.next_seq,
            sealed: p.sealed,
            entry: p.entry,
        })
        .collect())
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

enum RoostExportQueryError {
    RoomNotFound,
    InvalidInput(String),
    Reason(String),
}

impl RoostExportQueryError {
    fn into_reason(self, not_found_reason: &str) -> String {
        match self {
            Self::RoomNotFound => not_found_reason.to_string(),
            Self::InvalidInput(msg) | Self::Reason(msg) => msg,
        }
    }
}

fn roost_export_query(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    query: RoostQuery,
) -> Result<Value, RoostExportQueryError> {
    match hub.engine().execute(ClientRequest::RoostRead {
        namespace: workspace_id.0.clone(),
        room: room.clone(),
        query,
    }) {
        Ok(RpcResult::DocSnapshot { value, .. }) => {
            let val = wire_to_value(&value)
                .map_err(|e| RoostExportQueryError::Reason(e.message().to_string()))?;
            Ok(val.get("data").cloned().unwrap_or(val))
        }
        Ok(_) => Err(RoostExportQueryError::Reason(
            "unexpected rpc result while reading Roost stream".to_string(),
        )),
        Err(RepoError::RoomNotFound(_)) => Err(RoostExportQueryError::RoomNotFound),
        Err(err) => {
            let mapped = map_v2_err(err);
            if mapped.kind == PortErrorKind::InvalidInput {
                Err(RoostExportQueryError::InvalidInput(
                    mapped.message().to_string(),
                ))
            } else {
                Err(RoostExportQueryError::Reason(mapped.message().to_string()))
            }
        }
    }
}

fn read_roost_export_cursor(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> Result<String, RoostExportQueryError> {
    let data = roost_export_query(hub, workspace_id, room, RoostQuery::Changes)?;
    let Some(cursor) = data.get("cursor").and_then(Value::as_str) else {
        return Err(RoostExportQueryError::Reason(
            "Malformed Roost changes response missing cursor".to_string(),
        ));
    };
    if cursor.is_empty() {
        return Err(RoostExportQueryError::Reason(
            "Malformed Roost changes response with empty cursor".to_string(),
        ));
    }
    Ok(cursor.to_string())
}

fn verify_empty_roost_stream_has_no_pending_or_rejected_events(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> Result<(), String> {
    let mut after = "0".to_string();
    loop {
        let data = roost_export_query(
            hub,
            workspace_id,
            room,
            RoostQuery::Events {
                after: after.clone(),
                limit: ROOST_READ_PAGE_LIMIT,
            },
        )
        .map_err(|e| e.into_reason("Roost conversation stream became unavailable"))?;
        let Some(events) = data.get("events").and_then(Value::as_array) else {
            return Err("Malformed Roost events response".to_string());
        };
        for ev in events {
            let kind = ev.pointer("/change/kind").and_then(Value::as_str);
            if !matches!(kind, Some("index_changed")) {
                return Err(
                    "Roost stream has events or rejected writes without complete turn headers"
                        .to_string(),
                );
            }
        }
        if data.get("has_more").and_then(Value::as_bool) != Some(true) {
            return Ok(());
        }
        let Some(next) = data
            .get("next_cursor")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && *s != after.as_str())
        else {
            return Err("Roost events pagination stalled without advancing cursor".to_string());
        };
        after = next.to_string();
    }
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

#[allow(dead_code)]
pub(crate) fn extract_roost_export_entry(expected_id: &str, item: &Value) -> Result<Value, String> {
    let Some(record) = decode_raw_turn_record(item, true)? else {
        return Err(format!("Roost turn {expected_id} is missing turn payload"));
    };
    if record.turn_id != expected_id {
        return Err(format!("Roost turn response id mismatch for {expected_id}"));
    }
    let entry = if let Some(raw_entry) = record.content.get("rawEntry") {
        if !raw_entry.is_object() {
            return Err(format!("Roost turn {expected_id} has non-object rawEntry"));
        }
        raw_entry.clone()
    } else if record.content.get("lodyHistory").is_some() {
        return Err(format!(
            "Roost turn {expected_id} uses lodyHistory envelope which cannot be projected by Rust export"
        ));
    } else if record.content.is_object()
        && record.content.get("id").is_some()
        && record.content.get("role").is_some()
    {
        record.content
    } else {
        return Err(format!(
            "Roost turn {expected_id} has unrecognized content payload"
        ));
    };
    validate_export_entry_fields(expected_id, &entry)?;
    Ok(entry)
}

fn read_roost_export_raw_turn_batch(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_ids: &[String],
    out: &mut Vec<RawTurnRecord>,
) -> Result<(), String> {
    if turn_ids.is_empty() {
        return Ok(());
    }
    let snapshot = match roost_export_query(
        hub,
        workspace_id,
        room,
        RoostQuery::Turns {
            turn_ids: turn_ids.to_vec(),
        },
    ) {
        Ok(v) => v,
        Err(RoostExportQueryError::InvalidInput(_)) if turn_ids.len() > 1 => {
            let mid = turn_ids.len() / 2;
            read_roost_export_raw_turn_batch(hub, workspace_id, room, &turn_ids[..mid], out)?;
            read_roost_export_raw_turn_batch(hub, workspace_id, room, &turn_ids[mid..], out)?;
            return Ok(());
        }
        Err(err) => {
            return Err(err.into_reason("Roost conversation stream became unavailable"));
        }
    };
    let Some(items) = snapshot.get("turns").and_then(Value::as_array) else {
        return Err("Malformed Roost turns response".to_string());
    };
    if items.len() != turn_ids.len() {
        return Err(format!(
            "Roost turns response length mismatch: expected {}, got {}",
            turn_ids.len(),
            items.len()
        ));
    }
    for (expected_id, item) in turn_ids.iter().zip(items.iter()) {
        let Some(rec) = decode_raw_turn_record(item, true)? else {
            return Err(format!("Roost turn {expected_id} is missing turn payload"));
        };
        if rec.turn_id != *expected_id {
            return Err(format!("Roost turn response id mismatch for {expected_id}"));
        }
        out.push(rec);
    }
    Ok(())
}

pub(crate) fn roost_export_visible_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> RoostExportRead {
    const MAX_ATTEMPTS: usize = 3;
    let canonical = canonical_roost_room(workspace_id, session_id).ok();
    let legacy = legacy_roost_room(session_id);
    let mut room = canonical.clone().unwrap_or_else(|| legacy.clone());

    for attempt in 0..MAX_ATTEMPTS {
        let cursor_before = match read_roost_export_cursor(hub, workspace_id, &room) {
            Ok(cursor) => cursor,
            Err(RoostExportQueryError::RoomNotFound)
                if canonical.as_ref().is_some_and(|c| c == &room) =>
            {
                room = legacy.clone();
                match read_roost_export_cursor(hub, workspace_id, &room) {
                    Ok(cursor) => cursor,
                    Err(err) => {
                        return RoostExportRead::Gap {
                            reason: err.into_reason("Roost conversation stream does not exist"),
                        };
                    }
                }
            }
            Err(err) => {
                return RoostExportRead::Gap {
                    reason: err.into_reason("Roost conversation stream does not exist"),
                };
            }
        };

        let mut before: Option<String> = None;
        let mut turn_ids: Vec<String> = Vec::new();
        let mut seen_turn_ids: HashSet<String> = HashSet::new();

        loop {
            let snapshot = match roost_export_query(
                hub,
                workspace_id,
                &room,
                RoostQuery::Headers {
                    before: before.clone(),
                    after: None,
                    limit: ROOST_READ_PAGE_LIMIT,
                },
            ) {
                Ok(v) => v,
                Err(err) => {
                    let not_found_msg = if before.is_none() {
                        "Roost conversation stream does not exist"
                    } else {
                        "Roost conversation stream became unavailable while paging headers"
                    };
                    return RoostExportRead::Gap {
                        reason: err.into_reason(not_found_msg),
                    };
                }
            };
            let Some(headers) = snapshot.get("headers").and_then(Value::as_array) else {
                return RoostExportRead::Gap {
                    reason: "Malformed Roost headers response".to_string(),
                };
            };
            if headers.is_empty() {
                if before.is_none()
                    && cursor_before != "0"
                    && let Err(reason) = verify_empty_roost_stream_has_no_pending_or_rejected_events(
                        hub,
                        workspace_id,
                        &room,
                    )
                {
                    return RoostExportRead::Gap { reason };
                }
                break;
            }
            let mut last_id: Option<String> = None;
            for item in headers {
                let status = item.get("status").and_then(Value::as_str);
                if status != Some("found") {
                    return RoostExportRead::Gap {
                        reason: format!(
                            "Roost turn header is unavailable or incomplete (status: {})",
                            status.unwrap_or("malformed")
                        ),
                    };
                }
                let Some(turn_id) = item
                    .get("header")
                    .and_then(|h| h.get("turn_id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    return RoostExportRead::Gap {
                        reason: "Malformed Roost turn header missing turn_id".to_string(),
                    };
                };
                if !seen_turn_ids.insert(turn_id.to_string()) {
                    return RoostExportRead::Gap {
                        reason: format!(
                            "Duplicate Roost turn header encountered while paging ({turn_id})"
                        ),
                    };
                }
                last_id = Some(turn_id.to_string());
                turn_ids.push(turn_id.to_string());
            }
            if headers.len() < ROOST_READ_PAGE_LIMIT {
                break;
            }
            match last_id {
                Some(next_before) if before.as_deref() != Some(next_before.as_str()) => {
                    before = Some(next_before);
                }
                _ => {
                    return RoostExportRead::Gap {
                        reason: "Roost header pagination stalled without advancing cursor"
                            .to_string(),
                    };
                }
            }
        }

        let mut raw_turns = Vec::with_capacity(turn_ids.len());
        if !turn_ids.is_empty() {
            turn_ids.reverse();
            for chunk in turn_ids.chunks(ROOST_READ_PAGE_LIMIT) {
                if let Err(reason) = read_roost_export_raw_turn_batch(
                    hub,
                    workspace_id,
                    &room,
                    chunk,
                    &mut raw_turns,
                ) {
                    return RoostExportRead::Gap { reason };
                }
            }
        }

        let projection = match project_raw_turns(raw_turns, true) {
            Ok(p) => p,
            Err(reason) => return RoostExportRead::Gap { reason },
        };
        let mut entries = Vec::with_capacity(projection.visible.len());
        for item in projection.visible {
            if let Err(reason) = validate_export_entry_fields(&item.roost_turn_id, &item.entry) {
                return RoostExportRead::Gap { reason };
            }
            entries.push(item.entry);
        }

        match read_roost_export_cursor(hub, workspace_id, &room) {
            Ok(cursor_after) if cursor_after == cursor_before => {
                return RoostExportRead::Entries(entries);
            }
            Ok(_) if attempt + 1 < MAX_ATTEMPTS => continue,
            Ok(_) => {
                return RoostExportRead::Gap {
                    reason: "Roost conversation changed concurrently while exporting".to_string(),
                };
            }
            Err(err) => {
                return RoostExportRead::Gap {
                    reason: err.into_reason("Roost conversation stream became unavailable"),
                };
            }
        }
    }

    RoostExportRead::Gap {
        reason: "Roost conversation changed concurrently while exporting".to_string(),
    }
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

fn execute_batch(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    seed: &str,
    writes: Vec<RoostBatchWrite>,
) -> PortResult<(String, u64, bool)> {
    let res = hub.execute(ClientRequest::RoostWriteBatch {
        namespace: workspace_id.0.clone(),
        room: room.clone(),
        writer_seed_b64: seed.to_string(),
        writes,
        index_puts: Vec::new(),
        expected_event_cursor: None,
        expected_indexes: Vec::new(),
        receipt_checks: Vec::new(),
        commit_metadata: None,
        derived_indexes: None,
        exclusive: false,
        writer: None,
    })?;
    let RpcResult::RoostBatch {
        updates,
        once_results,
        ..
    } = res
    else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected rpc result for roost_write_batch",
        ));
    };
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
    Ok((turn_id_hex, next_seq, sealed))
}

fn create_lody_turn(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    seed: &str,
    business_id: &str,
    segment_id: &str,
    parents: Vec<RoostParentRef>,
    content: &Value,
    seal: bool,
) -> PortResult<(String, u64, bool)> {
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
    let (turn_id_hex, next_seq, sealed_in_batch) =
        execute_batch(hub, workspace_id, room, seed, writes)?;
    Ok((turn_id_hex, next_seq, seal && sealed_in_batch))
}

fn edit_existing_turn(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    seed: &str,
    turn_id_hex: &str,
    expected_next_seq: u64,
    ops: Vec<RoostBatchWriteOp>,
    seal: bool,
) -> PortResult<(u64, bool)> {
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
    if writes.is_empty() {
        return Ok((expected_next_seq, false));
    }
    let (_, next_seq, _) = execute_batch(hub, workspace_id, room, seed, writes)?;
    Ok((next_seq, seal))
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
    let seed = hub.roost_writer_seed_b64().to_string();
    let local_owner_hex = derive_roost_owner_hex(&seed)?;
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
                let (next_seq, sealed) = edit_existing_turn(
                    hub,
                    workspace_id,
                    room,
                    &seed,
                    &existing.roost_turn_id,
                    existing.next_seq,
                    Vec::new(),
                    true,
                )?;
                return Ok(RoostStoredEntry {
                    roost_turn_id: existing.roost_turn_id.clone(),
                    next_seq,
                    sealed,
                    entry: entry.clone(),
                });
            }
            return Ok(RoostStoredEntry {
                roost_turn_id: existing.roost_turn_id.clone(),
                next_seq: existing.next_seq,
                sealed: existing.sealed,
                entry: existing.entry.clone(),
            });
        }
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!("Roost turn '{tid}' already exists with different content"),
        ));
    }

    let Some(business_id) = target_id else {
        let content_json = serde_json::to_string(entry)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let parents = resolve_parents_for_new_turn(projection, entry);
        let (turn_id_hex, next_seq, _) = execute_batch(
            hub,
            workspace_id,
            room,
            &seed,
            vec![RoostBatchWrite::Create {
                parents,
                content_json,
            }],
        )?;
        let (next_seq, sealed) = if seal {
            edit_existing_turn(
                hub,
                workspace_id,
                room,
                &seed,
                &turn_id_hex,
                next_seq,
                Vec::new(),
                true,
            )?
        } else {
            (next_seq, false)
        };
        return Ok(RoostStoredEntry {
            roost_turn_id: turn_id_hex,
            next_seq,
            sealed,
            entry: entry.clone(),
        });
    };

    let segment_id = choose_primary_segment_id(
        projection.used_segments_by_business.get(business_id),
        business_id,
        entry,
    );
    let parents = resolve_parents_for_new_turn(projection, entry);
    let (turn_id_hex, next_seq, sealed) = create_lody_turn(
        hub,
        workspace_id,
        room,
        &seed,
        business_id,
        &segment_id,
        parents,
        entry,
        seal,
    )?;
    Ok(RoostStoredEntry {
        roost_turn_id: turn_id_hex,
        next_seq,
        sealed,
        entry: entry.clone(),
    })
}

fn roost_append_raw_entry_with_seal(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    seal: bool,
) -> PortResult<RoostStoredEntry> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
    let projection = read_room_projection(hub, workspace_id, &room)?;
    append_with_projection(hub, workspace_id, &room, &projection, entry, seal)
}

pub(crate) fn roost_append_raw_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
) -> PortResult<()> {
    drop(roost_append_raw_entry_with_seal(
        hub,
        workspace_id,
        session_id,
        entry,
        false,
    )?);
    Ok(())
}

pub(crate) fn roost_upsert_raw_entry_with_seal(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    seal: bool,
) -> PortResult<RoostStoredEntry> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
    let projection = read_room_projection(hub, workspace_id, &room)?;
    let target_id = entry_business_id(entry);
    let Some(tid) = target_id else {
        return append_with_projection(hub, workspace_id, &room, &projection, entry, seal);
    };
    let Some(found) = projection
        .visible
        .iter()
        .rev()
        .find(|p| entry_business_id(&p.entry) == Some(tid))
    else {
        return append_with_projection(hub, workspace_id, &room, &projection, entry, seal);
    };

    let seed = hub.roost_writer_seed_b64().to_string();
    let local_owner_hex = derive_roost_owner_hex(&seed)?;

    if found.entry == *entry {
        if seal
            && !found.sealed
            && found.latest_state.is_none()
            && found.owner_hex == local_owner_hex
        {
            let (next_seq, sealed) = edit_existing_turn(
                hub,
                workspace_id,
                &room,
                &seed,
                &found.roost_turn_id,
                found.next_seq,
                Vec::new(),
                true,
            )?;
            return Ok(RoostStoredEntry {
                roost_turn_id: found.roost_turn_id.clone(),
                next_seq,
                sealed,
                entry: entry.clone(),
            });
        }
        if seal
            && let Some(st) = &found.latest_state
            && !st.sealed
            && st.owner_hex == local_owner_hex
        {
            let _ = edit_existing_turn(
                hub,
                workspace_id,
                &room,
                &seed,
                &st.turn_id,
                st.next_seq,
                Vec::new(),
                true,
            )?;
        }
        return Ok(RoostStoredEntry {
            roost_turn_id: found.roost_turn_id.clone(),
            next_seq: found.next_seq,
            sealed: found.sealed,
            entry: found.entry.clone(),
        });
    }

    // In-place primary edit when unsealed, locally owned, and no state segment overlays it.
    if !found.sealed && found.latest_state.is_none() && found.owner_hex == local_owner_hex {
        let ops = if found.uses_lody_envelope {
            vec![RoostBatchWriteOp::Set {
                path: vec![RoostPathSegment::Key("content".to_string())],
                value_json: serde_json::to_string(entry)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
            }]
        } else if found.uses_raw_entry {
            vec![RoostBatchWriteOp::Set {
                path: vec![RoostPathSegment::Key("rawEntry".to_string())],
                value_json: serde_json::to_string(entry)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
            }]
        } else {
            build_direct_object_edit_ops(&found.primary_entry, entry)?
        };
        let (next_seq, sealed) = edit_existing_turn(
            hub,
            workspace_id,
            &room,
            &seed,
            &found.roost_turn_id,
            found.next_seq,
            ops,
            seal,
        )?;
        return Ok(RoostStoredEntry {
            roost_turn_id: found.roost_turn_id.clone(),
            next_seq,
            sealed,
            entry: entry.clone(),
        });
    }

    // Sealed or foreign-owned primary: write or update a writer-scoped `state` segment.
    let state_content =
        build_roost_message_state_content(&found.primary_entry, &found.roost_turn_id, entry);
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
        let _ = edit_existing_turn(
            hub,
            workspace_id,
            &room,
            &seed,
            &st.turn_id,
            st.next_seq,
            ops,
            seal,
        )?;
        return Ok(RoostStoredEntry {
            roost_turn_id: found.roost_turn_id.clone(),
            next_seq: found.next_seq,
            sealed: found.sealed,
            entry: entry.clone(),
        });
    }

    let segment_id = choose_state_segment_id(
        projection.used_segments_by_business.get(tid),
        &found.roost_turn_id,
        &local_owner_hex,
    );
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
    let _ = create_lody_turn(
        hub,
        workspace_id,
        &room,
        &seed,
        tid,
        &segment_id,
        parents,
        &state_content,
        seal,
    )?;
    Ok(RoostStoredEntry {
        roost_turn_id: found.roost_turn_id.clone(),
        next_seq: found.next_seq,
        sealed: found.sealed,
        entry: entry.clone(),
    })
}

pub(crate) fn roost_upsert_raw_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
) -> PortResult<()> {
    drop(roost_upsert_raw_entry_with_seal(
        hub,
        workspace_id,
        session_id,
        entry,
        false,
    )?);
    Ok(())
}

pub(crate) fn roost_replace_raw_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entries: &[Value],
) -> PortResult<()> {
    for entry in entries {
        roost_upsert_raw_entry(hub, workspace_id, session_id, entry)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::MachineId;

    fn sync_roost_room_via_export_import(
        src: &LoroEngineHub,
        dst: &LoroEngineHub,
        ws: &WorkspaceId,
        room: &RoomKey,
    ) {
        dst.ensure_room(ws, room, BTreeMap::new())
            .expect("ensure dst room");
        let RpcResult::DocSnapshot { value, .. } = src
            .engine()
            .execute(ClientRequest::RoostRead {
                namespace: ws.0.clone(),
                room: room.clone(),
                query: RoostQuery::Headers {
                    before: None,
                    after: None,
                    limit: 256,
                },
            })
            .expect("read src headers")
        else {
            panic!("expected DocSnapshot");
        };
        let v = wire_to_value(&value).expect("wire");
        let headers = v
            .pointer("/data/headers")
            .and_then(Value::as_array)
            .expect("headers array");
        let mut updates_b64 = Vec::new();
        for item in headers.iter().rev() {
            let tid = item
                .pointer("/header/turn_id")
                .and_then(Value::as_str)
                .expect("turn_id");
            let next_seq = item
                .pointer("/header/next_seq")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(1);
            let RpcResult::DocSnapshot { value: exp, .. } = src
                .engine()
                .execute(ClientRequest::RoostRead {
                    namespace: ws.0.clone(),
                    room: room.clone(),
                    query: RoostQuery::ExportUpdates {
                        turn_id: tid.to_string(),
                        from: "0".to_string(),
                        limit: next_seq.max(1),
                    },
                })
                .expect("export updates")
            else {
                panic!("expected DocSnapshot");
            };
            let ev = wire_to_value(&exp).expect("wire");
            let b64 = ev
                .pointer("/data/batch_b64")
                .and_then(Value::as_str)
                .expect("batch_b64")
                .to_string();
            updates_b64.push(b64);
        }
        drop(
            dst.execute(ClientRequest::ImportRoomState {
                namespace: ws.0.clone(),
                room: room.clone(),
                snapshot_b64: None,
                updates_b64,
                enqueue_outbox: false,
                writer: None,
            })
            .expect("import room updates into dst"),
        );
    }

    #[test]
    fn canonical_room_and_lody_history_roundtrip_across_ts_wire_and_rust_engines() {
        let hub_ts = LoroEngineHub::in_memory(MachineId("m_ts_peer".to_string()));
        let hub_rs = LoroEngineHub::in_memory(MachineId("m_rs_peer".to_string()));
        let ws = WorkspaceId("ws-interop-1".to_string());
        let sid = "sess-interop-1";
        let room = canonical_roost_room(&ws, sid).expect("canonical room");
        assert_eq!(room.id, "ws-interop-1:sh:sess-interop-1");

        // 1. TS peer writes a sealed primary user turn + unsealed primary assistant turn using lodyHistory v1.
        hub_ts
            .ensure_room(&ws, &room, BTreeMap::new())
            .expect("ensure ts room");
        let ts_seed = hub_ts.roost_writer_seed_b64().to_string();
        let ts_owner_hex = derive_roost_owner_hex(&ts_seed).expect("ts owner");

        let user_entry = json!({
            "id": "u-ts-1",
            "role": "user",
            "status": "pending",
            "read": false,
            "timestamp": "2026-12-13T00:00:00Z",
            "items": [{ "type": "text", "text": "hello from TS" }],
        });
        let (u_turn_id, _, u_sealed) = create_lody_turn(
            &hub_ts,
            &ws,
            &room,
            &ts_seed,
            "u-ts-1",
            "primary",
            Vec::new(),
            &user_entry,
            true,
        )
        .expect("ts create sealed user turn");
        assert!(u_sealed);

        let asst_entry = json!({
            "id": "a-ts-1",
            "role": "assistant",
            "userTurnId": "u-ts-1",
            "timestamp": "2026-12-13T00:00:01Z",
            "finished": false,
            "items": [
                { "type": "text", "text": "Hi " },
                {
                    "type": "tool_call",
                    "toolCallId": "tc-1",
                    "status": "pending",
                    "permissionRequest": { "requestId": "perm-1" }
                }
            ],
        });
        let (a_turn_id, _, _) = create_lody_turn(
            &hub_ts,
            &ws,
            &room,
            &ts_seed,
            "a-ts-1",
            "primary",
            Vec::new(),
            &asst_entry,
            false,
        )
        .expect("ts create unsealed assistant turn");

        // TS also appends a sealed permission_response segment for perm-1.
        let perm_env = json!({
            "lodyHistory": {
                "version": "1",
                "kind": "permission_response",
                "businessId": "perm-1",
                "segmentId": format!("response:{ts_owner_hex}"),
            },
            "content": {
                "assistantBusinessId": "a-ts-1",
                "outcome": { "outcome": "selected", "optionId": "allow-once" },
            },
            "attachments": [],
        });
        let perm_key = lody_message_binding_key_b64(
            "permission_response",
            "perm-1",
            &format!("response:{ts_owner_hex}"),
        );
        execute_batch(
            &hub_ts,
            &ws,
            &room,
            &ts_seed,
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: perm_key.clone(),
                    parents: Vec::new(),
                    content_json: perm_env.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: perm_key,
                    expected_next_seq: 1,
                },
            ],
        )
        .expect("ts permission response");

        // Sync TS -> Rust via Roost wire updates.
        sync_roost_room_via_export_import(&hub_ts, &hub_rs, &ws, &room);

        // Rust reads both turns + permission_response overlay.
        let rs_entries = roost_read_raw_entries(&hub_rs, &ws, sid).expect("rust read");
        assert_eq!(rs_entries.len(), 2);
        assert_eq!(rs_entries[0]["id"], "u-ts-1");
        assert_eq!(rs_entries[0]["status"], "pending");
        assert_eq!(
            rs_entries[1]["items"][1]["permissionRequest"]["outcome"],
            json!({ "outcome": "selected", "optionId": "allow-once" })
        );

        // 2. Rust updates BOTH the sealed TS user turn (status -> handled) AND the foreign unsealed
        // assistant turn (streaming text + finished: true): neither fails Unauthorized or drops silently.
        let mut updated_user = rs_entries[0].clone();
        updated_user["status"] = json!("handled");
        updated_user["read"] = json!(true);
        let u_res = roost_upsert_raw_entry_with_seal(&hub_rs, &ws, sid, &updated_user, false)
            .expect("rust updates sealed foreign user turn via state segment");
        assert_eq!(u_res.roost_turn_id, u_turn_id);

        let mut updated_asst = rs_entries[1].clone();
        updated_asst["items"][0]["text"] = json!("Hi there!");
        updated_asst["finished"] = json!(true);
        let a_res = roost_upsert_raw_entry_with_seal(&hub_rs, &ws, sid, &updated_asst, true)
            .expect("rust updates unsealed foreign assistant turn via state segment");
        assert_eq!(a_res.roost_turn_id, a_turn_id);

        // Rust also appends a brand new turn u-rs-2; verify it uses lodyHistory v1 envelope.
        let rs_user_2 = json!({
            "id": "u-rs-2",
            "role": "user",
            "status": "pending",
            "timestamp": "2026-12-13T00:00:02Z",
            "items": [{ "type": "text", "text": "from rust" }],
        });
        roost_append_raw_entry(&hub_rs, &ws, sid, &rs_user_2).expect("rust append");

        // Sync Rust -> TS and verify TS sees exact state segments + lodyHistory v1 envelope!
        sync_roost_room_via_export_import(&hub_rs, &hub_ts, &ws, &room);
        let ts_read = roost_read_raw_entries(&hub_ts, &ws, sid).expect("ts read back");
        assert_eq!(ts_read.len(), 3);
        assert_eq!(ts_read[0]["status"], "handled");
        assert_eq!(ts_read[0]["read"], true);
        assert_eq!(ts_read[1]["items"][0]["text"], "Hi there!");
        assert_eq!(ts_read[1]["finished"], true);
        assert_eq!(ts_read[2]["id"], "u-rs-2");

        // Verify raw wire envelope on hub_ts for u-rs-2 matches lodyHistory v1 contract.
        let proj = read_room_projection(&hub_ts, &ws, &room).expect("projection");
        assert!(proj.visible[2].uses_lody_envelope);

        // 3. TS supersedes old u-ts-1 + a-ts-1 and creates replacement primary:digest for u-ts-1.
        let (u_sealed_hash, a_sealed_hash) = {
            let p_u = &proj.visible[0];
            let p_a = &proj.visible[1];
            // Seal a-ts-1 from TS first (per TS replaceEditableTail contract).
            let (_, _, _) = edit_existing_turn(
                &hub_ts,
                &ws,
                &room,
                &ts_seed,
                &p_a.roost_turn_id,
                p_a.next_seq,
                Vec::new(),
                true,
            )
            .expect("seal a-ts-1 on ts");
            let proj2 = read_room_projection(&hub_ts, &ws, &room).expect("proj2");
            (
                proj2.visible[0].sealed_hash.clone().expect("u hash"),
                proj2.visible[1].sealed_hash.clone().expect("a hash"),
            )
        };
        let mut targets = vec![
            (u_turn_id.clone(), u_sealed_hash),
            (a_turn_id.clone(), a_sealed_hash),
        ];
        targets.sort_by(|a, b| a.0.cmp(&b.0));
        let sup_parents: Vec<RoostParentRef> = targets
            .iter()
            .map(|(id, hash)| RoostParentRef {
                id: id.clone(),
                hash_hex: hash.clone(),
            })
            .collect();
        let sup_ids: Vec<String> = targets.iter().map(|(id, _)| id.clone()).collect();
        let sup_env = json!({
            "lodyHistory": {
                "version": "1",
                "kind": "supersession",
                "businessId": "op-edit-resend-1",
                "segmentId": "supersession",
            },
            "content": {
                "version": "1",
                "supersedes": sup_ids,
            },
            "attachments": [],
        });
        let sup_key =
            lody_message_binding_key_b64("supersession", "op-edit-resend-1", "supersession");
        let rep_entry = json!({
            "id": "u-ts-1",
            "role": "user",
            "status": "pending",
            "timestamp": "2026-12-13T00:00:03Z",
            "items": [{ "type": "text", "text": "edited resend prompt" }],
        });
        let rep_env = build_lody_message_envelope("u-ts-1", "primary:edited1", &rep_entry);
        let rep_key = lody_message_binding_key_b64("message", "u-ts-1", "primary:edited1");
        execute_batch(
            &hub_ts,
            &ws,
            &room,
            &ts_seed,
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: sup_key.clone(),
                    parents: sup_parents,
                    content_json: sup_env.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: sup_key,
                    expected_next_seq: 1,
                },
                RoostBatchWrite::CreateOnce {
                    key_b64: rep_key.clone(),
                    parents: Vec::new(),
                    content_json: rep_env.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: rep_key,
                    expected_next_seq: 1,
                },
            ],
        )
        .expect("supersede and append replacement");

        sync_roost_room_via_export_import(&hub_ts, &hub_rs, &ws, &room);
        let after_sup = roost_read_raw_entries(&hub_rs, &ws, sid).expect("rust read after sup");
        assert_eq!(after_sup.len(), 2);
        assert_eq!(after_sup[0]["id"], "u-rs-2");
        assert_eq!(after_sup[1]["id"], "u-ts-1");
        assert_eq!(after_sup[1]["items"][0]["text"], "edited resend prompt");
    }

    #[test]
    fn splice_text_and_splice_array_patches_handle_unicode_scalars_and_idempotent_create_once() {
        let primary = json!({
            "id": "t-uni",
            "role": "assistant",
            "timestamp": "2026-12-13T00:00:00Z",
            "items": [{ "type": "text", "text": "a😀c" }],
        });
        let state = json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": "01900000000070008000000000000001",
            "patches": [
                {
                    "kind": "spliceText",
                    "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }],
                    "index": 1,
                    "delete": 1,
                    "text": "🚀b",
                },
                {
                    "kind": "spliceArray",
                    "path": [{ "key": "items" }],
                    "index": 1,
                    "delete": 0,
                    "valuesJson": "[{\"type\":\"thought\",\"text\":\"hmm\"}]",
                }
            ]
        });
        let projected =
            apply_roost_message_state(&primary, "01900000000070008000000000000001", &state)
                .expect("apply unicode spliceText + spliceArray");
        assert_eq!(projected["items"][0]["text"], "a🚀bc");
        assert_eq!(projected["items"][1]["type"], "thought");

        // Reconnect retry with identical roost_append_raw_entry is idempotent; conflicting content fails Conflict.
        let hub = LoroEngineHub::in_memory(MachineId("m_idemp".to_string()));
        let ws = WorkspaceId("ws-idemp".to_string());
        let sid = "sess-idemp";
        let entry = json!({
            "id": "u-retry",
            "role": "user",
            "status": "pending",
            "timestamp": "2026-12-13T00:00:00Z",
            "items": [{ "type": "text", "text": "once" }],
        });
        roost_append_raw_entry(&hub, &ws, sid, &entry).expect("first append");
        roost_append_raw_entry(&hub, &ws, sid, &entry).expect("idempotent retry append");
        let conflict = roost_append_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": "u-retry",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-13T00:00:00Z",
                "items": [{ "type": "text", "text": "tampered" }],
            }),
        )
        .expect_err("conflicting content on same id must fail Conflict");
        assert_eq!(conflict.kind, PortErrorKind::Conflict);
        assert_eq!(
            roost_read_raw_entries(&hub, &ws, sid).expect("read").len(),
            1
        );
    }
}
