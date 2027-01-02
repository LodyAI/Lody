//! Roost Session history: observation, reads, user turns, permission replies, and history actions.
//!
//! Serves the `nativeWorkspaceMeta.roost*` contract from
//! `packages/shared/src/native-workspace-meta-ipc.ts` directly over `LodyClientRuntime`
//! (`open_namespace`, `Namespace::roost`, `sync_rooms`), with no history replica in Electron Main
//! or the renderer.

#[path = "roost_anchor.rs"]
mod anchor;
#[path = "roost_cold.rs"]
mod cold;
#[path = "roost_next.rs"]
mod next;
#[path = "roost_next_search.rs"]
mod next_search;
#[path = "roost_projection.rs"]
mod projection;
#[cfg(test)]
#[path = "roost_tests.rs"]
mod tests;

pub use next::{NextPrimary, NextRoostPage};

/// Outcome of a canonical Roost `session/upsertTurn` write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NextRoostUpsertTurnResult {
    pub turn_id: String,
    pub matched: bool,
    pub created: bool,
}

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use lody_core::IntentKind;
use lody_mobile_projection::roost_history::{
    ProjectedRoostEntry, RoostProjectionOptions, is_valid_encrypted_proposal_outcome_update,
    preserves_immutable_encrypted_user_fields,
};
use lody_ports::{
    DataPlaneRoom, PortError, PortErrorKind, PortResult, SessionId, UserId, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    BlockedDirection, ProtectFailureKind, RemoteHealthState, RepoError, RoomKey, RoomKind,
    RoomUploadFailureKind, RoostQuery, WireValue,
};
use loro_repo_client::{ClientError, Namespace, Observed, ReadMode, RoostHandle};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use self::projection::{
    PlannedHistoryAction, SESSION_HISTORY_READ_MAX_PAGE, build_directory_row,
    build_history_metadata, has_valid_e2ee_intent, invalid_input, is_valid_permission_outcome,
    json_value_equal, plan_bot_action_resolved, plan_bot_output_action, plan_user_status_action,
    select_turn_output, strip_mutable_user_turn_fields, validate_bounded_record,
    validate_roost_session_id, validate_workspace_id,
};
use super::access::{AuthorizedSession, SessionAccess};
use super::{DesktopChannel, DesktopWindow, ObservationId, elapsed_ms, params, unsupported};
use crate::error::{map_client_err, push_rooms};
use crate::port::WorkspaceRolePolicy;
use crate::rooms::{json_from_wire_value, session_doc_id, session_roost_id};
use crate::roost_index_client::{
    MC_IDX_SUPP_TABLE, McTurnIndex, StepOutcome, advance_index_step_for_mode,
    ensure_client_roost_index_caught_up, read_biz_entries_batch,
    resolve_authoritative_primary_turn_ids, scan_all_turn_entries, scan_turn_entries,
};
use crate::roost_turns::{
    RoostPrimary, authoritative_primaries, authoritative_turn_id, project_entries, read_entries,
    read_entry_turns,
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
const MAX_INLINE_TURN_BYTES: usize = 64 * 1024;
const PERMISSION_SCAN_PAGE_SIZE: usize = 40;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ObserveParams {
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
    direction: PageDirection,
    cursor: Option<String>,
    limit: usize,
    append_turn_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadTurnsParams {
    turn_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompareTurnOrderParams {
    left_turn_id: String,
    right_turn_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadTurnOutputParams {
    user_turn_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserTurnParams {
    entry: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplaceTurnParams {
    turn_id: String,
    turn: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RespondPermissionParams {
    request_id: String,
    outcome: Value,
    turn_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyHistoryActionParams {
    action: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncParams {
    pull_only: Option<bool>,
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveLocalAttachmentParams {
    turn_id: String,
    #[serde(default)]
    item_index: Option<usize>,
    kind: String,
    machine_id: String,
    file_name: String,
    mime_type: String,
    size_bytes: u64,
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
        | "resolveLocalAttachment"
        | "roostSync"
        | "roostSyncState" => SessionAccess::Read,
        "roostAcceptUserTurn"
        | "roostReplaceTurn"
        | "roostRespondPermission"
        | "roostApplyHistoryAction" => SessionAccess::Write,
        _ => return Err(unsupported(action)),
    };

    let (ws, sid) = extract_and_validate_target(&payload)?;
    let session = window.authorize_roost_session(ws, sid, access).await?;
    execute_authorized(window, &session, action, payload)
        .await
        .map_err(map_read_err)
}

async fn execute_authorized(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
    action: &str,
    payload: Value,
) -> Result<Value, RoostReadError> {
    match action {
        "roostObserve" => handle_observe(window, session, params(payload)?).await,
        "roostReadPage" => handle_read_page(window, session, params(payload)?).await,
        "roostReadTurns" => handle_read_turns(window, session, params(payload)?).await,
        "roostReadSnapshot" => handle_read_snapshot(window, session).await,
        "roostReadMetadata" => handle_read_metadata(window, session).await,
        "roostCount" => handle_count(window, session).await,
        "roostCompareTurnOrder" => {
            handle_compare_turn_order(window, session, params(payload)?).await
        }
        "roostReadTurnOutput" => handle_read_turn_output(window, session, params(payload)?).await,
        "roostAcceptUserTurn" => handle_accept_user_turn(window, session, params(payload)?).await,
        "roostLookupUserTurn" => handle_lookup_user_turn(window, session, params(payload)?).await,
        "roostReplaceTurn" => handle_replace_turn(window, session, params(payload)?).await,
        "roostRespondPermission" => {
            handle_respond_permission(window, session, params(payload)?).await
        }
        "roostApplyHistoryAction" => {
            handle_apply_history_action(window, session, params(payload)?).await
        }
        "roostSync" => handle_sync(window, session, params(payload)?).await,
        "roostSyncState" => handle_sync_state(window, session).await,
        "resolveLocalAttachment" => {
            handle_resolve_local_attachment(window, session, params(payload)?).await
        }
        _ => Err(unsupported(action).into()),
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
        WorkspaceSecurityMode::Unknown => Err(PortError::with_code(
            lody_ports::ErrorCode::E2eeWorkspaceLocked,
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

/// One chat whose Roost room exists locally.
struct OpenRoost<'a> {
    window: &'a DesktopWindow,
    session: &'a AuthorizedSession,
    ns: Namespace,
    roost: RoostHandle,
    encrypted: bool,
}

// A long cold read can commit many event pages. Two readers racing through
// those pages can exhaust the bounded CAS retries even without an edit. Share
// only the local index writer slot. Each caller still checks its own access,
// reads the committed cursor, and projects its own requested turns.
type IndexKey = (usize, String, String);
type IndexWriters = parking_lot::Mutex<HashMap<IndexKey, Weak<IndexWriter>>>;

struct IndexWriter {
    key: IndexKey,
    lock: tokio::sync::Mutex<()>,
}

impl IndexWriter {
    fn registry() -> &'static IndexWriters {
        static WRITERS: OnceLock<IndexWriters> = OnceLock::new();
        WRITERS.get_or_init(Default::default)
    }

    fn acquire(open: &OpenRoost<'_>) -> Arc<Self> {
        let key = (
            Arc::as_ptr(open.window.runtime().repo_client()) as usize,
            open.ns.id().to_owned(),
            open.roost.id().to_owned(),
        );
        let mut writers = Self::registry().lock();
        if let Some(writer) = writers.get(&key).and_then(Weak::upgrade) {
            return writer;
        }
        let writer = Arc::new(Self {
            key: key.clone(),
            lock: tokio::sync::Mutex::new(()),
        });
        writers.insert(key, Arc::downgrade(&writer));
        writer
    }
}

impl Drop for IndexWriter {
    fn drop(&mut self) {
        let mut writers = Self::registry().lock();
        if writers
            .get(&self.key)
            .is_some_and(|old| std::ptr::eq(old.as_ptr(), self))
        {
            writers.remove(&self.key);
        }
    }
}

async fn open_roost<'a>(
    window: &'a DesktopWindow,
    session: &'a AuthorizedSession,
) -> PortResult<OpenRoost<'a>> {
    let ws = session.workspace_id();
    window.require_attached(ws)?;
    let runtime = window.runtime();
    check_not_halted(runtime, ws)?;
    let encrypted = workspace_encrypted(runtime, ws)?;
    let ns = runtime.open_namespace(ws).await?;
    let roost = ns.roost(session_roost_id(ws, session.session_id()));
    ensure_roost_room(&roost).await?;
    Ok(OpenRoost {
        window,
        session,
        ns,
        roost,
        encrypted,
    })
}

impl OpenRoost<'_> {
    /// Brings the index up to the local turns. Every read of entries needs this first.
    async fn catch_up(&self) -> Result<(), RoostReadError> {
        let writer = IndexWriter::acquire(self);
        let closed = self.window.closed_token();
        let _index = tokio::select! {
            biased;
            () = closed.cancelled() => {
                return Err(PortError::new(PortErrorKind::Unavailable, "desktop window closed").into());
            }
            guard = writer.lock.lock() => guard,
        };
        let ws = self.session.workspace_id();
        self.window.require_attached(ws)?;
        check_not_halted(self.window.runtime(), ws)?;
        if workspace_encrypted(self.window.runtime(), ws)? != self.encrypted {
            return Err(PortError::new(PortErrorKind::Forbidden, "workspace mode changed").into());
        }
        lody_telemetry::tracing::debug!("Desktop Roost index catch-up");
        ensure_client_roost_index_caught_up(&self.roost, self.encrypted).await?;
        Ok(())
    }

    /// Advances the derived index by at most `max_events` under the shared
    /// `IndexWriter` guard, yielding between committed pages and stopping
    /// promptly when `cancel` or window closure fires.
    async fn catch_up_step(
        &self,
        target: u64,
        max_events: usize,
        allow_reset: bool,
        cancel: &CancellationToken,
    ) -> Result<StepOutcome, RoostReadError> {
        let writer = IndexWriter::acquire(self);
        let closed = self.window.closed_token();
        let _index = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                return Err(PortError::new(PortErrorKind::Conflict, "cloud_roost_changed").into());
            }
            () = closed.cancelled() => {
                return Err(PortError::new(PortErrorKind::Unavailable, "desktop window closed").into());
            }
            guard = writer.lock.lock() => guard,
        };
        let ws = self.session.workspace_id();
        self.window.require_attached(ws)?;
        check_not_halted(self.window.runtime(), ws)?;
        if workspace_encrypted(self.window.runtime(), ws)? != self.encrypted {
            return Err(PortError::new(PortErrorKind::Forbidden, "workspace mode changed").into());
        }
        if cancel.is_cancelled() {
            return Err(PortError::new(PortErrorKind::Conflict, "cloud_roost_changed").into());
        }
        lody_telemetry::tracing::debug!(
            target,
            max_events,
            allow_reset,
            "Desktop Roost bounded index step"
        );
        advance_index_step_for_mode(
            &self.roost,
            target,
            self.encrypted,
            max_events,
            allow_reset,
            cancel,
        )
        .await
    }

    async fn projection_options(&self) -> Result<RoostProjectionOptions, RoostReadError> {
        let local_owner_hex = load_roost_writer_identity(self.window.runtime())
            .await
            .ok()
            .map(|(_, hex)| hex);
        let suppressed_turn_ids = crate::owed_dispatch::load_hidden_suppressed_turn_ids(
            &self.roost,
            local_owner_hex.as_deref(),
        )
        .await?;
        Ok(RoostProjectionOptions {
            encrypted: self.encrypted,
            local_owner_hex,
            suppressed_turn_ids,
            authoritative_primary_by_business_id: None,
        })
    }

    async fn all_entries(&self) -> Result<Vec<Value>, RoostReadError> {
        let opts = self.projection_options().await?;
        let rows = scan_all_turn_entries(&self.roost).await?;
        let primaries = authoritative_primaries(&self.roost, rows, &opts)
            .await?
            .into_iter()
            .map(roost_primary)
            .collect();
        Ok(read_entries(&self.roost, primaries, &opts)
            .await?
            .into_iter()
            .map(|p| p.entry)
            .collect())
    }

    /// The entry `turn_id`, and whether its primary turn is sealed.
    async fn entry_by_id(
        &self,
        turn_id: &str,
    ) -> Result<Option<(ProjectedRoostEntry, bool)>, RoostReadError> {
        let opts = self.projection_options().await?;
        let Some(primary_tid) = authoritative_turn_id(&self.roost, turn_id, &opts).await? else {
            return Ok(None);
        };
        let primary = RoostPrimary::new(primary_tid.clone(), Some(turn_id.to_string()))
            .with_permissions(true);
        let entries =
            read_entry_turns(&self.roost, vec![primary], &opts.suppressed_turn_ids).await?;
        let primary_sealed = entries
            .iter()
            .flat_map(|entry| &entry.turns)
            .any(|turn| turn.turn_id == primary_tid && turn.sealed);
        Ok(project_entries(entries, &opts)
            .into_iter()
            .next()
            .map(|p| (p, primary_sealed)))
    }

    /// Tells other readers of this chat that this window changed it.
    fn edited(&self) {
        let session_id = self.session.session_id().0.clone();
        self.window.edited(
            self.session.workspace_id(),
            DataPlaneRoom::RoostStream { session_id },
        );
    }
}

fn roost_primary((turn_id, info): (String, McTurnIndex)) -> RoostPrimary {
    let is_assistant = info.role.as_deref() == Some("assistant");
    RoostPrimary::new(turn_id, info.business_id).with_permissions(is_assistant)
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

async fn decode_page_cursor(
    roost: &RoostHandle,
    opts: &RoostProjectionOptions,
    cursor: Option<&str>,
) -> Result<String, RoostReadError> {
    let cursor = cursor.ok_or_else(|| invalid_input("Roost history page cursor is required"))?;
    if is_hex_bytes(cursor, 16) {
        return Ok(cursor.to_ascii_lowercase());
    }
    if let Some(business_id) = cursor.strip_prefix("id:")
        && !business_id.is_empty()
        && let Some(turn_id) = authoritative_turn_id(roost, business_id, opts).await?
    {
        return Ok(turn_id);
    }
    Err(invalid_input("Roost history page cursor is stale or unknown").into())
}

// ---------------------------------------------------------------------------
// 1. roostObserve
// ---------------------------------------------------------------------------

async fn handle_observe(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
    input: ObserveParams,
) -> Result<Value, RoostReadError> {
    let clock = window.runtime().clock();
    let start_ms = clock.now_epoch_ms().as_i64();
    let obs_id = ObservationId::parse(&input.observation_id)?;
    let OpenRoost {
        ns: _ns,
        roost,
        encrypted,
        ..
    } = open_roost(window, session).await?;
    let open_ms = elapsed_ms(start_ms, clock.now_epoch_ms().as_i64());

    let guard = window.register_observation(obs_id.clone())?;
    let cancel = guard.token().clone();

    let first_start_ms = clock.now_epoch_ms().as_i64();
    let mut obs = roost.observe(RoostQuery::Changes, true);
    let first = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "desktop window closed",
            )
            .into());
        }
        ev = obs.next() => ev,
    };
    let first_event_ms = elapsed_ms(first_start_ms, clock.now_epoch_ms().as_i64());
    let initial_cursor = match first {
        Some(Observed::Snapshot(val)) | Some(Observed::Delta(val)) => {
            json_from_wire_value(WireValue(val))
                .ok()
                .as_ref()
                .and_then(parse_roost_obs_cursor_value)
        }
        Some(Observed::Invalidated) | None => {
            lody_telemetry::tracing::debug!(
                workspace_id = %session.workspace_id().0,
                session_id = %session.session_id().0,
                obs_id = %obs_id.as_str(),
                open_ms,
                first_event_ms,
                "roost observation invalidated on initial attach"
            );
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "native_roost_observation_invalidated",
            )
            .into());
        }
    };

    if cancel.is_cancelled() {
        return Err(PortError::new(PortErrorKind::Unavailable, "desktop window closed").into());
    }

    lody_telemetry::tracing::debug!(
        workspace_id = %session.workspace_id().0,
        session_id = %session.session_id().0,
        obs_id = %obs_id.as_str(),
        encrypted,
        open_ms,
        first_event_ms,
        initial_cursor = initial_cursor.unwrap_or(0),
        has_initial_cursor = initial_cursor.is_some(),
        "roost observation attached"
    );

    let win = Arc::clone(window);
    let ws = session.workspace_id().clone();
    let sid_log = session.session_id().0.clone();
    let target = (ws.clone(), session_doc_id(session.session_id()));
    let allowed = move |window: Arc<DesktopWindow>| {
        let (ws, doc_id) = target.clone();
        async move {
            window
                .authorize_session(&ws, &doc_id, SessionAccess::Read)
                .await
        }
    };
    window.spawn_observation_while_allowed(guard, DesktopChannel::Roost, allowed, async move {
        let mut last_cursor = initial_cursor;
        while let Some(ev) = obs.next().await {
            if !win.runtime().is_workspace_connected(&ws)
                || win.runtime().is_workspace_receive_halted(&ws)
            {
                let reason = if win.runtime().is_workspace_receive_halted(&ws) {
                    "receive_halted"
                } else {
                    "workspace_disconnected"
                };
                lody_telemetry::tracing::debug!(
                    workspace_id = %ws.0,
                    session_id = %sid_log,
                    obs_id = %obs_id.as_str(),
                    reason,
                    "roost observation invalidated"
                );
                push_invalidated(&win, obs_id.as_str());
                return;
            }
            match ev {
                Observed::Invalidated => {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %ws.0,
                        session_id = %sid_log,
                        obs_id = %obs_id.as_str(),
                        reason = "repo_invalidated",
                        "roost observation invalidated"
                    );
                    push_invalidated(&win, obs_id.as_str());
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
                        win.push(DesktopChannel::Roost, obs_id.as_str(), event);
                    }
                }
            }
        }
        lody_telemetry::tracing::debug!(
            workspace_id = %ws.0,
            session_id = %sid_log,
            obs_id = %obs_id.as_str(),
            reason = "stream_closed",
            "roost observation invalidated"
        );
        push_invalidated(&win, obs_id.as_str());
    });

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
    let Some(events) = root
        .get("events")
        .and_then(Value::as_array)
        .filter(|events| !events.is_empty())
    else {
        return (target_cursor, Some(json!({ "kind": "structure" })));
    };

    let number = |v: &Value| v.as_u64().or_else(|| v.as_str()?.parse::<u64>().ok());
    let last_loaded_cursor = events
        .last()
        .and_then(|e| e.get("cursor"))
        .and_then(number)
        .unwrap_or(target_cursor);
    let next_cursor = last_loaded_cursor.max(target_cursor);

    if events.len() >= OBSERVE_EVENTS_LIMIT || last_loaded_cursor < target_cursor {
        return (next_cursor, Some(json!({ "kind": "structure" })));
    }

    let mut by_turn: HashMap<String, bool> = HashMap::new();
    for (i, ev) in events.iter().enumerate() {
        // Only advertise exact ids when we can account for the entire interval.
        if ev.get("cursor").and_then(number) != after_cursor.checked_add(i as u64 + 1) {
            return (next_cursor, Some(json!({ "kind": "structure" })));
        }
        let change = ev.get("change").unwrap_or(ev);
        match change.get("kind").and_then(Value::as_str) {
            Some("changed") => {}
            Some("rejected") => continue,
            // Ordinary derived index writes do not edit messages. Suppression
            // can hide or reveal a primary anywhere in the loaded history.
            Some("index_changed")
                if change
                    .get("table")
                    .and_then(Value::as_str)
                    .is_some_and(|table| table != MC_IDX_SUPP_TABLE) =>
            {
                continue;
            }
            _ => return (next_cursor, Some(json!({ "kind": "structure" }))),
        }
        let Some(turn_id) = change
            .get("turn_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return (next_cursor, Some(json!({ "kind": "structure" })));
        };
        let Some(seq) = change.get("seq").and_then(number) else {
            return (next_cursor, Some(json!({ "kind": "structure" })));
        };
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

    let mut structural = false;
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
        let Some(business_id) = meta
            .get("businessId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return (next_cursor, Some(json!({ "kind": "structure" })));
        };
        let Some(segment_id) = meta.get("segmentId").and_then(Value::as_str) else {
            return (next_cursor, Some(json!({ "kind": "structure" })));
        };

        match kind {
            "supersession" => return (next_cursor, Some(json!({ "kind": "structure" }))),
            "message" => {
                if segment_id == "primary" || segment_id.starts_with("primary:") {
                    structural |= has_create;
                } else if !segment_id.starts_with("state:") {
                    return (next_cursor, Some(json!({ "kind": "structure" })));
                }
                if changed_seen.insert(business_id.to_string()) {
                    changed_ids.push(business_id.to_string());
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
        let kind = if structural { "structure" } else { "changed" };
        (
            next_cursor,
            Some(json!({ "kind": kind, "ids": changed_ids })),
        )
    }
}

// ---------------------------------------------------------------------------
// 2. roostReadPage
// ---------------------------------------------------------------------------

async fn handle_read_page(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
    input: ReadPageParams,
) -> Result<Value, RoostReadError> {
    if input.limit == 0 || input.limit > SESSION_HISTORY_READ_MAX_PAGE {
        return Err(invalid_input("Roost history page limit out of range").into());
    }
    let clock = window.runtime().clock();
    let start_ms = clock.now_epoch_ms().as_i64();
    let open = open_roost(window, session).await?;
    let open_ms = elapsed_ms(start_ms, clock.now_epoch_ms().as_i64());
    let catch_up_start_ms = clock.now_epoch_ms().as_i64();
    open.catch_up().await?;
    let catch_up_ms = elapsed_ms(catch_up_start_ms, clock.now_epoch_ms().as_i64());
    let roost = &open.roost;
    let opts = open.projection_options().await?;

    let scan_start_ms = clock.now_epoch_ms().as_i64();
    let cursor = input.cursor.as_deref();
    let (reverse, mut scan_cursor) = match input.direction {
        PageDirection::Latest => (true, None),
        PageDirection::Older => (true, Some(decode_page_cursor(roost, &opts, cursor).await?)),
        PageDirection::Oldest => (false, None),
        PageDirection::Newer => (false, Some(decode_page_cursor(roost, &opts, cursor).await?)),
    };

    let target = input.limit;
    let append =
        input.direction == PageDirection::Latest && target == 2 && input.append_turn_id.is_some();
    let scan_batch = target
        .saturating_mul(2)
        .clamp(SCAN_BATCH_MIN, SCAN_BATCH_MAX);
    let mut kept: Vec<RoostPrimary> = Vec::with_capacity(target + 1);
    let mut scan_rounds: usize = 0;
    let mut raw_rows: usize = 0;
    loop {
        scan_rounds += 1;
        // An append usually needs just three primary rows (the anchor,
        // the new turn and one older row). Widen for interleaved patches.
        let limit = if append && scan_rounds == 1 {
            8
        } else {
            scan_batch
        };
        let (rows, used_limit) =
            scan_turn_entries(roost, reverse, limit, scan_cursor.as_deref()).await?;
        raw_rows += rows.len();
        let exhausted = rows.len() < used_limit;
        let next_cursor = rows.last().map(|(tid, _)| tid.clone());
        kept.extend(
            authoritative_primaries(roost, rows, &opts)
                .await?
                .into_iter()
                .map(roost_primary),
        );
        if kept.len() > target || exhausted || next_cursor == scan_cursor {
            break;
        }
        scan_cursor = next_cursor;
    }
    let scan_ms = elapsed_ms(scan_start_ms, clock.now_epoch_ms().as_i64());

    let has_more = kept.len() > target;
    kept.truncate(target);
    if reverse {
        kept.reverse();
    }

    let oldest_turn_id = kept.first().map(|p| p.turn_id.clone());
    let newest_turn_id = kept.last().map(|p| p.turn_id.clone());

    // A live append needs the previous tail as an anchor and one complete
    // body. Project that body with the same permissions as roostReadTurns.
    let append_id = input
        .append_turn_id
        .as_deref()
        .filter(|id| append && kept.last().and_then(|p| p.business_id.as_deref()) == Some(*id));
    if append_id.is_some()
        && let Some(newest) = kept.pop()
    {
        kept.push(newest.with_permissions(true));
    }
    let project_start_ms = clock.now_epoch_ms().as_i64();
    let projected = read_entries(roost, kept, &opts).await?;

    let rows: Vec<Value> = projected
        .iter()
        .map(|item| build_directory_row(None, &item.entry, Some(&item.primary_turn_id)))
        .collect();
    let project_ms = elapsed_ms(project_start_ms, clock.now_epoch_ms().as_i64());
    lody_telemetry::tracing::debug!(
        workspace_id = %session.workspace_id().0,
        session_id = %session.session_id().0,
        direction = ?input.direction,
        limit = input.limit,
        encrypted = open.encrypted,
        open_ms,
        catch_up_ms,
        scan_ms,
        project_ms,
        duration_ms = elapsed_ms(start_ms, clock.now_epoch_ms().as_i64()),
        scan_rounds,
        raw_rows,
        rows_returned = rows.len(),
        has_more,
        "roost read page completed"
    );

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
        let mut page = json!({
            "rows": rows,
            "hasMoreOlder": cursor.is_some(),
            "cursor": cursor,
        });
        if let Some(id) = append_id
            && let Some(newest) = projected.into_iter().next_back()
            && newest.entry.get("id").and_then(Value::as_str) == Some(id)
        {
            // Limit the extra IPC payload even for a single very large turn.
            // The regular body reader handles these and older hosts.
            let mut budget = vec![0; MAX_INLINE_TURN_BYTES];
            if serde_json::to_writer(&mut budget[..], &newest.entry).is_ok() {
                crate::util::json_set(&mut page, "appendTurn", newest.entry)?;
            }
        }
        Ok(page)
    }
}

// ---------------------------------------------------------------------------
// 3. roostReadTurns
// ---------------------------------------------------------------------------

async fn handle_read_turns(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
    input: ReadTurnsParams,
) -> Result<Value, RoostReadError> {
    if input.turn_ids.len() > 256 {
        return Err(invalid_input("too many turnIds").into());
    }
    if input.turn_ids.is_empty() {
        return Ok(json!([]));
    }
    let open = open_roost(window, session).await?;
    open.catch_up().await?;
    let opts = open.projection_options().await?;
    let unique_ids: HashSet<String> = input.turn_ids.iter().cloned().collect();
    let resolved =
        resolve_authoritative_primary_turn_ids(&open.roost, &unique_ids, &HashMap::new(), &opts)
            .await?;
    let primaries = resolved
        .authoritative
        .into_iter()
        .map(|(biz, tid)| RoostPrimary::new(tid, Some(biz)).with_permissions(true))
        .collect();
    let projected = read_entries(&open.roost, primaries, &opts).await?;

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

fn matches_local_attachment(item: &Value, input: &ResolveLocalAttachmentParams) -> Option<Value> {
    if item.get("type").and_then(Value::as_str) != Some("local_attachment") {
        return None;
    }
    let kind = item.get("kind").and_then(Value::as_str)?;
    if kind != input.kind || !matches!(kind, "file" | "image") {
        return None;
    }
    let machine_id = item
        .get("machineId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())?;
    let path = item
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())?;
    let file_name = item
        .get("fileName")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())?;
    let mime_type = item
        .get("mimeType")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())?;
    let size_bytes = item.get("sizeBytes").and_then(Value::as_u64)?;
    if (!input.machine_id.is_empty() && machine_id != input.machine_id)
        || file_name != input.file_name
        || mime_type != input.mime_type
        || size_bytes != input.size_bytes
    {
        return None;
    }
    Some(json!({
        "type": "local_attachment",
        "kind": kind,
        "machineId": machine_id,
        "path": path,
        "fileName": file_name,
        "mimeType": mime_type,
        "sizeBytes": size_bytes,
    }))
}

async fn handle_resolve_local_attachment(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
    input: ResolveLocalAttachmentParams,
) -> Result<Value, RoostReadError> {
    if window.runtime.is_workspace_e2ee(session.workspace_id()) {
        return Err(PortError::capability_unavailable("local_attachment_e2ee").into());
    }
    if input.turn_id.trim().is_empty()
        || input.turn_id.len() > 256
        || !matches!(input.kind.as_str(), "file" | "image")
        || input.file_name.trim().is_empty()
        || input.mime_type.trim().is_empty()
    {
        return Ok(json!({ "status": "unavailable" }));
    }
    let open = open_roost(window, session).await?;
    open.catch_up().await?;
    let opts = open.projection_options().await?;
    let mut unique_ids = HashSet::new();
    unique_ids.insert(input.turn_id.clone());
    let resolved =
        resolve_authoritative_primary_turn_ids(&open.roost, &unique_ids, &HashMap::new(), &opts)
            .await?;
    let Some((_, tid)) = resolved.authoritative.into_iter().next() else {
        return Ok(json!({ "status": "unavailable" }));
    };
    let projected = read_entries(
        &open.roost,
        vec![RoostPrimary::new(tid, Some(input.turn_id.clone()))],
        &opts,
    )
    .await?;
    let Some(entry) = projected.into_iter().next().map(|p| p.entry) else {
        return Ok(json!({ "status": "unavailable" }));
    };
    let Some(items) = entry.get("items").and_then(Value::as_array) else {
        return Ok(json!({ "status": "unavailable" }));
    };
    if let Some(idx) = input.item_index
        && let Some(item) = items.get(idx)
        && let Some(attachment) = matches_local_attachment(item, &input)
    {
        return Ok(json!({ "status": "ok", "attachment": attachment }));
    }
    let mut matches = items
        .iter()
        .filter_map(|item| matches_local_attachment(item, &input));
    let Some(first) = matches.next() else {
        return Ok(json!({ "status": "unavailable" }));
    };
    if matches.next().is_some() {
        return Ok(json!({ "status": "unavailable" }));
    }
    Ok(json!({ "status": "ok", "attachment": first }))
}

// ---------------------------------------------------------------------------
// 4-7. roostReadSnapshot, roostReadMetadata, roostCount, roostCompareTurnOrder, roostReadTurnOutput
// ---------------------------------------------------------------------------

async fn read_all_entries(
    window: &DesktopWindow,
    session: &AuthorizedSession,
) -> Result<Vec<Value>, RoostReadError> {
    let open = open_roost(window, session).await?;
    open.catch_up().await?;
    open.all_entries().await
}

async fn handle_read_snapshot(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
) -> Result<Value, RoostReadError> {
    Ok(Value::Array(read_all_entries(window, session).await?))
}

async fn handle_read_metadata(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
) -> Result<Value, RoostReadError> {
    let entries = read_all_entries(window, session).await?;
    Ok(Value::Array(build_history_metadata(&entries)))
}

async fn handle_count(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
) -> Result<Value, RoostReadError> {
    let open = open_roost(window, session).await?;
    open.catch_up().await?;
    let opts = open.projection_options().await?;
    let rows = scan_all_turn_entries(&open.roost).await?;
    let primaries = authoritative_primaries(&open.roost, rows, &opts).await?;
    Ok(json!(primaries.len()))
}

async fn handle_compare_turn_order(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
    input: CompareTurnOrderParams,
) -> Result<Value, RoostReadError> {
    let open = open_roost(window, session).await?;
    open.catch_up().await?;
    let opts = open.projection_options().await?;
    let left = authoritative_turn_id(&open.roost, &input.left_turn_id, &opts).await?;
    let right = authoritative_turn_id(&open.roost, &input.right_turn_id, &opts).await?;
    Ok(match (left, right) {
        (Some(left), Some(right)) => json!(left.cmp(&right) as i8),
        _ => Value::Null,
    })
}

async fn handle_read_turn_output(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
    input: ReadTurnOutputParams,
) -> Result<Value, RoostReadError> {
    let entries = read_all_entries(window, session).await?;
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
    open: &OpenRoost<'_>,
    business_id: &str,
    entry: &Value,
) -> Result<PrimaryMatch, RoostReadError> {
    let roost = &open.roost;
    let biz_map = read_biz_entries_batch(roost, &[business_id.to_string()]).await?;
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
            .await?;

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
        let opts = open.projection_options().await?;
        let biz_set = HashSet::from([business_id.to_string()]);
        let resolved =
            resolve_authoritative_primary_turn_ids(roost, &biz_set, &loaded, &opts).await?;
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
    session: &AuthorizedSession,
    input: UserTurnParams,
) -> Result<Value, RoostReadError> {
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
        return Err(invalid_input("Native Roost direct write requires a valid user turn").into());
    };
    require_own_user_turn(window, session.workspace_id(), entry).await?;

    let clock = window.runtime().clock();
    let start_ms = clock.now_epoch_ms().as_i64();
    let open = open_roost(window, session).await?;
    let open_ms = elapsed_ms(start_ms, clock.now_epoch_ms().as_i64());

    if open.encrypted && !has_valid_e2ee_intent(entry, IntentKind::MemberMessage) {
        return Err(invalid_input("Encrypted user turn requires a signed e2eeIntent").into());
    }

    let catch_up_start_ms = clock.now_epoch_ms().as_i64();
    open.catch_up().await?;
    let catch_up_ms = elapsed_ms(catch_up_start_ms, clock.now_epoch_ms().as_i64());
    match find_matching_primary_segment(&open, turn_id, entry).await? {
        PrimaryMatch::Conflict => {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "native_roost_conflict: User turn identity conflict",
            )
            .into());
        }
        PrimaryMatch::Matched { active } => {
            lody_telemetry::tracing::debug!(
                workspace_id = %session.workspace_id().0,
                session_id = %session.session_id().0,
                turn_id = %turn_id,
                encrypted = open.encrypted,
                open_ms,
                catch_up_ms,
                duration_ms = elapsed_ms(start_ms, clock.now_epoch_ms().as_i64()),
                outcome = "dedup_matched",
                active,
                "roost accept user turn"
            );
            return Ok(json!({ "turnId": turn_id, "active": active }));
        }
        PrimaryMatch::NotFound => {}
    }

    let write_start_ms = clock.now_epoch_ms().as_i64();
    let (owner_b64, _owner_hex) = load_roost_writer_identity(window.runtime()).await?;
    let envelope = build_lody_message_envelope(turn_id, "primary", entry);
    let key_b64 = roost_binding_key_b64("message", turn_id, "primary");

    match atomic_write_and_seal_roost_turn(
        &open.ns,
        session.workspace_id(),
        session.session_id(),
        &owner_b64,
        &key_b64,
        &envelope,
    )
    .await
    {
        Ok(_) => {
            open.edited();
            lody_telemetry::tracing::debug!(
                workspace_id = %session.workspace_id().0,
                session_id = %session.session_id().0,
                turn_id = %turn_id,
                encrypted = open.encrypted,
                open_ms,
                catch_up_ms,
                write_ms = elapsed_ms(write_start_ms, clock.now_epoch_ms().as_i64()),
                duration_ms = elapsed_ms(start_ms, clock.now_epoch_ms().as_i64()),
                outcome = "written",
                "roost accept user turn"
            );
            Ok(json!({ "turnId": turn_id, "active": true }))
        }
        Err(err) if err.kind == PortErrorKind::Conflict => {
            drop(open.catch_up().await);
            if let Ok(PrimaryMatch::Matched { active }) =
                find_matching_primary_segment(&open, turn_id, entry).await
            {
                return Ok(json!({ "turnId": turn_id, "active": active }));
            }
            Err(PortError::new(
                PortErrorKind::Conflict,
                format!("native_roost_conflict: {}", err.message),
            )
            .into())
        }
        Err(err) => Err(err.into()),
    }
}

async fn handle_lookup_user_turn(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
    input: UserTurnParams,
) -> Result<Value, RoostReadError> {
    validate_bounded_record(&input.entry, "roost user turn")?;

    let entry = &input.entry;
    let turn_id = entry
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && s.trim() == *s)
        .ok_or_else(|| invalid_input("Native Roost lookup requires a valid user turn"))?;

    let open = open_roost(window, session).await?;

    let pulled = sync_roost_room_bounded(
        window.runtime(),
        &open.ns,
        session,
        true,
        LOOKUP_PULL_TIMEOUT_MS,
    )
    .await;

    open.catch_up().await?;
    match find_matching_primary_segment(&open, turn_id, entry).await? {
        PrimaryMatch::Conflict => Err(PortError::new(
            PortErrorKind::Conflict,
            "native_roost_conflict: User turn identity conflict",
        )
        .into()),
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
                )
                .into());
            }
            Ok(json!({ "status": "unobserved" }))
        }
    }
}

// ---------------------------------------------------------------------------
// 10. roostReplaceTurn
// ---------------------------------------------------------------------------

async fn replace_turn_inner(
    open: &OpenRoost<'_>,
    turn_id: &str,
    turn: &Value,
) -> Result<(), RoostReadError> {
    validate_bounded_record(turn, "roost turn replacement")?;
    if turn.get("id").and_then(Value::as_str) != Some(turn_id) {
        return Err(invalid_input(format!("Cannot change Roost turn id {turn_id}")).into());
    }
    if turn.get("timestamp").and_then(Value::as_str).is_none() {
        return Err(invalid_input(format!("Roost turn {turn_id} must include a timestamp")).into());
    }

    open.catch_up().await?;
    let Some((existing, primary_sealed)) = open.entry_by_id(turn_id).await? else {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("Roost turn {turn_id} not found"),
        )
        .into());
    };

    let existing_role = existing.entry.get("role").and_then(Value::as_str);
    let next_role = turn.get("role").and_then(Value::as_str);
    if existing_role != next_role {
        return Err(invalid_input(format!("Cannot change Roost turn role for {turn_id}")).into());
    }

    let (owner_b64, owner_hex) = load_roost_writer_identity(open.window.runtime()).await?;
    let is_own_primary = existing.primary_owner_hex.eq_ignore_ascii_case(&owner_hex);
    if !primary_sealed && !is_own_primary {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("Cannot replace unsealed foreign Roost turn {turn_id}"),
        )
        .into());
    }

    if open.encrypted {
        match next_role {
            Some("assistant") => {
                if !is_own_primary {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("Cannot replace foreign encrypted assistant Roost turn {turn_id}"),
                    )
                    .into());
                }
            }
            Some("user") => {
                if !is_own_primary {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("Cannot replace foreign encrypted user Roost turn {turn_id}"),
                    )
                    .into());
                }
                if !preserves_immutable_encrypted_user_fields(&existing.primary_entry, turn) {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("Cannot modify immutable encrypted user fields for {turn_id}"),
                    )
                    .into());
                }
            }
            Some("system") => {
                if !is_own_primary
                    && !is_valid_encrypted_proposal_outcome_update(&existing.primary_entry, turn)
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("Cannot modify immutable encrypted system fields for {turn_id}"),
                    )
                    .into());
                }
            }
            _ => {
                if !is_own_primary {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("Cannot replace foreign encrypted Roost turn {turn_id}"),
                    )
                    .into());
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
        &open.ns,
        open.session.workspace_id(),
        open.session.session_id(),
        &owner_b64,
        &key_b64,
        &envelope,
        Vec::new(),
    )
    .await?;
    open.edited();
    Ok(())
}

async fn handle_replace_turn(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
    input: ReplaceTurnParams,
) -> Result<Value, RoostReadError> {
    let open = open_roost(window, session).await?;
    replace_turn_inner(&open, &input.turn_id, &input.turn).await?;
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
    session: &AuthorizedSession,
    input: RespondPermissionParams,
) -> Result<Value, RoostReadError> {
    if input.request_id.trim().is_empty() {
        return Ok(Value::Bool(false));
    }
    validate_bounded_record(&input.outcome, "permission outcome")?;
    if !is_valid_permission_outcome(&input.outcome) {
        return Err(invalid_input("Invalid permission outcome").into());
    }

    let open = open_roost(window, session).await?;

    if open.encrypted && !has_valid_e2ee_intent(&input.outcome, IntentKind::PermissionResponse) {
        return Err(
            invalid_input("Encrypted permission response requires a signed e2eeIntent").into(),
        );
    }

    open.catch_up().await?;

    let mut target_entry: Option<(String, Value)> = None;
    if let Some(ref turn_id) = input.turn_id {
        if let Some((projected, _)) = open.entry_by_id(turn_id).await?
            && projected.entry.get("role").and_then(Value::as_str) == Some("assistant")
        {
            target_entry = Some((turn_id.clone(), projected.entry));
        }
    } else {
        let opts = open.projection_options().await?;
        let mut cursor: Option<String> = None;

        'scan: loop {
            let (mut rows, used_limit) = scan_turn_entries(
                &open.roost,
                true,
                PERMISSION_SCAN_PAGE_SIZE,
                cursor.as_deref(),
            )
            .await?;
            let exhausted = rows.len() < used_limit;
            let next_cursor = rows.last().map(|(tid, _)| tid.clone());

            rows.retain(|(_, info)| info.role.as_deref() == Some("assistant"));
            let primaries = authoritative_primaries(&open.roost, rows, &opts)
                .await?
                .into_iter()
                .map(roost_primary)
                .collect();
            let projected = read_entries(&open.roost, primaries, &opts).await?;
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

    let (owner_b64, owner_hex) = load_roost_writer_identity(window.runtime()).await?;
    let segment_id = format!("response:{}", owner_hex.to_ascii_lowercase());
    let envelope = build_permission_response_envelope(
        &input.request_id,
        &owner_hex,
        &assistant_id,
        &input.outcome,
    );
    let key_b64 = roost_binding_key_b64("permission_response", &input.request_id, &segment_id);
    atomic_write_and_seal_roost_turn_with_parents(
        &open.ns,
        open.session.workspace_id(),
        open.session.session_id(),
        &owner_b64,
        &key_b64,
        &envelope,
        Vec::new(),
    )
    .await?;
    open.edited();
    Ok(Value::Bool(true))
}

// ---------------------------------------------------------------------------
// 12. roostApplyHistoryAction
// ---------------------------------------------------------------------------

async fn handle_apply_history_action(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
    input: ApplyHistoryActionParams,
) -> Result<Value, RoostReadError> {
    validate_bounded_record(&input.action, "roost history action")?;

    let action_obj = input
        .action
        .as_object()
        .ok_or_else(|| invalid_input("history action must be an object"))?;
    let kind = action_obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input("history action requires kind"))?;

    let open = open_roost(window, session).await?;

    open.catch_up().await?;

    let plan = match kind {
        "user-status" => {
            let turn_id = action_obj
                .get("turnId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid_input("user-status action requires turnId"))?;
            let existing = open.entry_by_id(turn_id).await?.map(|(p, _)| p.entry);
            plan_user_status_action(existing.as_ref(), action_obj)?
        }
        "bot-action-resolved" => {
            let turn_id = action_obj
                .get("turnId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid_input("bot-action-resolved requires turnId"))?;
            let existing = open.entry_by_id(turn_id).await?.map(|(p, _)| p.entry);
            plan_bot_action_resolved(existing.as_ref(), action_obj)?
        }
        "bot-output" => {
            let existing = if let Some(turn_id) = action_obj
                .get("turnId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                open.entry_by_id(turn_id).await?.map(|(p, _)| p.entry)
            } else {
                open.all_entries().await?.into_iter().rfind(|e| {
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
            let existing = open.entry_by_id(turn_id).await?;
            if let Some((found, _)) = existing {
                if json_value_equal(&found.entry, turn) {
                    PlannedHistoryAction::NoOp { matched: true }
                } else {
                    PlannedHistoryAction::ReplaceTurn {
                        turn_id: turn_id.to_string(),
                        turn: turn.clone(),
                    }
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
            ))
            .into());
        }
    };

    match plan {
        PlannedHistoryAction::NoOp { matched } => Ok(json!({ "matched": matched })),
        PlannedHistoryAction::ReplaceTurn { turn_id, turn } => {
            replace_turn_inner(&open, &turn_id, &turn).await?;
            Ok(json!({ "matched": true }))
        }
        PlannedHistoryAction::AppendPrimary { turn_id, turn } => {
            if open.encrypted
                && turn.get("role").and_then(Value::as_str) == Some("user")
                && !has_valid_e2ee_intent(&turn, IntentKind::MemberMessage)
            {
                return Err(
                    invalid_input("Encrypted user turn requires a signed e2eeIntent").into(),
                );
            }
            if turn.get("role").and_then(Value::as_str) == Some("user") {
                require_own_user_turn(window, session.workspace_id(), &turn).await?;
            }
            let (owner_b64, _) = load_roost_writer_identity(window.runtime()).await?;
            let envelope = build_lody_message_envelope(&turn_id, "primary", &turn);
            let key_b64 = roost_binding_key_b64("message", &turn_id, "primary");
            atomic_write_and_seal_roost_turn(
                &open.ns,
                session.workspace_id(),
                session.session_id(),
                &owner_b64,
                &key_b64,
                &envelope,
            )
            .await?;
            open.edited();
            Ok(json!({ "matched": true }))
        }
    }
}

impl DesktopWindow {
    /// Canonical `session/upsertTurn` write for plaintext Roost sessions
    /// (both local and plaintext cloud workspaces).
    ///
    /// Uses the existing `lodyHistory` v1 Roost envelope format and deterministic
    /// `CreateOnce` + `SealOnce` binding key so retries and restarts never
    /// duplicate a turn. Encrypted workspaces fail closed as unsupported.
    pub async fn next_roost_upsert_turn(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        cloud_user: Option<&UserId>,
        turn: Value,
    ) -> PortResult<NextRoostUpsertTurnResult> {
        validate_workspace_id(&ws.0)?;
        validate_roost_session_id(&sid.0)?;
        validate_bounded_record(&turn, "upsert-turn")?;
        let turn_id = turn
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty() && s.trim() == *s)
            .ok_or_else(|| invalid_input("upsert-turn requires valid turn.id"))?
            .to_owned();
        let role = turn
            .get("role")
            .and_then(Value::as_str)
            .filter(|r| matches!(*r, "user" | "assistant" | "system"))
            .ok_or_else(|| invalid_input("upsert-turn requires valid turn.role"))?;
        if turn
            .get("timestamp")
            .and_then(Value::as_str)
            .is_none_or(|ts| ts.trim().is_empty())
        {
            return Err(invalid_input("upsert-turn requires turn.timestamp"));
        }

        if let Some(user) = cloud_user {
            self.next_plaintext_cloud_verify(ws, user).await?;
            if self.runtime().workspace_read_only_for(ws) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "cloud workspace read only",
                ));
            }
            self.authorize_workspace_write(ws).await?;
        }
        let session = self
            .authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Write)
            .await?;
        let open = open_roost(self, &session).await?;
        if open.encrypted {
            return Err(PortError::capability_unavailable(
                "session/upsertTurn:encrypted",
            ));
        }
        if role == "user" {
            require_own_user_turn(self, ws, &turn).await?;
        }

        open.catch_up().await.map_err(map_read_err)?;
        if let Some((found, _)) = open.entry_by_id(&turn_id).await.map_err(map_read_err)? {
            if json_value_equal(&found.entry, &turn) {
                return Ok(NextRoostUpsertTurnResult {
                    turn_id,
                    matched: true,
                    created: false,
                });
            }
            replace_turn_inner(&open, &turn_id, &turn)
                .await
                .map_err(map_read_err)?;
            open.edited();
            if cloud_user.is_some()
                && !sync_roost_room_bounded(
                    self.runtime(),
                    &open.ns,
                    &session,
                    false,
                    DEFAULT_SYNC_TIMEOUT_MS,
                )
                .await
            {
                lody_telemetry::tracing::debug!(
                    workspace_id = %ws.0,
                    session_id = %sid.0,
                    turn_id = %turn_id,
                    "roost upsertTurn deferred background upload sync"
                );
            }
            return Ok(NextRoostUpsertTurnResult {
                turn_id,
                matched: true,
                created: false,
            });
        }

        let (owner_b64, _) = load_roost_writer_identity(self.runtime()).await?;
        let envelope = build_lody_message_envelope(&turn_id, "primary", &turn);
        let key_b64 = roost_binding_key_b64("message", &turn_id, "primary");
        let write_res =
            atomic_write_and_seal_roost_turn(&open.ns, ws, sid, &owner_b64, &key_b64, &envelope)
                .await?;
        open.edited();
        if cloud_user.is_some()
            && !sync_roost_room_bounded(
                self.runtime(),
                &open.ns,
                &session,
                false,
                DEFAULT_SYNC_TIMEOUT_MS,
            )
            .await
        {
            lody_telemetry::tracing::debug!(
                workspace_id = %ws.0,
                session_id = %sid.0,
                turn_id = %turn_id,
                "roost upsertTurn deferred background upload sync"
            );
        }
        Ok(NextRoostUpsertTurnResult {
            turn_id,
            matched: true,
            created: !write_res.replayed,
        })
    }
}

// ---------------------------------------------------------------------------
// 13-14. roostSync & roostSyncState
// ---------------------------------------------------------------------------

async fn sync_roost_room_bounded(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    session: &AuthorizedSession,
    pull_only: bool,
    timeout_ms: u64,
) -> bool {
    let ws = session.workspace_id();
    if runtime.is_workspace_receive_halted(ws) {
        return false;
    }
    if !runtime.namespace_has_remote(ws) {
        return true;
    }
    let room = RoomKey::new(
        RoomKind::RoostStream,
        session_roost_id(ws, session.session_id()),
    );
    let remote_id = runtime.effective_remote_id_for(ws);
    let clamped_timeout_ms = timeout_ms.clamp(1, MAX_SYNC_TIMEOUT_MS);
    let dur = Duration::from_millis(clamped_timeout_ms);
    let start_ms = runtime.clock().now_epoch_ms().as_i64();
    let sync = async {
        if pull_only {
            ns.sync_rooms(vec![room], remote_id.as_deref(), true).await
        } else {
            push_rooms(ns, &[room], remote_id.as_deref()).await
        }
    };
    match tokio::time::timeout(dur, sync).await {
        Ok(Ok(report)) => {
            let halted = runtime.is_workspace_receive_halted(ws);
            let ok = report.blocked_rooms == 0 && !halted;
            let duration_ms = elapsed_ms(start_ms, runtime.clock().now_epoch_ms().as_i64());
            if ok {
                lody_telemetry::tracing::debug!(
                    workspace_id = %ws.0,
                    session_id = %session.session_id().0,
                    pull_only,
                    timeout_ms = clamped_timeout_ms,
                    duration_ms,
                    "roost room sync completed"
                );
            } else {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    session_id = %session.session_id().0,
                    pull_only,
                    timeout_ms = clamped_timeout_ms,
                    duration_ms,
                    blocked_rooms = report.blocked_rooms,
                    receive_halted = halted,
                    "roost room sync incomplete"
                );
            }
            ok
        }
        Ok(Err(err)) => {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws.0,
                session_id = %session.session_id().0,
                pull_only,
                timeout_ms = clamped_timeout_ms,
                duration_ms = elapsed_ms(start_ms, runtime.clock().now_epoch_ms().as_i64()),
                error = %err,
                "roost room sync failed"
            );
            false
        }
        Err(_) => {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws.0,
                session_id = %session.session_id().0,
                pull_only,
                timeout_ms = clamped_timeout_ms,
                duration_ms = elapsed_ms(start_ms, runtime.clock().now_epoch_ms().as_i64()),
                "roost room sync timed out"
            );
            false
        }
    }
}

async fn handle_sync(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
    input: SyncParams,
) -> Result<Value, RoostReadError> {
    let ws = session.workspace_id();
    window.require_attached(ws)?;
    let runtime = window.runtime();
    if runtime.is_workspace_receive_halted(ws) {
        return Ok(Value::Bool(false));
    }
    if !runtime.namespace_has_remote(ws) {
        return Ok(Value::Bool(true));
    }
    let ns = runtime.open_namespace(ws).await?;
    let roost = ns.roost(session_roost_id(ws, session.session_id()));
    ensure_roost_room(&roost).await?;
    let ok = sync_roost_room_bounded(
        runtime,
        &ns,
        session,
        input.pull_only.unwrap_or(false),
        input.timeout_ms.unwrap_or(DEFAULT_SYNC_TIMEOUT_MS),
    )
    .await;
    Ok(Value::Bool(ok))
}

async fn handle_sync_state(
    window: &Arc<DesktopWindow>,
    session: &AuthorizedSession,
) -> Result<Value, RoostReadError> {
    let ws = session.workspace_id();
    window.require_attached(ws)?;
    let runtime = window.runtime();
    check_not_halted(runtime, ws)?;

    if !runtime.namespace_has_remote(ws) {
        return Ok(json!({ "source": "streams", "phase": "ready" }));
    }
    let remote_id = runtime.effective_remote_id_for(ws);
    let ns = runtime.open_namespace(ws).await?;
    let statuses = ns
        .remote_status(remote_id.as_deref())
        .await
        .unwrap_or_default();
    check_not_halted(runtime, ws)?;

    if statuses.is_empty() {
        return Ok(json!({ "source": "streams", "phase": "retrying" }));
    }

    let stream_id = session_roost_id(ws, session.session_id());
    let read_only = runtime.role_policy_for(ws) == WorkspaceRolePolicy::ReadOnlyRole;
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
        let upload_failure = status
            .upload_failures
            .iter()
            .find(|f| f.room.kind == RoomKind::RoostStream && f.room.id == stream_id);
        if status.health == RemoteHealthState::WriteDenied
            || upload_failure.is_some_and(|f| f.kind == RoomUploadFailureKind::Forbidden)
        {
            return Ok(json!({
                "source": "streams",
                "phase": "refused",
                "httpStatus": 403,
                "writeBlocked": true,
            }));
        }
        if upload_failure.is_some()
            || matches!(
                status.health,
                RemoteHealthState::AuthRequired | RemoteHealthState::Retrying
            )
            || (status.health == RemoteHealthState::ProtectionBlocked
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
