//! Pure Roost `{ws}:sh:{sid}` history reconstruction without IO.
//!
//! Mirrors `apps/cli-rs/crates/engine/src/session_loro/roost.rs` and
//! `apps/cli-rs/crates/engine/src/history.rs` so both `lodyHistory` v1
//! envelopes (`primary` + `state:*` + `permission_response` + `supersession`)
//! and legacy/daemon `HistoryTurnRecord` entries project deterministically.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

const MAX_IDENTITY_TEXT_BYTES: usize = 1024;
const MAX_SUPERSESSION_TARGETS: usize = 4096;

fn default_next_seq() -> u64 {
    1
}

fn default_true() -> bool {
    true
}

/// Raw Roost turn payload read from `loro-repo-client` (`RoostQuery::Turns`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawRoostTurn {
    pub turn_id: String,
    #[serde(default)]
    pub owner_hex: String,
    #[serde(default)]
    pub parents: Vec<(String, String)>,
    #[serde(default = "default_next_seq")]
    pub next_seq: u64,
    #[serde(default)]
    pub sealed: bool,
    #[serde(default)]
    pub sealed_hash: Option<String>,
    #[serde(default = "default_true")]
    pub body_verified: bool,
    pub content: Value,
}

impl RawRoostTurn {
    /// Decodes one item from `RoostQuery::Turns` (`{ status, turn }`) into a [`RawRoostTurn`].
    pub fn from_roost_turns_item(item: &Value) -> Option<Self> {
        if item.get("status").and_then(Value::as_str) != Some("found") {
            return None;
        }
        let turn = item.get("turn").filter(|t| t.is_object())?;
        let turn_id = turn
            .get("turn_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())?
            .to_string();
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
            for parent in arr {
                if let (Some(pid), Some(phash)) = (
                    parent.get("id").and_then(Value::as_str),
                    parent.get("hash").and_then(Value::as_str),
                ) {
                    parents.push((pid.to_string(), phash.to_string()));
                }
            }
        }
        let content = if let Some(raw_json) = turn.get("content_json").and_then(Value::as_str) {
            serde_json::from_str::<Value>(raw_json).ok()?
        } else {
            turn.get("content")?.clone()
        };
        Some(Self {
            turn_id,
            owner_hex,
            parents,
            next_seq,
            sealed,
            sealed_hash,
            body_verified,
            content,
        })
    }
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

fn entry_business_id(entry: &Value) -> Option<&str> {
    entry
        .get("id")
        .or_else(|| entry.get("lodyTurnId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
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

fn parse_lody_envelope(turn: &RawRoostTurn) -> Option<ParsedEnvelope> {
    let obj = turn.content.as_object()?;
    let meta = obj.get("lodyHistory")?.as_object()?;
    if meta.get("version").and_then(Value::as_str) != Some("1") {
        return None;
    }
    let kind = meta.get("kind").and_then(Value::as_str)?;
    let business_id = meta
        .get("businessId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= MAX_IDENTITY_TEXT_BYTES)?;
    let segment_id = meta
        .get("segmentId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= MAX_IDENTITY_TEXT_BYTES)?;
    let inner = obj.get("content")?;
    if let Some(atts) = obj.get("attachments")
        && !atts.is_array()
    {
        return None;
    }

    match kind {
        "message" => {
            if segment_id.starts_with("state:") {
                let (_, owner_hex, _) = parse_state_segment_id(segment_id)?;
                if owner_hex != turn.owner_hex {
                    return None;
                }
            }
            Some(ParsedEnvelope::Message {
                business_id: business_id.to_string(),
                segment_id: segment_id.to_string(),
                content: inner.clone(),
            })
        }
        "permission_response" => {
            let owner_hex = parse_response_segment_id(segment_id)?;
            if owner_hex != turn.owner_hex {
                return None;
            }
            Some(ParsedEnvelope::PermissionResponse {
                request_id: business_id.to_string(),
                content: inner.clone(),
            })
        }
        "supersession" => {
            if segment_id != "supersession" {
                return None;
            }
            let payload = inner.as_object()?;
            if payload.get("version").and_then(Value::as_str) != Some("1") {
                return None;
            }
            let raw_targets = payload.get("supersedes").and_then(Value::as_array)?;
            if raw_targets.is_empty() || raw_targets.len() > MAX_SUPERSESSION_TARGETS {
                return None;
            }
            let parent_ids: HashSet<&str> =
                turn.parents.iter().map(|(id, _)| id.as_str()).collect();
            let mut prev: Option<&str> = None;
            let mut supersedes = Vec::with_capacity(raw_targets.len());
            for item in raw_targets {
                let hex_id = item.as_str().filter(|s| is_hex_bytes(s, 16))?;
                if let Some(p) = prev
                    && hex_id <= p
                {
                    return None;
                }
                prev = Some(hex_id);
                if !parent_ids.contains(hex_id) {
                    return None;
                }
                supersedes.push(hex_id.to_string());
            }
            Some(ParsedEnvelope::Supersession { supersedes })
        }
        _ => None,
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

fn parse_patch_path(val: &Value) -> Option<Vec<PatchSegment>> {
    let arr = val.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for seg in arr {
        let obj = seg.as_object()?;
        if obj.len() != 1 {
            return None;
        }
        if let Some(key) = obj.get("key").and_then(Value::as_str) {
            out.push(PatchSegment::Key(key.to_string()));
        } else {
            let idx = obj.get("index").and_then(Value::as_u64)?;
            let idx_usize = usize::try_from(idx).ok()?;
            out.push(PatchSegment::Index(idx_usize));
        }
    }
    Some(out)
}

fn parse_state_patch(val: &Value) -> Option<StatePatch> {
    let obj = val.as_object()?;
    let kind = obj.get("kind").and_then(Value::as_str)?;
    let path = parse_patch_path(obj.get("path")?)?;
    match kind {
        "set" => {
            let content_json = obj.get("contentJson").and_then(Value::as_str)?.to_string();
            Some(StatePatch::Set { path, content_json })
        }
        "remove" => Some(StatePatch::Remove { path }),
        "appendText" => {
            let text = obj.get("text").and_then(Value::as_str)?.to_string();
            Some(StatePatch::AppendText { path, text })
        }
        "spliceText" => {
            let index = obj
                .get("index")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())?;
            let delete = obj
                .get("delete")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())?;
            let text = obj.get("text").and_then(Value::as_str)?.to_string();
            Some(StatePatch::SpliceText {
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
                .and_then(|v| usize::try_from(v).ok())?;
            let delete = obj
                .get("delete")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())?;
            let values_json = obj.get("valuesJson").and_then(Value::as_str)?.to_string();
            Some(StatePatch::SpliceArray {
                path,
                index,
                delete,
                values_json,
            })
        }
        _ => None,
    }
}

fn apply_state_patch_visit(
    node: &mut Value,
    path: &[PatchSegment],
    patch: &StatePatch,
) -> Result<(), ()> {
    if path.is_empty() {
        match patch {
            StatePatch::Set { content_json, .. } => {
                *node = serde_json::from_str(content_json).map_err(|_| ())?;
                return Ok(());
            }
            StatePatch::Remove { .. } => return Err(()),
            StatePatch::SpliceArray {
                index,
                delete,
                values_json,
                ..
            } => {
                let arr = node.as_array_mut().ok_or(())?;
                let replacement: Value = serde_json::from_str(values_json).map_err(|_| ())?;
                let rep_arr = replacement.as_array().ok_or(())?;
                if *index > arr.len() || *delete > arr.len().saturating_sub(*index) {
                    return Err(());
                }
                arr.splice(*index..(*index + *delete), rep_arr.iter().cloned());
                return Ok(());
            }
            StatePatch::AppendText { text, .. } => {
                let s = node.as_str().ok_or(())?;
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
                let s = node.as_str().ok_or(())?;
                let scalar_len = s.chars().count();
                if *index > scalar_len || *delete > scalar_len.saturating_sub(*index) {
                    return Err(());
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
                return Err(());
            }
            if tail.is_empty() && matches!(patch, StatePatch::Remove { .. }) {
                if !map.contains_key(key) {
                    return Err(());
                }
                map.remove(key);
                return Ok(());
            }
            if !map.contains_key(key) {
                if tail.is_empty()
                    && let StatePatch::Set { content_json, .. } = patch
                {
                    let val: Value = serde_json::from_str(content_json).map_err(|_| ())?;
                    map.insert(key.clone(), val);
                    return Ok(());
                }
                return Err(());
            }
            let child = map.get_mut(key).ok_or(())?;
            apply_state_patch_visit(child, tail, patch)
        }
        (Value::Array(arr), PatchSegment::Index(idx)) => {
            if tail.is_empty() && matches!(patch, StatePatch::Remove { .. }) {
                return Err(());
            }
            let child = arr.get_mut(*idx).ok_or(())?;
            apply_state_patch_visit(child, tail, patch)
        }
        _ => Err(()),
    }
}

fn apply_roost_message_state(
    primary: &Value,
    primary_turn_id: &str,
    stored: &Value,
) -> Option<Value> {
    let obj = stored.as_object()?;
    if obj.get("id").and_then(Value::as_str).is_some() {
        return Some(stored.clone());
    }
    if obj.get("format").and_then(Value::as_str) != Some("lody-message-state") {
        return None;
    }
    if obj.get("version").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    if obj.get("primaryTurnId").and_then(Value::as_str) != Some(primary_turn_id) {
        return None;
    }
    let raw_patches = obj.get("patches").and_then(Value::as_array)?;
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
        apply_state_patch_visit(&mut current, path, &patch).ok()?;
    }
    Some(current)
}

#[derive(Clone, Debug)]
struct PrimaryTurnCandidate {
    turn_id: String,
    business_id: Option<String>,
    uses_lody_envelope: bool,
    primary_entry: Value,
}

fn classify_non_envelope_primary(turn: &RawRoostTurn) -> Option<PrimaryTurnCandidate> {
    if let Some(raw_entry) = turn.content.get("rawEntry") {
        if !raw_entry.is_object() {
            return None;
        }
        let biz = entry_business_id(raw_entry).map(ToOwned::to_owned);
        return Some(PrimaryTurnCandidate {
            turn_id: turn.turn_id.clone(),
            business_id: biz,
            uses_lody_envelope: false,
            primary_entry: raw_entry.clone(),
        });
    }
    if (turn.content.get("id").is_some() && turn.content.get("role").is_some())
        || turn.content.get("lodyTurnId").is_some()
    {
        let biz = entry_business_id(&turn.content).map(ToOwned::to_owned);
        return Some(PrimaryTurnCandidate {
            turn_id: turn.turn_id.clone(),
            business_id: biz,
            uses_lody_envelope: false,
            primary_entry: turn.content.clone(),
        });
    }
    None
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

fn apply_latest_valid_state<'a>(
    primary: &PrimaryTurnCandidate,
    expected_role: Option<&str>,
    states_newest_first: impl Iterator<Item = &'a Value>,
) -> Value {
    let expected_business_id = primary.business_id.as_deref();
    for state_content in states_newest_first {
        let Some(candidate) =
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

/// Normalizes a `HistoryTurnRecord`-shaped JSON object (written by `engine/src/history.rs`)
/// into one or two canonical transcript entry objects (`user` and optional `assistant`),
/// or passes through an already-canonical `{ id, role, items, ... }` entry unchanged.
pub fn normalize_history_entry_records(entry: Value) -> Vec<Value> {
    if entry.get("role").and_then(Value::as_str).is_some() {
        return vec![entry];
    }
    let Some(obj) = entry.as_object() else {
        return Vec::new();
    };
    let turn_id = obj
        .get("lodyTurnId")
        .or_else(|| obj.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let Some(turn_id) = turn_id else {
        return Vec::new();
    };

    let outcome_str = obj
        .get("outcome")
        .and_then(Value::as_str)
        .map(|s| s.to_ascii_lowercase());
    let user_status = match outcome_str.as_deref() {
        Some("finished") => "handled",
        Some("failed") => "failed",
        Some("canceled") | Some("cancelled") => "canceled",
        _ => "pending",
    };

    let mut out = Vec::new();
    let user_prompt = obj
        .get("userPrompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let author_user_id = obj
        .get("authorUserId")
        .or_else(|| obj.get("userId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());

    let mut user_map = Map::new();
    user_map.insert("id".to_string(), json!(turn_id));
    user_map.insert("role".to_string(), json!("user"));
    user_map.insert("status".to_string(), json!(user_status));
    user_map.insert("finished".to_string(), json!(true));
    if let Some(uid) = author_user_id {
        user_map.insert("userId".to_string(), json!(uid));
    }
    // Attachments and quote spans travel as the turn's input blocks; the prompt alone
    // would silently drop them.
    let input_blocks: Vec<Value> = obj
        .get("userInputBlocks")
        .or_else(|| obj.get("inputBlocks"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut input_config = json!({ "prompt": user_prompt });
    let mut user_items = Vec::new();
    let mut text_item = json!({ "type": "text", "text": user_prompt });
    if let Some(spans) = input_blocks
        .iter()
        .find(|b| b.get("type").and_then(Value::as_str) == Some("text"))
        .and_then(|b| b.get("spans"))
        .or_else(|| obj.get("userSpans"))
        .filter(|s| s.as_array().is_some_and(|a| !a.is_empty()))
    {
        text_item["spans"] = spans.clone();
    }
    if !user_prompt.is_empty() || input_blocks.is_empty() {
        user_items.push(text_item);
    }
    user_items.extend(
        input_blocks
            .iter()
            .filter(|b| {
                matches!(
                    b.get("type").and_then(Value::as_str),
                    Some("image" | "file" | "audio" | "resource_link" | "resource")
                )
            })
            .cloned(),
    );
    if !input_blocks.is_empty() {
        input_config["inputBlocks"] = Value::Array(input_blocks);
    }
    user_map.insert("inputConfig".to_string(), input_config);
    user_map.insert("items".to_string(), Value::Array(user_items));
    out.push(Value::Object(user_map));

    if let Some(blocks) = obj.get("assistantBlocks").and_then(Value::as_array)
        && !blocks.is_empty()
    {
        let mut items: Vec<Value> = Vec::new();
        let mut pending_permissions: Vec<(String, String, Option<String>)> = Vec::new();
        for block in blocks {
            let kind = block
                .get("kind")
                .or_else(|| block.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("");
            match kind {
                "text" => {
                    let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                    items.push(json!({ "type": "text", "text": text }));
                }
                "thought" => {
                    let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                    items.push(json!({ "type": "thought", "text": text }));
                }
                "tool_call" => {
                    let tool_call_id = block
                        .get("tool_call_id")
                        .or_else(|| block.get("toolCallId"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let title = block.get("title").and_then(Value::as_str).unwrap_or("");
                    let status = block
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("pending");
                    let mut tc = Map::new();
                    tc.insert("type".to_string(), json!("tool_call"));
                    tc.insert("toolCallId".to_string(), json!(tool_call_id));
                    tc.insert("title".to_string(), json!(title));
                    tc.insert("status".to_string(), json!(status));
                    if let Some(tk) = block
                        .get("tool_kind")
                        .or_else(|| block.get("kind"))
                        .and_then(Value::as_str)
                        .filter(|s| *s != "tool_call")
                    {
                        tc.insert("kind".to_string(), json!(tk));
                    }
                    if let Some(ri) = block
                        .get("raw_input")
                        .or_else(|| block.get("rawInput"))
                        .filter(|v| !v.is_null())
                    {
                        tc.insert("rawInput".to_string(), ri.clone());
                    }
                    if let Some(ro) = block
                        .get("raw_output")
                        .or_else(|| block.get("rawOutput"))
                        .filter(|v| !v.is_null())
                    {
                        tc.insert("rawOutput".to_string(), ro.clone());
                    }
                    if let Some(ct) = block.get("content").filter(|v| !v.is_null()) {
                        tc.insert("content".to_string(), ct.clone());
                    }
                    if let Some(mt) = block
                        .get("meta")
                        .or_else(|| block.get("_meta"))
                        .filter(|v| !v.is_null())
                    {
                        tc.insert("_meta".to_string(), mt.clone());
                    }
                    if let Some(tn) = block
                        .get("tool_name")
                        .or_else(|| block.get("toolName"))
                        .and_then(Value::as_str)
                    {
                        tc.insert("toolName".to_string(), json!(tn));
                    }
                    items.push(Value::Object(tc));
                }
                "permission_request" => {
                    let req_id = block
                        .get("request_id")
                        .or_else(|| block.get("requestId"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let tc_id = block
                        .get("tool_call_id")
                        .or_else(|| block.get("toolCallId"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let resolved = block
                        .get("resolved_option_id")
                        .or_else(|| block.get("resolvedOptionId"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    pending_permissions.push((req_id, tc_id, resolved));
                }
                // Every other transcript item kind is kept as written, so a reader never
                // loses plans, sub-agent tasks, notices, errors or media.
                "plan" | "subagent_task" | "system_notice" | "error" | "image" | "file"
                | "audio" | "resource_link" | "resource" => {
                    let mut item = block.as_object().cloned().unwrap_or_default();
                    item.remove("kind");
                    item.insert("type".to_string(), json!(kind));
                    items.push(Value::Object(item));
                }
                _ => {}
            }
        }
        for (req_id, tc_id, resolved) in pending_permissions {
            let mut pr = Map::new();
            pr.insert("requestId".to_string(), json!(req_id));
            if let Some(opt_id) = resolved {
                pr.insert(
                    "outcome".to_string(),
                    json!({ "outcome": "selected", "optionId": opt_id }),
                );
            }
            if let Some(target_tc) = items.iter_mut().rev().find(|it| {
                it.get("type").and_then(Value::as_str) == Some("tool_call")
                    && it.get("toolCallId").and_then(Value::as_str) == Some(tc_id.as_str())
            }) && let Some(tc_obj) = target_tc.as_object_mut()
            {
                tc_obj.insert("permissionRequest".to_string(), Value::Object(pr));
            } else {
                let mut tc = Map::new();
                tc.insert("type".to_string(), json!("tool_call"));
                tc.insert("toolCallId".to_string(), json!(tc_id));
                tc.insert("kind".to_string(), json!("other"));
                tc.insert("title".to_string(), json!("Permission"));
                tc.insert("status".to_string(), json!("pending"));
                tc.insert("permissionRequest".to_string(), Value::Object(pr));
                items.push(Value::Object(tc));
            }
        }
        let finished = outcome_str.is_some();
        let mut asst_map = Map::new();
        asst_map.insert("id".to_string(), json!(format!("{turn_id}-assistant")));
        asst_map.insert("role".to_string(), json!("assistant"));
        asst_map.insert("userTurnId".to_string(), json!(turn_id));
        asst_map.insert("finished".to_string(), json!(finished));
        asst_map.insert(
            "status".to_string(),
            json!(if finished { "handled" } else { "pending" }),
        );
        asst_map.insert("items".to_string(), Value::Array(items));
        out.push(Value::Object(asst_map));
    }

    out
}

/// Reconstructs ordered visible transcript entries from raw Roost turns
/// (ordered oldest-to-newest).
pub fn reconstruct_roost_entries(raw_turns: &[RawRoostTurn]) -> Vec<Value> {
    let mut superseded_turn_ids: HashSet<String> = HashSet::new();
    let mut states_by_primary: HashMap<String, Vec<Value>> = HashMap::new();
    let mut permission_responses: HashMap<(String, String), Value> = HashMap::new();
    let mut primaries: Vec<PrimaryTurnCandidate> = Vec::new();

    for turn in raw_turns {
        if let Some(env) = parse_lody_envelope(turn) {
            match env {
                ParsedEnvelope::Supersession { supersedes } => {
                    if turn.sealed && turn.body_verified {
                        superseded_turn_ids.extend(supersedes);
                    }
                }
                ParsedEnvelope::PermissionResponse {
                    request_id,
                    content,
                } => {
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
                ParsedEnvelope::Message {
                    business_id,
                    segment_id,
                    content,
                } => {
                    if is_primary_segment_id(&segment_id) {
                        if content.is_object() {
                            primaries.push(PrimaryTurnCandidate {
                                turn_id: turn.turn_id.clone(),
                                business_id: Some(business_id),
                                uses_lody_envelope: true,
                                primary_entry: content,
                            });
                        }
                    } else if let Some((primary_hex, _, _)) = parse_state_segment_id(&segment_id) {
                        states_by_primary
                            .entry(primary_hex.to_string())
                            .or_default()
                            .push(content);
                    }
                }
            }
        } else if let Some(candidate) = classify_non_envelope_primary(turn) {
            primaries.push(candidate);
        }
    }

    let mut out = Vec::with_capacity(primaries.len());
    for primary in primaries {
        if superseded_turn_ids.contains(&primary.turn_id) {
            continue;
        }
        let states = states_by_primary
            .remove(&primary.turn_id)
            .unwrap_or_default();
        let primary_role = primary
            .primary_entry
            .get("role")
            .and_then(Value::as_str)
            .filter(|r| matches!(*r, "user" | "assistant" | "system"));
        let mut projected = apply_latest_valid_state(&primary, primary_role, states.iter().rev());
        overlay_permission_responses(&mut projected, &permission_responses);
        if primary.uses_lody_envelope
            && let Some(biz_id) = primary.business_id.as_deref()
            && let Some(obj) = projected.as_object_mut()
        {
            obj.insert("id".to_string(), json!(biz_id));
        }
        out.extend(normalize_history_entry_records(projected));
    }
    out
}

/// Merges Loro `history` entries and Roost `{ws}:sh:{sid}` entries into a
/// single ordered transcript, deduplicating by entry `id` with Roost winning on
/// duplicate IDs.
pub fn merge_loro_and_roost_entries(loro_history: &[Value], roost_entries: &[Value]) -> Vec<Value> {
    if roost_entries.is_empty() {
        return loro_history
            .iter()
            .cloned()
            .flat_map(normalize_history_entry_records)
            .collect();
    }
    if loro_history.is_empty() {
        return roost_entries.to_vec();
    }

    let mut roost_by_id: HashMap<String, usize> = HashMap::new();
    for (idx, entry) in roost_entries.iter().enumerate() {
        if let Some(id) = entry_business_id(entry) {
            roost_by_id.insert(id.to_string(), idx);
        }
    }

    let mut used_roost = vec![false; roost_entries.len()];
    let mut merged = Vec::with_capacity(loro_history.len() + roost_entries.len());
    for entry in loro_history {
        for norm in normalize_history_entry_records(entry.clone()) {
            if let Some(id) = entry_business_id(&norm)
                && let Some(&r_idx) = roost_by_id.get(id)
            {
                merged.push(roost_entries[r_idx].clone());
                used_roost[r_idx] = true;
                continue;
            }
            merged.push(norm);
        }
    }
    for (idx, entry) in roost_entries.iter().enumerate() {
        if !used_roost[idx] {
            merged.push(entry.clone());
        }
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    // A Roost record carrying content beyond text and tool calls must reach readers
    // intact: the transcript is the only place a plan, a notice or an image lives.
    #[test]
    fn normalized_record_keeps_every_transcript_item_and_user_attachment() {
        let image = json!({ "type": "image", "mimeType": "image/png", "uri": "r2://a" });
        let entries = normalize_history_entry_records(json!({
            "lodyTurnId": "t1",
            "userPrompt": "look",
            "userInputBlocks": [
                { "type": "text", "text": "look", "spans": [{ "start": 0, "end": 4 }] },
                image,
            ],
            "assistantBlocks": [
                { "kind": "plan", "entries": [{ "content": "step", "status": "pending" }] },
                { "kind": "system_notice", "name": "agent_switched" },
                { "kind": "text", "text": "done" },
            ],
            "outcome": "finished",
        }));
        let user_items = entries[0]["items"].as_array().unwrap();
        assert_eq!(user_items[0]["spans"][0]["end"], 4);
        assert_eq!(user_items[1], image);
        let kinds: Vec<_> = entries[1]["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["type"].as_str().unwrap())
            .collect();
        assert_eq!(kinds, ["plan", "system_notice", "text"]);
        assert_eq!(entries[1]["items"][0]["entries"][0]["content"], "step");
    }
}
