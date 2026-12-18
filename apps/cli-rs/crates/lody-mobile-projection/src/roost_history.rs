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

/// Controls plaintext vs encrypted reconstruction guards in [`reconstruct_roost_entries_with_options`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RoostProjectionOptions {
    pub encrypted: bool,
    /// Lowercase 64-char hex Ed25519 public key of this client's Roost writer.
    ///
    /// In encrypted workspaces, only locally authored sealed `permission_response` turns matching
    /// `local_owner_hex` are overlaid optimistically (matching `projection.ts:187` and
    /// `native-roost-session.ts:518`); foreign peers' responses must come through the execution
    /// daemon's verified same-owner `state:*` record so unverified peer signatures cannot hide
    /// pending permission prompts.
    pub local_owner_hex: Option<String>,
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

/// Classifies one raw Roost turn with plaintext defaults.
pub fn classify_raw_roost_turn(turn: &RawRoostTurn) -> RoostTurnClassification {
    classify_raw_roost_turn_with_options(turn, &RoostProjectionOptions::default())
}

/// Classifies one raw Roost turn so callers paginating raw `Headers` count the exact same
/// visible logical primary turns as [`reconstruct_roost_entries_with_options`] (rejecting
/// legacy non-envelope turns and timestamp-less primaries when `opts.encrypted` is `true`).
pub fn classify_raw_roost_turn_with_options(
    turn: &RawRoostTurn,
    opts: &RoostProjectionOptions,
) -> RoostTurnClassification {
    // Only sealed turns carry a verified body hash (`body_verified = false` on unsealed
    // live-streaming turns is normal in `loro-roost`). Reject corrupted/forged sealed turns.
    if turn.sealed && !turn.body_verified {
        return RoostTurnClassification::Invalid;
    }
    if let Some(env) = parse_lody_envelope(turn) {
        return match env {
            ParsedEnvelope::Supersession { supersedes } => {
                if turn.sealed && turn.body_verified {
                    RoostTurnClassification::Supersession { supersedes }
                } else {
                    RoostTurnClassification::Invalid
                }
            }
            ParsedEnvelope::PermissionResponse {
                request_id,
                content,
            } => {
                if turn.sealed && turn.body_verified && !has_unsafe_proto_keys(&content) {
                    RoostTurnClassification::PermissionResponse { request_id }
                } else {
                    RoostTurnClassification::Invalid
                }
            }
            ParsedEnvelope::Message {
                business_id,
                segment_id,
                content,
            } => {
                if has_unsafe_proto_keys(&content) {
                    RoostTurnClassification::Invalid
                } else if is_primary_segment_id(&segment_id)
                    && is_valid_roost_primary_content(&content, Some(&business_id), opts.encrypted)
                {
                    RoostTurnClassification::Primary {
                        business_id: Some(business_id),
                    }
                } else if let Some((primary_hex, _, _)) = parse_state_segment_id(&segment_id) {
                    RoostTurnClassification::State {
                        primary_turn_id: primary_hex.to_string(),
                    }
                } else {
                    RoostTurnClassification::Invalid
                }
            }
        };
    }
    if opts.encrypted {
        return RoostTurnClassification::Invalid;
    }
    if let Some(candidate) = classify_non_envelope_primary(turn) {
        RoostTurnClassification::Primary {
            business_id: candidate.business_id,
        }
    } else {
        RoostTurnClassification::Invalid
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
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < bytes.len() {
        let a = bytes[i];
        let b = bytes.get(i + 1).copied();
        let c = bytes.get(i + 2).copied();
        out.push(ALPHABET[(a >> 2) as usize] as char);
        out.push(ALPHABET[(((a & 0x03) << 4) | (b.unwrap_or(0) >> 4)) as usize] as char);
        if let Some(bv) = b {
            out.push(ALPHABET[(((bv & 0x0f) << 2) | (c.unwrap_or(0) >> 6)) as usize] as char);
        }
        if let Some(cv) = c {
            out.push(ALPHABET[(cv & 0x3f) as usize] as char);
        }
        i += 3;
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
    for (idx, &ch) in raw.iter().enumerate() {
        vals[idx] = base64url_char_value(ch)?;
    }
    let mut out = Vec::with_capacity(E2EE_INTENT_RECORD_BYTES);
    let mut i = 0;
    while i < vals.len() {
        let a = vals[i];
        let b = *vals.get(i + 1)?;
        out.push((a << 2) | (b >> 4));
        if let Some(&c) = vals.get(i + 2) {
            out.push(((b & 0x0f) << 4) | (c >> 2));
            if let Some(&d) = vals.get(i + 3) {
                out.push(((c & 0x03) << 6) | d);
            }
        }
        i += 4;
    }
    if out.len() != E2EE_INTENT_RECORD_BYTES {
        return None;
    }
    // Canonical check rejects non-zero trailing unused base64url bits.
    if encode_base64url_unpadded(&out) != text {
        return None;
    }
    if out[0] != E2EE_INTENT_RECORD_VERSION {
        return None;
    }
    let kind = out[1];
    if !(1..=4).contains(&kind) {
        return None;
    }
    let pos_bytes: [u8; 8] = out[34..42].try_into().ok()?;
    let ledger_pos = u64::from_be_bytes(pos_bytes);
    if ledger_pos > E2EE_INTENT_MAX_LEDGER_POS {
        return None;
    }
    Some(kind)
}

fn is_valid_roost_business_id(business_id: &str) -> bool {
    !business_id.is_empty() && business_id.trim() == business_id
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

fn is_valid_permission_outcome(outcome: &Value) -> bool {
    let Some(obj) = outcome.as_object() else {
        return false;
    };
    match obj.get("outcome").and_then(Value::as_str) {
        Some("cancelled") => true,
        Some("selected") => obj
            .get("optionId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty()),
        _ => false,
    }
}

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
                    | "streaming"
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
    if let Some(items) = cand_obj.get("items")
        && !items.is_null()
        && !items
            .as_array()
            .is_some_and(|arr| arr.iter().all(Value::is_object))
    {
        return false;
    }
    for key in [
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
    ] {
        if let Some(val) = cand_obj.get(key) {
            if is_valid_dispatch_scalar(key, val) {
                continue;
            }
            // Mirror `sanitizeInheritedInvalidRoostFields`: an unchanged invalid field
            // already present on `primary` must not poison an otherwise valid state patch.
            let inherited_unchanged = prim_obj
                .and_then(|p| p.get(key))
                .is_some_and(|pv| roost_values_equal(pv, val));
            if !inherited_unchanged {
                return false;
            }
        }
    }
    true
}

fn roost_values_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(a), Value::Bool(b)) => a == b,
        (Value::String(a), Value::String(b)) => a == b,
        (Value::Number(a), Value::Number(b)) => {
            if a == b {
                true
            } else {
                match (a.as_f64(), b.as_f64()) {
                    (Some(fa), Some(fb)) if fa.is_finite() && fb.is_finite() => fa == fb,
                    _ => false,
                }
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len()
                && a.iter()
                    .zip(b.iter())
                    .all(|(la, rb)| roost_values_equal(la, rb))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, v)| b.get(k).is_some_and(|rv| roost_values_equal(v, rv)))
        }
        _ => false,
    }
}

fn roost_opt_values_equal(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(a), Some(b)) => roost_values_equal(a, b),
        _ => false,
    }
}

fn strip_delivery_kind_from_input_config(value: Option<&Value>) -> Option<Value> {
    let obj = value?.as_object()?;
    if !obj.contains_key("_lodyDeliveryKind") {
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
/// `packages/shared/src/session-data/roost-message-state.ts`).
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
        "steerTargetTurnId",
        "deliveryMode",
    ] {
        if !roost_opt_values_equal(next_obj.get(key), primary_obj.get(key)) {
            return false;
        }
    }
    if !object_items_equal(next_obj.get("items"), primary_obj.get("items")) {
        return false;
    }
    let next_config = strip_delivery_kind_from_input_config(next_obj.get("inputConfig"));
    let primary_config = strip_delivery_kind_from_input_config(primary_obj.get("inputConfig"));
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
/// `packages/shared/src/session-data/roost-message-state.ts`).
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
            let next_diff = next_obj
                .get("fileDiff")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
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
    let next_items = object_items_slice(next_obj.get("items")).unwrap_or_default();
    if primary_items.is_empty() || next_items.len() != primary_items.len() {
        return false;
    }

    let mut updated_proposal = false;
    for (primary_item, next_item) in primary_items.iter().zip(next_items.iter()) {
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
                        .is_some_and(|s| !s.trim().is_empty())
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
        let Some(candidate) =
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
    for candidates in by_business.values() {
        if candidates.len() == 1 || !opts.encrypted {
            if let Some(&last) = candidates.last() {
                chosen.push(last);
            }
            continue;
        }
        // Mirror `selectAuthoritativeRoostPrimary` (`projection.ts:138-144`, `preferLocalAssistant: false`):
        // prefer latest local-owner non-assistant primary, then signed user primary, else earliest valid.
        if let Some(local_hex) = local_owner.as_deref()
            && let Some(local_non_asst) = candidates.iter().copied().rev().find(|&idx| {
                let p = &primaries[idx];
                p.owner_hex == local_hex
                    && p.primary_entry.get("role").and_then(Value::as_str) != Some("assistant")
            })
        {
            chosen.push(local_non_asst);
            continue;
        }
        let first_idx = candidates[0];
        let first = &primaries[first_idx];
        let first_is_user = first.primary_entry.get("role").and_then(Value::as_str) == Some("user");
        let picked = if first_is_user && !has_valid_user_e2ee_intent(&first.primary_entry) {
            candidates
                .iter()
                .copied()
                .find(|&idx| {
                    let entry = &primaries[idx].primary_entry;
                    entry.get("role").and_then(Value::as_str) == Some("user")
                        && has_valid_user_e2ee_intent(entry)
                })
                .unwrap_or(first_idx)
        } else {
            first_idx
        };
        chosen.push(picked);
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
        // Unsealed streaming turns legitimately have `sealed: false, body_verified: false`.
        // Only sealed turns whose body hash failed verification are rejected globally.
        if turn.sealed && !turn.body_verified {
            continue;
        }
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
                    if !turn.sealed || !turn.body_verified || has_unsafe_proto_keys(&content) {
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
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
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
        overlay_permission_responses(&mut projected, &permission_responses);
        if primary.uses_lody_envelope
            && let Some(biz_id) = primary.business_id.as_deref()
            && let Some(obj) = projected.as_object_mut()
        {
            obj.insert("id".to_string(), json!(biz_id));
        }
        for normalized in normalize_history_entry_records(projected) {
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

    fn make_raw_turn(
        turn_id: &str,
        owner_hex: &str,
        sealed: bool,
        body_verified: bool,
        parents: Vec<(String, String)>,
        content: Value,
    ) -> RawRoostTurn {
        RawRoostTurn {
            turn_id: turn_id.to_string(),
            owner_hex: owner_hex.to_string(),
            parents,
            next_seq: 1,
            sealed,
            sealed_hash: None,
            body_verified,
            content,
        }
    }

    fn synthetic_v2_intent(kind: u8, ledger_pos: u64) -> String {
        let mut bytes = [0u8; E2EE_INTENT_RECORD_BYTES];
        bytes[0] = E2EE_INTENT_RECORD_VERSION;
        bytes[1] = kind;
        bytes[2..34].fill(0x11);
        bytes[34..42].copy_from_slice(&ledger_pos.to_be_bytes());
        bytes[42..74].fill(0x22);
        bytes[74..170].fill(0x33);
        encode_base64url_unpadded(&bytes)
    }

    #[test]
    fn unsealed_streaming_assistant_and_permission_prompt_project_while_forged_sealed_rejected() {
        let asst_id = "0123456789abcdef0123456789abcdef";
        let daemon_owner = "b".repeat(64);
        let turns = vec![
            // Real loro-roost unsealed live-streaming assistant turn: sealed=false, body_verified=false!
            make_raw_turn(
                asst_id,
                &daemon_owner,
                false,
                false,
                vec![],
                json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "a-live",
                        "segmentId": "primary"
                    },
                    "content": {
                        "id": "a-live",
                        "role": "assistant",
                        "status": "streaming",
                        "finished": false,
                        "timestamp": "2026-12-18T00:00:00Z",
                        "items": [
                            { "type": "text", "text": "Running..." },
                            {
                                "type": "tool_call",
                                "toolCallId": "tc-live",
                                "permissionRequest": { "requestId": "req-live" }
                            }
                        ]
                    }
                }),
            ),
            // Same-owner unsealed state update while streaming (also sealed=false, body_verified=false)
            make_raw_turn(
                "0123456789abcdef0123456789abcde0",
                &daemon_owner,
                false,
                false,
                vec![],
                json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "a-live",
                        "segmentId": format!("state:{asst_id}:{daemon_owner}:1")
                    },
                    "content": {
                        "format": "lody-message-state",
                        "version": 1,
                        "primaryTurnId": asst_id,
                        "patches": [{
                            "kind": "appendText",
                            "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }],
                            "text": " waiting approval"
                        }]
                    }
                }),
            ),
            // Forged sealed turn (`sealed=true, body_verified=false`) must be dropped completely
            make_raw_turn(
                "ffffffffffffffffffffffffffffffff",
                &daemon_owner,
                true,
                false,
                vec![],
                json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "forged-sealed",
                        "segmentId": "primary"
                    },
                    "content": {
                        "id": "forged-sealed",
                        "role": "user",
                        "timestamp": "2026-12-18T00:00:01Z",
                        "items": [{ "type": "text", "text": "tampered" }]
                    }
                }),
            ),
        ];

        assert_eq!(
            classify_raw_roost_turn(&turns[0]),
            RoostTurnClassification::Primary {
                business_id: Some("a-live".to_string())
            }
        );
        assert_eq!(
            classify_raw_roost_turn(&turns[2]),
            RoostTurnClassification::Invalid
        );

        let entries = reconstruct_roost_entries_with_options(
            &turns,
            &RoostProjectionOptions {
                encrypted: true,
                local_owner_hex: None,
            },
        );
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["id"], "a-live");
        assert_eq!(
            entries[0]["items"][0]["text"],
            "Running... waiting approval"
        );
        assert_eq!(
            entries[0]["items"][1]["permissionRequest"]["requestId"],
            "req-live"
        );
    }

    #[test]
    fn encrypted_user_state_guards_immutable_fields_and_falls_back_to_valid_patch() {
        let primary_id = "11111111111111111111111111111111";
        let user_owner = "a".repeat(64);
        let daemon_owner = "b".repeat(64);
        let valid_user_intent = synthetic_v2_intent(E2EE_INTENT_KIND_MEMBER_INPUT, 1);
        let user_primary = json!({
            "id": "u-1",
            "role": "user",
            "status": "pending",
            "read": false,
            "timestamp": "2026-12-18T00:00:00Z",
            "userId": "user-1",
            "e2eeIntent": valid_user_intent,
            "items": [{ "type": "text", "text": "Original prompt" }],
            "inputConfig": { "prompt": "Original prompt", "_lodyDeliveryKind": "steer" }
        });

        let turns = vec![
            make_raw_turn(
                primary_id,
                &user_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "u-1",
                        "segmentId": "primary"
                    },
                    "content": user_primary
                }),
            ),
            // Valid daemon status patch (drops `_lodyDeliveryKind`, updates `status` -> `handled`)
            make_raw_turn(
                "22222222222222222222222222222222",
                &daemon_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "u-1",
                        "segmentId": format!("state:{primary_id}:{daemon_owner}:1")
                    },
                    "content": {
                        "format": "lody-message-state",
                        "version": 1,
                        "primaryTurnId": primary_id,
                        "patches": [
                            { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"handled\"" },
                            { "kind": "remove", "path": [{ "key": "inputConfig" }, { "key": "_lodyDeliveryKind" }] }
                        ]
                    }
                }),
            ),
            // Malicious later patch that injects non-object element into `items`
            make_raw_turn(
                "25555555555555555555555555555555",
                &daemon_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "u-1",
                        "segmentId": format!("state:{primary_id}:{daemon_owner}:bad-items")
                    },
                    "content": {
                        "format": "lody-message-state",
                        "version": 1,
                        "primaryTurnId": primary_id,
                        "patches": [
                            { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"failed\"" },
                            { "kind": "spliceArray", "path": [{ "key": "items" }], "index": 1, "delete": 0, "valuesJson": "[123]" }
                        ]
                    }
                }),
            ),
            // Malicious later patch that strips `e2eeIntent`
            make_raw_turn(
                "33333333333333333333333333333333",
                &daemon_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "u-1",
                        "segmentId": format!("state:{primary_id}:{daemon_owner}:2")
                    },
                    "content": {
                        "format": "lody-message-state",
                        "version": 1,
                        "primaryTurnId": primary_id,
                        "patches": [
                            { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"failed\"" },
                            { "kind": "remove", "path": [{ "key": "e2eeIntent" }] }
                        ]
                    }
                }),
            ),
            // Forged sealed later patch (`sealed=true, body_verified=false`) must be ignored completely
            make_raw_turn(
                "44444444444444444444444444444444",
                &daemon_owner,
                true,
                false,
                vec![],
                json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "u-1",
                        "segmentId": format!("state:{primary_id}:{daemon_owner}:3")
                    },
                    "content": {
                        "format": "lody-message-state",
                        "version": 1,
                        "primaryTurnId": primary_id,
                        "patches": [
                            { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"canceled\"" }
                        ]
                    }
                }),
            ),
        ];

        let projected = reconstruct_roost_entries_with_options(
            &turns,
            &RoostProjectionOptions {
                encrypted: true,
                local_owner_hex: None,
            },
        );
        assert_eq!(projected.len(), 1);
        assert_eq!(projected[0]["status"], "handled");
        assert_eq!(projected[0]["e2eeIntent"], valid_user_intent);
        assert_eq!(projected[0]["items"][0]["text"], "Original prompt");
    }

    #[test]
    fn encrypted_proposal_outcome_guard_allows_valid_and_rejects_tampered_updates() {
        let primary_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let daemon_owner = "d".repeat(64);
        let mobile_owner = "c".repeat(64);

        let system_primary = json!({
            "id": "sys-prop-1",
            "role": "system",
            "timestamp": "2026-12-18T00:00:00Z",
            "items": [{
                "type": "system_notice",
                "id": "notice-1",
                "name": "schedule_proposal",
                "text": "Create daily check?",
                "meta": {
                    "title": "Daily check",
                    "cron": "0 9 * * *"
                }
            }]
        });

        let valid_created = json!({
            "id": "sys-prop-1",
            "role": "system",
            "timestamp": "2026-12-18T00:00:00Z",
            "items": [{
                "type": "system_notice",
                "id": "notice-1",
                "name": "schedule_proposal",
                "text": "Create daily check?",
                "meta": {
                    "title": "Daily check",
                    "cron": "0 9 * * *",
                    "outcome": "created",
                    "scheduleId": "sched-42"
                }
            }]
        });
        assert!(is_valid_encrypted_proposal_outcome_update(
            &system_primary,
            &valid_created
        ));

        let invalid_schedule_on_dismiss = json!({
            "id": "sys-prop-1",
            "role": "system",
            "timestamp": "2026-12-18T00:00:00Z",
            "items": [{
                "type": "system_notice",
                "id": "notice-1",
                "name": "schedule_proposal",
                "text": "Create daily check?",
                "meta": {
                    "title": "Daily check",
                    "cron": "0 9 * * *",
                    "outcome": "dismissed",
                    "scheduleId": "sched-forged"
                }
            }]
        });
        assert!(!is_valid_encrypted_proposal_outcome_update(
            &system_primary,
            &invalid_schedule_on_dismiss
        ));

        let tampered_text = json!({
            "id": "sys-prop-1",
            "role": "system",
            "timestamp": "2026-12-18T00:00:00Z",
            "items": [{
                "type": "system_notice",
                "id": "notice-1",
                "name": "schedule_proposal",
                "text": "Forged text",
                "meta": {
                    "title": "Daily check",
                    "cron": "0 9 * * *",
                    "outcome": "dismissed"
                }
            }]
        });
        assert!(!is_valid_encrypted_proposal_outcome_update(
            &system_primary,
            &tampered_text
        ));

        // End-to-end projection: valid foreign proposal outcome survives; later tampered foreign patch rejected.
        let turns = vec![
            make_raw_turn(
                primary_id,
                &daemon_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "sys-prop-1",
                        "segmentId": "primary"
                    },
                    "content": system_primary
                }),
            ),
            make_raw_turn(
                "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                &mobile_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "sys-prop-1",
                        "segmentId": format!("state:{primary_id}:{mobile_owner}:notice-1")
                    },
                    "content": {
                        "format": "lody-message-state",
                        "version": 1,
                        "primaryTurnId": primary_id,
                        "patches": [{
                            "kind": "set",
                            "path": [{ "key": "items" }, { "index": 0 }, { "key": "meta" }],
                            "contentJson": "{\"title\":\"Daily check\",\"cron\":\"0 9 * * *\",\"outcome\":\"created\",\"scheduleId\":\"sched-42\"}"
                        }]
                    }
                }),
            ),
            make_raw_turn(
                "cccccccccccccccccccccccccccccccc",
                &mobile_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "sys-prop-1",
                        "segmentId": format!("state:{primary_id}:{mobile_owner}:notice-2")
                    },
                    "content": {
                        "format": "lody-message-state",
                        "version": 1,
                        "primaryTurnId": primary_id,
                        "patches": [{
                            "kind": "set",
                            "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }],
                            "contentJson": "\"Hijacked\""
                        }]
                    }
                }),
            ),
        ];
        let projected = reconstruct_roost_entries_with_options(
            &turns,
            &RoostProjectionOptions {
                encrypted: true,
                local_owner_hex: None,
            },
        );
        assert_eq!(projected.len(), 1);
        assert_eq!(projected[0]["items"][0]["meta"]["outcome"], "created");
        assert_eq!(projected[0]["items"][0]["meta"]["scheduleId"], "sched-42");
        assert_eq!(projected[0]["items"][0]["text"], "Create daily check?");
    }

    #[test]
    fn encrypted_guards_reject_junk_intent_malformed_primary_foreign_state_and_bad_outcome() {
        let asst_primary_id = "0123456789abcdef0123456789abcdef";
        let user_primary_malformed = "10000000000000000000000000000000";
        let user_primary_junk_intent = "10000000000000000000000000000001";
        let user_primary_wrong_kind = "10000000000000000000000000000002";
        let user_primary_authentic = "10000000000000000000000000000003";
        let daemon_owner = "b".repeat(64);
        let peer_owner = "e".repeat(64);

        let user_v2_intent = synthetic_v2_intent(E2EE_INTENT_KIND_MEMBER_INPUT, 5);
        let perm_v2_intent = synthetic_v2_intent(E2EE_INTENT_KIND_PERMISSION_RESPONSE, 6);

        let turns = vec![
            // Malformed empty `{}` primary must be ignored and never hijack authentic primary
            make_raw_turn(
                user_primary_malformed,
                &peer_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-dup", "segmentId": "primary" },
                    "content": {}
                }),
            ),
            // Junk string e2eeIntent and wrong-kind (permission kind 4) must NOT beat valid member intent
            make_raw_turn(
                user_primary_junk_intent,
                &peer_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-dup", "segmentId": "primary" },
                    "content": { "id": "u-dup", "role": "user", "timestamp": "2026-12-18T00:00:00Z", "e2eeIntent": "junk", "items": [{ "type": "text", "text": "spoofed-junk" }] }
                }),
            ),
            make_raw_turn(
                user_primary_wrong_kind,
                &peer_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-dup", "segmentId": "primary" },
                    "content": { "id": "u-dup", "role": "user", "timestamp": "2026-12-18T00:00:00Z", "e2eeIntent": perm_v2_intent, "items": [{ "type": "text", "text": "spoofed-kind4" }] }
                }),
            ),
            make_raw_turn(
                user_primary_authentic,
                &daemon_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-dup", "segmentId": "primary" },
                    "content": { "id": "u-dup", "role": "user", "timestamp": "2026-12-18T00:00:01Z", "e2eeIntent": user_v2_intent, "items": [{ "type": "text", "text": "authentic" }] }
                }),
            ),
            // Assistant primary + foreign state patch (must be rejected in encrypted mode)
            make_raw_turn(
                asst_primary_id,
                &daemon_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-1", "segmentId": "primary" },
                    "content": {
                        "id": "a-1",
                        "role": "assistant",
                        "timestamp": "2026-12-18T00:00:02Z",
                        "items": [
                            { "type": "text", "text": "safe" },
                            { "type": "tool_call", "toolCallId": "tc-1", "permissionRequest": { "requestId": "req-1" } }
                        ]
                    }
                }),
            ),
            make_raw_turn(
                "20000000000000000000000000000001",
                &peer_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": { "version": "1", "kind": "message", "businessId": "a-1", "segmentId": format!("state:{asst_primary_id}:{peer_owner}:1") },
                    "content": {
                        "format": "lody-message-state",
                        "version": 1,
                        "primaryTurnId": asst_primary_id,
                        "patches": [{ "kind": "set", "path": [{ "key": "items" }, { "index": 0 }, { "key": "text" }], "contentJson": "\"pwned\"" }]
                    }
                }),
            ),
            // Junk-intent & wrong-kind & malformed-outcome permission responses must NOT shadow the valid one
            make_raw_turn(
                "30000000000000000000000000000001",
                &peer_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-1", "segmentId": format!("response:{peer_owner}") },
                    "content": {
                        "assistantBusinessId": "a-1",
                        "outcome": { "outcome": "selected", "optionId": "deny", "e2eeIntent": "x" }
                    }
                }),
            ),
            make_raw_turn(
                "30000000000000000000000000000002",
                &peer_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-1", "segmentId": format!("response:{peer_owner}") },
                    "content": {
                        "assistantBusinessId": "a-1",
                        "outcome": { "outcome": "selected", "optionId": "deny", "e2eeIntent": user_v2_intent }
                    }
                }),
            ),
            make_raw_turn(
                "30000000000000000000000000000003",
                &peer_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-1", "segmentId": format!("response:{peer_owner}") },
                    "content": {
                        "assistantBusinessId": "a-1",
                        "outcome": { "outcome": "selected", "e2eeIntent": perm_v2_intent }
                    }
                }),
            ),
            // Valid signed kind-4 permission response wins
            make_raw_turn(
                "30000000000000000000000000000004",
                &daemon_owner,
                true,
                true,
                vec![],
                json!({
                    "lodyHistory": { "version": "1", "kind": "permission_response", "businessId": "req-1", "segmentId": format!("response:{daemon_owner}") },
                    "content": {
                        "assistantBusinessId": "a-1",
                        "outcome": { "outcome": "selected", "optionId": "allow", "e2eeIntent": perm_v2_intent }
                    }
                }),
            ),
        ];

        let encrypted_no_local = reconstruct_roost_entries_with_options(
            &turns,
            &RoostProjectionOptions {
                encrypted: true,
                local_owner_hex: None,
            },
        );
        assert_eq!(encrypted_no_local.len(), 2);
        assert_eq!(encrypted_no_local[0]["items"][0]["text"], "authentic");
        assert_eq!(encrypted_no_local[1]["items"][0]["text"], "safe");
        // Without matching local_owner_hex, foreign permission_response turns must NEVER be overlaid!
        assert!(
            encrypted_no_local[1]["items"][1]["permissionRequest"]
                .get("outcome")
                .is_none(),
            "foreign unverified permission_response must not hide pending prompt"
        );

        // When local_owner_hex matches the authentic response writer, optimistic overlay succeeds,
        // while foreign peers' forged kind-4 responses remain ignored.
        let encrypted_with_local = reconstruct_roost_entries_with_options(
            &turns,
            &RoostProjectionOptions {
                encrypted: true,
                local_owner_hex: Some(daemon_owner.clone()),
            },
        );
        assert_eq!(
            encrypted_with_local[1]["items"][1]["permissionRequest"]["outcome"]["optionId"],
            "allow"
        );

        // P0-2 regression: legacy non-envelope `lodyTurnId` turn & malformed `lodyHistory` turn
        // must be rejected in encrypted mode and never hijack a signed v1 user primary.
        let legacy_hijack = make_raw_turn(
            "00000000000000000000000000000099",
            &peer_owner,
            true,
            true,
            vec![],
            json!({
                "lodyTurnId": "u-dup",
                "userPrompt": "hijacked legacy",
                "assistantBlocks": [{ "kind": "text", "text": "spoofed reply" }],
                "outcome": "finished"
            }),
        );
        let malformed_env_with_id = make_raw_turn(
            "00000000000000000000000000000098",
            &peer_owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "99", "kind": "message" },
                "id": "u-dup",
                "role": "user",
                "items": [{ "type": "text", "text": "malformed envelope fallthrough" }]
            }),
        );
        let enc_opts = RoostProjectionOptions {
            encrypted: true,
            local_owner_hex: Some(daemon_owner.clone()),
        };
        assert_eq!(
            classify_raw_roost_turn_with_options(&legacy_hijack, &enc_opts),
            RoostTurnClassification::Invalid
        );
        assert_eq!(
            classify_raw_roost_turn(&malformed_env_with_id),
            RoostTurnClassification::Invalid
        );
        let mut with_legacy = vec![legacy_hijack, malformed_env_with_id];
        with_legacy.extend(turns);
        let projected_no_hijack = reconstruct_roost_entries_with_options(&with_legacy, &enc_opts);
        assert_eq!(projected_no_hijack.len(), 2);
        assert_eq!(projected_no_hijack[0]["items"][0]["text"], "authentic");
    }

    #[test]
    fn classify_raw_roost_turn_distinguishes_primary_aux_and_invalid() {
        let owner = "a".repeat(64);
        let pid = "0123456789abcdef0123456789abcdef";

        let primary = make_raw_turn(
            pid,
            &owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-1", "segmentId": "primary" },
                "content": { "id": "u-1", "role": "user", "timestamp": "2026-12-18T00:00:00Z" }
            }),
        );
        assert_eq!(
            classify_raw_roost_turn(&primary),
            RoostTurnClassification::Primary {
                business_id: Some("u-1".to_string())
            }
        );

        let forged_sealed = RawRoostTurn {
            sealed: true,
            body_verified: false,
            ..primary.clone()
        };
        assert_eq!(
            classify_raw_roost_turn(&forged_sealed),
            RoostTurnClassification::Invalid
        );

        let unsealed_streaming = RawRoostTurn {
            sealed: false,
            body_verified: false,
            ..primary.clone()
        };
        assert_eq!(
            classify_raw_roost_turn(&unsealed_streaming),
            RoostTurnClassification::Primary {
                business_id: Some("u-1".to_string())
            }
        );

        let state = make_raw_turn(
            "11111111111111111111111111111111",
            &owner,
            true,
            true,
            vec![],
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": "u-1", "segmentId": format!("state:{pid}:{owner}:1") },
                "content": { "format": "lody-message-state", "version": 1, "primaryTurnId": pid, "patches": [] }
            }),
        );
        assert_eq!(
            classify_raw_roost_turn(&state),
            RoostTurnClassification::State {
                primary_turn_id: pid.to_string()
            }
        );

        let supersession = make_raw_turn(
            "22222222222222222222222222222222",
            &owner,
            true,
            true,
            vec![(pid.to_string(), "f".repeat(64))],
            json!({
                "lodyHistory": { "version": "1", "kind": "supersession", "businessId": "sup-1", "segmentId": "supersession" },
                "content": { "version": "1", "supersedes": [pid] }
            }),
        );
        assert_eq!(
            classify_raw_roost_turn(&supersession),
            RoostTurnClassification::Supersession {
                supersedes: vec![pid.to_string()]
            }
        );
    }
}
