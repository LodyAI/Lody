use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::catalog::{MachinePresence, MachinePresenceState};
use crate::roost_history::{
    RawRoostTurn, RoostProjectionOptions, merge_loro_and_roost_entries,
    reconstruct_roost_entries_with_options,
};
use crate::s1::S1_SUPPORTED_METHODS;
use crate::session_items::{
    SessionComposerProjection, SessionProjectionTracker, SessionUsage, SteerReceipt,
    execution_projection, preview_summary, project_session_usage,
    resolve_session_composer_state_with_fallback, summarize_entry, summarize_item,
    summarize_queued_item, trimmed_non_empty,
};
use crate::{RuntimeEventEnvelope, RuntimeEventTopic};

/// User turns included in the initial Loro transcript window and each older page.
pub const HISTORY_PAGE_TURNS: usize = 6;
/// Default Roost turns per window/page (`DEFAULT_PAGE_SIZE` in `upstream-roost-history.ts`).
pub const DEFAULT_ROOST_WINDOW: usize = 40;
/// Maximum UTF-8 bytes of `content` blocks per `itemDetail` response page.
pub const ITEM_DETAIL_BYTE_LIMIT: usize = 256 * 1024;
/// Matches `@lody/components` `UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS`.
pub const UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS: i64 = 30_000;
/// Session ephemeral presence entry TTL (`SESSION_PRESENCE_TTL_MS`).
pub const SESSION_PRESENCE_TTL_MS: i64 = 90_000;

/// New JSON-RPC methods introduced in Wave S2 (`restoreSessions` was already present in S1).
pub const S2_NEW_METHODS: [&str; 7] = [
    "openSession",
    "closeSession",
    "ensureSession",
    "loadOlderSession",
    "releaseReserve",
    "itemDetail",
    "sessionLiveStatus",
];

/// Returns all runtime JSON-RPC methods supported through Wave S2.
pub fn s2_supported_methods() -> Vec<String> {
    S1_SUPPORTED_METHODS
        .iter()
        .chain(S2_NEW_METHODS.iter())
        .map(|method| (*method).to_string())
        .collect()
}

/// Returns `true` if `method` is supported through Wave S2.
pub fn is_s2_supported_method(method: &str) -> bool {
    S1_SUPPORTED_METHODS.contains(&method) || S2_NEW_METHODS.contains(&method)
}

/// Parameters for `openSession` (`OpenSessionParams` in `RuntimeContract.generated.swift`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSessionParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_start: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_anchor_id: Option<String>,
}

/// Parameters for `closeSession`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseSessionParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

/// Parameters for `ensureSession` (`EnsureSessionParams` in `RuntimeContract.generated.swift`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureSessionParams {
    pub session_id: String,
}

/// Parameters for `loadOlderSession`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadOlderSessionParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_start: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_anchor_id: Option<String>,
}

/// Parameters for `releaseReserve` (`ReleaseReserveParams` in `RuntimeContract.generated.swift`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseReserveParams {
    pub session_id: String,
}

/// Extended S2 `restoreSessions` parameters matching `RestoreSessionsParams` in
/// `RuntimeContract.generated.swift` while staying compatible with S1's `{ ids }` shape.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSessionSubscriptionsParams {
    #[serde(default)]
    pub ids: Vec<String>,
    #[serde(default)]
    pub current: Option<String>,
    #[serde(default)]
    pub reserved: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_start: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_anchor_id: Option<String>,
}

/// Parameters for `itemDetail` (`ItemDetailParams` in `RuntimeContract.generated.swift`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemDetailParams {
    pub session_id: String,
    #[serde(alias = "turnId")]
    pub entry_id: String,
    pub item_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

/// Permission option item in [`ItemDetailResult`] (`ItemDetailOptionsItem` in Swift).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemDetailOption {
    pub option_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

/// Wrapped JSON detail value matching `DetailValue { value: JSONValue }` in Swift.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailValue {
    pub value: Value,
}

/// Result for `itemDetail` (`ItemDetail` in `RuntimeContract.generated.swift`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemDetailResult {
    pub item_id: String,
    pub rev: u64,
    pub blocks: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_input: Option<DetailValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_output: Option<DetailValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<ItemDetailOption>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<DetailValue>,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Parameters for `sessionLiveStatus` (`SessionLiveStatusParams` in Swift).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLiveStatusParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
}

/// Live session coarse state (`SessionLiveStatusResultState` in Swift).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionLiveState {
    Idle,
    Busy,
    Unknown,
}

/// Detailed busy phase (`SessionLiveStatusResultDetail` in Swift).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionLiveDetail {
    Running,
    Initializing,
    Waiting,
}

/// Source that established the live status (`SessionLiveStatusResultSource` in Swift).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionLiveSource {
    Presence,
    Pointer,
    Rpc,
    None,
}

/// Unknown reason for `sessionLiveStatus` (`SessionLiveStatusResultReason` in Swift).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionLiveReason {
    MachineOffline,
    PresenceUnsynced,
    RpcFailed,
    SessionNotFound,
}

/// Result for `sessionLiveStatus` (`SessionLiveStatusResult` in Swift).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLiveStatusResult {
    pub session_id: String,
    pub state: SessionLiveState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<SessionLiveDetail>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<SessionLiveSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<SessionLiveReason>,
}

/// Background work state matching `SessionBackgroundWorkState` in Swift.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionBackgroundWorkState {
    Syncing,
    Sent,
    Receiving,
    Waiting,
    Completed,
    Failed,
}

/// Background work marker matching `SessionBackgroundWork` in Swift.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionBackgroundWork {
    pub id: String,
    pub state: SessionBackgroundWorkState,
}

/// Payload for `method: "session"` (`SessionEvent` in `RuntimeContract.generated.swift`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEventPayload {
    pub session_id: String,
    pub session: String,
    pub synced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_start: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_anchor_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_work: Option<SessionBackgroundWork>,
}

/// Payload for `method: "sessionCache"` (`SessionCacheEvent` in `RuntimeContract.generated.swift`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCacheEventPayload {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synced: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_work: Option<SessionBackgroundWork>,
}

/// Payload for `method: "sessionSubscriptions"` (`SessionSubscriptionsEvent` in Swift).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSubscriptionsEventPayload {
    pub ids: Vec<String>,
    pub reserved: Vec<String>,
}

/// Live execution indicator stored inside [`SessionProjectionEnvelope::live_status`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLiveStatusBanner {
    #[serde(rename = "type")]
    pub status_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
}

/// Roost history sync diagnostic embedded in [`SessionProjectionEnvelope::history_sync`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoostHistorySyncState {
    pub source: String,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write_blocked: Option<bool>,
}

/// Serialized JSON string payload placed in `SessionEvent.session` / `SessionCacheEvent.session`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionProjectionEnvelope {
    pub v: u32,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_status: Option<SessionLiveStatusBanner>,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_ready: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control_ready: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billable_turn_count: Option<usize>,
    pub usage: SessionUsage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_has_more: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_loading: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_sync: Option<RoostHistorySyncState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub awaiting_user_since: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composer: Option<SessionComposerProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composer_turn_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_messages: Option<Vec<Value>>,
    pub entries: Vec<Value>,
}

/// Builds a `RuntimeEventEnvelope` for `method: "session"`.
pub fn session_event_envelope(
    generation: u64,
    workspace_id: Option<String>,
    timestamp_ms: Option<u64>,
    payload: &SessionEventPayload,
) -> Result<RuntimeEventEnvelope, serde_json::Error> {
    Ok(RuntimeEventEnvelope::for_topic(
        generation,
        RuntimeEventTopic::Session,
        workspace_id,
        timestamp_ms,
        serde_json::to_value(payload)?,
    ))
}

/// Builds a `RuntimeEventEnvelope` for `method: "sessionCache"`.
pub fn session_cache_event_envelope(
    generation: u64,
    workspace_id: Option<String>,
    timestamp_ms: Option<u64>,
    payload: &SessionCacheEventPayload,
) -> Result<RuntimeEventEnvelope, serde_json::Error> {
    Ok(RuntimeEventEnvelope::for_topic(
        generation,
        RuntimeEventTopic::SessionCache,
        workspace_id,
        timestamp_ms,
        serde_json::to_value(payload)?,
    ))
}

/// Builds a `RuntimeEventEnvelope` for `method: "sessionSubscriptions"`.
pub fn session_subscriptions_envelope(
    generation: u64,
    workspace_id: Option<String>,
    timestamp_ms: Option<u64>,
    payload: &SessionSubscriptionsEventPayload,
) -> Result<RuntimeEventEnvelope, serde_json::Error> {
    Ok(RuntimeEventEnvelope::for_topic(
        generation,
        RuntimeEventTopic::SessionSubscriptions,
        workspace_id,
        timestamp_ms,
        serde_json::to_value(payload)?,
    ))
}

/// Parsed inputs passed into [`project_session_snapshot`].
#[derive(Debug, Clone)]
pub struct SessionProjectionInput<'a> {
    pub doc: Option<&'a Value>,
    pub roost_turns: &'a [RawRoostTurn],
    pub roost_options: RoostProjectionOptions,
    pub session_meta: Option<&'a BTreeMap<String, Value>>,
    pub presence_live_status: Option<&'a Value>,
    pub status: &'a str,
    pub reason: Option<&'a str>,
    pub synced: bool,
    pub history_loading: bool,
    pub roost_has_more: Option<bool>,
    /// Optional authoritative total billable user-turn count across the full Roost stream.
    /// When `None` and `roost_has_more == Some(true)`, `billable_turn_count` is emitted as `None`
    /// so callers never mistake a truncated window count for the full session billable total.
    pub roost_total_billable_user_turns: Option<usize>,
    /// Fallback `mcpServerIds` from the latest off-window Roost user turn when the loaded
    /// window consists solely of non-user turns (`REQ-CONS-08`).
    pub last_known_user_mcp_server_ids: Option<&'a [String]>,
    pub history_sync: Option<RoostHistorySyncState>,
    pub history_start: Option<u64>,
    pub history_anchor_id: Option<&'a str>,
    pub steer_receipts: &'a HashMap<String, SteerReceipt>,
    pub rpc_delivered_turns: &'a HashSet<String>,
    pub context_window: Option<(u64, u64)>,
    pub model_id: Option<String>,
    pub model_label: Option<String>,
}

/// Projection output produced by [`project_session_snapshot`].
#[derive(Debug, Clone, PartialEq)]
pub struct SessionProjectionOutput {
    pub envelope: SessionProjectionEnvelope,
    pub synced: bool,
    pub history_start: Option<u64>,
    pub history_anchor_id: Option<String>,
    pub background_work: Option<SessionBackgroundWork>,
    pub is_working: bool,
}

/// Parses a `SessionLiveStatusBanner` matching `SessionLiveStatus.parse` in Swift.
pub fn parse_live_session_status(raw: Option<&Value>) -> Option<SessionLiveStatusBanner> {
    let status_type;
    let mut stage = None;
    let mut detail = None;
    let mut phase = None;
    let mut activity = None;
    match raw {
        Some(Value::Object(map)) => {
            let raw_type = trimmed_non_empty(map.get("type"))?;
            status_type = match raw_type.as_str() {
                "idle" => return None,
                "waiting" => "requestPermission".to_string(),
                _ => raw_type,
            };
            stage = trimmed_non_empty(map.get("stage"));
            detail = trimmed_non_empty(map.get("detail"));
            phase = trimmed_non_empty(map.get("phase"));
            activity = trimmed_non_empty(map.get("activity"));
        }
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            status_type = match trimmed {
                "" | "idle" => return None,
                "waiting" => "requestPermission".to_string(),
                other => other.to_string(),
            };
        }
        _ => return None,
    }
    Some(SessionLiveStatusBanner {
        status_type,
        stage,
        detail,
        phase,
        activity,
    })
}

/// Projects raw Session Doc + Roost history + Meta/Presence state into a Swift-compatible
/// [`SessionProjectionOutput`].
pub fn project_session_snapshot(
    tracker: &mut SessionProjectionTracker,
    input: SessionProjectionInput<'_>,
) -> SessionProjectionOutput {
    let empty_doc = Value::Object(Map::new());
    let doc = input.doc.unwrap_or(&empty_doc);

    let roost_entries =
        reconstruct_roost_entries_with_options(input.roost_turns, &input.roost_options);
    let has_roost = !input.roost_turns.is_empty() || input.roost_has_more.is_some();

    let empty_links = Map::new();
    let links = doc
        .get("lodySteerLinks")
        .and_then(Value::as_object)
        .unwrap_or(&empty_links);
    let merged_raw = history_for_projection(doc, &roost_entries);

    let use_roost_window = input.roost_has_more.is_some();
    let (start, computed_has_more) = if use_roost_window {
        let requested_start = input
            .history_start
            .map(|s| (s as usize).min(merged_raw.len()))
            .unwrap_or(0);
        let more = input.roost_has_more.unwrap_or(false) || requested_start > 0;
        (requested_start, Some(more))
    } else {
        let start =
            resolve_loro_window_start(&merged_raw, input.history_start, input.history_anchor_id);
        (start, Some(start > 0))
    };

    let mut summarized: Vec<Value> = merged_raw[start..]
        .iter()
        .enumerate()
        .map(|(offset, entry)| summarize_entry(tracker, entry, start + offset, has_roost))
        .collect();

    let mut landed_user_ids: HashSet<String> = HashSet::new();
    for entry in merged_raw.iter() {
        if entry.get("role").and_then(Value::as_str) == Some("user")
            && let Some(id) = entry.get("id").and_then(Value::as_str)
            && !id.is_empty()
        {
            landed_user_ids.insert(id.to_string());
        }
    }

    // Deduplicate entry IDs (`project.ts:1595-1610`).
    let mut seen_entry_ids = HashSet::new();
    for (index, entry) in summarized.iter_mut().enumerate() {
        let base_id = entry
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("idx:{index}"));
        let unique_id = if seen_entry_ids.insert(base_id.clone()) {
            base_id
        } else {
            let mut seq = index;
            let mut next_id = format!("{base_id}#{seq}");
            while !seen_entry_ids.insert(next_id.clone()) {
                seq += 1;
                next_id = format!("{base_id}#{seq}");
            }
            next_id
        };
        if let Some(obj) = entry.as_object_mut() {
            obj.insert("id".to_string(), Value::String(unique_id));
        }
    }

    // Group assistant replies immediately after their causal user entry (`project.ts:1614-1631`).
    let user_ids: HashSet<String> = summarized
        .iter()
        .filter(|e| e.get("role").and_then(Value::as_str) == Some("user"))
        .filter_map(|e| e.get("id").and_then(Value::as_str).map(ToOwned::to_owned))
        .collect();
    let mut replies: HashMap<String, Vec<Value>> = HashMap::new();
    for entry in &mut summarized {
        if entry.get("role").and_then(Value::as_str) == Some("assistant")
            && let Some(utid) = entry.get("userTurnId").and_then(Value::as_str)
            && user_ids.contains(utid)
        {
            replies
                .entry(utid.to_string())
                .or_default()
                .push(entry.take());
        }
    }
    let mut ordered = Vec::with_capacity(summarized.len());
    for entry in summarized {
        let role = entry.get("role").and_then(Value::as_str).unwrap_or("");
        let is_user = role == "user";
        if entry.is_null() {
            continue;
        }
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        ordered.push(entry);
        if is_user && let Some(group) = replies.remove(&id) {
            ordered.extend(group);
        }
    }

    let mut explicit_replied_user_ids: HashSet<String> = HashSet::new();
    for entry in merged_raw.iter() {
        if entry.get("role").and_then(Value::as_str) == Some("assistant")
            && let Some(utid) = entry
                .get("userTurnId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        {
            explicit_replied_user_ids.insert(utid.to_string());
        }
    }
    let mut replied_user_ids = explicit_replied_user_ids.clone();
    let mut preceding_user_id: Option<String> = None;
    for entry in &ordered {
        match entry.get("role").and_then(Value::as_str) {
            Some("user") => {
                preceding_user_id = entry
                    .get("id")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
            }
            Some("assistant") => {
                if let Some(target) = entry
                    .get("userTurnId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    replied_user_ids.insert(target.to_string());
                } else if let Some(ref prev) = preceding_user_id {
                    replied_user_ids.insert(prev.clone());
                }
            }
            _ => {}
        }
    }

    // Parse queued messages (`doc.mq`)
    let mut raw_mq: Vec<Value> = doc
        .get("mq")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .enumerate()
                .map(|(idx, item)| {
                    let mut map = item.as_object().cloned().unwrap_or_default();
                    let cid = trimmed_non_empty(map.get("$cid"))
                        .or_else(|| trimmed_non_empty(map.get("userTurnId")))
                        .unwrap_or_else(|| format!("idx:{idx}"));
                    map.insert("$cid".to_string(), Value::String(cid));
                    let uid = map
                        .get("userTurnId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let cfg = map.get("acpSessionConfig").cloned().unwrap_or(Value::Null);
                    let linked = apply_link_to_input_config(uid.as_deref(), cfg, links);
                    if !linked.is_null() {
                        map.insert("acpSessionConfig".to_string(), linked);
                    }
                    Value::Object(map)
                })
                .collect()
        })
        .unwrap_or_default();

    if !input.roost_options.encrypted {
        raw_mq.extend(crate::session_input::host_queue(doc));
    }
    let acp_runtime_config = doc.get("acpRuntimeConfig");
    let (composer, composer_turn_key) = resolve_session_composer_state_with_fallback(
        &merged_raw,
        &raw_mq,
        acp_runtime_config,
        input.last_known_user_mcp_server_ids,
    );

    let active_queued: Vec<&Value> = raw_mq
        .iter()
        .filter(|item| {
            let turn_id = item
                .get("userTurnId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            turn_id.is_none_or(|id| !landed_user_ids.contains(id))
        })
        .collect();

    // A landed user ID suppresses the synthetic timeline placeholder only.
    // A newer queued edit can have the same ID as an earlier history row.
    let queued_messages: Vec<Value> = raw_mq.iter().map(summarize_queued_item).collect();

    let mut exec_input = Vec::with_capacity(active_queued.len());
    for item in &active_queued {
        if let Some(uid) = item.get("userTurnId").and_then(Value::as_str) {
            exec_input.push(json!({
                "id": uid,
                "role": "user",
                "status": "queued",
                "inputConfig": item.get("acpSessionConfig").cloned().unwrap_or(Value::Null),
            }));
        }
    }
    let exec_map = execution_projection(
        merged_raw.iter().chain(&exec_input),
        input.status == "live",
        input.steer_receipts,
        links,
    );

    let mut emitted_entry_ids: HashSet<String> = ordered
        .iter()
        .filter_map(|e| e.get("id").and_then(Value::as_str).map(ToOwned::to_owned))
        .collect();

    let mut final_entries: Vec<Value> = ordered
        .into_iter()
        .map(|mut entry| {
            let id = entry
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let role = entry
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let status = entry
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let exec = exec_map.get(&id);
            let delivered = if role == "user" {
                if status == "pending" {
                    input.rpc_delivered_turns.contains(&id) || replied_user_ids.contains(&id)
                } else if status == "pending_apply" {
                    input.rpc_delivered_turns.contains(&id)
                        || exec.is_some_and(|e| e.delivery.as_deref() == Some("accepted"))
                        || explicit_replied_user_ids.contains(&id)
                } else {
                    false
                }
            } else {
                false
            };

            if let Some(obj) = entry.as_object_mut() {
                if let Some(exec_meta) = exec {
                    if let Some(eid) = &exec_meta.execution_id {
                        obj.insert("executionId".to_string(), Value::String(eid.clone()));
                    }
                    if let Some(fin) = exec_meta.execution_finished {
                        obj.insert("executionFinished".to_string(), Value::Bool(fin));
                    }
                    if let Some(sc) = exec_meta.steer_count {
                        obj.insert("steerCount".to_string(), json!(sc));
                    }
                    if let Some(del) = &exec_meta.delivery {
                        obj.insert("delivery".to_string(), Value::String(del.clone()));
                    }
                    if let Some(ho) = exec_meta.hold_open {
                        obj.insert("holdOpen".to_string(), Value::Bool(ho));
                    }
                }
                if delivered {
                    obj.insert("delivered".to_string(), Value::Bool(true));
                }
                if role == "user" && !input.roost_options.encrypted {
                    crate::session_input::project(doc, &id, obj);
                }
            }
            entry
        })
        .collect();

    for item in &active_queued {
        let Some(queued_id) = item
            .get("userTurnId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !emitted_entry_ids.insert(queued_id.to_string()) {
            continue;
        }
        let blocks: Vec<Value> = item
            .get("acpSessionConfig")
            .and_then(|c| c.get("inputBlocks"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_else(|| {
                vec![json!({
                    "type": "text",
                    "text": item.get("task").and_then(Value::as_str).unwrap_or(""),
                })]
            });
        let queued_items: Vec<Value> = blocks
            .iter()
            .enumerate()
            .map(|(idx, block)| {
                summarize_item(tracker, block, queued_id, &format!("queue:{idx}"), None)
            })
            .collect();
        let mut q_entry = Map::new();
        q_entry.insert("id".to_string(), Value::String(queued_id.to_string()));
        q_entry.insert("role".to_string(), Value::String("user".to_string()));
        q_entry.insert("status".to_string(), Value::String("queued".to_string()));
        q_entry.insert("finished".to_string(), Value::Bool(false));
        q_entry.insert("rev".to_string(), json!(0));
        if let Some(exec_meta) = exec_map.get(queued_id) {
            if let Some(eid) = &exec_meta.execution_id {
                q_entry.insert("executionId".to_string(), Value::String(eid.clone()));
            }
            if let Some(fin) = exec_meta.execution_finished {
                q_entry.insert("executionFinished".to_string(), Value::Bool(fin));
            }
            if let Some(sc) = exec_meta.steer_count {
                q_entry.insert("steerCount".to_string(), json!(sc));
            }
            if let Some(del) = &exec_meta.delivery {
                q_entry.insert("delivery".to_string(), Value::String(del.clone()));
            }
            if let Some(ho) = exec_meta.hold_open {
                q_entry.insert("holdOpen".to_string(), Value::Bool(ho));
            }
        }
        if let Some(uid) = trimmed_non_empty(item.get("userId")) {
            q_entry.insert("userId".to_string(), Value::String(uid));
        }
        if let Some(ts) = trimmed_non_empty(item.get("timestamp")) {
            q_entry.insert("timestamp".to_string(), Value::String(ts));
        }
        q_entry.insert("items".to_string(), Value::Array(queued_items));
        final_entries.push(Value::Object(q_entry));
    }

    let model_id = input
        .model_id
        .or_else(|| composer.as_ref().and_then(|c| c.model_id.clone()));
    let usage = project_session_usage(
        &merged_raw,
        input.context_window,
        model_id,
        input.model_label,
    );

    let billable_turn_count = if let Some(roost_total) = input.roost_total_billable_user_turns {
        Some(roost_total.saturating_add(raw_mq.len()))
    } else if input.roost_has_more == Some(true) {
        None
    } else {
        let merged_user_count = merged_raw
            .iter()
            .filter(|e| {
                e.get("role").and_then(Value::as_str) == Some("user")
                    && e.get("status").and_then(Value::as_str) != Some("abandoned")
            })
            .count();
        Some(merged_user_count.saturating_add(raw_mq.len()))
    };

    let session_map = doc.get("session").and_then(Value::as_object);
    let awaiting_user_since = session_map
        .and_then(|s| s.get("awaitingUserSince"))
        .and_then(Value::as_i64)
        .or_else(|| {
            input
                .session_meta
                .and_then(|row| row.get("awaitingUserSince"))
                .and_then(Value::as_i64)
        });

    // Durable status can outlive both the execution and its machine. It
    // must not bring the banner back after the last heartbeat expires.
    let live_status = parse_live_session_status(input.presence_live_status);

    let working = session_is_working(&merged_raw, &raw_mq);
    let background_work = compute_background_work(&merged_raw, input.status, input.synced, working);

    let resume_anchor_id = merged_raw
        .get(start)
        .and_then(|e| e.get("id"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let resume_history_start = (!use_roost_window).then_some(start as u64);

    let revision = tracker.next_revision();
    let is_roost_backend = has_roost
        || input
            .session_meta
            .and_then(|m| m.get("historyBackend"))
            .and_then(Value::as_str)
            .is_some_and(|v| v.trim() == "roost");
    let is_offline_or_error = matches!(input.status, "offline" | "error");
    let roost_send_blocked = input.history_sync.as_ref().is_some_and(|s| {
        s.phase == "refused"
            || s.write_blocked == Some(true)
            || (is_roost_backend && s.phase == "retrying")
    });
    let is_live = !is_offline_or_error && (input.status == "live" || input.synced);
    let envelope = SessionProjectionEnvelope {
        v: 1,
        status: input.status.to_string(),
        reason: input.reason.map(ToOwned::to_owned),
        live_status,
        revision,
        send_ready: Some(is_live && !roost_send_blocked),
        control_ready: Some(!is_offline_or_error && (is_live || !merged_raw.is_empty())),
        billable_turn_count,
        usage,
        history_has_more: computed_has_more,
        history_loading: input.history_loading.then_some(true),
        history_sync: input.history_sync,
        awaiting_user_since,
        preview: preview_summary(doc),
        composer,
        composer_turn_key,
        queued_messages: (!queued_messages.is_empty()).then_some(queued_messages),
        entries: final_entries,
    };

    SessionProjectionOutput {
        envelope,
        synced: input.synced,
        history_start: resume_history_start,
        history_anchor_id: resume_anchor_id,
        background_work,
        is_working: working,
    }
}

/// Plain Loro rows are already normalized. Keep their potentially large tool
/// results borrowed when projecting a window or fetching a single detail page.
pub fn history_for_projection<'a>(doc: &'a Value, roost: &[Value]) -> Cow<'a, [Value]> {
    let rows = doc
        .get("history")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if roost.is_empty()
        && rows
            .iter()
            .all(|r| r.get("role").and_then(Value::as_str).is_some())
    {
        Cow::Borrowed(rows)
    } else {
        Cow::Owned(merge_loro_and_roost_entries(rows, roost))
    }
}

fn apply_link_to_input_config(
    entry_id: Option<&str>,
    input: Value,
    links: &Map<String, Value>,
) -> Value {
    let Some(id) = entry_id else { return input };
    let Some(target_id) = crate::session_items::native_steer_target(links, id) else {
        return input;
    };
    let mut cfg = input.as_object().cloned().unwrap_or_default();
    cfg.insert("_lodyDeliveryKind".to_string(), json!("steer"));
    cfg.insert("_lodySteerTarget".to_string(), json!(target_id));
    cfg.insert("_lodySteerMode".to_string(), json!("native"));
    Value::Object(cfg)
}

/// Returns the start index in `history` containing at most `turns` user turns ending at `end`.
pub fn page_start(history: &[Value], end: usize, turns: usize) -> usize {
    let bounded_end = end.min(history.len());
    if bounded_end == 0 || turns == 0 {
        return 0;
    }
    let mut seen = 0usize;
    for i in (1..bounded_end).rev() {
        if history[i].get("role").and_then(Value::as_str) == Some("user") {
            seen += 1;
            if seen == turns {
                return i;
            }
        }
    }
    0
}

pub fn resolve_loro_window_start(
    history: &[Value],
    requested_start: Option<u64>,
    requested_anchor_id: Option<&str>,
) -> usize {
    if history.is_empty() {
        return 0;
    }
    if let Some(anchor) = requested_anchor_id
        && !anchor.is_empty()
        && let Some(pos) = history
            .iter()
            .rposition(|entry| entry.get("id").and_then(Value::as_str) == Some(anchor))
    {
        return pos;
    }
    let latest = page_start(history, history.len(), HISTORY_PAGE_TURNS);
    if let Some(start) = requested_start {
        let start_usize = start as usize;
        if start_usize == 0 {
            return 0;
        }
        if start_usize < latest {
            return page_start(history, start_usize + 1, 1);
        }
    }
    latest
}

/// Returns the next older window start index when paginating backwards on a Loro transcript.
pub fn next_older_window_start(history: &[Value], current_start: usize) -> usize {
    if current_start == 0 {
        return 0;
    }
    page_start(history, current_start, HISTORY_PAGE_TURNS)
}

/// Returns `true` when the transcript or message queue indicates an active turn (`isWorking`).
pub fn session_is_working(history: &[Value], mq: &[Value]) -> bool {
    if !mq.is_empty() {
        return true;
    }
    let mut replied = false;
    let mut latest_user = true;
    for entry in history.iter().rev() {
        match entry.get("role").and_then(Value::as_str) {
            Some("assistant") => {
                if entry.get("finished").and_then(Value::as_bool) != Some(true)
                    && !entry.get("endedAt").is_some_and(Value::is_number)
                {
                    return true;
                }
                replied = true;
            }
            Some("user") if latest_user => {
                let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
                if !replied && matches!(status, "pending" | "seen" | "processing" | "pending_apply")
                {
                    return true;
                }
                latest_user = false;
            }
            _ => {}
        }
    }
    false
}

fn compute_background_work(
    history: &[Value],
    status: &str,
    synced: bool,
    is_working: bool,
) -> Option<SessionBackgroundWork> {
    let latest_user = history
        .iter()
        .rev()
        .find(|e| e.get("role").and_then(Value::as_str) == Some("user"))?;
    let id = trimmed_non_empty(latest_user.get("id"))?;
    if !is_working {
        return None;
    }
    let latest_assistant = history
        .iter()
        .rev()
        .find(|e| e.get("role").and_then(Value::as_str) == Some("assistant"));
    let state = if status == "syncing" && !synced {
        SessionBackgroundWorkState::Syncing
    } else if latest_assistant.is_some_and(|a| {
        a.get("userTurnId").and_then(Value::as_str) == Some(id.as_str())
            && a.get("finished").and_then(Value::as_bool) != Some(true)
    }) {
        SessionBackgroundWorkState::Receiving
    } else {
        SessionBackgroundWorkState::Waiting
    };
    Some(SessionBackgroundWork { id, state })
}

/// Locates an item by `(entry_id, item_id)` across merged raw history entries (including
/// nested `subagent_task.run.items`) and returns an [`ItemDetailResult`] page.
pub fn build_item_detail(
    doc: Option<&Value>,
    roost_turns: &[RawRoostTurn],
    tracker: &SessionProjectionTracker,
    params: &ItemDetailParams,
) -> Option<ItemDetailResult> {
    build_item_detail_with_options(
        doc,
        roost_turns,
        &RoostProjectionOptions::default(),
        tracker,
        params,
    )
}

/// Locates a single transcript item by `(entry_id, item_id)` with explicit Roost projection
/// options (plaintext vs encrypted).
pub fn build_item_detail_with_options(
    doc: Option<&Value>,
    roost_turns: &[RawRoostTurn],
    roost_options: &RoostProjectionOptions,
    tracker: &SessionProjectionTracker,
    params: &ItemDetailParams,
) -> Option<ItemDetailResult> {
    let empty_doc = Value::Object(Map::new());
    let doc = doc.unwrap_or(&empty_doc);
    let roost_entries = reconstruct_roost_entries_with_options(roost_turns, roost_options);
    let merged = history_for_projection(doc, &roost_entries);

    let index = detail_entry_index(&merged, &params.entry_id)?;
    build_item_detail_from_row(&merged[index], index, tracker, params)
}

/// Project a detail page after reading only the requested row from Loro.
/// Keep its original position for legacy positional item IDs.
pub fn build_item_detail_from_row(
    entry: &Value,
    entry_idx: usize,
    tracker: &SessionProjectionTracker,
    params: &ItemDetailParams,
) -> Option<ItemDetailResult> {
    let base_id = params
        .entry_id
        .split('#')
        .next()
        .unwrap_or(&params.entry_id);
    let items = entry.get("items").and_then(Value::as_array)?;
    let raw_item = locate_item(base_id, entry_idx, items, &params.item_id)?;
    let content = raw_item
        .get("content")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();

    let start = params
        .cursor
        .as_deref()
        .and_then(|c| c.parse::<usize>().ok())
        .unwrap_or(0)
        .min(content.len());

    let mut blocks = Vec::new();
    let mut size = 0usize;
    let mut next = content.len();
    for (idx, block) in content.iter().enumerate().skip(start) {
        let bytes = serde_json::to_string(block).map(|s| s.len()).unwrap_or(0);
        if !blocks.is_empty() && size + bytes > ITEM_DETAIL_BYTE_LIMIT {
            next = idx;
            break;
        }
        blocks.push(block.clone());
        size += bytes;
    }
    let truncated = next < content.len();

    let perm = raw_item.get("permissionRequest").or_else(|| {
        (raw_item.get("type").and_then(Value::as_str) == Some("permission_request"))
            .then_some(raw_item)
    });
    let options = perm
        .and_then(|p| p.get("options"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|opt| {
                    let option_id = trimmed_non_empty(opt.get("optionId"))?;
                    let name = trimmed_non_empty(opt.get("name"))?;
                    Some(ItemDetailOption {
                        option_id,
                        name,
                        kind: trimmed_non_empty(opt.get("kind")),
                    })
                })
                .collect::<Vec<_>>()
        });
    let outcome = perm
        .and_then(|p| p.get("outcome"))
        .filter(|v| !v.is_null())
        .cloned()
        .map(|value| DetailValue { value });

    let raw_input = raw_item
        .get("rawInput")
        .filter(|v| !v.is_null())
        .cloned()
        .map(|value| DetailValue { value });
    let raw_output = raw_item
        .get("rawOutput")
        .filter(|v| !v.is_null())
        .cloned()
        .map(|value| DetailValue { value });

    Some(ItemDetailResult {
        item_id: params.item_id.clone(),
        rev: tracker.item_rev(&params.entry_id, &params.item_id),
        blocks,
        raw_input,
        raw_output,
        options,
        outcome,
        truncated,
        next_cursor: truncated.then(|| next.to_string()),
    })
}

/// Find the raw row using the same identity rules as the detail protocol.
pub fn detail_entry_index(merged: &[Value], entry_id: &str) -> Option<usize> {
    let base_entry_id = entry_id.split('#').next().unwrap_or(entry_id);
    merged.iter().enumerate().position(|(idx, e)| {
        let raw_id = e.get("id").and_then(Value::as_str);
        raw_id == Some(entry_id)
            || raw_id == Some(base_entry_id)
            || format!("idx:{idx}") == entry_id
            || format!("idx:{idx}") == base_entry_id
    })
}

fn parse_composite_item_id(target_id: &str) -> Option<(String, String, Option<String>)> {
    let trimmed = target_id.trim();
    if !trimmed.starts_with('[') {
        return None;
    }
    let (json_slice, suffix) = match serde_json::from_str::<Vec<Value>>(trimmed) {
        Ok(arr) => return extract_composite_pair(arr, None),
        Err(_) => {
            let split = trimmed.rfind("]#")?;
            (&trimmed[..=split], Some(trimmed[split + 2..].to_string()))
        }
    };
    let arr = serde_json::from_str::<Vec<Value>>(json_slice).ok()?;
    extract_composite_pair(arr, suffix)
}

fn extract_composite_pair(
    arr: Vec<Value>,
    suffix: Option<String>,
) -> Option<(String, String, Option<String>)> {
    if arr.len() != 2 {
        return None;
    }
    let mut iter = arr.into_iter();
    let parent = composite_part_to_string(iter.next()?)?;
    let child = composite_part_to_string(iter.next()?)?;
    Some((parent, child, suffix))
}

fn composite_part_to_string(val: Value) -> Option<String> {
    match val {
        Value::String(s) => Some(s),
        arr @ Value::Array(_) => serde_json::to_string(&arr).ok(),
        _ => None,
    }
}

fn locate_item<'a>(
    entry_id: &str,
    entry_index: usize,
    items: &'a [Value],
    target_id: &str,
) -> Option<&'a Value> {
    if let Some((parent_id, child_id, dedup_suffix)) = parse_composite_item_id(target_id) {
        let parent = locate_item(entry_id, entry_index, items, &parent_id)?;
        let run_items = parent
            .get("run")
            .and_then(|r| r.get("items"))
            .and_then(Value::as_array)?;
        return locate_run_item(run_items, &child_id, dedup_suffix.as_deref());
    }

    if let Some((base_id, suffix)) = target_id.split_once('#') {
        for (idx, item) in items.iter().enumerate() {
            if item_matches_exact(item, entry_id, entry_index, idx, target_id) {
                return Some(item);
            }
        }
        if let Some(tail_idx) = suffix
            .rsplit(':')
            .next()
            .and_then(|s| s.parse::<usize>().ok())
            && let Some(item) = items.get(tail_idx)
            && item_matches_exact(item, entry_id, entry_index, tail_idx, base_id)
        {
            return Some(item);
        }
        if let Ok(dup_seq) = suffix.parse::<usize>() {
            let mut seen = 0usize;
            for (idx, item) in items.iter().enumerate() {
                if item_matches_exact(item, entry_id, entry_index, idx, base_id) {
                    if seen == dup_seq {
                        return Some(item);
                    }
                    seen += 1;
                }
            }
        }
    }

    for (idx, item) in items.iter().enumerate() {
        if item_matches_exact(item, entry_id, entry_index, idx, target_id) {
            return Some(item);
        }
    }

    for item in items {
        if let Some(run_items) = item
            .get("run")
            .and_then(|r| r.get("items"))
            .and_then(Value::as_array)
            && let Some(found) = locate_run_item(run_items, target_id, None)
        {
            return Some(found);
        }
    }
    None
}

fn locate_run_item<'a>(
    run_items: &'a [Value],
    target_id: &str,
    dedup_suffix: Option<&str>,
) -> Option<&'a Value> {
    if let Some((parent_id, child_id, inner_suffix)) = parse_composite_item_id(target_id) {
        let parent = locate_run_item(run_items, &parent_id, None)?;
        let nested = parent
            .get("run")
            .and_then(|r| r.get("items"))
            .and_then(Value::as_array)?;
        return locate_run_item(nested, &child_id, inner_suffix.as_deref().or(dedup_suffix));
    }

    let (base_id, effective_suffix) = match (dedup_suffix, target_id.split_once('#')) {
        (Some(suf), _) => (target_id, Some(suf)),
        (None, Some((base, suf))) => {
            for (ridx, ritem) in run_items.iter().enumerate() {
                if run_item_matches_exact(ritem, ridx, target_id) {
                    return Some(ritem);
                }
            }
            (base, Some(suf))
        }
        (None, None) => (target_id, None),
    };

    if let Some(suf) = effective_suffix {
        if let Some(ridx) = suf
            .strip_prefix("run:")
            .and_then(|s| s.parse::<usize>().ok())
            && let Some(ritem) = run_items.get(ridx)
            && run_item_matches_exact(ritem, ridx, base_id)
        {
            return Some(ritem);
        }
        if let Ok(dup_seq) = suf.parse::<usize>() {
            let mut seen = 0usize;
            for (ridx, ritem) in run_items.iter().enumerate() {
                if run_item_matches_exact(ritem, ridx, base_id) {
                    if seen == dup_seq {
                        return Some(ritem);
                    }
                    seen += 1;
                }
            }
        }
    }

    for (ridx, ritem) in run_items.iter().enumerate() {
        if run_item_matches_exact(ritem, ridx, base_id) {
            return Some(ritem);
        }
        if let Some(nested) = ritem
            .get("run")
            .and_then(|r| r.get("items"))
            .and_then(Value::as_array)
            && let Some(found) = locate_run_item(nested, target_id, dedup_suffix)
        {
            return Some(found);
        }
    }
    None
}

fn item_matches_common(item: &Value, target_id: &str) -> bool {
    item.get("itemId").and_then(Value::as_str) == Some(target_id)
        || item.get("id").and_then(Value::as_str) == Some(target_id)
        || item.get("toolCallId").and_then(Value::as_str) == Some(target_id)
        || item.get("taskId").and_then(Value::as_str) == Some(target_id)
        || item.pointer("/run/sessionId").and_then(Value::as_str) == Some(target_id)
}

fn item_matches_exact(
    item: &Value,
    entry_id: &str,
    entry_index: usize,
    item_index: usize,
    target_id: &str,
) -> bool {
    if item_matches_common(item, target_id) {
        return true;
    }
    format!("idx:{entry_id}:{item_index}") == target_id
        || format!("idx:{entry_index}:{item_index}") == target_id
        || format!("idx:{item_index}") == target_id
}

fn run_item_matches_exact(item: &Value, ridx: usize, target_id: &str) -> bool {
    if item_matches_common(item, target_id) {
        return true;
    }
    format!("run:{ridx}") == target_id || format!("idx:{ridx}") == target_id
}

/// Checks whether a session Meta row marks a user turn as having missing history.
fn is_missing_history_user_turn(meta: &BTreeMap<String, Value>, turn_id: &str) -> bool {
    if meta
        .get("lastMissingHistoryUserMsgId")
        .and_then(Value::as_str)
        == Some(turn_id)
    {
        return true;
    }
    meta.get("missingHistoryUserMsgIds")
        .and_then(Value::as_object)
        .and_then(|m| m.get(turn_id))
        .and_then(Value::as_bool)
        == Some(true)
}

/// Matches `@lody/shared` `hasPendingUserTurnActivation`.
pub fn has_pending_user_turn_activation(meta: Option<&BTreeMap<String, Value>>) -> bool {
    let Some(meta) = meta else {
        return false;
    };
    let settled = trimmed_non_empty(meta.get("settledActivationUserMsgId"));
    if let Some(processing) = trimmed_non_empty(meta.get("processingUserMsgId"))
        && !is_missing_history_user_turn(meta, &processing)
        && settled.as_deref() != Some(processing.as_str())
    {
        return true;
    }
    if let Some(latest) = trimmed_non_empty(meta.get("latestUserMsgId"))
        && meta.get("lastHandledUserMsgId").and_then(Value::as_str) != Some(latest.as_str())
        && !is_missing_history_user_turn(meta, &latest)
        && settled.as_deref() != Some(latest.as_str())
    {
        return true;
    }
    if let Some(steers) = meta.get("steerTurnStatuses").and_then(Value::as_object) {
        return steers.iter().any(|(id, status)| {
            status.as_str() == Some("pending")
                && !is_missing_history_user_turn(meta, id)
                && settled.as_deref() != Some(id.as_str())
        });
    }
    false
}

/// Matches `hasFreshPendingUserTurnActivation` in `session-live-status.ts`.
pub fn has_fresh_pending_user_turn_activation(
    meta: Option<&BTreeMap<String, Value>>,
    now_ms: i64,
) -> bool {
    let Some(meta) = meta else {
        return false;
    };
    if !has_pending_user_turn_activation(Some(meta)) {
        return false;
    }
    let dispatched_at_ms = meta
        .get("lastMessageAt")
        .and_then(Value::as_f64)
        .or_else(|| {
            meta.get("createdAt")
                .and_then(Value::as_str)
                .and_then(parse_iso8601_epoch_ms)
        });
    match dispatched_at_ms {
        Some(ts) => (now_ms as f64 - ts) < UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS as f64,
        None => false,
    }
}

/// Parses fresh `session` presence banner (`running` / `initializing` / `requestPermission`,
/// preserving `stage`/`detail`/`phase`/`activity`) from raw ephemeral presence records.
/// Supports both object form (`{ type, stage?, detail?, phase?, activity? }`) and legacy strings.
pub fn resolve_session_presence_banner<'a>(
    entries: impl IntoIterator<Item = (&'a str, Option<&'a Value>)>,
    session_id: &str,
    now_ms: u64,
) -> Option<SessionLiveStatusBanner> {
    session_presence_with_expiry(entries, session_id, now_ms).map(|(status, _)| status)
}

/// Returns the banner and the epoch millisecond at which its heartbeat expires.
pub fn session_presence_with_expiry<'a>(
    entries: impl IntoIterator<Item = (&'a str, Option<&'a Value>)>,
    session_id: &str,
    now_ms: u64,
) -> Option<(SessionLiveStatusBanner, u64)> {
    let mut best: Option<(i64, SessionLiveStatusBanner)> = None;
    for (_key, raw_value) in entries {
        let Some(entry) = raw_value.and_then(Value::as_object) else {
            continue;
        };
        if entry.get("kind").and_then(Value::as_str) != Some("session") {
            continue;
        }
        if entry.get("sessionId").and_then(Value::as_str) != Some(session_id) {
            continue;
        }
        let Some(updated_at) = entry.get("updatedAt").and_then(Value::as_f64) else {
            continue;
        };
        if !updated_at.is_finite() {
            continue;
        }
        let updated_i64 = updated_at as i64;
        if (now_ms as i64).abs_diff(updated_i64) >= SESSION_PRESENCE_TTL_MS as u64 {
            continue;
        }
        let Some(banner) = parse_live_session_status(entry.get("status")) else {
            continue;
        };
        if !matches!(
            banner.status_type.as_str(),
            "running" | "initializing" | "requestPermission"
        ) {
            continue;
        }
        if best
            .as_ref()
            .is_none_or(|(prev_ts, _)| updated_i64 >= *prev_ts)
        {
            best = Some((updated_i64, banner));
        }
    }
    best.map(|(ts, banner)| (banner, ts.saturating_add(SESSION_PRESENCE_TTL_MS) as u64))
}

/// Parses fresh `session` presence status (`running` / `initializing` / `waiting`) from raw
/// ephemeral presence records matching `sessionPresenceDetail` in `machine-presence.ts`.
pub fn resolve_session_presence_detail<'a>(
    entries: impl IntoIterator<Item = (&'a str, Option<&'a Value>)>,
    session_id: &str,
    now_ms: u64,
) -> Option<SessionLiveDetail> {
    let banner = resolve_session_presence_banner(entries, session_id, now_ms)?;
    match banner.status_type.as_str() {
        "running" => Some(SessionLiveDetail::Running),
        "initializing" => Some(SessionLiveDetail::Initializing),
        "requestPermission" | "waiting" => Some(SessionLiveDetail::Waiting),
        _ => None,
    }
}

/// Pure classifier matching `inspectBoundSessionLiveStatus` in `session-live-status.ts`.
pub fn inspect_session_live_status(
    session_id: &str,
    machine_id: Option<&str>,
    machine_presence: Option<&MachinePresence>,
    presence_detail: Option<SessionLiveDetail>,
    session_meta: Option<&BTreeMap<String, Value>>,
    now_ms: i64,
) -> SessionLiveStatusResult {
    if let Some(detail) = presence_detail {
        return SessionLiveStatusResult {
            session_id: session_id.to_string(),
            state: SessionLiveState::Busy,
            detail: Some(detail),
            source: Some(SessionLiveSource::Presence),
            reason: None,
        };
    }
    if has_fresh_pending_user_turn_activation(session_meta, now_ms) {
        return SessionLiveStatusResult {
            session_id: session_id.to_string(),
            state: SessionLiveState::Busy,
            detail: Some(SessionLiveDetail::Initializing),
            source: Some(SessionLiveSource::Pointer),
            reason: None,
        };
    }
    let Some(machine_id) = machine_id.map(str::trim).filter(|m| !m.is_empty()) else {
        return SessionLiveStatusResult {
            session_id: session_id.to_string(),
            state: SessionLiveState::Unknown,
            detail: None,
            source: Some(SessionLiveSource::None),
            reason: Some(SessionLiveReason::SessionNotFound),
        };
    };
    let Some(presence) = machine_presence else {
        return SessionLiveStatusResult {
            session_id: session_id.to_string(),
            state: SessionLiveState::Unknown,
            detail: None,
            source: Some(SessionLiveSource::None),
            reason: Some(SessionLiveReason::PresenceUnsynced),
        };
    };
    match presence.state {
        MachinePresenceState::Live => {
            if presence
                .online_machine_ids
                .iter()
                .any(|id| id == machine_id)
            {
                SessionLiveStatusResult {
                    session_id: session_id.to_string(),
                    state: SessionLiveState::Idle,
                    detail: None,
                    source: Some(SessionLiveSource::Presence),
                    reason: None,
                }
            } else {
                SessionLiveStatusResult {
                    session_id: session_id.to_string(),
                    state: SessionLiveState::Unknown,
                    detail: None,
                    source: Some(SessionLiveSource::None),
                    reason: Some(SessionLiveReason::MachineOffline),
                }
            }
        }
        MachinePresenceState::Unknown => SessionLiveStatusResult {
            session_id: session_id.to_string(),
            state: SessionLiveState::Unknown,
            detail: None,
            source: Some(SessionLiveSource::None),
            reason: Some(SessionLiveReason::PresenceUnsynced),
        },
    }
}

/// Parses an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS(.fff)Z`) into epoch milliseconds
/// without pulling in external date/time crates (since `lody-mobile-projection` is pure).
pub(crate) fn parse_iso8601_epoch_ms(s: &str) -> Option<f64> {
    let trimmed = s.trim();
    let core = trimmed.strip_suffix('Z')?;
    let (date_part, time_part) = core.split_once('T')?;
    let mut d_parts = date_part.split('-');
    let year: i64 = d_parts.next()?.parse().ok()?;
    let month: i64 = d_parts.next()?.parse().ok()?;
    let day: i64 = d_parts.next()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (hms, frac) = match time_part.split_once('.') {
        Some((h, f)) => (h, Some(f)),
        None => (time_part, None),
    };
    let mut t_parts = hms.split(':');
    let hour: i64 = t_parts.next()?.parse().ok()?;
    let minute: i64 = t_parts.next()?.parse().ok()?;
    let second: i64 = t_parts.next()?.parse().ok()?;
    let ms: i64 = match frac {
        Some(f) => {
            let digits: String = f.chars().take(3).collect();
            let padded = format!("{digits:0<3}");
            padded.parse().ok()?
        }
        None => 0,
    };

    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + hour * 3_600 + minute * 60 + second;
    Some((secs * 1_000 + ms) as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subagent_test_doc() -> Value {
        json!({
            "history": [
                {
                    "id": "u1",
                    "role": "user",
                    "status": "complete",
                    "finished": true,
                    "items": [{ "type": "text", "text": "Run worker" }]
                },
                {
                    "id": "a1",
                    "role": "assistant",
                    "userTurnId": "u1",
                    "status": "complete",
                    "finished": true,
                    "items": [
                        {
                            "type": "subagent_task",
                            "taskId": "task-sub-1",
                            "status": "completed",
                            "run": {
                                "sessionId": "sub-sess-9",
                                "state": "completed",
                                "items": [
                                    {
                                        "type": "tool_call",
                                        "toolCallId": "tc-sub-1",
                                        "title": "read_file",
                                        "status": "completed",
                                        "rawInput": { "path": "src/lib.rs" },
                                        "rawOutput": { "ok": true },
                                        "content": [{ "type": "text", "text": "subagent tool output 1" }]
                                    },
                                    {
                                        "type": "text",
                                        "text": "subagent inner summary",
                                        "content": [{ "type": "text", "text": "subagent inner summary detail" }]
                                    },
                                    {
                                        "type": "tool_call",
                                        "toolCallId": "tc-sub-1",
                                        "title": "edit_file",
                                        "status": "completed",
                                        "rawInput": { "path": "src/main.rs" },
                                        "rawOutput": { "edited": true },
                                        "content": [{ "type": "text", "text": "subagent duplicate toolCallId output 2" }]
                                    }
                                ]
                            }
                        }
                    ]
                }
            ]
        })
    }

    #[test]
    fn item_detail_locates_subagent_run_items_by_projected_and_run_ids() {
        let doc = subagent_test_doc();
        let mut tracker = SessionProjectionTracker::new();
        let out = project_session_snapshot(
            &mut tracker,
            SessionProjectionInput {
                doc: Some(&doc),
                roost_turns: &[],
                roost_options: RoostProjectionOptions::default(),
                session_meta: None,
                presence_live_status: None,
                status: "live",
                reason: None,
                synced: true,
                history_loading: false,
                roost_has_more: None,
                roost_total_billable_user_turns: None,
                last_known_user_mcp_server_ids: None,
                history_sync: None,
                history_start: None,
                history_anchor_id: None,
                steer_receipts: &HashMap::new(),
                rpc_delivered_turns: &HashSet::new(),
                context_window: None,
                model_id: None,
                model_label: None,
            },
        );
        let a1 = out
            .envelope
            .entries
            .iter()
            .find(|e| e["id"] == "a1")
            .expect("a1 entry");
        let sub_item = &a1["items"][0];
        let run_items = sub_item["run"]["items"].as_array().expect("run items");
        assert_eq!(run_items.len(), 3);

        let first_id = run_items[0]["itemId"].as_str().expect("first itemId");
        let second_id = run_items[1]["itemId"].as_str().expect("second itemId");
        let dup_id = run_items[2]["itemId"].as_str().expect("dup itemId");
        assert!(
            dup_id.contains("#run:2"),
            "expected #run:2 suffix, got {dup_id}"
        );

        let detail_1 = build_item_detail(
            Some(&doc),
            &[],
            &tracker,
            &ItemDetailParams {
                session_id: "s1".to_string(),
                entry_id: "a1".to_string(),
                item_id: first_id.to_string(),
                cursor: None,
            },
        )
        .expect("detail for projected subagent tool_call itemId");
        assert_eq!(detail_1.blocks[0]["text"], json!("subagent tool output 1"));
        assert_eq!(
            detail_1.raw_input.as_ref().expect("raw_input").value["path"],
            json!("src/lib.rs")
        );

        let detail_2 = build_item_detail(
            Some(&doc),
            &[],
            &tracker,
            &ItemDetailParams {
                session_id: "s1".to_string(),
                entry_id: "a1".to_string(),
                item_id: second_id.to_string(),
                cursor: None,
            },
        )
        .expect("detail for projected subagent run:1 itemId");
        assert_eq!(
            detail_2.blocks[0]["text"],
            json!("subagent inner summary detail")
        );

        let detail_dup = build_item_detail(
            Some(&doc),
            &[],
            &tracker,
            &ItemDetailParams {
                session_id: "s1".to_string(),
                entry_id: "a1".to_string(),
                item_id: dup_id.to_string(),
                cursor: None,
            },
        )
        .expect("detail for deduplicated subagent toolCallId");
        assert_eq!(
            detail_dup.blocks[0]["text"],
            json!("subagent duplicate toolCallId output 2")
        );
        assert_eq!(
            detail_dup.raw_input.as_ref().expect("raw_input").value["path"],
            json!("src/main.rs")
        );

        let detail_by_run_sid = build_item_detail(
            Some(&doc),
            &[],
            &tracker,
            &ItemDetailParams {
                session_id: "s1".to_string(),
                entry_id: "a1".to_string(),
                item_id: json!(["sub-sess-9", "run:1"]).to_string(),
                cursor: None,
            },
        )
        .expect("detail located by subagent run.sessionId");
        assert_eq!(
            detail_by_run_sid.blocks[0]["text"],
            json!("subagent inner summary detail")
        );
    }

    #[test]
    fn roost_billable_count_and_composer_mcp_fallback_preserve_deep_history_invariants() {
        let mut meta = BTreeMap::new();
        meta.insert("historyBackend".to_string(), json!("roost"));
        let doc = json!({ "history": [], "mq": [] });
        let assistant_only_tail: Vec<RawRoostTurn> = (0..5)
            .map(|i| RawRoostTurn {
                turn_id: format!("{:032x}", i + 1),
                owner_hex: "a".repeat(64),
                parents: Vec::new(),
                next_seq: 1,
                sealed: true,
                sealed_hash: None,
                body_verified: true,
                hash_verified: true,
                content: json!({
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": format!("a-{i}"),
                        "segmentId": "primary"
                    },
                    "content": {
                        "id": format!("a-{i}"),
                        "role": "assistant",
                        "status": "handled",
                        "finished": true,
                        "items": [{ "type": "text", "text": format!("reply {i}") }]
                    }
                }),
            })
            .collect();
        let fallback_mcp = vec!["mcp-deep-1".to_string(), "mcp-deep-2".to_string()];
        let mut tracker = SessionProjectionTracker::default();
        let empty_receipts = HashMap::new();
        let empty_delivered = HashSet::new();

        // 1. When roost_has_more == Some(true) and roost_total_billable_user_turns == None,
        // billable_turn_count MUST be None (never truncated window count 0), while composer
        // preserves last_known_user_mcp_server_ids!
        let snap_unknown_total = project_session_snapshot(
            &mut tracker,
            SessionProjectionInput {
                doc: Some(&doc),
                roost_turns: &assistant_only_tail,
                roost_options: RoostProjectionOptions::default(),
                session_meta: Some(&meta),
                presence_live_status: None,
                status: "live",
                reason: None,
                synced: true,
                history_loading: false,
                roost_has_more: Some(true),
                roost_total_billable_user_turns: None,
                last_known_user_mcp_server_ids: Some(&fallback_mcp),
                history_sync: None,
                history_start: None,
                history_anchor_id: None,
                steer_receipts: &empty_receipts,
                rpc_delivered_turns: &empty_delivered,
                context_window: None,
                model_id: None,
                model_label: None,
            },
        );
        assert_eq!(snap_unknown_total.envelope.billable_turn_count, None);
        assert_eq!(
            snap_unknown_total
                .envelope
                .composer
                .as_ref()
                .expect("composer")
                .mcp_server_ids,
            Some(fallback_mcp.clone())
        );

        // 2. When roost_total_billable_user_turns is known (e.g. 31), emits exact Some(31).
        let snap_known_total = project_session_snapshot(
            &mut tracker,
            SessionProjectionInput {
                doc: Some(&doc),
                roost_turns: &assistant_only_tail,
                roost_options: RoostProjectionOptions::default(),
                session_meta: Some(&meta),
                presence_live_status: None,
                status: "live",
                reason: None,
                synced: true,
                history_loading: false,
                roost_has_more: Some(true),
                roost_total_billable_user_turns: Some(31),
                last_known_user_mcp_server_ids: Some(&fallback_mcp),
                history_sync: None,
                history_start: None,
                history_anchor_id: None,
                steer_receipts: &empty_receipts,
                rpc_delivered_turns: &empty_delivered,
                context_window: None,
                model_id: None,
                model_label: None,
            },
        );
        assert_eq!(snap_known_total.envelope.billable_turn_count, Some(31));
    }
}
