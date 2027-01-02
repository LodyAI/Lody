//! Pure Roost `{ws}:sh:{sid}` history reconstruction without IO.
//!
//! Mirrors `apps/cli-rs/crates/engine/src/session_loro/roost.rs` and
//! `apps/cli-rs/crates/engine/src/history.rs` so both `lodyHistory` v1
//! envelopes (`primary` + `state:*` + `permission_response` + `supersession`)
//! and legacy/daemon `HistoryTurnRecord` entries project deterministically.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

use crate::js_text::js_trim;
use crate::roost_history_blocks::sanitize_roost_input_config_value;

const MAX_IDENTITY_TEXT_BYTES: usize = 1024;
const MAX_SUPERSESSION_TARGETS: usize = 4096;
const MAX_PATCH_PATH_DEPTH: usize = 128;
const MAX_PATCHES_PER_DELTA: usize = 4096;

fn default_next_seq() -> u64 {
    1
}

/// Controls plaintext vs encrypted reconstruction guards in [`reconstruct_roost_entries_with_options`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RoostProjectionOptions {
    /// Enables encrypted Roost projection guards (immutable user fields, proposal-only
    /// foreign system patches, strict signed permission_response overlay, earliest-primary-wins).
    pub encrypted: bool,
    /// Lowercase 64-char hex public owner ID of this client's Roost writer.
    ///
    /// In encrypted workspaces, only locally authored sealed `permission_response` turns matching
    /// `local_owner_hex` are overlaid optimistically (matching `projection.ts:187` and
    /// `native-roost-session.ts:518`); foreign peers' responses must come through the execution
    /// daemon's verified same-owner `state:*` record so unverified peer signatures cannot hide
    /// pending permission prompts.
    pub local_owner_hex: Option<String>,
    /// Physical Roost `turn_id` values (32-char lowercase hex) suppressed from projection
    /// before collecting primaries, states, supersessions, or permission responses.
    pub suppressed_turn_ids: HashSet<String>,
    /// Optional pre-resolved `business_id -> authoritative primary turn_id` map from the
    /// full-stream client index, preventing cross-page duplicate `businessId` hijacks.
    pub authoritative_primary_by_business_id: Option<HashMap<String, String>>,
}

/// Structural classification of one raw Roost turn for multi-page window filtering.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoostTurnClassification {
    Primary { business_id: Option<String> },
    State { primary_turn_id: String },
    PermissionResponse { request_id: String },
    Supersession { supersedes: Vec<String> },
    Invalid,
}

/// Detailed structural classification for the 7-table client Roost index (`roost_index_client.rs`),
/// sharing exact integrity, `__proto__`, envelope, and primary-content validation rules with
/// [`reconstruct_roost_entries_detailed_with_options`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoostIndexTurnInfo {
    Primary {
        business_id: Option<String>,
        role: Option<String>,
        user_turn_id: Option<String>,
        abandoned: bool,
        has_goal: bool,
        sealed: bool,
        owner_hex: String,
        uses_lody_envelope: bool,
    },
    State {
        primary_turn_id: String,
        business_id: String,
        has_goal: bool,
    },
    PermissionResponse {
        request_id: String,
        assistant_business_id: Option<String>,
    },
    Supersession {
        supersedes: Vec<String>,
    },
    Invalid,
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
    #[serde(default)]
    pub body_verified: bool,
    #[serde(default)]
    pub hash_verified: bool,
    pub content: Value,
}

impl RawRoostTurn {
    /// Decodes one item from `RoostQuery::Turns` (`{ status, turn }`) into a [`RawRoostTurn`].
    ///
    /// Fail-closed integrity: missing or non-boolean `body_verified` / `hash_verified`
    /// default to `false` so a sealed turn without verified body and hash is always rejected.
    pub fn from_roost_turns_item(item: &Value) -> Option<Self> {
        if item.get("status").and_then(Value::as_str) != Some("found") {
            return None;
        }
        let turn = item.get("turn").filter(|t| t.is_object())?;
        let turn_id = turn
            .get("turn_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())?
            .to_ascii_lowercase();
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
            .unwrap_or(false);
        let hash_verified = turn
            .get("hash_verified")
            .and_then(Value::as_bool)
            .unwrap_or(false);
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
            hash_verified,
            content,
        })
    }
}

fn is_sealed_integrity_valid(turn: &RawRoostTurn, encrypted: bool) -> bool {
    if !turn.sealed {
        return true;
    }
    if !turn.body_verified {
        return false;
    }
    if encrypted {
        turn.hash_verified
    } else {
        // Under plaintext `Admission::Partial`, a sealed turn whose own body
        // matched its seal (`body_verified = true`) can honestly have
        // `hash_verified = false` only when it declares parents whose chain is
        // missing or unsealed (e.g. historical pre-#3746 unsealed turns). A root
        // turn (`parents.is_empty()`) has no ancestor dependency, so
        // `hash_verified = false` on a root sealed turn still fails closed.
        turn.hash_verified || !turn.parents.is_empty()
    }
}

fn is_strictly_sealed_and_verified(turn: &RawRoostTurn, encrypted: bool) -> bool {
    turn.sealed && is_sealed_integrity_valid(turn, encrypted)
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

/// Iteratively detects `"__proto__"` keys on payloads (matching TS `hasUnsafePrototypeOrProtoKey`).
/// Legitimate data keys `"constructor"` / `"prototype"` are allowed on both payloads and
/// state-patch traversal segments (`PatchSegment::Key`), matching TS `applyRoostStatePatch`.
fn has_unsafe_proto_keys(value: &Value) -> bool {
    let mut stack = vec![value];
    while let Some(curr) = stack.pop() {
        match curr {
            Value::Object(map) => {
                for (k, v) in map {
                    if k.as_str() == "__proto__" {
                        return true;
                    }
                    stack.push(v);
                }
            }
            Value::Array(arr) => {
                for item in arr {
                    stack.push(item);
                }
            }
            _ => {}
        }
    }
    false
}

/// Computes the JSON container nesting depth of `value` iteratively (0 for primitives,
/// 1 for flat `{}` / `[]`, etc.) so chained `Set`/`SpliceArray` patches cannot build
/// unboundedly deep trees and overflow the thread stack.
fn value_nesting_depth(value: &Value) -> usize {
    let mut max_depth = 0usize;
    let mut stack = vec![(value, 0usize)];
    while let Some((curr, depth)) = stack.pop() {
        match curr {
            Value::Object(map) => {
                let next = depth.saturating_add(1);
                if next > max_depth {
                    max_depth = next;
                }
                for v in map.values() {
                    if v.is_object() || v.is_array() {
                        stack.push((v, next));
                    }
                }
            }
            Value::Array(arr) => {
                let next = depth.saturating_add(1);
                if next > max_depth {
                    max_depth = next;
                }
                for v in arr {
                    if v.is_object() || v.is_array() {
                        stack.push((v, next));
                    }
                }
            }
            _ => {}
        }
    }
    max_depth
}

pub(crate) fn entry_business_id(entry: &Value) -> Option<&str> {
    entry
        .get("id")
        .or_else(|| entry.get("lodyTurnId"))
        .and_then(Value::as_str)
        .map(js_trim)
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

fn parse_safe_index(v: &Value) -> Option<usize> {
    let raw = if let Some(u) = v.as_u64() {
        (u <= E2EE_INTENT_MAX_LEDGER_POS).then_some(u)?
    } else {
        let f = v.as_f64()?;
        if f.is_finite() && f >= 0.0 && f <= E2EE_INTENT_MAX_LEDGER_POS as f64 && f.fract() == 0.0 {
            f as u64
        } else {
            return None;
        }
    };
    usize::try_from(raw).ok()
}

fn parse_patch_path(val: &Value) -> Option<Vec<PatchSegment>> {
    let arr = val.as_array()?;
    if arr.len() > MAX_PATCH_PATH_DEPTH {
        return None;
    }
    let mut out = Vec::with_capacity(arr.len());
    for seg in arr {
        let obj = seg.as_object()?;
        if obj.len() != 1 {
            return None;
        }
        if let Some(key) = obj.get("key").and_then(Value::as_str) {
            out.push(PatchSegment::Key(key.to_string()));
        } else {
            let idx_val = obj.get("index")?;
            let idx_usize = parse_safe_index(idx_val)?;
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
            if obj.len() != 3 {
                return None;
            }
            let content_json = obj.get("contentJson").and_then(Value::as_str)?.to_string();
            Some(StatePatch::Set { path, content_json })
        }
        "remove" => {
            if obj.len() != 2 {
                return None;
            }
            Some(StatePatch::Remove { path })
        }
        "appendText" => {
            if obj.len() != 3 {
                return None;
            }
            let text = obj.get("text").and_then(Value::as_str)?.to_string();
            Some(StatePatch::AppendText { path, text })
        }
        "spliceText" => {
            if obj.len() != 5 {
                return None;
            }
            let index = parse_safe_index(obj.get("index")?)?;
            let delete = parse_safe_index(obj.get("delete")?)?;
            let text = obj.get("text").and_then(Value::as_str)?.to_string();
            Some(StatePatch::SpliceText {
                path,
                index,
                delete,
                text,
            })
        }
        "spliceArray" => {
            if obj.len() != 5 {
                return None;
            }
            let index = parse_safe_index(obj.get("index")?)?;
            let delete = parse_safe_index(obj.get("delete")?)?;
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

fn apply_state_patch_at_leaf(
    node: &mut Value,
    path_depth: usize,
    patch: &StatePatch,
) -> Result<(), ()> {
    match patch {
        StatePatch::Set { content_json, .. } => {
            let val: Value = serde_json::from_str(content_json).map_err(|_| ())?;
            if path_depth
                .checked_add(value_nesting_depth(&val))
                .is_none_or(|d| d > MAX_PATCH_PATH_DEPTH)
            {
                return Err(());
            }
            *node = val;
            Ok(())
        }
        StatePatch::Remove { .. } => Err(()),
        StatePatch::SpliceArray {
            index,
            delete,
            values_json,
            ..
        } => {
            let arr = node.as_array_mut().ok_or(())?;
            let replacement: Value = serde_json::from_str(values_json).map_err(|_| ())?;
            if path_depth
                .checked_add(value_nesting_depth(&replacement))
                .is_none_or(|d| d > MAX_PATCH_PATH_DEPTH)
            {
                return Err(());
            }
            let rep_arr = replacement.as_array().ok_or(())?;
            let end = index.checked_add(*delete).ok_or(())?;
            if *index > arr.len() || end > arr.len() {
                return Err(());
            }
            arr.splice(*index..end, rep_arr.iter().cloned());
            Ok(())
        }
        StatePatch::AppendText { text, .. } => {
            let s = node.as_str().ok_or(())?;
            let cap = s.len().checked_add(text.len()).ok_or(())?;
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
            let s = node.as_str().ok_or(())?;
            // Offsets in lody-message-state count Unicode scalar values.
            let scalar_len = s.chars().count();
            let end_scalar = index.checked_add(*delete).ok_or(())?;
            if *index > scalar_len || end_scalar > scalar_len {
                return Err(());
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
            let prefix = s.get(..start_byte).ok_or(())?;
            let suffix = s.get(end_byte..).ok_or(())?;
            let cap = prefix
                .len()
                .saturating_add(text.len())
                .saturating_add(suffix.len());
            let mut updated = String::with_capacity(cap);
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
) -> Result<(), ()> {
    let Some((last, parents)) = path.split_last() else {
        return apply_state_patch_at_leaf(root, 0, patch);
    };
    let mut curr = root;
    for seg in parents {
        curr = match (curr, seg) {
            (Value::Object(map), PatchSegment::Key(key)) => {
                if key == "__proto__" {
                    return Err(());
                }
                map.get_mut(key).ok_or(())?
            }
            (Value::Array(arr), PatchSegment::Index(idx)) => arr.get_mut(*idx).ok_or(())?,
            _ => return Err(()),
        };
    }
    match (curr, last) {
        (Value::Object(map), PatchSegment::Key(key)) => {
            if key == "__proto__" {
                return Err(());
            }
            if matches!(patch, StatePatch::Remove { .. }) {
                return map.remove(key).map(|_| ()).ok_or(());
            }
            if !map.contains_key(key) {
                if let StatePatch::Set { content_json, .. } = patch {
                    let val: Value = serde_json::from_str(content_json).map_err(|_| ())?;
                    if path
                        .len()
                        .checked_add(value_nesting_depth(&val))
                        .is_none_or(|d| d > MAX_PATCH_PATH_DEPTH)
                    {
                        return Err(());
                    }
                    map.insert(key.clone(), val);
                    return Ok(());
                }
                return Err(());
            }
            let child = map.get_mut(key).ok_or(())?;
            apply_state_patch_at_leaf(child, path.len(), patch)
        }
        (Value::Array(arr), PatchSegment::Index(idx)) => {
            if matches!(patch, StatePatch::Remove { .. }) {
                return Err(());
            }
            let child = arr.get_mut(*idx).ok_or(())?;
            apply_state_patch_at_leaf(child, path.len(), patch)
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
    // Strict `RoostMessageStateDeltaSchema`: exact 4 keys, version == 1, 32-hex primaryTurnId.
    if obj.len() != 4 {
        return None;
    }
    if obj.get("format").and_then(Value::as_str) != Some("lody-message-state") {
        return None;
    }
    if obj.get("version").and_then(parse_safe_index) != Some(1) {
        return None;
    }
    let delta_primary_id = obj.get("primaryTurnId").and_then(Value::as_str)?;
    if !is_hex_bytes(delta_primary_id, 16) || delta_primary_id != primary_turn_id {
        return None;
    }
    let raw_patches = obj.get("patches").and_then(Value::as_array)?;
    if raw_patches.len() > MAX_PATCHES_PER_DELTA {
        return None;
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
        apply_state_patch_iterative(&mut current, path, &patch).ok()?;
    }
    Some(current)
}

#[derive(Clone, Debug)]
struct PrimaryTurnCandidate {
    turn_id: String,
    owner_hex: String,
    sealed: bool,
    business_id: Option<String>,
    uses_lody_envelope: bool,
    primary_entry: Value,
}

fn classify_non_envelope_primary(turn: &RawRoostTurn) -> Option<PrimaryTurnCandidate> {
    // Malformed or forged `lodyHistory` envelopes must never fall through to legacy primary parsing.
    if turn.content.get("lodyHistory").is_some() {
        return None;
    }
    if let Some(raw_entry) = turn.content.get("rawEntry") {
        if !raw_entry.is_object() || has_unsafe_proto_keys(raw_entry) {
            return None;
        }
        let biz = entry_business_id(raw_entry).map(ToOwned::to_owned);
        return Some(PrimaryTurnCandidate {
            turn_id: turn.turn_id.clone(),
            owner_hex: turn.owner_hex.clone(),
            sealed: turn.sealed,
            business_id: biz,
            uses_lody_envelope: false,
            primary_entry: raw_entry.clone(),
        });
    }
    let has_valid_id_and_role = turn.content.get("id").is_some()
        && matches!(
            turn.content.get("role").and_then(Value::as_str),
            Some("user" | "assistant" | "system")
        );
    if (has_valid_id_and_role || turn.content.get("lodyTurnId").is_some())
        && !has_unsafe_proto_keys(&turn.content)
    {
        let biz = entry_business_id(&turn.content).map(ToOwned::to_owned);
        return Some(PrimaryTurnCandidate {
            turn_id: turn.turn_id.clone(),
            owner_hex: turn.owner_hex.clone(),
            sealed: turn.sealed,
            business_id: biz,
            uses_lody_envelope: false,
            primary_entry: turn.content.clone(),
        });
    }
    None
}

fn json_value_contains_goal_item(root: &Value) -> bool {
    let mut stack: Vec<&Value> = vec![root];
    while let Some(cur) = stack.pop() {
        match cur {
            Value::Object(map) => {
                if map.get("type").and_then(Value::as_str) == Some("goal") {
                    return true;
                }
                for val in map.values() {
                    if matches!(val, Value::Object(_) | Value::Array(_)) {
                        stack.push(val);
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    if matches!(item, Value::Object(_) | Value::Array(_)) {
                        stack.push(item);
                    }
                }
            }
            _ => {}
        }
    }
    false
}

fn entry_items_has_goal(entry: &Value) -> bool {
    entry
        .get("items")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items
                .iter()
                .any(|item| item.get("type").and_then(Value::as_str) == Some("goal"))
        })
}

fn state_patches_has_goal(content: &Value) -> bool {
    let Some(patches) = content.get("patches").and_then(Value::as_array) else {
        return false;
    };
    for patch in patches {
        for field in ["contentJson", "valuesJson"] {
            if let Some(raw) = patch.get(field).and_then(Value::as_str)
                && raw.contains("\"goal\"")
                && let Ok(parsed) = serde_json::from_str::<Value>(raw)
                && json_value_contains_goal_item(&parsed)
            {
                return true;
            }
        }
    }
    false
}

/// Classifies one raw Roost turn with plaintext defaults.
pub fn classify_raw_roost_turn(turn: &RawRoostTurn) -> RoostTurnClassification {
    classify_raw_roost_turn_with_options(turn, &RoostProjectionOptions::default())
}

/// Classifies one raw Roost turn for the 7-table client Roost index, enforcing the exact same
/// sealed integrity, `__proto__`, envelope, primary-content, and permission-outcome validation
/// rules as [`reconstruct_roost_entries_detailed_with_options`].
pub fn inspect_roost_turn_for_index(turn: &RawRoostTurn, encrypted: bool) -> RoostIndexTurnInfo {
    if !is_sealed_integrity_valid(turn, encrypted) || has_unsafe_proto_keys(&turn.content) {
        return RoostIndexTurnInfo::Invalid;
    }
    if let Some(env) = parse_lody_envelope(turn) {
        return match env {
            ParsedEnvelope::Supersession { supersedes } => {
                if is_strictly_sealed_and_verified(turn, encrypted) {
                    RoostIndexTurnInfo::Supersession { supersedes }
                } else {
                    RoostIndexTurnInfo::Invalid
                }
            }
            ParsedEnvelope::PermissionResponse {
                request_id,
                content,
            } => {
                if !is_strictly_sealed_and_verified(turn, encrypted)
                    || has_unsafe_proto_keys(&content)
                {
                    return RoostIndexTurnInfo::Invalid;
                }
                let assistant_business_id = content.as_object().and_then(|obj| {
                    let asst_id = obj
                        .get("assistantBusinessId")
                        .and_then(Value::as_str)
                        .filter(|s| !js_trim(s).is_empty())?;
                    let outcome = obj.get("outcome").filter(|v| v.is_object())?;
                    if has_unsafe_proto_keys(outcome)
                        || !is_valid_permission_outcome(outcome)
                        || (encrypted && !has_valid_permission_e2ee_intent(outcome))
                    {
                        return None;
                    }
                    Some(asst_id.to_string())
                });
                RoostIndexTurnInfo::PermissionResponse {
                    request_id,
                    assistant_business_id,
                }
            }
            ParsedEnvelope::Message {
                business_id,
                segment_id,
                content,
            } => {
                if has_unsafe_proto_keys(&content) {
                    RoostIndexTurnInfo::Invalid
                } else if is_primary_segment_id(&segment_id)
                    && is_valid_roost_primary_content(&content, Some(&business_id), encrypted)
                {
                    let role = content
                        .get("role")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let user_turn_id = content
                        .get("userTurnId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                    let abandoned =
                        content.get("status").and_then(Value::as_str) == Some("abandoned");
                    let has_goal = entry_items_has_goal(&content);
                    RoostIndexTurnInfo::Primary {
                        business_id: Some(business_id),
                        role,
                        user_turn_id,
                        abandoned,
                        has_goal,
                        sealed: turn.sealed,
                        owner_hex: turn.owner_hex.to_ascii_lowercase(),
                        uses_lody_envelope: true,
                    }
                } else if let Some((primary_hex, _, _)) = parse_state_segment_id(&segment_id) {
                    let has_goal = state_patches_has_goal(&content);
                    RoostIndexTurnInfo::State {
                        primary_turn_id: primary_hex.to_string(),
                        business_id,
                        has_goal,
                    }
                } else {
                    RoostIndexTurnInfo::Invalid
                }
            }
        };
    }
    if encrypted {
        return RoostIndexTurnInfo::Invalid;
    }
    if let Some(candidate) = classify_non_envelope_primary(turn) {
        let role = candidate
            .primary_entry
            .get("role")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| {
                candidate
                    .primary_entry
                    .get("lodyTurnId")
                    .and_then(Value::as_str)
                    .map(|_| "user".to_string())
            });
        let user_turn_id = candidate
            .primary_entry
            .get("userTurnId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let abandoned = candidate
            .primary_entry
            .get("status")
            .and_then(Value::as_str)
            == Some("abandoned");
        let has_goal = entry_items_has_goal(&candidate.primary_entry);
        RoostIndexTurnInfo::Primary {
            business_id: candidate.business_id,
            role,
            user_turn_id,
            abandoned,
            has_goal,
            sealed: candidate.sealed,
            owner_hex: candidate.owner_hex.to_ascii_lowercase(),
            uses_lody_envelope: false,
        }
    } else {
        RoostIndexTurnInfo::Invalid
    }
}

/// Classifies one raw Roost turn so callers paginating raw `Headers` count the exact same
/// visible logical primary turns as [`reconstruct_roost_entries_with_options`] (rejecting
/// legacy non-envelope turns and timestamp-less primaries when `opts.encrypted` is `true`).
pub fn classify_raw_roost_turn_with_options(
    turn: &RawRoostTurn,
    opts: &RoostProjectionOptions,
) -> RoostTurnClassification {
    match inspect_roost_turn_for_index(turn, opts.encrypted) {
        RoostIndexTurnInfo::Primary { business_id, .. } => {
            RoostTurnClassification::Primary { business_id }
        }
        RoostIndexTurnInfo::State {
            primary_turn_id, ..
        } => RoostTurnClassification::State { primary_turn_id },
        RoostIndexTurnInfo::PermissionResponse { request_id, .. } => {
            RoostTurnClassification::PermissionResponse { request_id }
        }
        RoostIndexTurnInfo::Supersession { supersedes } => {
            RoostTurnClassification::Supersession { supersedes }
        }
        RoostIndexTurnInfo::Invalid => RoostTurnClassification::Invalid,
    }
}

const E2EE_INTENT_RECORD_VERSION: u8 = 2;
const E2EE_INTENT_RECORD_BYTES: usize = 170;
const E2EE_INTENT_RECORD_CHARS: usize = 227;
const E2EE_INTENT_MAX_LEDGER_POS: u64 = (1u64 << 53) - 1;
const E2EE_INTENT_KIND_MEMBER_INPUT: u8 = 1;
const E2EE_INTENT_KIND_MACHINE_INPUT: u8 = 2;
const E2EE_INTENT_KIND_PERMISSION_RESPONSE: u8 = 4;

fn base64url_char_value(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

fn encode_base64url_unpadded(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3).saturating_mul(4));
    let mut i = 0;
    while let Some(&a) = bytes.get(i) {
        let b = bytes.get(i.saturating_add(1)).copied();
        let c = bytes.get(i.saturating_add(2)).copied();
        out.push(ALPHABET[(a >> 2) as usize] as char);
        out.push(ALPHABET[(((a & 0x03) << 4) | (b.unwrap_or(0) >> 4)) as usize] as char);
        if let Some(bv) = b {
            out.push(ALPHABET[(((bv & 0x0f) << 2) | (c.unwrap_or(0) >> 6)) as usize] as char);
        }
        if let Some(cv) = c {
            out.push(ALPHABET[(cv & 0x3f) as usize] as char);
        }
        i = i.saturating_add(3);
    }
    out
}

/// Strict canonical `ExecutionIntentV2` record decoder matching
/// `packages/shared/src/e2ee-execution-intent.ts:decodeE2eeIntentRecord`.
///
/// Returns `Some(kind)` (`1..=4`) only when `text` is a canonical 227-char unpadded base64url
/// encoding of a 170-byte v2 record with valid kind and `ledgerPosition <= 2^53 - 1`.
fn decode_e2ee_intent_v2_kind(text: &str) -> Option<u8> {
    if text.len() != E2EE_INTENT_RECORD_CHARS || !text.is_ascii() {
        return None;
    }
    let raw = text.as_bytes();
    let mut vals = [0u8; E2EE_INTENT_RECORD_CHARS];
    for (slot, &ch) in vals.iter_mut().zip(raw.iter()) {
        *slot = base64url_char_value(ch)?;
    }
    let mut out = Vec::with_capacity(E2EE_INTENT_RECORD_BYTES);
    let mut i = 0;
    while let Some(&a) = vals.get(i) {
        let b = *vals.get(i.saturating_add(1))?;
        out.push((a << 2) | (b >> 4));
        if let Some(&c) = vals.get(i.saturating_add(2)) {
            out.push(((b & 0x0f) << 4) | (c >> 2));
            if let Some(&d) = vals.get(i.saturating_add(3)) {
                out.push(((c & 0x03) << 6) | d);
            }
        }
        i = i.saturating_add(4);
    }
    let decoded: [u8; E2EE_INTENT_RECORD_BYTES] = out.try_into().ok()?;
    // Canonical check rejects non-zero trailing unused base64url bits.
    if encode_base64url_unpadded(&decoded) != text {
        return None;
    }
    if decoded[0] != E2EE_INTENT_RECORD_VERSION {
        return None;
    }
    let kind = decoded[1];
    if !(1..=4).contains(&kind) {
        return None;
    }
    let pos_bytes: [u8; 8] = decoded.get(34..42)?.try_into().ok()?;
    let ledger_pos = u64::from_be_bytes(pos_bytes);
    if ledger_pos > E2EE_INTENT_MAX_LEDGER_POS {
        return None;
    }
    Some(kind)
}

fn is_valid_roost_business_id(business_id: &str) -> bool {
    !business_id.is_empty() && js_trim(business_id) == business_id
}

fn is_valid_roost_primary_content(
    content: &Value,
    business_id: Option<&str>,
    require_timestamp: bool,
) -> bool {
    if let Some(biz) = business_id
        && !is_valid_roost_business_id(biz)
    {
        return false;
    }
    let Some(obj) = content.as_object() else {
        return false;
    };
    if !matches!(
        obj.get("role").and_then(Value::as_str),
        Some("user" | "assistant" | "system")
    ) {
        return false;
    }
    match obj.get("timestamp") {
        Some(ts) => ts.is_string(),
        None => !require_timestamp,
    }
}

const ROOST_DISPATCH_SCALAR_KEYS: [&str; 10] = [
    "status",
    "read",
    "userTurnId",
    "endedAt",
    "startedAt",
    "permissionWaitMs",
    "finished",
    "acpTurnId",
    "cancellationReason",
    "sendStatus",
];

fn is_valid_permission_outcome(outcome: &Value) -> bool {
    let Some(obj) = outcome.as_object() else {
        return false;
    };
    if has_unsafe_proto_keys(outcome) {
        return false;
    }
    if let Some(meta) = obj.get("_meta")
        && !meta.is_null()
        && !meta.is_object()
    {
        return false;
    }
    match obj.get("outcome").and_then(Value::as_str) {
        Some("cancelled") => true,
        Some("selected") => obj.get("optionId").is_some_and(Value::is_string),
        _ => false,
    }
}

/// Valid Roost turn statuses aligned with `VALID_ROOST_TURN_STATUSES` in
/// `packages/shared/src/session-data/roost-message-state.ts:667-677` (excludes `"streaming"`).
fn is_valid_dispatch_scalar(key: &str, value: &Value) -> bool {
    match key {
        "status" => matches!(
            value.as_str(),
            Some(
                "prepared"
                    | "pending"
                    | "pending_apply"
                    | "delivery_unknown"
                    | "seen"
                    | "processing"
                    | "handled"
                    | "failed"
                    | "canceled"
            )
        ),
        "read" | "finished" => value.is_boolean(),
        "userTurnId" | "acpTurnId" => value.is_string(),
        "endedAt" | "startedAt" | "permissionWaitMs" => value.as_f64().is_some_and(f64::is_finite),
        "cancellationReason" => matches!(value.as_str(), Some("user_stop" | "machine_update")),
        "sendStatus" => matches!(value.as_str(), Some("timeout")),
        _ => true,
    }
}

/// Mirrors `sanitizeInheritedInvalidRoostFields` (`roost-message-state.ts:398-429`):
/// drops invalid dispatch scalars and invalid/non-object `items` ONLY when inherited
/// unchanged from `primary` so legacy primaries do not poison valid `state:*` patches.
fn sanitize_inherited_invalid_roost_fields(primary: &Value, next: &mut Value) {
    let (Some(prim_obj), Some(next_obj)) = (primary.as_object(), next.as_object_mut()) else {
        return;
    };
    for key in ROOST_DISPATCH_SCALAR_KEYS {
        if let Some(val) = next_obj.get(key)
            && !is_valid_dispatch_scalar(key, val)
            && prim_obj
                .get(key)
                .is_some_and(|pv| roost_values_equal(pv, val))
        {
            next_obj.remove(key);
        }
    }
    if let Some(items_val) = next_obj.get("items") {
        if !items_val.is_array() {
            if prim_obj
                .get("items")
                .is_some_and(|pv| roost_values_equal(pv, items_val))
            {
                next_obj.remove("items");
            }
        } else if let Some(arr) = items_val.as_array()
            && !arr.iter().all(Value::is_object)
            && prim_obj
                .get("items")
                .is_some_and(|pv| pv.is_array() && roost_values_equal(pv, items_val))
        {
            let filtered: Vec<Value> = arr.iter().filter(|it| it.is_object()).cloned().collect();
            next_obj.insert("items".to_string(), Value::Array(filtered));
        }
    }
}

fn is_valid_state_candidate_fields(primary: &Value, candidate: &Value, encrypted: bool) -> bool {
    let Some(cand_obj) = candidate.as_object() else {
        return false;
    };
    let prim_obj = primary.as_object();
    if let Some(ts) = cand_obj.get("timestamp") {
        if !ts.is_string() {
            return false;
        }
    } else if encrypted
        || prim_obj
            .and_then(|p| p.get("timestamp"))
            .is_some_and(Value::is_string)
    {
        return false;
    }
    // After `sanitize_inherited_invalid_roost_fields`, `items` if present must be an
    // array of JSON objects (`items: null` is rejected unless inherited unchanged from primary).
    if let Some(items) = cand_obj.get("items")
        && !items
            .as_array()
            .is_some_and(|arr| arr.iter().all(Value::is_object))
    {
        return false;
    }
    for key in ROOST_DISPATCH_SCALAR_KEYS {
        if let Some(val) = cand_obj.get(key)
            && !is_valid_dispatch_scalar(key, val)
        {
            return false;
        }
    }
    true
}

/// Iteratively compares JSON values matching JS `Object.is` for finite numbers
/// (`-0.0` != `0.0` via IEEE-754 bit comparison, while `1` == `1.0`).
fn roost_values_equal(left: &Value, right: &Value) -> bool {
    let mut stack = vec![(left, right)];
    while let Some((l, r)) = stack.pop() {
        match (l, r) {
            (Value::Null, Value::Null) => {}
            (Value::Bool(a), Value::Bool(b)) if a == b => {}
            (Value::String(a), Value::String(b)) if a == b => {}
            (Value::Number(a), Value::Number(b)) => {
                let eq = match (a.as_f64(), b.as_f64()) {
                    (Some(fa), Some(fb)) if fa.is_finite() && fb.is_finite() => {
                        fa.to_bits() == fb.to_bits()
                    }
                    _ => a == b,
                };
                if !eq {
                    return false;
                }
            }
            (Value::Array(a), Value::Array(b)) => {
                if a.len() != b.len() {
                    return false;
                }
                for (la, rb) in a.iter().zip(b.iter()) {
                    stack.push((la, rb));
                }
            }
            (Value::Object(a), Value::Object(b)) => {
                if a.len() != b.len() {
                    return false;
                }
                for (k, v) in a {
                    let Some(rv) = b.get(k) else {
                        return false;
                    };
                    stack.push((v, rv));
                }
            }
            _ => return false,
        }
    }
    true
}

fn roost_opt_values_equal(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(a), Some(b)) => roost_values_equal(a, b),
        _ => false,
    }
}

/// Strips `_lodyDeliveryKind` ONLY when its value is `"steer"`, preventing arbitrary
/// non-`"steer"` values from being stripped and bypassing immutability checks.
fn strip_steer_delivery_kind(value: Option<&Value>) -> Option<Value> {
    let obj = value?.as_object()?;
    if obj.get("_lodyDeliveryKind").and_then(Value::as_str) != Some("steer") {
        return Some(Value::Object(obj.clone()));
    }
    let mut rest = obj.clone();
    rest.remove("_lodyDeliveryKind");
    if rest.is_empty() {
        None
    } else {
        Some(Value::Object(rest))
    }
}

fn object_items_slice(value: Option<&Value>) -> Option<Vec<&Value>> {
    value
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter(|item| item.is_object()).collect())
}

fn object_items_equal(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (object_items_slice(left), object_items_slice(right)) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.len() == b.len()
                && a.iter()
                    .zip(b.iter())
                    .all(|(la, rb)| roost_values_equal(la, rb))
        }
        _ => false,
    }
}

/// Verifies that a Roost `state:*` record for an encrypted `role == "user"` primary preserves all
/// immutable user-authored fields (matching `preservesImmutableEncryptedUserFields` in
/// `packages/shared/src/session-data/roost-message-state.ts:431-479`).
pub fn preserves_immutable_encrypted_user_fields(primary: &Value, candidate: &Value) -> bool {
    let Some(primary_obj) = primary.as_object() else {
        return true;
    };
    if primary_obj.get("role").and_then(Value::as_str) != Some("user") {
        return true;
    }
    let Some(next_obj) = candidate.as_object() else {
        return false;
    };
    for key in [
        "timestamp",
        "e2eeIntent",
        "userId",
        "author",
        "derivedFrom",
        "scheduleRun",
    ] {
        if !roost_opt_values_equal(next_obj.get(key), primary_obj.get(key)) {
            return false;
        }
    }
    for key in ["steerTargetTurnId", "deliveryMode"] {
        if primary_obj.contains_key(key)
            && !roost_opt_values_equal(next_obj.get(key), primary_obj.get(key))
        {
            return false;
        }
    }
    if !object_items_equal(next_obj.get("items"), primary_obj.get("items")) {
        return false;
    }
    if let Some(next_ic) = next_obj.get("inputConfig")
        && !next_ic.is_object()
    {
        return roost_opt_values_equal(Some(next_ic), primary_obj.get("inputConfig"));
    }
    let next_sanitized = next_obj
        .get("inputConfig")
        .and_then(sanitize_roost_input_config_value);
    let primary_sanitized = primary_obj
        .get("inputConfig")
        .and_then(sanitize_roost_input_config_value);
    let next_config = strip_steer_delivery_kind(next_sanitized.as_ref());
    let primary_config = strip_steer_delivery_kind(primary_sanitized.as_ref());
    roost_opt_values_equal(next_config.as_ref(), primary_config.as_ref())
}

fn is_allowed_encrypted_proposal_outcome(proposal_name: &str, outcome: &str) -> bool {
    match proposal_name {
        "agent_role_proposal" => matches!(outcome, "saved" | "dismissed"),
        "schedule_proposal" => matches!(outcome, "created" | "dismissed"),
        "schedule_edit_proposal" => matches!(outcome, "applied" | "dismissed"),
        _ => false,
    }
}

/// Verifies that a non-owner Roost `state:*` record on an encrypted `role == "system"` turn only
/// updates proposal `system_notice` outcome metadata (matching
/// `isValidEncryptedProposalOutcomeUpdate` in
/// `packages/shared/src/session-data/roost-message-state.ts:487-581`).
pub fn is_valid_encrypted_proposal_outcome_update(primary: &Value, candidate: &Value) -> bool {
    let (Some(primary_obj), Some(next_obj)) = (primary.as_object(), candidate.as_object()) else {
        return false;
    };
    if primary_obj.get("role").and_then(Value::as_str) != Some("system")
        || next_obj.get("role").and_then(Value::as_str) != Some("system")
    {
        return false;
    }

    let mut top_keys: HashSet<&str> = HashSet::new();
    top_keys.extend(primary_obj.keys().map(String::as_str));
    top_keys.extend(next_obj.keys().map(String::as_str));
    for key in top_keys {
        if key == "items" || key == "__lody_roost_clear_fields_v1" {
            continue;
        }
        if key == "fileDiff" {
            let primary_diff = primary_obj
                .get("fileDiff")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let next_diff = match next_obj.get("fileDiff") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(arr)) => arr.clone(),
                Some(_) => return false,
            };
            if !roost_values_equal(&Value::Array(next_diff), &Value::Array(primary_diff)) {
                return false;
            }
            continue;
        }
        if !roost_opt_values_equal(next_obj.get(key), primary_obj.get(key)) {
            return false;
        }
    }

    let primary_items = object_items_slice(primary_obj.get("items")).unwrap_or_default();
    let Some(raw_next_items) = next_obj.get("items").and_then(Value::as_array) else {
        return false;
    };
    if !raw_next_items.iter().all(Value::is_object) {
        return false;
    }
    if primary_items.is_empty() || raw_next_items.len() != primary_items.len() {
        return false;
    }

    let mut updated_proposal = false;
    for (primary_item, next_item) in primary_items.iter().zip(raw_next_items.iter()) {
        if roost_values_equal(next_item, primary_item) {
            continue;
        }
        let (Some(primary_item_obj), Some(next_item_obj)) =
            (primary_item.as_object(), next_item.as_object())
        else {
            return false;
        };
        if primary_item_obj.get("type").and_then(Value::as_str) != Some("system_notice")
            || next_item_obj.get("type").and_then(Value::as_str) != Some("system_notice")
        {
            return false;
        }
        let Some(proposal_name) = primary_item_obj.get("name").and_then(Value::as_str) else {
            return false;
        };
        if next_item_obj.get("name").and_then(Value::as_str) != Some(proposal_name) {
            return false;
        }
        let (Some(primary_meta), Some(next_meta)) = (
            primary_item_obj.get("meta").and_then(Value::as_object),
            next_item_obj.get("meta").and_then(Value::as_object),
        ) else {
            return false;
        };

        let mut item_keys: HashSet<&str> = HashSet::new();
        item_keys.extend(primary_item_obj.keys().map(String::as_str));
        item_keys.extend(next_item_obj.keys().map(String::as_str));
        for key in item_keys {
            if key == "meta" {
                continue;
            }
            if !roost_opt_values_equal(next_item_obj.get(key), primary_item_obj.get(key)) {
                return false;
            }
        }

        let Some(next_outcome) = next_meta.get("outcome").and_then(Value::as_str) else {
            return false;
        };
        if !is_allowed_encrypted_proposal_outcome(proposal_name, next_outcome) {
            return false;
        }

        let mut meta_keys: HashSet<&str> = HashSet::new();
        meta_keys.extend(primary_meta.keys().map(String::as_str));
        meta_keys.extend(next_meta.keys().map(String::as_str));
        for key in meta_keys {
            if key == "outcome" {
                continue;
            }
            if key == "scheduleId" && proposal_name == "schedule_proposal" {
                if next_outcome == "created"
                    && next_meta
                        .get("scheduleId")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !js_trim(s).is_empty())
                {
                    continue;
                }
                if roost_opt_values_equal(
                    next_meta.get("scheduleId"),
                    primary_meta.get("scheduleId"),
                ) {
                    continue;
                }
                return false;
            }
            if !roost_opt_values_equal(next_meta.get(key), primary_meta.get(key)) {
                return false;
            }
        }
        updated_proposal = true;
    }
    updated_proposal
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
    // Exact untrimmed string equality matching `roost-message-state.ts:222,230,248,251`.
    let Some(assistant_id) = obj.get("id").and_then(Value::as_str).map(ToOwned::to_owned) else {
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
            if item_obj.contains_key("outcome") {
                continue;
            }
            let Some(req_id) = item_obj.get("requestId").and_then(Value::as_str) else {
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
        if pr_obj.contains_key("outcome") {
            continue;
        }
        let Some(req_id) = pr_obj.get("requestId").and_then(Value::as_str) else {
            continue;
        };
        if let Some(outcome) = responses.get(&(assistant_id.clone(), req_id.to_string())) {
            pr_obj.insert("outcome".to_string(), outcome.clone());
        }
    }
}

#[derive(Clone, Debug)]
struct StateTurnCandidate {
    turn_id: String,
    owner_hex: String,
    content: Value,
}

fn requires_same_owner_states(
    primary: &PrimaryTurnCandidate,
    expected_role: Option<&str>,
    encrypted: bool,
) -> bool {
    if !primary.sealed {
        return true;
    }
    if !encrypted {
        return false;
    }
    !matches!(expected_role, Some("user" | "system"))
}

fn apply_latest_valid_state<'a>(
    primary: &PrimaryTurnCandidate,
    expected_role: Option<&str>,
    opts: &RoostProjectionOptions,
    states_newest_first: impl Iterator<Item = &'a StateTurnCandidate>,
) -> (Value, Option<String>) {
    let expected_business_id = primary.business_id.as_deref();
    let same_owner_only = requires_same_owner_states(primary, expected_role, opts.encrypted);
    for state in states_newest_first {
        let is_primary_owner = state.owner_hex == primary.owner_hex;
        if same_owner_only && !is_primary_owner {
            continue;
        }
        if has_unsafe_proto_keys(&state.content) {
            continue;
        }
        let Some(mut candidate) =
            apply_roost_message_state(&primary.primary_entry, &primary.turn_id, &state.content)
        else {
            continue;
        };
        if !candidate.is_object() || has_unsafe_proto_keys(&candidate) {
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
        sanitize_inherited_invalid_roost_fields(&primary.primary_entry, &mut candidate);
        if !is_valid_state_candidate_fields(&primary.primary_entry, &candidate, opts.encrypted) {
            continue;
        }
        if opts.encrypted {
            if expected_role == Some("user")
                && !preserves_immutable_encrypted_user_fields(&primary.primary_entry, &candidate)
            {
                continue;
            }
            if expected_role == Some("system")
                && !is_primary_owner
                && !is_valid_encrypted_proposal_outcome_update(&primary.primary_entry, &candidate)
            {
                continue;
            }
        }
        return (candidate, Some(state.turn_id.to_ascii_lowercase()));
    }
    (primary.primary_entry.clone(), None)
}

/// Final output normalization mirroring `normalizeRoostSessionEntry` (`roost-message-state.ts:824-860`).
fn normalize_roost_session_entry(
    primary: &Value,
    envelope_business_id: Option<&str>,
    entry: &mut Value,
) {
    let Some(role) = entry.get("role").and_then(Value::as_str) else {
        return;
    };
    if !matches!(role, "user" | "assistant" | "system") {
        return;
    }
    sanitize_inherited_invalid_roost_fields(primary, entry);
    let Some(obj) = entry.as_object_mut() else {
        return;
    };
    if let Some(biz) = envelope_business_id {
        obj.insert("id".to_string(), Value::String(biz.to_string()));
    }
    obj.remove("__lody_roost_clear_fields_v1");
    for key in ROOST_DISPATCH_SCALAR_KEYS {
        if let Some(val) = obj.get(key)
            && !is_valid_dispatch_scalar(key, val)
        {
            obj.remove(key);
        }
    }
    if let Some(items_val) = obj.get("items") {
        if let Some(arr) = items_val.as_array() {
            if !arr.iter().all(Value::is_object) {
                let filtered: Vec<Value> =
                    arr.iter().filter(|it| it.is_object()).cloned().collect();
                obj.insert("items".to_string(), Value::Array(filtered));
            }
        } else {
            obj.remove("items");
        }
    }
    if !obj.get("fileDiff").is_some_and(Value::is_array) {
        obj.insert("fileDiff".to_string(), Value::Array(Vec::new()));
    }
    if let Some(ic) = obj.get("inputConfig").cloned() {
        match sanitize_roost_input_config_value(&ic) {
            Some(clean) => {
                obj.insert("inputConfig".to_string(), clean);
            }
            None => {
                obj.remove("inputConfig");
            }
        }
    }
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
        .map(js_trim)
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
                    Some(
                        "image"
                            | "image_group"
                            | "file"
                            | "local_attachment"
                            | "comment_reference"
                            | "visual_annotation_reference"
                            | "audio"
                            | "resource_link"
                            | "resource"
                    )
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
        struct PendingPermissionBlock {
            request_id: String,
            tool_call_id: String,
            resolved_option_id: Option<String>,
            outcome: Option<Value>,
            options: Option<Value>,
            meta: Option<Value>,
            title: Option<String>,
            kind: Option<String>,
            status: Option<String>,
            content: Option<Value>,
            locations: Option<Value>,
            raw_input: Option<Value>,
        }
        let mut pending_permissions: Vec<PendingPermissionBlock> = Vec::new();
        for block in blocks {
            // Check `"type"` BEFORE `"kind"` so canonical `MessageContent` blocks carrying a
            // payload `"kind"` field (e.g. `local_attachment.kind`, `tool_call.kind`,
            // `permission_request.kind`) are never misclassified or dropped.
            let kind = block
                .get("type")
                .or_else(|| block.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("");
            match kind {
                "text" => {
                    let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                    let mut text_obj = Map::new();
                    text_obj.insert("type".to_string(), json!("text"));
                    text_obj.insert("text".to_string(), json!(text));
                    if let Some(spans) = block.get("spans").filter(|v| !v.is_null()) {
                        text_obj.insert("spans".to_string(), spans.clone());
                    }
                    if let Some(phase) = block
                        .get("messagePhase")
                        .or_else(|| block.get("message_phase"))
                        .and_then(Value::as_str)
                    {
                        text_obj.insert("messagePhase".to_string(), json!(phase));
                    }
                    items.push(Value::Object(text_obj));
                }
                "thought" | "thinking" => {
                    let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                    items.push(json!({ "type": "thought", "text": text }));
                }
                "tool_call" => {
                    let tool_call_id = block
                        .get("tool_call_id")
                        .or_else(|| block.get("toolCallId"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let status = block
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("pending");
                    let mut tc = Map::new();
                    tc.insert("type".to_string(), json!("tool_call"));
                    tc.insert("toolCallId".to_string(), json!(tool_call_id));
                    if let Some(title) = block.get("title").and_then(Value::as_str) {
                        tc.insert("title".to_string(), json!(title));
                    }
                    tc.insert("status".to_string(), json!(status));
                    if let Some(tk) = block
                        .get("tool_kind")
                        .or_else(|| block.get("toolKind"))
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
                    if let Some(locs) = block.get("locations").filter(|v| !v.is_null()) {
                        tc.insert("locations".to_string(), locs.clone());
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
                    if let Some(ak) = block
                        .get("activityKind")
                        .or_else(|| block.get("activity_kind"))
                        .and_then(Value::as_str)
                    {
                        tc.insert("activityKind".to_string(), json!(ak));
                    }
                    if let Some(tz) = block
                        .get("schedulingTimeZone")
                        .or_else(|| block.get("scheduling_time_zone"))
                        .and_then(Value::as_str)
                    {
                        tc.insert("schedulingTimeZone".to_string(), json!(tz));
                    }
                    for (camel, snake) in [
                        ("recordedAtMs", "recorded_at_ms"),
                        ("startedAtMs", "started_at_ms"),
                        ("endedAtMs", "ended_at_ms"),
                    ] {
                        if let Some(ts) = block
                            .get(camel)
                            .or_else(|| block.get(snake))
                            .filter(|v| !v.is_null())
                        {
                            tc.insert(camel.to_string(), ts.clone());
                        }
                    }
                    if let Some(pr) = block
                        .get("permissionRequest")
                        .or_else(|| block.get("permission_request"))
                        .filter(|v| v.is_object())
                    {
                        tc.insert("permissionRequest".to_string(), pr.clone());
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
                    let outcome = block.get("outcome").filter(|v| v.is_object()).cloned();
                    let options = block.get("options").filter(|v| v.is_array()).cloned();
                    let meta = block
                        .get("_meta")
                        .or_else(|| block.get("meta"))
                        .filter(|v| v.is_object() || v.is_null())
                        .cloned();
                    let title = block
                        .get("title")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let tool_kind = block
                        .get("tool_kind")
                        .or_else(|| block.get("toolKind"))
                        .or_else(|| block.get("kind"))
                        .and_then(Value::as_str)
                        .filter(|s| *s != "permission_request")
                        .map(ToOwned::to_owned);
                    let status = block
                        .get("status")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let content = block
                        .get("content")
                        .filter(|v| !v.is_null() && v.as_array().is_none_or(|a| !a.is_empty()))
                        .cloned();
                    let locations = block
                        .get("locations")
                        .filter(|v| !v.is_null() && v.as_array().is_none_or(|a| !a.is_empty()))
                        .cloned();
                    let raw_input = block
                        .get("raw_input")
                        .or_else(|| block.get("rawInput"))
                        .filter(|v| !v.is_null())
                        .cloned();
                    pending_permissions.push(PendingPermissionBlock {
                        request_id: req_id,
                        tool_call_id: tc_id,
                        resolved_option_id: resolved,
                        outcome,
                        options,
                        meta,
                        title,
                        kind: tool_kind,
                        status,
                        content,
                        locations,
                        raw_input,
                    });
                }
                // Every other valid `MessageContent` variant is kept as written so a reader never
                // loses plans, goals, sub-agent tasks, notices, operations, attachments or media.
                "plan"
                | "proposed_plan"
                | "goal"
                | "subagent_task"
                | "system_notice"
                | "worktree_script"
                | "operation_progress"
                | "operation_completion"
                | "operation_completion_batch"
                | "available_commands"
                | "error"
                | "image"
                | "image_group"
                | "file"
                | "local_attachment"
                | "comment_reference"
                | "visual_annotation_reference"
                | "audio"
                | "resource_link"
                | "resource" => {
                    let mut item = block.as_object().cloned().unwrap_or_default();
                    if block.get("type").is_none() {
                        item.remove("kind");
                    }
                    item.insert("type".to_string(), json!(kind));
                    items.push(Value::Object(item));
                }
                _ => {}
            }
        }
        for pending in pending_permissions {
            let mut pr = Map::new();
            pr.insert("requestId".to_string(), json!(pending.request_id));
            if let Some(opts) = pending.options {
                pr.insert("options".to_string(), opts);
            }
            if let Some(meta) = pending.meta {
                pr.insert("_meta".to_string(), meta);
            }
            if let Some(outcome) = pending.outcome {
                pr.insert("outcome".to_string(), outcome);
            } else if let Some(opt_id) = pending.resolved_option_id {
                pr.insert(
                    "outcome".to_string(),
                    json!({ "outcome": "selected", "optionId": opt_id }),
                );
            }
            if let Some(target_tc) = items.iter_mut().rev().find(|it| {
                it.get("type").and_then(Value::as_str) == Some("tool_call")
                    && it.get("toolCallId").and_then(Value::as_str)
                        == Some(pending.tool_call_id.as_str())
            }) && let Some(tc_obj) = target_tc.as_object_mut()
            {
                // Backfill missing/null tool_call metadata from permission_request matching TS
                // `mergeToolCallWithPermission` (`packages/shared/src/session-data/permission-request.ts`).
                if tc_obj.get("title").is_none_or(Value::is_null)
                    && let Some(t) = pending.title
                {
                    tc_obj.insert("title".to_string(), json!(t));
                }
                if tc_obj.get("kind").is_none_or(Value::is_null)
                    && let Some(k) = pending.kind
                {
                    tc_obj.insert("kind".to_string(), json!(k));
                }
                if pr.get("outcome").is_none_or(Value::is_null)
                    && let Some(existing_outcome) = tc_obj
                        .get("permissionRequest")
                        .and_then(|existing_pr| existing_pr.get("outcome"))
                        .filter(|v| !v.is_null())
                        .cloned()
                {
                    pr.insert("outcome".to_string(), existing_outcome);
                }
                let effective_kind = tc_obj.get("kind").and_then(Value::as_str);
                let is_pending_switch_mode = effective_kind == Some("switch_mode")
                    && pr.get("outcome").is_none_or(Value::is_null);
                if (is_pending_switch_mode || tc_obj.get("content").is_none_or(Value::is_null))
                    && let Some(ct) = pending.content
                {
                    tc_obj.insert("content".to_string(), ct);
                }
                if tc_obj.get("locations").is_none_or(Value::is_null)
                    && let Some(locs) = pending.locations
                {
                    tc_obj.insert("locations".to_string(), locs);
                }
                if tc_obj.get("rawInput").is_none_or(Value::is_null)
                    && let Some(ri) = pending.raw_input
                {
                    tc_obj.insert("rawInput".to_string(), ri);
                }
                tc_obj.insert("permissionRequest".to_string(), Value::Object(pr));
            } else {
                // Never fabricate `kind: "other"` or `title: "Permission"` at the storage/reconstruction
                // layer (matches TS `buildToolCallFromPermissionRequest`); display defaults belong
                // exclusively in `session_items.rs`.
                let mut tc = Map::new();
                tc.insert("type".to_string(), json!("tool_call"));
                tc.insert("toolCallId".to_string(), json!(pending.tool_call_id));
                if let Some(k) = pending.kind {
                    tc.insert("kind".to_string(), json!(k));
                }
                if let Some(t) = pending.title {
                    tc.insert("title".to_string(), json!(t));
                }
                tc.insert(
                    "status".to_string(),
                    json!(pending.status.as_deref().unwrap_or("pending")),
                );
                if let Some(ct) = pending.content {
                    tc.insert("content".to_string(), ct);
                }
                if let Some(locs) = pending.locations {
                    tc.insert("locations".to_string(), locs);
                }
                if let Some(ri) = pending.raw_input {
                    tc.insert("rawInput".to_string(), ri);
                }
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

fn has_valid_user_e2ee_intent(entry: &Value) -> bool {
    entry
        .get("e2eeIntent")
        .and_then(Value::as_str)
        .and_then(decode_e2ee_intent_v2_kind)
        .is_some_and(|kind| {
            matches!(
                kind,
                E2EE_INTENT_KIND_MEMBER_INPUT | E2EE_INTENT_KIND_MACHINE_INPUT
            )
        })
}

fn has_valid_permission_e2ee_intent(outcome: &Value) -> bool {
    outcome
        .get("e2eeIntent")
        .and_then(Value::as_str)
        .and_then(decode_e2ee_intent_v2_kind)
        == Some(E2EE_INTENT_KIND_PERMISSION_RESPONSE)
}

fn pick_authoritative_primary_index(
    primaries: &[PrimaryTurnCandidate],
    candidates: &[usize],
    local_owner: Option<&str>,
    encrypted: bool,
) -> Option<usize> {
    if candidates.len() == 1 || !encrypted {
        return candidates.last().copied();
    }
    // Mirror `selectAuthoritativeRoostPrimary` (`roost-message-state.ts:713-776`,
    // `projection.ts:138-144`, `preferLocalAssistant: false`):
    // prefer latest local-owner non-assistant primary, then signed user primary, else earliest valid.
    if let Some(local_hex) = local_owner
        && let Some(local_non_asst) = candidates.iter().copied().rev().find(|&idx| {
            primaries.get(idx).is_some_and(|p| {
                p.owner_hex == local_hex
                    && p.primary_entry.get("role").and_then(Value::as_str) != Some("assistant")
            })
        })
    {
        return Some(local_non_asst);
    }
    let first_idx = *candidates.first()?;
    let first = primaries.get(first_idx)?;
    let first_is_user = first.primary_entry.get("role").and_then(Value::as_str) == Some("user");
    if first_is_user && !has_valid_user_e2ee_intent(&first.primary_entry) {
        Some(
            candidates
                .iter()
                .copied()
                .find(|&idx| {
                    primaries.get(idx).is_some_and(|p| {
                        p.primary_entry.get("role").and_then(Value::as_str) == Some("user")
                            && has_valid_user_e2ee_intent(&p.primary_entry)
                    })
                })
                .unwrap_or(first_idx),
        )
    } else {
        Some(first_idx)
    }
}

/// Resolves the authoritative physical `turn_id` for one `business_id` from candidate turns
/// supplied in Roost `Headers`/stream chronological order (oldest first), applying the exact
/// same rules as [`reconstruct_roost_entries_detailed_with_options`].
pub fn select_authoritative_primary_turn_id(
    candidates_oldest_first: &[RawRoostTurn],
    business_id: &str,
    opts: &RoostProjectionOptions,
) -> Option<String> {
    let mut primaries: Vec<PrimaryTurnCandidate> = Vec::new();
    for turn in candidates_oldest_first {
        if !opts.suppressed_turn_ids.is_empty()
            && opts
                .suppressed_turn_ids
                .contains(&turn.turn_id.to_ascii_lowercase())
        {
            continue;
        }
        if !is_sealed_integrity_valid(turn, opts.encrypted) || has_unsafe_proto_keys(&turn.content)
        {
            continue;
        }
        if let Some(env) = parse_lody_envelope(turn) {
            if let ParsedEnvelope::Message {
                business_id: biz,
                segment_id,
                content,
            } = env
                && biz == business_id
                && !has_unsafe_proto_keys(&content)
                && is_primary_segment_id(&segment_id)
                && is_valid_roost_primary_content(&content, Some(&biz), opts.encrypted)
            {
                primaries.push(PrimaryTurnCandidate {
                    turn_id: turn.turn_id.to_ascii_lowercase(),
                    owner_hex: turn.owner_hex.to_ascii_lowercase(),
                    sealed: turn.sealed,
                    business_id: Some(biz),
                    uses_lody_envelope: true,
                    primary_entry: content,
                });
            }
        } else if !opts.encrypted
            && let Some(mut candidate) = classify_non_envelope_primary(turn)
            && candidate.business_id.as_deref() == Some(business_id)
        {
            candidate.turn_id = candidate.turn_id.to_ascii_lowercase();
            candidate.owner_hex = candidate.owner_hex.to_ascii_lowercase();
            primaries.push(candidate);
        }
    }
    let indices: Vec<usize> = (0..primaries.len()).collect();
    let local_owner = opts.local_owner_hex.as_deref().map(str::to_ascii_lowercase);
    let chosen = pick_authoritative_primary_index(
        &primaries,
        &indices,
        local_owner.as_deref(),
        opts.encrypted,
    )?;
    primaries.get(chosen).map(|p| p.turn_id.clone())
}

fn select_authoritative_primary_indices(
    primaries: &[PrimaryTurnCandidate],
    superseded_turn_ids: &HashSet<String>,
    opts: &RoostProjectionOptions,
) -> Vec<usize> {
    let mut by_business: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut anonymous_indices: Vec<usize> = Vec::new();
    for (idx, primary) in primaries.iter().enumerate() {
        if superseded_turn_ids.contains(&primary.turn_id) {
            continue;
        }
        if let Some(biz) = primary.business_id.as_deref() {
            by_business.entry(biz).or_default().push(idx);
        } else {
            anonymous_indices.push(idx);
        }
    }

    let local_owner = opts.local_owner_hex.as_deref().map(str::to_ascii_lowercase);
    let mut chosen: Vec<usize> = anonymous_indices;
    for (biz, candidates) in &by_business {
        if let Some(auth_map) = &opts.authoritative_primary_by_business_id
            && let Some(expected_turn_id) = auth_map.get(*biz)
        {
            if let Some(matched) = candidates.iter().copied().find(|&idx| {
                primaries
                    .get(idx)
                    .is_some_and(|p| p.turn_id.eq_ignore_ascii_case(expected_turn_id))
            }) {
                chosen.push(matched);
            }
            continue;
        }
        if let Some(picked) = pick_authoritative_primary_index(
            primaries,
            candidates,
            local_owner.as_deref(),
            opts.encrypted,
        ) {
            chosen.push(picked);
        }
    }
    chosen.sort_unstable();
    chosen
}

/// Reconstructs ordered visible transcript entries from raw Roost turns
/// (ordered oldest-to-newest) with plaintext defaults.
pub fn reconstruct_roost_entries(raw_turns: &[RawRoostTurn]) -> Vec<Value> {
    reconstruct_roost_entries_with_options(raw_turns, &RoostProjectionOptions::default())
}

/// Reconstructed Roost transcript entry paired with its authoritative `primary` turn metadata.
#[derive(Debug, Clone)]
pub struct ProjectedRoostEntry {
    pub primary_turn_id: String,
    pub primary_owner_hex: String,
    pub latest_state_turn_id: Option<String>,
    pub business_id: Option<String>,
    pub primary_entry: Value,
    pub entry: Value,
}

/// Reconstructs ordered visible transcript entries from raw Roost turns
/// (ordered oldest-to-newest) along with their authoritative `primary` turn
/// identifiers/owners and the full set of superseded turn IDs.
pub fn reconstruct_roost_entries_detailed_with_options(
    raw_turns: &[RawRoostTurn],
    opts: &RoostProjectionOptions,
) -> (Vec<ProjectedRoostEntry>, HashSet<String>) {
    let mut superseded_turn_ids: HashSet<String> = HashSet::new();
    let mut states_by_primary: HashMap<String, Vec<StateTurnCandidate>> = HashMap::new();
    let mut permission_responses: HashMap<(String, String), Value> = HashMap::new();
    let mut primaries: Vec<PrimaryTurnCandidate> = Vec::new();
    let local_owner = opts.local_owner_hex.as_deref().map(str::to_ascii_lowercase);

    for turn in raw_turns {
        // 1. Suppress locally unconfirmed physical turns before collecting any structure.
        if !opts.suppressed_turn_ids.is_empty()
            && opts
                .suppressed_turn_ids
                .contains(&turn.turn_id.to_ascii_lowercase())
        {
            continue;
        }
        // 2. Fail-closed sealed integrity: reject sealed turns missing verified body (and
        //    verified chain hash in encrypted mode or on root turns).
        if !is_sealed_integrity_valid(turn, opts.encrypted) || has_unsafe_proto_keys(&turn.content)
        {
            continue;
        }
        if let Some(env) = parse_lody_envelope(turn) {
            match env {
                ParsedEnvelope::Supersession { supersedes } => {
                    if is_strictly_sealed_and_verified(turn, opts.encrypted) {
                        superseded_turn_ids.extend(supersedes);
                    }
                }
                ParsedEnvelope::PermissionResponse {
                    request_id,
                    content,
                } => {
                    if !is_strictly_sealed_and_verified(turn, opts.encrypted)
                        || has_unsafe_proto_keys(&content)
                    {
                        continue;
                    }
                    // In encrypted workspaces, never overlay foreign peers' unverified
                    // `permission_response` turns (matching `projection.ts:187` and
                    // `native-roost-session.ts:518`). Only locally authored responses
                    // matching `local_owner_hex` are overlaid optimistically; verified
                    // foreign decisions arrive via the assistant owner's `state:*` record.
                    if opts.encrypted
                        && local_owner
                            .as_deref()
                            .is_none_or(|local_hex| turn.owner_hex != local_hex)
                    {
                        continue;
                    }
                    if let Some(obj) = content.as_object()
                        && let Some(asst_id) = obj
                            .get("assistantBusinessId")
                            .and_then(Value::as_str)
                            .filter(|s| !js_trim(s).is_empty())
                        && let Some(outcome) = obj.get("outcome").filter(|v| v.is_object())
                        && !has_unsafe_proto_keys(outcome)
                        && is_valid_permission_outcome(outcome)
                        && (!opts.encrypted || has_valid_permission_e2ee_intent(outcome))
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
                    if has_unsafe_proto_keys(&content) {
                        continue;
                    }
                    if is_primary_segment_id(&segment_id) {
                        if is_valid_roost_primary_content(
                            &content,
                            Some(&business_id),
                            opts.encrypted,
                        ) {
                            primaries.push(PrimaryTurnCandidate {
                                turn_id: turn.turn_id.clone(),
                                owner_hex: turn.owner_hex.clone(),
                                sealed: turn.sealed,
                                business_id: Some(business_id),
                                uses_lody_envelope: true,
                                primary_entry: content,
                            });
                        }
                    } else if let Some((primary_hex, _, _)) = parse_state_segment_id(&segment_id) {
                        states_by_primary
                            .entry(primary_hex.to_string())
                            .or_default()
                            .push(StateTurnCandidate {
                                turn_id: turn.turn_id.clone(),
                                owner_hex: turn.owner_hex.clone(),
                                content,
                            });
                    }
                }
            }
        } else if !opts.encrypted
            && let Some(candidate) = classify_non_envelope_primary(turn)
        {
            primaries.push(candidate);
        }
    }

    let selected_indices =
        select_authoritative_primary_indices(&primaries, &superseded_turn_ids, opts);
    let mut out = Vec::with_capacity(selected_indices.len());
    for idx in selected_indices {
        let primary = &primaries[idx];
        let states = states_by_primary
            .remove(&primary.turn_id)
            .unwrap_or_default();
        let primary_role = primary
            .primary_entry
            .get("role")
            .and_then(Value::as_str)
            .filter(|r| matches!(*r, "user" | "assistant" | "system"));
        let (mut projected, latest_state_turn_id) =
            apply_latest_valid_state(primary, primary_role, opts, states.iter().rev());
        normalize_roost_session_entry(
            &primary.primary_entry,
            primary
                .uses_lody_envelope
                .then_some(primary.business_id.as_deref())
                .flatten(),
            &mut projected,
        );
        for mut normalized in normalize_history_entry_records(projected) {
            overlay_permission_responses(&mut normalized, &permission_responses);
            out.push(ProjectedRoostEntry {
                primary_turn_id: primary.turn_id.to_ascii_lowercase(),
                primary_owner_hex: primary.owner_hex.to_ascii_lowercase(),
                latest_state_turn_id: latest_state_turn_id.clone(),
                business_id: primary.business_id.clone(),
                primary_entry: primary.primary_entry.clone(),
                entry: normalized,
            });
        }
    }
    (out, superseded_turn_ids)
}

/// Reconstructs ordered visible transcript entries from raw Roost turns
/// (ordered oldest-to-newest), applying encrypted immutability, proposal, and
/// permission-intent guards when `opts.encrypted` is `true`.
pub fn reconstruct_roost_entries_with_options(
    raw_turns: &[RawRoostTurn],
    opts: &RoostProjectionOptions,
) -> Vec<Value> {
    reconstruct_roost_entries_detailed_with_options(raw_turns, opts)
        .0
        .into_iter()
        .map(|item| item.entry)
        .collect()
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
#[path = "roost_history_tests.rs"]
mod tests;
