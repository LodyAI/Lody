//! Roost Session history: observation, reads, user turns, permission replies, and history actions.
//!
//! Serves the `nativeWorkspaceMeta.roost*` contract from
//! `packages/shared/src/native-workspace-meta-ipc.ts` directly over `LodyClientRuntime`
//! (`open_namespace`, `Namespace::roost`, `sync_rooms`), with no history replica in Electron Main
//! or the renderer.

#[path = "roost_projection.rs"]
mod projection;
#[cfg(test)]
#[path = "roost_tests.rs"]
mod tests;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use lody_core::IntentKind;
use lody_mobile_projection::roost_history::{
    ProjectedRoostEntry, RawRoostTurn, RoostProjectionOptions,
    is_valid_encrypted_proposal_outcome_update, preserves_immutable_encrypted_user_fields,
    reconstruct_roost_entries_detailed_with_options,
};
use lody_ports::{
    DataPlaneRoom, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    BlockedDirection, ProtectFailureKind, RemoteHealthState, RepoError, RoomKey, RoomKind,
    RoostQuery, WireValue,
};
use loro_repo_client::{ClientError, Namespace, Observed, ReadMode, RoostHandle};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use self::projection::{
    PlannedHistoryAction, SESSION_HISTORY_READ_MAX_PAGE, build_directory_row,
    build_history_metadata, has_valid_e2ee_intent, invalid_input, is_valid_permission_outcome,
    json_value_equal, plan_bot_action_resolved, plan_bot_output_action, plan_user_status_action,
    select_turn_output, strip_mutable_user_turn_fields, validate_bounded_record,
    validate_roost_session_id, validate_workspace_id,
};
use super::access::SessionAccess;
use super::{DesktopChannel, DesktopWindow, params, unsupported};
use crate::error::map_client_err;
use crate::port::WorkspaceRolePolicy;
use crate::rooms::{json_from_wire_value, session_doc_id, session_roost_id};
use crate::roost_index_client::{
    McTurnKind, ensure_client_roost_index_caught_up, load_suppressed_turn_ids,
    read_biz_entries_batch, read_perm_turn_ids_for_assistants, read_state_turn_ids_for_primaries,
    resolve_authoritative_primary_turn_ids, scan_all_turn_entries, scan_turn_entries,
};
use crate::rpc::roost_ops::build_permission_response_envelope;
use crate::rpc::roost_write::{
    atomic_write_and_seal_roost_turn, atomic_write_and_seal_roost_turn_with_parents,
    build_lody_message_envelope, is_hex_bytes, load_roost_writer_identity, roost_binding_key_b64,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync_recovery::parse_roost_obs_cursor_value;
use crate::session_sync_roost::{RoostReadError, fetch_roost_turns_batch};
use crate::util::random_uuid_v4;

const DEFAULT_SYNC_TIMEOUT_MS: u64 = 10_000;
const LOOKUP_PULL_TIMEOUT_MS: u64 = 5_000;
const MAX_SYNC_TIMEOUT_MS: u64 = 60_000;
const OBSERVE_EVENTS_LIMIT: usize = 256;
const SCAN_BATCH_MIN: usize = 64;
const SCAN_BATCH_MAX: usize = 256;
const PERMISSION_SCAN_PAGE_SIZE: usize = 40;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionTarget {
    workspace_id: String,
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ObserveParams {
    workspace_id: String,
    session_id: String,
    observation_id: String,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum PageDirection {
    Latest,
    Older,
    Oldest,
    Newer,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadPageParams {
    workspace_id: String,
    session_id: String,
    direction: PageDirection,
    cursor: Option<String>,
    limit: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadTurnsParams {
    workspace_id: String,
    session_id: String,
    turn_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompareTurnOrderParams {
    workspace_id: String,
    session_id: String,
    left_turn_id: String,
    right_turn_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadTurnOutputParams {
    workspace_id: String,
    session_id: String,
    user_turn_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserTurnParams {
    workspace_id: String,
    session_id: String,
    entry: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplaceTurnParams {
    workspace_id: String,
    session_id: String,
    turn_id: String,
    turn: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RespondPermissionParams {
    workspace_id: String,
    session_id: String,
    request_id: String,
    outcome: Value,
    turn_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyHistoryActionParams {
    workspace_id: String,
    session_id: String,
    action: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncParams {
    workspace_id: String,
    session_id: String,
    pull_only: Option<bool>,
    timeout_ms: Option<u64>,
}

pub(super) async fn execute(
    window: &Arc<DesktopWindow>,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    let access = match action {
        "roostObserve"
        | "roostReadPage"
        | "roostReadTurns"
        | "roostReadSnapshot"
        | "roostReadMetadata"
        | "roostCount"
        | "roostCompareTurnOrder"
        | "roostReadTurnOutput"
        | "roostLookupUserTurn"
        | "roostSync"
        | "roostSyncState" => SessionAccess::Read,
        "roostAcceptUserTurn"
        | "roostReplaceTurn"
        | "roostRespondPermission"
        | "roostApplyHistoryAction" => SessionAccess::Write,
        _ => return Err(unsupported(action)),
    };

    let (ws, sid) = extract_and_validate_target(&payload)?;
    let doc_id = session_doc_id(&sid);
    window.authorize_session(&ws, &doc_id, access).await?;
    execute_authorized(window, action, payload).await
}

/// Runs a Roost action after [`DesktopWindow::authorize_session`] has succeeded.
async fn execute_authorized(
    window: &Arc<DesktopWindow>,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    match action {
        "roostObserve" => {
            let input: ObserveParams = params(payload)?;
            handle_observe(window, input).await
        }
        "roostReadPage" => {
            let input: ReadPageParams = params(payload)?;
            handle_read_page(window, input).await
        }
        "roostReadTurns" => {
            let input: ReadTurnsParams = params(payload)?;
            handle_read_turns(window, input).await
        }
        "roostReadSnapshot" => {
            let input: SessionTarget = params(payload)?;
            handle_read_snapshot(window, input).await
        }
        "roostReadMetadata" => {
            let input: SessionTarget = params(payload)?;
            handle_read_metadata(window, input).await
        }
        "roostCount" => {
            let input: SessionTarget = params(payload)?;
            handle_count(window, input).await
        }
        "roostCompareTurnOrder" => {
            let input: CompareTurnOrderParams = params(payload)?;
            handle_compare_turn_order(window, input).await
        }
        "roostReadTurnOutput" => {
            let input: ReadTurnOutputParams = params(payload)?;
            handle_read_turn_output(window, input).await
        }
        "roostAcceptUserTurn" => {
            let input: UserTurnParams = params(payload)?;
            handle_accept_user_turn(window, input).await
        }
        "roostLookupUserTurn" => {
            let input: UserTurnParams = params(payload)?;
            handle_lookup_user_turn(window, input).await
        }
        "roostReplaceTurn" => {
            let input: ReplaceTurnParams = params(payload)?;
            handle_replace_turn(window, input).await
        }
        "roostRespondPermission" => {
            let input: RespondPermissionParams = params(payload)?;
            handle_respond_permission(window, input).await
        }
        "roostApplyHistoryAction" => {
            let input: ApplyHistoryActionParams = params(payload)?;
            handle_apply_history_action(window, input).await
        }
        "roostSync" => {
            let input: SyncParams = params(payload)?;
            handle_sync(window, input).await
        }
        "roostSyncState" => {
            let input: SessionTarget = params(payload)?;
            handle_sync_state(window, input).await
        }
        _ => Err(unsupported(action)),
    }
}

fn extract_and_validate_target(payload: &Value) -> PortResult<(WorkspaceId, SessionId)> {
    let ws_str = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input("missing workspaceId"))?;
    let sid_str = payload
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input("missing sessionId"))?;
    validate_workspace_id(ws_str)?;
    validate_roost_session_id(sid_str)?;
    Ok((
        WorkspaceId(ws_str.to_string()),
        SessionId(sid_str.to_string()),
    ))
}

fn check_not_halted(runtime: &LodyClientRuntime, ws: &WorkspaceId) -> PortResult<()> {
    if runtime.is_workspace_receive_halted(ws) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_upgrade_required",
        ));
    }
    Ok(())
}

fn workspace_encrypted(runtime: &LodyClientRuntime, ws: &WorkspaceId) -> PortResult<bool> {
    match runtime.e2ee_engine().workspace_security_mode(ws) {
        WorkspaceSecurityMode::Plaintext => Ok(false),
        WorkspaceSecurityMode::Encrypted { .. } => Ok(true),
        WorkspaceSecurityMode::Unknown => Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        )),
    }
}

fn map_read_err(err: RoostReadError) -> PortError {
    match err {
        RoostReadError::ReceiveHalted => {
            PortError::new(PortErrorKind::Forbidden, "e2ee_upgrade_required")
        }
        RoostReadError::Port(e) => e,
    }
}

async fn open_roost(
    window: &DesktopWindow,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> PortResult<(Namespace, RoostHandle, bool)> {
    window.require_attached(ws)?;
    let runtime = window.runtime();
    check_not_halted(runtime, ws)?;
    let encrypted = workspace_encrypted(runtime, ws)?;
    let ns = runtime.open_namespace(ws).await?;
    let roost = ns.roost(session_roost_id(ws, sid));
    ensure_roost_room(&roost).await?;
    Ok((ns, roost, encrypted))
}

async fn ensure_roost_room(roost: &RoostHandle) -> PortResult<()> {
    match roost
        .read(
            RoostQuery::Headers {
                before: None,
                after: None,
                limit: 1,
            },
            ReadMode::LocalOnly,
        )
        .await
    {
        Ok(_) => Ok(()),
        Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_upgrade_required",
        )),
        Err(err) => {
            let mapped = map_client_err(err);
            if mapped.kind == PortErrorKind::NotFound {
                Ok(())
            } else {
                Err(mapped)
            }
        }
    }
}

fn roost_edited(window: &DesktopWindow, ws: &WorkspaceId, sid: &SessionId) {
    let session_id = sid.0.clone();
    window.edited(ws, DataPlaneRoom::RoostStream { session_id });
}

/// A person sends messages only under their own name.
async fn require_own_user_turn(
    window: &DesktopWindow,
    ws: &WorkspaceId,
    turn: &Value,
) -> PortResult<()> {
    let user_id = window.acting_user_id(ws).await;
    if user_id.is_some() && turn.get("userId").and_then(Value::as_str) == user_id.as_deref() {
        return Ok(());
    }
    Err(PortError::new(
        PortErrorKind::Forbidden,
        "native_roost_user_id_mismatch",
    ))
}

async fn optional_local_owner_hex(runtime: &LodyClientRuntime) -> Option<String> {
    load_roost_writer_identity(runtime)
        .await
        .ok()
        .map(|(_, hex)| hex)
}

async fn build_projection_opts(
    runtime: &LodyClientRuntime,
    roost: &RoostHandle,
    encrypted: bool,
    authoritative: Option<HashMap<String, String>>,
) -> PortResult<RoostProjectionOptions> {
    let suppressed_turn_ids = load_suppressed_turn_ids(roost)
        .await
        .map_err(map_read_err)?;
    let local_owner_hex = optional_local_owner_hex(runtime).await;
    Ok(RoostProjectionOptions {
        encrypted,
        local_owner_hex,
        suppressed_turn_ids,
        authoritative_primary_by_business_id: authoritative,
    })
}

async fn hydrate_and_project_primaries(
    runtime: &LodyClientRuntime,
    roost: &RoostHandle,
    encrypted: bool,
    primary_entries: &[(String, Option<String>, Option<String>)],
    authoritative: HashMap<String, String>,
) -> PortResult<Vec<ProjectedRoostEntry>> {
    if primary_entries.is_empty() {
        return Ok(Vec::new());
    }
    let primary_tids: Vec<String> = primary_entries.iter().map(|(t, _, _)| t.clone()).collect();
    let assistant_biz_ids: Vec<String> = primary_entries
        .iter()
        .filter(|(_, _, role)| role.as_deref() == Some("assistant"))
        .filter_map(|(_, biz, _)| biz.clone())
        .collect();

    let mut fetch_ids: Vec<String> = primary_tids.clone();
    let mut seen: HashSet<String> = primary_tids.iter().cloned().collect();

    let state_map = read_state_turn_ids_for_primaries(roost, &primary_tids)
        .await
        .map_err(map_read_err)?;
    for state_ids in state_map.into_values() {
        for st in state_ids {
            let lower = st.to_ascii_lowercase();
            if seen.insert(lower.clone()) {
                fetch_ids.push(lower);
            }
        }
    }

    if !assistant_biz_ids.is_empty() {
        let perm_map = read_perm_turn_ids_for_assistants(roost, &assistant_biz_ids)
            .await
            .map_err(map_read_err)?;
        for perm_ids in perm_map.into_values() {
            for pm in perm_ids {
                let lower = pm.to_ascii_lowercase();
                if seen.insert(lower.clone()) {
                    fetch_ids.push(lower);
                }
            }
        }
    }

    let loaded = fetch_roost_turns_batch(roost, fetch_ids, ReadMode::LocalOnly)
        .await
        .map_err(map_read_err)?;
    let mut raw_turns: Vec<RawRoostTurn> = loaded.into_values().collect();
    raw_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));

    let opts = build_projection_opts(runtime, roost, encrypted, Some(authoritative)).await?;
    let (projected, _superseded) =
        reconstruct_roost_entries_detailed_with_options(&raw_turns, &opts);
    Ok(projected)
}

async fn decode_page_cursor(
    runtime: &LodyClientRuntime,
    roost: &RoostHandle,
    encrypted: bool,
    cursor: &str,
) -> PortResult<String> {
    if is_hex_bytes(cursor, 16) {
        return Ok(cursor.to_ascii_lowercase());
    }
    if let Some(business_id) = cursor.strip_prefix("id:")
        && !business_id.is_empty()
    {
        let opts = build_projection_opts(runtime, roost, encrypted, None).await?;
        let biz_set = HashSet::from([business_id.to_string()]);
        let empty = HashMap::new();
        let resolved = resolve_authoritative_primary_turn_ids(roost, &biz_set, &empty, &opts)
            .await
            .map_err(map_read_err)?;
        if let Some(tid) = resolved.authoritative.get(business_id) {
            return Ok(tid.to_ascii_lowercase());
        }
    }
    Err(invalid_input(
        "Roost history page cursor is stale or unknown",
    ))
}

// ---------------------------------------------------------------------------
// 1. roostObserve
// ---------------------------------------------------------------------------

async fn handle_observe(window: &Arc<DesktopWindow>, input: ObserveParams) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    if input.observation_id.trim().is_empty() {
        return Err(invalid_input("missing observationId"));
    }
    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let (_ns, roost, _encrypted) = open_roost(window, &ws, &sid).await?;

    let mut obs = roost.observe(RoostQuery::Changes, true);
    let initial_cursor = match obs.next().await {
        Some(Observed::Snapshot(val)) | Some(Observed::Delta(val)) => {
            json_from_wire_value(WireValue(val))
                .ok()
                .as_ref()
                .and_then(parse_roost_obs_cursor_value)
        }
        Some(Observed::Invalidated) | None => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "native_roost_observation_invalidated",
            ));
        }
    };

    let obs_id = input.observation_id;
    let win = Arc::clone(window);
    let target = (ws.clone(), session_doc_id(&sid));
    let allowed = move |window: Arc<DesktopWindow>| {
        let (ws, doc_id) = target.clone();
        async move {
            window
                .authorize_session(&ws, &doc_id, SessionAccess::Read)
                .await
        }
    };
    window.observe_while_allowed(
        DesktopChannel::Roost,
        &obs_id.clone(),
        allowed,
        async move {
            let mut last_cursor = initial_cursor;
            while let Some(ev) = obs.next().await {
                if !win.runtime().is_workspace_connected(&ws)
                    || win.runtime().is_workspace_receive_halted(&ws)
                {
                    push_invalidated(&win, &obs_id);
                    return;
                }
                match ev {
                    Observed::Invalidated => {
                        push_invalidated(&win, &obs_id);
                        return;
                    }
                    Observed::Snapshot(val) | Observed::Delta(val) => {
                        let target_cursor = json_from_wire_value(WireValue(val))
                            .ok()
                            .as_ref()
                            .and_then(parse_roost_obs_cursor_value);
                        let change = match (last_cursor, target_cursor) {
                            (Some(prev), Some(target)) if target <= prev => continue,
                            (Some(prev), Some(target)) => {
                                let (next_cursor, classified) =
                                    classify_roost_events_since(&roost, prev, target).await;
                                last_cursor = Some(next_cursor);
                                classified
                            }
                            (_, target) => {
                                last_cursor = target;
                                Some(json!({ "kind": "structure" }))
                            }
                        };
                        if let Some(change_val) = change {
                            let mut event = Map::new();
                            event.insert("change".to_string(), change_val);
                            win.push(DesktopChannel::Roost, &obs_id, event);
                        }
                    }
                }
            }
            push_invalidated(&win, &obs_id);
        },
    )?;

    Ok(Value::Null)
}

fn push_invalidated(window: &DesktopWindow, observation_id: &str) {
    let mut event = Map::new();
    event.insert("invalidated".to_string(), Value::Bool(true));
    window.push(DesktopChannel::Roost, observation_id, event);
}

async fn classify_roost_events_since(
    roost: &RoostHandle,
    after_cursor: u64,
    target_cursor: u64,
) -> (u64, Option<Value>) {
    let wire = match roost
        .read(
            RoostQuery::Events {
                after: after_cursor.to_string(),
                limit: OBSERVE_EVENTS_LIMIT,
            },
            ReadMode::LocalOnly,
        )
        .await
    {
        Ok(w) => w,
        Err(_) => return (target_cursor, Some(json!({ "kind": "structure" }))),
    };
    let Ok(val) = json_from_wire_value(WireValue(wire)) else {
        return (target_cursor, Some(json!({ "kind": "structure" })));
    };
    let root = val.get("data").unwrap_or(&val);
    let events = root
        .get("events")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if events.is_empty() {
        return (target_cursor, Some(json!({ "kind": "structure" })));
    }

    let last_loaded_cursor = events
        .last()
        .and_then(|e| e.get("cursor"))
        .and_then(|c| {
            c.as_u64()
                .or_else(|| c.as_str().and_then(|s| s.parse::<u64>().ok()))
        })
        .unwrap_or(target_cursor);
    let next_cursor = last_loaded_cursor.max(target_cursor);

    if events.len() >= OBSERVE_EVENTS_LIMIT {
        return (next_cursor, Some(json!({ "kind": "structure" })));
    }

    let mut by_turn: HashMap<String, bool> = HashMap::new();
    for ev in &events {
        let change = ev.get("change").unwrap_or(ev);
        if change.get("kind").and_then(Value::as_str) != Some("changed") {
            continue;
        }
        let Some(turn_id) = change
            .get("turn_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let seq = change
            .get("seq")
            .and_then(|v| {
                v.as_u64()
                    .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
            })
            .unwrap_or(0);
        let entry = by_turn.entry(turn_id.to_ascii_lowercase()).or_insert(false);
        if seq == 0 {
            *entry = true;
        }
    }
    if by_turn.is_empty() {
        return (next_cursor, None);
    }

    let turn_ids: Vec<String> = by_turn.keys().cloned().collect();
    let Ok(loaded) = fetch_roost_turns_batch(roost, turn_ids, ReadMode::LocalOnly).await else {
        return (next_cursor, Some(json!({ "kind": "structure" })));
    };

    let mut changed_ids: Vec<String> = Vec::new();
    let mut changed_seen: HashSet<String> = HashSet::new();
    for (tid, has_create) in by_turn {
        let Some(turn) = loaded.get(&tid) else {
            return (next_cursor, Some(json!({ "kind": "structure" })));
        };
        let Some(meta) = turn.content.get("lodyHistory").and_then(Value::as_object) else {
            return (next_cursor, Some(json!({ "kind": "structure" })));
        };
        if meta.get("version").and_then(Value::as_str) != Some("1") {
            return (next_cursor, Some(json!({ "kind": "structure" })));
        }
        let Some(kind) = meta.get("kind").and_then(Value::as_str) else {
            return (next_cursor, Some(json!({ "kind": "structure" })));
        };
        let Some(business_id) = meta.get("businessId").and_then(Value::as_str) else {
            return (next_cursor, Some(json!({ "kind": "structure" })));
        };
        let Some(segment_id) = meta.get("segmentId").and_then(Value::as_str) else {
            return (next_cursor, Some(json!({ "kind": "structure" })));
        };

        match kind {
            "supersession" => return (next_cursor, Some(json!({ "kind": "structure" }))),
            "message" => {
                if segment_id == "primary" || segment_id.starts_with("primary:") {
                    if has_create {
                        return (next_cursor, Some(json!({ "kind": "structure" })));
                    }
                    if changed_seen.insert(business_id.to_string()) {
                        changed_ids.push(business_id.to_string());
                    }
                } else if segment_id.starts_with("state:") {
                    if changed_seen.insert(business_id.to_string()) {
                        changed_ids.push(business_id.to_string());
                    }
                } else {
                    return (next_cursor, Some(json!({ "kind": "structure" })));
                }
            }
            "permission_response" => {
                if let Some(assistant_id) = turn
                    .content
                    .pointer("/content/assistantBusinessId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    if changed_seen.insert(assistant_id.to_string()) {
                        changed_ids.push(assistant_id.to_string());
                    }
                } else {
                    return (next_cursor, Some(json!({ "kind": "structure" })));
                }
            }
            _ => return (next_cursor, Some(json!({ "kind": "structure" }))),
        }
    }

    if changed_ids.is_empty() {
        (next_cursor, None)
    } else {
        (
            next_cursor,
            Some(json!({ "kind": "changed", "ids": changed_ids })),
        )
    }
}

// ---------------------------------------------------------------------------
// 2. roostReadPage
// ---------------------------------------------------------------------------

async fn handle_read_page(window: &Arc<DesktopWindow>, input: ReadPageParams) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    if input.limit == 0 || input.limit > SESSION_HISTORY_READ_MAX_PAGE {
        return Err(invalid_input("Roost history page limit out of range"));
    }
    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let (_ns, roost, encrypted) = open_roost(window, &ws, &sid).await?;
    let runtime = window.runtime();

    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted)
        .await
        .map_err(map_read_err)?;
    let suppressed = load_suppressed_turn_ids(&roost)
        .await
        .map_err(map_read_err)?;
    let proj_opts = build_projection_opts(runtime, &roost, encrypted, None).await?;

    let (reverse, start_cursor) = match input.direction {
        PageDirection::Latest => (true, None),
        PageDirection::Older => {
            let raw = input
                .cursor
                .as_deref()
                .ok_or_else(|| invalid_input("Roost history page cursor is required"))?;
            (
                true,
                Some(decode_page_cursor(runtime, &roost, encrypted, raw).await?),
            )
        }
        PageDirection::Oldest => (false, None),
        PageDirection::Newer => {
            let raw = input
                .cursor
                .as_deref()
                .ok_or_else(|| invalid_input("Roost history page cursor is required"))?;
            (
                false,
                Some(decode_page_cursor(runtime, &roost, encrypted, raw).await?),
            )
        }
    };

    let target = input.limit;
    let scan_batch = target
        .saturating_mul(2)
        .clamp(SCAN_BATCH_MIN, SCAN_BATCH_MAX);
    let mut scan_cursor = start_cursor;
    let mut kept: Vec<(String, Option<String>, Option<String>)> = Vec::with_capacity(target + 1);
    let mut seen_biz: HashSet<String> = HashSet::new();
    let mut authoritative_by_biz: HashMap<String, String> = HashMap::new();
    let mut eliminated_biz: HashSet<String> = HashSet::new();
    let mut superseded_tids: HashSet<String> = HashSet::new();
    let empty_loaded = HashMap::new();

    loop {
        let (rows, used_limit) =
            scan_turn_entries(&roost, reverse, scan_batch, scan_cursor.as_deref())
                .await
                .map_err(map_read_err)?;
        if rows.is_empty() {
            break;
        }
        let exhausted = rows.len() < used_limit;
        let next_cursor = rows.last().map(|(tid, _)| tid.clone());

        let mut page_biz: HashSet<String> = HashSet::new();
        for (tid, info) in &rows {
            if info.kind == McTurnKind::Primary
                && !info.superseded
                && !suppressed.contains(tid)
                && let Some(ref biz) = info.business_id
                && !authoritative_by_biz.contains_key(biz)
                && !eliminated_biz.contains(biz)
            {
                page_biz.insert(biz.clone());
            }
        }
        if !page_biz.is_empty() {
            let resolved = resolve_authoritative_primary_turn_ids(
                &roost,
                &page_biz,
                &empty_loaded,
                &proj_opts,
            )
            .await
            .map_err(map_read_err)?;
            authoritative_by_biz.extend(resolved.authoritative);
            superseded_tids.extend(resolved.superseded_turn_ids);
            eliminated_biz.extend(resolved.eliminated_business_ids);
        }

        for (tid, info) in rows {
            if info.kind != McTurnKind::Primary
                || info.superseded
                || suppressed.contains(&tid)
                || superseded_tids.contains(&tid)
            {
                continue;
            }
            if let Some(ref biz) = info.business_id {
                if eliminated_biz.contains(biz) {
                    continue;
                }
                if let Some(auth_tid) = authoritative_by_biz.get(biz)
                    && !auth_tid.eq_ignore_ascii_case(&tid)
                {
                    continue;
                }
                if !seen_biz.insert(biz.clone()) {
                    continue;
                }
            }
            kept.push((tid, info.business_id, info.role));
            if kept.len() > target {
                break;
            }
        }

        if kept.len() > target || exhausted || next_cursor == scan_cursor {
            break;
        }
        scan_cursor = next_cursor;
    }

    let has_more = kept.len() > target;
    kept.truncate(target);
    if reverse {
        kept.reverse();
    }

    let oldest_turn_id = kept.first().map(|(tid, _, _)| tid.clone());
    let newest_turn_id = kept.last().map(|(tid, _, _)| tid.clone());

    let projected =
        hydrate_and_project_primaries(runtime, &roost, encrypted, &kept, authoritative_by_biz)
            .await?;

    let rows: Vec<Value> = projected
        .iter()
        .map(|item| build_directory_row(None, &item.entry, Some(&item.primary_turn_id)))
        .collect();

    if matches!(
        input.direction,
        PageDirection::Oldest | PageDirection::Newer
    ) {
        let older_cursor = if input.direction == PageDirection::Newer {
            oldest_turn_id
        } else {
            None
        };
        let forward_cursor = if has_more { newest_turn_id } else { None };
        Ok(json!({
            "rows": rows,
            "hasMoreOlder": older_cursor.is_some(),
            "cursor": older_cursor,
            "hasMoreNewer": forward_cursor.is_some(),
            "forwardCursor": forward_cursor,
        }))
    } else {
        let cursor = if has_more { oldest_turn_id } else { None };
        Ok(json!({
            "rows": rows,
            "hasMoreOlder": cursor.is_some(),
            "cursor": cursor,
        }))
    }
}

// ---------------------------------------------------------------------------
// 3. roostReadTurns
// ---------------------------------------------------------------------------

async fn handle_read_turns(
    window: &Arc<DesktopWindow>,
    input: ReadTurnsParams,
) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    if input.turn_ids.len() > 256 {
        return Err(invalid_input("too many turnIds"));
    }
    if input.turn_ids.is_empty() {
        return Ok(json!([]));
    }
    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let (_ns, roost, encrypted) = open_roost(window, &ws, &sid).await?;
    let runtime = window.runtime();

    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted)
        .await
        .map_err(map_read_err)?;
    let proj_opts = build_projection_opts(runtime, &roost, encrypted, None).await?;
    let unique_ids: HashSet<String> = input.turn_ids.iter().cloned().collect();
    let empty_loaded = HashMap::new();
    let resolved =
        resolve_authoritative_primary_turn_ids(&roost, &unique_ids, &empty_loaded, &proj_opts)
            .await
            .map_err(map_read_err)?;

    let primary_entries: Vec<(String, Option<String>, Option<String>)> = resolved
        .authoritative
        .iter()
        .map(|(biz, tid)| {
            (
                tid.clone(),
                Some(biz.clone()),
                Some("assistant".to_string()),
            )
        })
        .collect();
    let projected = hydrate_and_project_primaries(
        runtime,
        &roost,
        encrypted,
        &primary_entries,
        resolved.authoritative,
    )
    .await?;

    let by_id: HashMap<String, Value> = projected
        .into_iter()
        .filter_map(|p| {
            let id = p.business_id.or_else(|| {
                p.entry
                    .get("id")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })?;
            Some((id, p.entry))
        })
        .collect();

    let out: Vec<Value> = input
        .turn_ids
        .iter()
        .map(|id| match by_id.get(id) {
            Some(turn) => json!({ "state": "ready", "turn": turn }),
            None => json!({ "state": "missing" }),
        })
        .collect();
    Ok(Value::Array(out))
}

// ---------------------------------------------------------------------------
// 4-7. roostReadSnapshot, roostReadMetadata, roostCount, roostCompareTurnOrder, roostReadTurnOutput
// ---------------------------------------------------------------------------

async fn read_all_projected_entries(
    window: &DesktopWindow,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> PortResult<Vec<ProjectedRoostEntry>> {
    let (_ns, roost, encrypted) = open_roost(window, ws, sid).await?;
    let runtime = window.runtime();

    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted)
        .await
        .map_err(map_read_err)?;
    let suppressed = load_suppressed_turn_ids(&roost)
        .await
        .map_err(map_read_err)?;
    let all_turns = scan_all_turn_entries(&roost).await.map_err(map_read_err)?;
    if all_turns.is_empty() {
        return Ok(Vec::new());
    }

    let proj_opts = build_projection_opts(runtime, &roost, encrypted, None).await?;
    let mut biz_ids: HashSet<String> = HashSet::new();
    for (tid, info) in &all_turns {
        if info.kind == McTurnKind::Primary
            && !info.superseded
            && !suppressed.contains(tid)
            && let Some(ref biz) = info.business_id
        {
            biz_ids.insert(biz.clone());
        }
    }
    let empty_loaded = HashMap::new();
    let resolved =
        resolve_authoritative_primary_turn_ids(&roost, &biz_ids, &empty_loaded, &proj_opts)
            .await
            .map_err(map_read_err)?;

    let mut primaries: Vec<(String, Option<String>, Option<String>)> = Vec::new();
    let mut seen_biz: HashSet<String> = HashSet::new();
    for (tid, info) in all_turns {
        if info.kind != McTurnKind::Primary
            || info.superseded
            || suppressed.contains(&tid)
            || resolved.superseded_turn_ids.contains(&tid)
        {
            continue;
        }
        if let Some(ref biz) = info.business_id {
            if resolved.eliminated_business_ids.contains(biz) {
                continue;
            }
            if let Some(auth_tid) = resolved.authoritative.get(biz)
                && !auth_tid.eq_ignore_ascii_case(&tid)
            {
                continue;
            }
            if !seen_biz.insert(biz.clone()) {
                continue;
            }
        }
        primaries.push((tid, info.business_id, info.role));
    }

    hydrate_and_project_primaries(
        runtime,
        &roost,
        encrypted,
        &primaries,
        resolved.authoritative,
    )
    .await
}

async fn handle_read_snapshot(
    window: &Arc<DesktopWindow>,
    input: SessionTarget,
) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let projected = read_all_projected_entries(window, &ws, &sid).await?;
    Ok(Value::Array(
        projected.into_iter().map(|p| p.entry).collect(),
    ))
}

async fn handle_read_metadata(
    window: &Arc<DesktopWindow>,
    input: SessionTarget,
) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let projected = read_all_projected_entries(window, &ws, &sid).await?;
    let entries: Vec<Value> = projected.into_iter().map(|p| p.entry).collect();
    Ok(Value::Array(build_history_metadata(&entries)))
}

async fn handle_count(window: &Arc<DesktopWindow>, input: SessionTarget) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let (_ns, roost, encrypted) = open_roost(window, &ws, &sid).await?;
    let runtime = window.runtime();

    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted)
        .await
        .map_err(map_read_err)?;
    let suppressed = load_suppressed_turn_ids(&roost)
        .await
        .map_err(map_read_err)?;
    let all_turns = scan_all_turn_entries(&roost).await.map_err(map_read_err)?;
    if all_turns.is_empty() {
        return Ok(json!(0));
    }

    let proj_opts = build_projection_opts(runtime, &roost, encrypted, None).await?;
    let mut biz_ids: HashSet<String> = HashSet::new();
    for (tid, info) in &all_turns {
        if info.kind == McTurnKind::Primary
            && !info.superseded
            && !suppressed.contains(tid)
            && let Some(ref biz) = info.business_id
        {
            biz_ids.insert(biz.clone());
        }
    }
    let empty_loaded = HashMap::new();
    let resolved =
        resolve_authoritative_primary_turn_ids(&roost, &biz_ids, &empty_loaded, &proj_opts)
            .await
            .map_err(map_read_err)?;

    let mut count = 0usize;
    let mut seen_biz: HashSet<String> = HashSet::new();
    for (tid, info) in all_turns {
        if info.kind != McTurnKind::Primary
            || info.superseded
            || suppressed.contains(&tid)
            || resolved.superseded_turn_ids.contains(&tid)
        {
            continue;
        }
        if let Some(biz) = info.business_id {
            if resolved.eliminated_business_ids.contains(&biz) {
                continue;
            }
            if let Some(auth_tid) = resolved.authoritative.get(&biz)
                && !auth_tid.eq_ignore_ascii_case(&tid)
            {
                continue;
            }
            if !seen_biz.insert(biz) {
                continue;
            }
        }
        count = count.saturating_add(1);
    }
    Ok(json!(count))
}

async fn handle_compare_turn_order(
    window: &Arc<DesktopWindow>,
    input: CompareTurnOrderParams,
) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let (_ns, roost, encrypted) = open_roost(window, &ws, &sid).await?;
    let runtime = window.runtime();

    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted)
        .await
        .map_err(map_read_err)?;
    let proj_opts = build_projection_opts(runtime, &roost, encrypted, None).await?;
    let empty_loaded = HashMap::new();

    if input.left_turn_id == input.right_turn_id {
        let biz_set = HashSet::from([input.left_turn_id.clone()]);
        let resolved =
            resolve_authoritative_primary_turn_ids(&roost, &biz_set, &empty_loaded, &proj_opts)
                .await
                .map_err(map_read_err)?;
        return Ok(
            if resolved.authoritative.contains_key(&input.left_turn_id) {
                json!(0)
            } else {
                Value::Null
            },
        );
    }

    let biz_set = HashSet::from([input.left_turn_id.clone(), input.right_turn_id.clone()]);
    let resolved =
        resolve_authoritative_primary_turn_ids(&roost, &biz_set, &empty_loaded, &proj_opts)
            .await
            .map_err(map_read_err)?;
    let Some(left) = resolved.authoritative.get(&input.left_turn_id) else {
        return Ok(Value::Null);
    };
    let Some(right) = resolved.authoritative.get(&input.right_turn_id) else {
        return Ok(Value::Null);
    };
    let cmp = match left.cmp(right) {
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Equal => 0,
        std::cmp::Ordering::Greater => 1,
    };
    Ok(json!(cmp))
}

async fn handle_read_turn_output(
    window: &Arc<DesktopWindow>,
    input: ReadTurnOutputParams,
) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let projected = read_all_projected_entries(window, &ws, &sid).await?;
    let entries: Vec<Value> = projected.into_iter().map(|p| p.entry).collect();
    Ok(Value::Array(select_turn_output(
        &entries,
        &input.user_turn_id,
    )))
}

// ---------------------------------------------------------------------------
// 8-9. roostAcceptUserTurn & roostLookupUserTurn
// ---------------------------------------------------------------------------

enum PrimaryMatch {
    Matched { active: bool },
    Conflict,
    NotFound,
}

async fn find_matching_primary_segment(
    runtime: &LodyClientRuntime,
    roost: &RoostHandle,
    encrypted: bool,
    business_id: &str,
    entry: &Value,
) -> PortResult<PrimaryMatch> {
    let biz_map = read_biz_entries_batch(roost, &[business_id.to_string()])
        .await
        .map_err(map_read_err)?;
    let Some(biz_idx) = biz_map.get(business_id) else {
        return Ok(PrimaryMatch::NotFound);
    };
    if biz_idx.primary_turn_ids.is_empty() {
        return Ok(PrimaryMatch::NotFound);
    }

    let superseded_set: HashSet<&str> = biz_idx
        .superseded_turn_ids
        .iter()
        .map(String::as_str)
        .collect();
    let loaded =
        fetch_roost_turns_batch(roost, biz_idx.primary_turn_ids.clone(), ReadMode::LocalOnly)
            .await
            .map_err(map_read_err)?;

    let mut fallback_matched = false;
    for tid in biz_idx.primary_turn_ids.iter().rev() {
        let Some(turn) = loaded.get(tid) else {
            continue;
        };
        let content = turn.content.get("content").unwrap_or(&turn.content);
        if !json_value_equal(content, entry) {
            continue;
        }
        if !superseded_set.contains(tid.as_str()) {
            return Ok(PrimaryMatch::Matched { active: true });
        }
        fallback_matched = true;
    }

    if fallback_matched {
        let proj_opts = build_projection_opts(runtime, roost, encrypted, None).await?;
        let biz_set = HashSet::from([business_id.to_string()]);
        let resolved = resolve_authoritative_primary_turn_ids(roost, &biz_set, &loaded, &proj_opts)
            .await
            .map_err(map_read_err)?;
        let same_input = resolved
            .authoritative
            .get(business_id)
            .and_then(|auth_tid| loaded.get(auth_tid))
            .is_some_and(|auth_turn| {
                let auth_content = auth_turn
                    .content
                    .get("content")
                    .unwrap_or(&auth_turn.content);
                json_value_equal(
                    &strip_mutable_user_turn_fields(auth_content),
                    &strip_mutable_user_turn_fields(entry),
                )
            });
        return Ok(PrimaryMatch::Matched { active: same_input });
    }

    Ok(PrimaryMatch::Conflict)
}

async fn handle_accept_user_turn(
    window: &Arc<DesktopWindow>,
    input: UserTurnParams,
) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    validate_bounded_record(&input.entry, "roost user turn")?;

    let entry = &input.entry;
    let role_ok = entry.get("role").and_then(Value::as_str) == Some("user");
    let turn_id = entry
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && s.trim() == *s);
    let ts_ok = entry
        .get("timestamp")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    let (Some(turn_id), true, true) = (turn_id, role_ok, ts_ok) else {
        return Err(invalid_input(
            "Native Roost direct write requires a valid user turn",
        ));
    };
    let ws = WorkspaceId(input.workspace_id);
    require_own_user_turn(window, &ws, entry).await?;

    let sid = SessionId(input.session_id);
    let (ns, roost, encrypted) = open_roost(window, &ws, &sid).await?;
    let runtime = window.runtime();

    if encrypted && !has_valid_e2ee_intent(entry, IntentKind::MemberMessage) {
        return Err(invalid_input(
            "Encrypted user turn requires a signed e2eeIntent",
        ));
    }

    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted)
        .await
        .map_err(map_read_err)?;
    match find_matching_primary_segment(runtime, &roost, encrypted, turn_id, entry).await? {
        PrimaryMatch::Conflict => {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "native_roost_conflict: User turn identity conflict",
            ));
        }
        PrimaryMatch::Matched { active } => {
            return Ok(json!({ "turnId": turn_id, "active": active }));
        }
        PrimaryMatch::NotFound => {}
    }

    let (owner_b64, _owner_hex) = load_roost_writer_identity(runtime).await?;
    let envelope = build_lody_message_envelope(turn_id, "primary", entry);
    let key_b64 = roost_binding_key_b64("message", turn_id, "primary");

    match atomic_write_and_seal_roost_turn(&ns, &ws, &sid, &owner_b64, &key_b64, &envelope).await {
        Ok(_) => {
            roost_edited(window, &ws, &sid);
            Ok(json!({ "turnId": turn_id, "active": true }))
        }
        Err(err) if err.kind == PortErrorKind::Conflict => {
            drop(ensure_client_roost_index_caught_up(&roost, encrypted).await);
            if let Ok(PrimaryMatch::Matched { active }) =
                find_matching_primary_segment(runtime, &roost, encrypted, turn_id, entry).await
            {
                return Ok(json!({ "turnId": turn_id, "active": active }));
            }
            Err(PortError::new(
                PortErrorKind::Conflict,
                format!("native_roost_conflict: {}", err.message),
            ))
        }
        Err(err) => Err(err),
    }
}

async fn handle_lookup_user_turn(
    window: &Arc<DesktopWindow>,
    input: UserTurnParams,
) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    validate_bounded_record(&input.entry, "roost user turn")?;

    let entry = &input.entry;
    let turn_id = entry
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && s.trim() == *s)
        .ok_or_else(|| invalid_input("Native Roost lookup requires a valid user turn"))?;

    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let (ns, roost, encrypted) = open_roost(window, &ws, &sid).await?;
    let runtime = window.runtime();

    let has_remote = runtime.namespace_has_remote(&ws);
    let pulled = if has_remote {
        sync_roost_room_bounded(runtime, &ns, &ws, &sid, true, LOOKUP_PULL_TIMEOUT_MS).await
    } else {
        true
    };

    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted)
        .await
        .map_err(map_read_err)?;
    match find_matching_primary_segment(runtime, &roost, encrypted, turn_id, entry).await? {
        PrimaryMatch::Conflict => Err(PortError::new(
            PortErrorKind::Conflict,
            "native_roost_conflict: User turn identity conflict",
        )),
        PrimaryMatch::Matched { active } => Ok(json!({
            "status": "accepted",
            "turnId": turn_id,
            "active": active,
        })),
        PrimaryMatch::NotFound => {
            if !pulled {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "native_roost_transport_unavailable",
                ));
            }
            Ok(json!({ "status": "unobserved" }))
        }
    }
}

// ---------------------------------------------------------------------------
// 10. roostReplaceTurn
// ---------------------------------------------------------------------------

async fn load_projected_turn_by_id(
    runtime: &LodyClientRuntime,
    roost: &RoostHandle,
    encrypted: bool,
    turn_id: &str,
) -> PortResult<Option<(ProjectedRoostEntry, bool)>> {
    let proj_opts = build_projection_opts(runtime, roost, encrypted, None).await?;
    let biz_set = HashSet::from([turn_id.to_string()]);
    let empty_loaded = HashMap::new();
    let resolved =
        resolve_authoritative_primary_turn_ids(roost, &biz_set, &empty_loaded, &proj_opts)
            .await
            .map_err(map_read_err)?;
    let Some(primary_tid) = resolved.authoritative.get(turn_id).cloned() else {
        return Ok(None);
    };

    let mut fetch_ids = vec![primary_tid.clone()];
    let mut seen: HashSet<String> = HashSet::from([primary_tid.clone()]);
    let state_map = read_state_turn_ids_for_primaries(roost, std::slice::from_ref(&primary_tid))
        .await
        .map_err(map_read_err)?;
    for ids in state_map.into_values() {
        for id in ids {
            let lower = id.to_ascii_lowercase();
            if seen.insert(lower.clone()) {
                fetch_ids.push(lower);
            }
        }
    }
    let perm_map = read_perm_turn_ids_for_assistants(roost, &[turn_id.to_string()])
        .await
        .map_err(map_read_err)?;
    for ids in perm_map.into_values() {
        for id in ids {
            let lower = id.to_ascii_lowercase();
            if seen.insert(lower.clone()) {
                fetch_ids.push(lower);
            }
        }
    }

    let loaded = fetch_roost_turns_batch(roost, fetch_ids, ReadMode::LocalOnly)
        .await
        .map_err(map_read_err)?;
    let primary_sealed = loaded.get(&primary_tid).is_some_and(|t| t.sealed);
    let mut raw_turns: Vec<RawRoostTurn> = loaded.into_values().collect();
    raw_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));

    let opts =
        build_projection_opts(runtime, roost, encrypted, Some(resolved.authoritative)).await?;
    let (projected, _) = reconstruct_roost_entries_detailed_with_options(&raw_turns, &opts);
    Ok(projected
        .into_iter()
        .find(|p| p.primary_turn_id.eq_ignore_ascii_case(&primary_tid))
        .map(|p| (p, primary_sealed)))
}

struct RoostWriteCtx<'a> {
    runtime: &'a LodyClientRuntime,
    ns: &'a Namespace,
    roost: &'a RoostHandle,
    ws: &'a WorkspaceId,
    sid: &'a SessionId,
    encrypted: bool,
}

async fn replace_turn_inner(
    ctx: &RoostWriteCtx<'_>,
    turn_id: &str,
    turn: &Value,
) -> PortResult<()> {
    let RoostWriteCtx {
        runtime,
        ns,
        roost,
        ws,
        sid,
        encrypted,
    } = *ctx;
    validate_bounded_record(turn, "roost turn replacement")?;
    if turn.get("id").and_then(Value::as_str) != Some(turn_id) {
        return Err(invalid_input(format!(
            "Cannot change Roost turn id {turn_id}"
        )));
    }
    if turn.get("timestamp").and_then(Value::as_str).is_none() {
        return Err(invalid_input(format!(
            "Roost turn {turn_id} must include a timestamp"
        )));
    }

    let _meta = ensure_client_roost_index_caught_up(roost, encrypted)
        .await
        .map_err(map_read_err)?;
    let Some((existing, primary_sealed)) =
        load_projected_turn_by_id(runtime, roost, encrypted, turn_id).await?
    else {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("Roost turn {turn_id} not found"),
        ));
    };

    let existing_role = existing.entry.get("role").and_then(Value::as_str);
    let next_role = turn.get("role").and_then(Value::as_str);
    if existing_role != next_role {
        return Err(invalid_input(format!(
            "Cannot change Roost turn role for {turn_id}"
        )));
    }

    let (owner_b64, owner_hex) = load_roost_writer_identity(runtime).await?;
    let is_own_primary = existing.primary_owner_hex.eq_ignore_ascii_case(&owner_hex);
    if !primary_sealed && !is_own_primary {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("Cannot replace unsealed foreign Roost turn {turn_id}"),
        ));
    }

    if encrypted {
        match next_role {
            Some("assistant") => {
                if !is_own_primary {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("Cannot replace foreign encrypted assistant Roost turn {turn_id}"),
                    ));
                }
            }
            Some("user") => {
                if !is_own_primary {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("Cannot replace foreign encrypted user Roost turn {turn_id}"),
                    ));
                }
                if !preserves_immutable_encrypted_user_fields(&existing.primary_entry, turn) {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("Cannot modify immutable encrypted user fields for {turn_id}"),
                    ));
                }
            }
            Some("system") => {
                if !is_own_primary
                    && !is_valid_encrypted_proposal_outcome_update(&existing.primary_entry, turn)
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("Cannot modify immutable encrypted system fields for {turn_id}"),
                    ));
                }
            }
            _ => {
                if !is_own_primary {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("Cannot replace foreign encrypted Roost turn {turn_id}"),
                    ));
                }
            }
        }
    }

    let suffix = random_uuid_v4()?;
    let segment_id = format!(
        "state:{}:{}:{}",
        existing.primary_turn_id.to_ascii_lowercase(),
        owner_hex.to_ascii_lowercase(),
        suffix
    );
    let envelope = build_lody_message_envelope(turn_id, &segment_id, turn);
    let key_b64 = roost_binding_key_b64("message", turn_id, &segment_id);
    atomic_write_and_seal_roost_turn_with_parents(
        ns,
        ws,
        sid,
        &owner_b64,
        &key_b64,
        &envelope,
        Vec::new(),
    )
    .await?;
    Ok(())
}

async fn handle_replace_turn(
    window: &Arc<DesktopWindow>,
    input: ReplaceTurnParams,
) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let (ns, roost, encrypted) = open_roost(window, &ws, &sid).await?;
    let ctx = RoostWriteCtx {
        runtime: window.runtime(),
        ns: &ns,
        roost: &roost,
        ws: &ws,
        sid: &sid,
        encrypted,
    };
    replace_turn_inner(&ctx, &input.turn_id, &input.turn).await?;
    roost_edited(window, &ws, &sid);
    Ok(Value::Null)
}

// ---------------------------------------------------------------------------
// 11. roostRespondPermission
// ---------------------------------------------------------------------------

fn find_pending_permission_tool_call(entry: &Value, request_id: &str) -> bool {
    let Some(items) = entry.get("items").and_then(Value::as_array) else {
        return false;
    };
    items.iter().any(|item| {
        if item.get("type").and_then(Value::as_str) != Some("tool_call") {
            return false;
        }
        let Some(req) = item.get("permissionRequest").and_then(Value::as_object) else {
            return false;
        };
        req.get("requestId").and_then(Value::as_str) == Some(request_id)
            && req.get("outcome").is_none_or(Value::is_null)
    })
}

fn has_permission_request(entry: &Value, request_id: &str) -> bool {
    let Some(items) = entry.get("items").and_then(Value::as_array) else {
        return false;
    };
    items.iter().any(|item| {
        item.get("type").and_then(Value::as_str) == Some("tool_call")
            && item
                .pointer("/permissionRequest/requestId")
                .and_then(Value::as_str)
                == Some(request_id)
    })
}

async fn handle_respond_permission(
    window: &Arc<DesktopWindow>,
    input: RespondPermissionParams,
) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    if input.request_id.trim().is_empty() {
        return Ok(Value::Bool(false));
    }
    validate_bounded_record(&input.outcome, "permission outcome")?;
    if !is_valid_permission_outcome(&input.outcome) {
        return Err(invalid_input("Invalid permission outcome"));
    }

    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let (ns, roost, encrypted) = open_roost(window, &ws, &sid).await?;
    let runtime = window.runtime();

    if encrypted && !has_valid_e2ee_intent(&input.outcome, IntentKind::PermissionResponse) {
        return Err(invalid_input(
            "Encrypted permission response requires a signed e2eeIntent",
        ));
    }

    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted)
        .await
        .map_err(map_read_err)?;

    let mut target_entry: Option<(String, Value)> = None;
    if let Some(ref turn_id) = input.turn_id {
        if let Some((projected, _)) =
            load_projected_turn_by_id(runtime, &roost, encrypted, turn_id).await?
            && projected.entry.get("role").and_then(Value::as_str) == Some("assistant")
        {
            target_entry = Some((turn_id.clone(), projected.entry));
        }
    } else {
        let suppressed = load_suppressed_turn_ids(&roost)
            .await
            .map_err(map_read_err)?;
        let proj_opts = build_projection_opts(runtime, &roost, encrypted, None).await?;
        let empty_loaded = HashMap::new();
        let mut cursor: Option<String> = None;

        'scan: loop {
            let (rows, used_limit) =
                scan_turn_entries(&roost, true, PERMISSION_SCAN_PAGE_SIZE, cursor.as_deref())
                    .await
                    .map_err(map_read_err)?;
            if rows.is_empty() {
                break;
            }
            let exhausted = rows.len() < used_limit;
            let next_cursor = rows.last().map(|(tid, _)| tid.clone());

            let mut page_biz: HashSet<String> = HashSet::new();
            let mut candidates: Vec<(String, Option<String>, Option<String>)> = Vec::new();
            for (tid, info) in rows {
                if info.kind == McTurnKind::Primary
                    && !info.superseded
                    && !suppressed.contains(&tid)
                    && info.role.as_deref() == Some("assistant")
                {
                    if let Some(ref biz) = info.business_id {
                        page_biz.insert(biz.clone());
                    }
                    candidates.push((tid, info.business_id, info.role));
                }
            }

            if !candidates.is_empty() {
                let resolved = resolve_authoritative_primary_turn_ids(
                    &roost,
                    &page_biz,
                    &empty_loaded,
                    &proj_opts,
                )
                .await
                .map_err(map_read_err)?;
                let filtered: Vec<(String, Option<String>, Option<String>)> = candidates
                    .into_iter()
                    .filter(|(tid, biz, _)| {
                        if resolved.superseded_turn_ids.contains(tid) {
                            return false;
                        }
                        if let Some(b) = biz {
                            if resolved.eliminated_business_ids.contains(b) {
                                return false;
                            }
                            if let Some(auth) = resolved.authoritative.get(b)
                                && !auth.eq_ignore_ascii_case(tid)
                            {
                                return false;
                            }
                        }
                        true
                    })
                    .collect();

                let projected = hydrate_and_project_primaries(
                    runtime,
                    &roost,
                    encrypted,
                    &filtered,
                    resolved.authoritative,
                )
                .await?;
                for item in projected.into_iter().rev() {
                    if has_permission_request(&item.entry, &input.request_id)
                        && let Some(id) = item.business_id.or_else(|| {
                            item.entry
                                .get("id")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                        })
                    {
                        target_entry = Some((id, item.entry));
                        break 'scan;
                    }
                }
            }

            if exhausted || next_cursor == cursor {
                break;
            }
            cursor = next_cursor;
        }
    }

    let Some((assistant_id, entry)) = target_entry else {
        return Ok(Value::Bool(false));
    };
    if !find_pending_permission_tool_call(&entry, &input.request_id) {
        return Ok(Value::Bool(false));
    }

    let (owner_b64, owner_hex) = load_roost_writer_identity(runtime).await?;
    let segment_id = format!("response:{}", owner_hex.to_ascii_lowercase());
    let envelope = build_permission_response_envelope(
        &input.request_id,
        &owner_hex,
        &assistant_id,
        &input.outcome,
    );
    let key_b64 = roost_binding_key_b64("permission_response", &input.request_id, &segment_id);
    atomic_write_and_seal_roost_turn_with_parents(
        &ns,
        &ws,
        &sid,
        &owner_b64,
        &key_b64,
        &envelope,
        Vec::new(),
    )
    .await?;
    roost_edited(window, &ws, &sid);
    Ok(Value::Bool(true))
}

// ---------------------------------------------------------------------------
// 12. roostApplyHistoryAction
// ---------------------------------------------------------------------------

async fn handle_apply_history_action(
    window: &Arc<DesktopWindow>,
    input: ApplyHistoryActionParams,
) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    validate_bounded_record(&input.action, "roost history action")?;

    let action_obj = input
        .action
        .as_object()
        .ok_or_else(|| invalid_input("history action must be an object"))?;
    let kind = action_obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input("history action requires kind"))?;

    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    let (ns, roost, encrypted) = open_roost(window, &ws, &sid).await?;
    let runtime = window.runtime();

    let _meta = ensure_client_roost_index_caught_up(&roost, encrypted)
        .await
        .map_err(map_read_err)?;

    let plan = match kind {
        "user-status" => {
            let turn_id = action_obj
                .get("turnId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid_input("user-status action requires turnId"))?;
            let existing = load_projected_turn_by_id(runtime, &roost, encrypted, turn_id)
                .await?
                .map(|(p, _)| p.entry);
            plan_user_status_action(existing.as_ref(), action_obj)?
        }
        "bot-action-resolved" => {
            let turn_id = action_obj
                .get("turnId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid_input("bot-action-resolved requires turnId"))?;
            let existing = load_projected_turn_by_id(runtime, &roost, encrypted, turn_id)
                .await?
                .map(|(p, _)| p.entry);
            plan_bot_action_resolved(existing.as_ref(), action_obj)?
        }
        "bot-output" => {
            let existing = if let Some(turn_id) = action_obj
                .get("turnId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                load_projected_turn_by_id(runtime, &roost, encrypted, turn_id)
                    .await?
                    .map(|(p, _)| p.entry)
            } else {
                let all = read_all_projected_entries(window, &ws, &sid).await?;
                all.into_iter().rev().map(|p| p.entry).find(|e| {
                    e.get("role").and_then(Value::as_str) == Some("assistant")
                        && e.get("finished").and_then(Value::as_bool) != Some(true)
                        && e.get("endedAt").and_then(Value::as_f64).is_none()
                })
            };
            plan_bot_output_action(existing.as_ref(), action_obj)?
        }
        "upsert-turn" => {
            let turn = action_obj
                .get("turn")
                .ok_or_else(|| invalid_input("upsert-turn requires turn"))?;
            validate_bounded_record(turn, "upsert-turn")?;
            let turn_id = turn
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty() && s.trim() == *s)
                .ok_or_else(|| invalid_input("upsert-turn requires valid turn.id"))?;
            let existing = load_projected_turn_by_id(runtime, &roost, encrypted, turn_id).await?;
            if existing.is_some() {
                PlannedHistoryAction::ReplaceTurn {
                    turn_id: turn_id.to_string(),
                    turn: turn.clone(),
                }
            } else {
                PlannedHistoryAction::AppendPrimary {
                    turn_id: turn_id.to_string(),
                    turn: turn.clone(),
                }
            }
        }
        _ => {
            return Err(PortError::capability_unavailable(&format!(
                "desktopWorkspace.roostApplyHistoryAction:{kind}"
            )));
        }
    };

    match plan {
        PlannedHistoryAction::NoOp { matched } => Ok(json!({ "matched": matched })),
        PlannedHistoryAction::ReplaceTurn { turn_id, turn } => {
            let ctx = RoostWriteCtx {
                runtime,
                ns: &ns,
                roost: &roost,
                ws: &ws,
                sid: &sid,
                encrypted,
            };
            replace_turn_inner(&ctx, &turn_id, &turn).await?;
            roost_edited(window, &ws, &sid);
            Ok(json!({ "matched": true }))
        }
        PlannedHistoryAction::AppendPrimary { turn_id, turn } => {
            if encrypted
                && turn.get("role").and_then(Value::as_str) == Some("user")
                && !has_valid_e2ee_intent(&turn, IntentKind::MemberMessage)
            {
                return Err(invalid_input(
                    "Encrypted user turn requires a signed e2eeIntent",
                ));
            }
            if turn.get("role").and_then(Value::as_str) == Some("user") {
                require_own_user_turn(window, &ws, &turn).await?;
            }
            let (owner_b64, _) = load_roost_writer_identity(runtime).await?;
            let envelope = build_lody_message_envelope(&turn_id, "primary", &turn);
            let key_b64 = roost_binding_key_b64("message", &turn_id, "primary");
            atomic_write_and_seal_roost_turn(&ns, &ws, &sid, &owner_b64, &key_b64, &envelope)
                .await?;
            roost_edited(window, &ws, &sid);
            Ok(json!({ "matched": true }))
        }
    }
}

// ---------------------------------------------------------------------------
// 13-14. roostSync & roostSyncState
// ---------------------------------------------------------------------------

async fn sync_roost_room_bounded(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    pull_only: bool,
    timeout_ms: u64,
) -> bool {
    if runtime.is_workspace_receive_halted(ws) {
        return false;
    }
    if !runtime.namespace_has_remote(ws) {
        return true;
    }
    let room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
    let remote_id = runtime.effective_remote_id_for(ws);
    let dur = Duration::from_millis(timeout_ms.clamp(1, MAX_SYNC_TIMEOUT_MS));
    match tokio::time::timeout(
        dur,
        ns.sync_rooms(vec![room], remote_id.as_deref(), pull_only),
    )
    .await
    {
        Ok(Ok(report)) => report.blocked_rooms == 0 && !runtime.is_workspace_receive_halted(ws),
        _ => false,
    }
}

async fn handle_sync(window: &Arc<DesktopWindow>, input: SyncParams) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    window.require_attached(&ws)?;
    let runtime = window.runtime();
    if runtime.is_workspace_receive_halted(&ws) {
        return Ok(Value::Bool(false));
    }
    if !runtime.namespace_has_remote(&ws) {
        return Ok(Value::Bool(true));
    }
    let ns = runtime.open_namespace(&ws).await?;
    let roost = ns.roost(session_roost_id(&ws, &sid));
    ensure_roost_room(&roost).await?;
    let ok = sync_roost_room_bounded(
        runtime,
        &ns,
        &ws,
        &sid,
        input.pull_only.unwrap_or(false),
        input.timeout_ms.unwrap_or(DEFAULT_SYNC_TIMEOUT_MS),
    )
    .await;
    Ok(Value::Bool(ok))
}

async fn handle_sync_state(window: &Arc<DesktopWindow>, input: SessionTarget) -> PortResult<Value> {
    validate_workspace_id(&input.workspace_id)?;
    validate_roost_session_id(&input.session_id)?;
    let ws = WorkspaceId(input.workspace_id);
    let sid = SessionId(input.session_id);
    window.require_attached(&ws)?;
    let runtime = window.runtime();
    check_not_halted(runtime, &ws)?;

    if !runtime.namespace_has_remote(&ws) {
        return Ok(json!({ "source": "streams", "phase": "ready" }));
    }
    let remote_id = runtime.effective_remote_id_for(&ws);
    let ns = runtime.open_namespace(&ws).await?;
    let statuses = ns
        .remote_status(remote_id.as_deref())
        .await
        .unwrap_or_default();
    check_not_halted(runtime, &ws)?;

    if statuses.is_empty() {
        return Ok(json!({ "source": "streams", "phase": "retrying" }));
    }

    let stream_id = session_roost_id(&ws, &sid);
    let read_only = runtime.role_policy_for(&ws) == WorkspaceRolePolicy::ReadOnlyRole;
    for status in &statuses {
        if status.paused || status.health == RemoteHealthState::Paused {
            return Ok(json!({ "source": "streams", "phase": "retrying" }));
        }
        let stream_blocks: Vec<_> = status
            .blocked_rooms
            .iter()
            .filter(|b| b.room.kind == RoomKind::RoostStream && b.room.id == stream_id)
            .collect();
        if !stream_blocks.is_empty() {
            let permanently_refused = stream_blocks.iter().any(|b| {
                b.kind == ProtectFailureKind::InvalidFrame
                    || (b.direction == BlockedDirection::Seal
                        && b.kind == ProtectFailureKind::Unauthorized
                        && read_only)
            });
            if permanently_refused || status.health == RemoteHealthState::WriteDenied {
                return Ok(json!({
                    "source": "streams",
                    "phase": "refused",
                    "httpStatus": 403,
                    "writeBlocked": true,
                }));
            }
            return Ok(json!({ "source": "streams", "phase": "retrying" }));
        }
        if status.health == RemoteHealthState::WriteDenied {
            return Ok(json!({
                "source": "streams",
                "phase": "refused",
                "httpStatus": 403,
                "writeBlocked": true,
            }));
        }
        if matches!(
            status.health,
            RemoteHealthState::AuthRequired | RemoteHealthState::Retrying
        ) || (status.health == RemoteHealthState::ProtectionBlocked
            && status.blocked_rooms.is_empty())
        {
            return Ok(json!({ "source": "streams", "phase": "retrying" }));
        }
        if status.health == RemoteHealthState::CatchingUp {
            return Ok(json!({ "source": "streams", "phase": "syncing" }));
        }
    }

    Ok(json!({ "source": "streams", "phase": "ready" }))
}
