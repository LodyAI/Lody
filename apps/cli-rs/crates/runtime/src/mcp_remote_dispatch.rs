//! Remote-machine MCP `lody_session_create` and `lody_session_chat` authorization,
//! presence/flock synchronization, and cloud dispatch orchestration.

#[path = "mcp_remote_interrupt.rs"]
mod interrupt;
pub(crate) use interrupt::RemoteInterrupt;

use crate::DaemonRuntime;
use crate::mcp_cloud_wake::{
    BatchCloudWakeCache, ensure_remote_machine_ready_or_wake, is_transient_port_error,
};
use crate::mcp_session_orchestration::{
    err_struct, map_port_err, normalize_mcp_server_ids, resolve_agent_config,
};
use crate::mcp_session_read_helpers::{
    NormalizedSessionMeta, normalize_meta_from_fields, parse_iso_ms,
};
use crate::text::non_empty_trimmed_owned;
use lody_app::{McpStructuredError, UserId, WorkspaceId};
use lody_ports::{
    DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, LocalProjectId, MachineAccessCheck,
    MachineAccessDecision, MachineId, OperationItemError, OperationItemStatus, OperationKind,
    OperationState, PortError, PortErrorKind, PortResult, RemoteSyncHandle, RoomObserverGeneration,
    StoredOperationRecord, WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

const MIN_REMOTE_PUSH_BACKOFF_MS: u64 = 1_000;
const MAX_REMOTE_PUSH_BACKOFF_MS: u64 = 30_000;
const MAX_CONCURRENT_REMOTE_RECOVERY: usize = 4;

#[derive(Clone, Copy, PartialEq, Eq)]
enum HeldWatchGeneration {
    Unsupported,
    Active(u64),
}

#[derive(Clone)]
struct HeldRemoteWatch {
    workspace_id: WorkspaceId,
    target_sid: String,
    is_roost: bool,
    /// The sink the observer was retained on. A `Weak` keeps the allocation alive, so a
    /// replacement sink can never reuse its address and be mistaken for it.
    sink: std::sync::Weak<dyn DataPlanePushSink>,
    generation: HeldWatchGeneration,
}

impl HeldRemoteWatch {
    fn room(&self) -> DataPlaneRoom {
        session_watch_room(&self.target_sid, self.is_roost)
    }
}

fn session_watch_room(target_sid: &str, is_roost: bool) -> DataPlaneRoom {
    if is_roost {
        DataPlaneRoom::RoostStream {
            session_id: target_sid.to_string(),
        }
    } else {
        DataPlaneRoom::Doc {
            doc_id: format!("session-{target_sid}"),
        }
    }
}

fn remote_machine_capabilities(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    target_machine_id: &str,
) -> Option<serde_json::Map<String, Value>> {
    let machine_room = format!("machine-{target_machine_id}");
    let Ok(rows) =
        data_plane.flock_scan_prefix(workspace_id, &DataPlaneRoom::Meta, &["m", &machine_room])
    else {
        return None;
    };
    rows.into_iter().find_map(|(k, v)| {
        if k.len() >= 3 && k[1] == machine_room && k[2] == "protocolCapabilities" {
            v.as_object().cloned()
        } else if k.len() == 2 && k[1] == machine_room {
            v.get("protocolCapabilities")
                .and_then(Value::as_object)
                .cloned()
        } else {
            None
        }
    })
}

fn read_session_history_backend(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    ws: &WorkspaceId,
    target_sid: &str,
) -> Option<String> {
    data_plane
        .read_session_meta_entry(ws, target_sid)
        .ok()
        .flatten()
        .and_then(|m| m.history_backend)
}

#[derive(Default)]
struct DeadlineReaperState {
    active_token: Option<u64>,
    next_token: u64,
}

pub(crate) struct RemoteRetryCoordinator {
    inflight: parking_lot::Mutex<BTreeSet<(String, String)>>,
    held_session_watches: parking_lot::Mutex<BTreeMap<(String, String), HeldRemoteWatch>>,
    deadline_reaper_state: parking_lot::Mutex<DeadlineReaperState>,
    reconnect_tx: tokio::sync::watch::Sender<u64>,
    deadline_tx: tokio::sync::watch::Sender<u64>,
    recovery_semaphore: tokio::sync::Semaphore,
    #[cfg(test)]
    retry_exit_tx: tokio::sync::watch::Sender<u64>,
}

impl Default for RemoteRetryCoordinator {
    fn default() -> Self {
        let (reconnect_tx, _reconnect_rx) = tokio::sync::watch::channel(0u64);
        let (deadline_tx, _deadline_rx) = tokio::sync::watch::channel(0u64);
        #[cfg(test)]
        let (retry_exit_tx, _retry_exit_rx) = tokio::sync::watch::channel(0u64);
        Self {
            inflight: parking_lot::Mutex::new(BTreeSet::new()),
            held_session_watches: parking_lot::Mutex::new(BTreeMap::new()),
            deadline_reaper_state: parking_lot::Mutex::new(DeadlineReaperState::default()),
            reconnect_tx,
            deadline_tx,
            recovery_semaphore: tokio::sync::Semaphore::new(MAX_CONCURRENT_REMOTE_RECOVERY),
            #[cfg(test)]
            retry_exit_tx,
        }
    }
}

impl RemoteRetryCoordinator {
    fn bump_reconnect_epoch(&self) {
        self.reconnect_tx
            .send_modify(|epoch| *epoch = epoch.wrapping_add(1));
    }

    fn bump_deadline_epoch(&self) {
        self.deadline_tx
            .send_modify(|epoch| *epoch = epoch.wrapping_add(1));
    }

    fn subscribe_and_register_inflight(
        &self,
        key: (String, String),
    ) -> Option<tokio::sync::watch::Receiver<u64>> {
        // Subscribe BEFORE inserting into `inflight` so concurrent Meta notifications that
        // snapshot `inflight` after insertion never skip this task's wakeup edge.
        let reconnect_rx = self.reconnect_tx.subscribe();
        let mut inflight = self.inflight.lock();
        if !inflight.insert(key) {
            return None;
        }
        Some(reconnect_rx)
    }

    fn snapshot_inflight_and_bump_reconnect(&self) -> BTreeSet<(String, String)> {
        // Snapshot `inflight` BEFORE bumping so every task already registered is guaranteed
        // to have subscribed prior to this epoch increment.
        let inflight = self.inflight.lock().clone();
        self.bump_reconnect_epoch();
        inflight
    }

    fn try_acquire_deadline_reaper(
        &self,
        is_cancelled: bool,
    ) -> Option<(u64, tokio::sync::watch::Receiver<u64>)> {
        let deadline_rx = self.deadline_tx.subscribe();
        let mut reaper = self.deadline_reaper_state.lock();
        if reaper.active_token.is_some()
            || is_cancelled
            || self.held_session_watches.lock().is_empty()
        {
            return None;
        }
        reaper.next_token = reaper.next_token.wrapping_add(1);
        let token = reaper.next_token;
        reaper.active_token = Some(token);
        Some((token, deadline_rx))
    }
}

struct DeadlineReaperGuard {
    state: Arc<RemoteRetryCoordinator>,
    token: u64,
    armed: bool,
}

impl DeadlineReaperGuard {
    fn disarm_locked(&mut self, reaper: &mut DeadlineReaperState) {
        if reaper.active_token == Some(self.token) {
            reaper.active_token = None;
        }
        self.armed = false;
    }
}

impl Drop for DeadlineReaperGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut reaper = self.state.deadline_reaper_state.lock();
        if reaper.active_token == Some(self.token) {
            reaper.active_token = None;
        }
    }
}

struct InflightRetryGuard {
    state: Arc<RemoteRetryCoordinator>,
    key: (String, String),
}

impl Drop for InflightRetryGuard {
    fn drop(&mut self) {
        self.state.inflight.lock().remove(&self.key);
        #[cfg(test)]
        self.state
            .retry_exit_tx
            .send_modify(|epoch| *epoch = epoch.wrapping_add(1));
    }
}

/// Validated remote target metadata for `lody_session_create`.
pub(crate) struct RemoteCreateTarget {
    pub(crate) target_machine_id: String,
    pub(crate) project_value: Option<Value>,
    pub(crate) agent_config: Value,
    pub(crate) mcp_server_ids: Option<Vec<String>>,
}

/// Validated remote target metadata for `lody_session_chat`.
pub(crate) struct RemoteChatTarget {
    pub(crate) target_machine_id: String,
    pub(crate) agent_config: Value,
    pub(crate) mcp_server_ids: Option<Vec<String>>,
    pub(crate) target_busy: bool,
    pub(crate) interrupt: Option<RemoteInterrupt>,
    pub(crate) entries: Vec<Value>,
}

fn extract_local_project_id_from_meta(meta: &NormalizedSessionMeta) -> Option<String> {
    if meta.execution_context.get("kind").and_then(Value::as_str) != Some("local") {
        return None;
    }
    meta.execution_context
        .get("projectId")
        .or_else(|| meta.execution_context.get("localProjectId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn assistant_entry_is_terminal(entry: &Value) -> bool {
    entry.get("finished").and_then(Value::as_bool) == Some(true)
        || entry.get("endedAt").is_some_and(Value::is_number)
}

/// Aligns remote ordinary queue `delivery` (`"queued"` vs `"dispatched"`) with TS
/// `apps/cli/src/commands/session.ts:5115-5119,5290-5295` and `packages/shared/src/schema.ts:1174-1195`:
/// checks only the latest `assistant` entry, which is active unless `finished === true` or
/// numeric `endedAt` is present.
fn remote_session_is_busy(entries: &[Value]) -> bool {
    entries
        .iter()
        .rev()
        .find(|entry| entry.get("role").and_then(Value::as_str) == Some("assistant"))
        .is_some_and(|entry| !assistant_entry_is_terminal(entry))
}

/// Validates that `local_project_id` exists, is not deleted, and belongs to `target_machine_id`
/// in the target machine's synced Flock (no caller-local fallback).
fn verify_remote_local_project_ownership(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    target_machine_id: &str,
    pid: &str,
) -> Result<Value, McpStructuredError> {
    let proj = data_plane
        .read_local_project_entry(workspace_id, target_machine_id, pid)
        .map_err(map_port_err)?
        .ok_or_else(|| {
            err_struct(
                "PROJECT_NOT_FOUND",
                format!("Local project '{pid}' not found on target machine '{target_machine_id}'"),
                false,
            )
        })?;
    if proj.get("isDeleted").and_then(Value::as_bool) == Some(true)
        || proj.get("deletedAt").is_some_and(|v| !v.is_null())
    {
        return Err(err_struct(
            "PROJECT_NOT_FOUND",
            format!("Local project '{pid}' is deleted on target machine '{target_machine_id}'"),
            false,
        ));
    }
    if let Some(proj_mid) = proj
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && proj_mid != target_machine_id
    {
        return Err(err_struct(
            "PROJECT_NOT_FOUND",
            format!(
                "Local project '{pid}' does not belong to target machine '{target_machine_id}'"
            ),
            false,
        ));
    }
    Ok(proj)
}

struct RemoteOpTargetContext {
    target_sid: String,
    user_turn_id: String,
    item_index: u32,
    standalone: bool,
    input_durable: bool,
    expected_machine_id: String,
    cmd_local_project_id: Option<String>,
    cmd_agent_config_id: Option<String>,
}

fn build_remote_op_target_context(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    local_machine_id: &str,
    op: &StoredOperationRecord,
) -> Option<RemoteOpTargetContext> {
    let item = op.items.first()?;
    let target_sid = non_empty_trimmed_owned(item.target_session_id.as_deref())?;
    let user_turn_id = non_empty_trimmed_owned(item.user_turn_id.as_deref())?;
    let frozen: Value = serde_json::from_str(&op.frozen_config_json).unwrap_or(Value::Null);
    let canonical: Value = serde_json::from_str(&op.canonical_command_json).unwrap_or(Value::Null);
    let ws = WorkspaceId(op.workspace_id.clone());
    let meta = data_plane
        .read_session_meta_entry(&ws, &target_sid)
        .ok()
        .flatten();

    let expected_machine_id =
        non_empty_trimmed_owned(frozen.get("targetMachineId").and_then(Value::as_str))
            .or_else(|| non_empty_trimmed_owned(canonical.get("machineId").and_then(Value::as_str)))
            .or_else(|| {
                meta.as_ref()
                    .and_then(|m| non_empty_trimmed_owned(Some(&m.machine_id)))
            })?;

    if expected_machine_id == local_machine_id {
        return None;
    }

    let cmd_local_project_id = canonical
        .get("workContext")
        .filter(|wc| wc.get("kind").and_then(Value::as_str) == Some("local"))
        .and_then(|wc| {
            wc.get("projectId")
                .or_else(|| wc.get("localProjectId"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let cmd_agent_config_id = non_empty_trimmed_owned(
        frozen.get("agentConfigId").and_then(Value::as_str),
    )
    .or_else(|| non_empty_trimmed_owned(canonical.get("agentConfigId").and_then(Value::as_str)));

    Some(RemoteOpTargetContext {
        target_sid,
        user_turn_id,
        item_index: item.index,
        standalone: item.standalone,
        input_durable: item.input_durable,
        expected_machine_id,
        cmd_local_project_id,
        cmd_agent_config_id,
    })
}

pub(crate) fn remote_turn_already_progressed(
    meta: Option<&NormalizedSessionMeta>,
    entries: &[Value],
    user_turn_id: &str,
) -> bool {
    if let Some(m) = meta
        && (m.processing_user_msg_id.as_deref() == Some(user_turn_id)
            || m.last_handled_user_msg_id.as_deref() == Some(user_turn_id))
    {
        return true;
    }
    entries.iter().rev().any(|e| {
        e.get("role").and_then(Value::as_str) == Some("user")
            && e.get("id").and_then(Value::as_str) == Some(user_turn_id)
            && matches!(
                e.get("status").and_then(Value::as_str),
                Some("processing" | "handled" | "completed" | "failed" | "canceled" | "cancelled")
            )
    })
}

fn local_session_has_materialized_turn(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    ws: &WorkspaceId,
    op_kind: OperationKind,
    target_sid: &str,
    user_turn_id: &str,
    meta: Option<&NormalizedSessionMeta>,
    entries: &[Value],
) -> bool {
    if meta.is_none() {
        return false;
    }
    let has_entry = entries.iter().any(|e| {
        e.get("role").and_then(Value::as_str) == Some("user")
            && e.get("id").and_then(Value::as_str) == Some(user_turn_id)
    });
    if has_entry {
        return true;
    }
    op_kind == OperationKind::SessionChat
        && data_plane
            .read_loro_session_mq_entries(ws, target_sid)
            .is_ok_and(|items| {
                items.iter().any(|item| {
                    item.get("userTurnId").and_then(Value::as_str) == Some(user_turn_id)
                })
            })
}

fn verify_agent_config_machine_ownership(
    cfg: &Value,
    target_machine_id: &str,
    selector: &str,
) -> Result<(), McpStructuredError> {
    if let Some(cfg_mid) = cfg
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && cfg_mid != target_machine_id
    {
        return Err(err_struct(
            "AGENT_CONFIG_NOT_FOUND",
            format!("Agent config '{selector}' does not belong to machine '{target_machine_id}'"),
            false,
        ));
    }
    Ok(())
}

pub(crate) struct LockedMcpRetryCheck<'a> {
    pub(crate) data_plane: &'a Arc<dyn DataPlaneSyncPort>,
    pub(crate) workspace_id: &'a WorkspaceId,
    pub(crate) invoking_session_id: &'a str,
    pub(crate) operation_id: &'a str,
    pub(crate) expected_kind: OperationKind,
    pub(crate) expected_fingerprint: &'a str,
    pub(crate) requester_uid: &'a UserId,
    pub(crate) source_turn_id: Option<&'a str>,
    pub(crate) is_remote: bool,
    pub(crate) ack_label: &'static str,
    pub(crate) now_ms: i64,
}

impl DaemonRuntime {
    pub(crate) fn map_inbox_port_err(err: PortError) -> McpStructuredError {
        let retryable = is_transient_port_error(&err);
        let mut mapped = map_port_err(err);
        mapped.retryable = retryable;
        mapped
    }

    /// Stops recovery immediately if `op.deadline_at` has elapsed according to `self.deps.clock`.
    /// Never allows fallthrough to remote dispatch, even if `expire_overdue_operations` or the
    /// subsequent inbox read fails, returns `None`, or still observes an `Active` row.
    async fn stop_if_operation_expired(
        &self,
        op: &StoredOperationRecord,
    ) -> Option<Result<StoredOperationRecord, McpStructuredError>> {
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let deadline_ms = parse_iso_ms(&op.deadline_at)?;
        if now_ms < deadline_ms {
            return None;
        }

        let this = self.clone();
        let req_sid = op.requester_session_id.clone();
        let op_id = op.operation_id.clone();
        let (expire_res, reload_res) = tokio::task::spawn_blocking(move || {
            let expire_res = this.deps.inbox.expire_overdue_operations(now_ms);
            if let Err(ref err) = expire_res {
                Err::<(), _>(err.clone())
                    .log_warn_if_err("mcp_remote_dispatch.expire_recovery_deadline");
            }
            this.sync_held_delegated_operation_watches();
            let reload_res = this
                .deps
                .inbox
                .get_operation_for_requester(&req_sid, &op_id);
            (expire_res, reload_res)
        })
        .await
        .unwrap_or_else(|e| {
            let err = PortError::new(PortErrorKind::Internal, e.to_string());
            (Err(err.clone()), Err(err))
        });

        match reload_res {
            Ok(Some(reloaded)) if reloaded.state != OperationState::Active => {
                self.release_delegated_operation_watch(&op.requester_session_id, &op.operation_id);
                crate::mcp_session_orchestration::notify_wait_operation(
                    &op.requester_session_id,
                    &op.operation_id,
                );
                self.wake_workspace_supervisor(&WorkspaceId(op.workspace_id.clone()));
                Some(Ok(reloaded))
            }
            Ok(None) => {
                self.release_delegated_operation_watch(&op.requester_session_id, &op.operation_id);
                Some(Err(err_struct(
                    "OPERATION_NOT_FOUND",
                    format!("Operation '{}' not found", op.operation_id),
                    false,
                )))
            }
            Ok(Some(_still_active)) => {
                if let Err(err) = expire_res {
                    let retryable = is_transient_port_error(&err);
                    if !retryable {
                        self.release_delegated_operation_watch(
                            &op.requester_session_id,
                            &op.operation_id,
                        );
                    }
                    return Some(Err(err_struct(
                        if retryable {
                            "UNAVAILABLE"
                        } else {
                            "INTERNAL_ERROR"
                        },
                        format!(
                            "Operation '{}' deadline elapsed and expiration failed: {}",
                            op.operation_id,
                            err.message()
                        ),
                        retryable,
                    )));
                }
                self.release_delegated_operation_watch(&op.requester_session_id, &op.operation_id);
                Some(Err(err_struct(
                    "TIMEOUT",
                    format!(
                        "Operation '{}' deadline elapsed before remote dispatch",
                        op.operation_id
                    ),
                    false,
                )))
            }
            Err(read_err) => {
                Err::<(), _>(read_err.clone())
                    .log_warn_if_err("mcp_remote_dispatch.reload_expired_operation");
                if let Err(exp_err) = expire_res {
                    let retryable =
                        is_transient_port_error(&exp_err) || is_transient_port_error(&read_err);
                    if !retryable {
                        self.release_delegated_operation_watch(
                            &op.requester_session_id,
                            &op.operation_id,
                        );
                    }
                    return Some(Err(err_struct(
                        if retryable {
                            "UNAVAILABLE"
                        } else {
                            "INTERNAL_ERROR"
                        },
                        format!(
                            "Operation '{}' deadline elapsed (expire: {}; reload: {})",
                            op.operation_id,
                            exp_err.message(),
                            read_err.message()
                        ),
                        retryable,
                    )));
                }
                let retryable = is_transient_port_error(&read_err);
                if !retryable {
                    self.release_delegated_operation_watch(
                        &op.requester_session_id,
                        &op.operation_id,
                    );
                }
                Some(Err(err_struct(
                    if retryable { "UNAVAILABLE" } else { "TIMEOUT" },
                    format!(
                        "Operation '{}' deadline elapsed and reload failed: {}",
                        op.operation_id,
                        read_err.message()
                    ),
                    retryable,
                )))
            }
        }
    }

    pub(crate) fn remote_sync_handle_cloned(&self) -> Option<Arc<dyn RemoteSyncHandle>> {
        self.remote_sync_handle.read().clone()
    }

    pub(crate) fn verify_remote_workspace_security_mode(
        &self,
        workspace_id: &WorkspaceId,
        op_label: &str,
    ) -> Result<(), McpStructuredError> {
        let attached_mode = self
            .workspaces
            .read()
            .list_views()
            .into_iter()
            .find(|v| &v.workspace_id == workspace_id)
            .map(|v| v.security_mode);

        match self.resolve_workspace_mode(workspace_id) {
            Ok(WorkspaceSecurityMode::Plaintext) => {
                if attached_mode.is_some_and(|m| m != WorkspaceSecurityMode::Plaintext) {
                    return Err(err_struct(
                        "UNSUPPORTED",
                        format!("{op_label} rejected due to workspace security mode conflict"),
                        false,
                    ));
                }
                if self
                    .local_e2ee_control()
                    .is_some_and(|ctrl| ctrl.is_workspace_encrypted(&workspace_id.0))
                {
                    return Err(err_struct(
                        "UNSUPPORTED",
                        format!(
                            "{op_label} rejected: E2EE controller conflicts with plaintext mode"
                        ),
                        false,
                    ));
                }
                Ok(())
            }
            Ok(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                if attached_mode.is_some_and(|m| {
                    m != WorkspaceSecurityMode::Encrypted {
                        genesis_hash: genesis_hash.clone(),
                    }
                }) {
                    return Err(err_struct(
                        "UNSUPPORTED",
                        format!("{op_label} rejected due to E2EE workspace genesis mismatch"),
                        false,
                    ));
                }
                if self
                    .local_e2ee_control()
                    .is_some_and(|ctrl| !ctrl.is_workspace_encrypted(&workspace_id.0))
                {
                    return Err(err_struct(
                        "UNSUPPORTED",
                        format!(
                            "{op_label} rejected: E2EE controller is not encrypted for workspace"
                        ),
                        false,
                    ));
                }
                if !self.e2ee_gateway.is_remote_control_enabled() {
                    return Err(err_struct(
                        "UNSUPPORTED",
                        format!("{op_label} requires e2eeRemoteControl for E2EE workspaces"),
                        false,
                    ));
                }
                if !self
                    .e2ee_gateway
                    .has_verified_workspace_trust(workspace_id, &genesis_hash)
                {
                    return Err(err_struct(
                        "UNSUPPORTED",
                        format!("{op_label} requires an unlocked, ledger-verified E2EE workspace"),
                        false,
                    ));
                }
                Ok(())
            }
            Ok(WorkspaceSecurityMode::Unknown) | Err(_) => Err(err_struct(
                "UNSUPPORTED",
                format!("{op_label} requires a verified workspace security mode"),
                false,
            )),
        }
    }

    async fn verify_remote_backend_and_identity(
        &self,
        workspace_id: &WorkspaceId,
        requester_uid: &UserId,
    ) -> Result<(), McpStructuredError> {
        let Some(backend) = self.deps.backend.as_ref().map(Arc::clone) else {
            return Err(err_struct(
                "UNSUPPORTED",
                "Remote machine dispatch requires a connected cloud backend",
                false,
            ));
        };

        self.verify_remote_workspace_security_mode(workspace_id, "Remote machine dispatch")?;

        if backend.control_plane().has_authenticated_session() == Some(false) {
            return Err(err_struct(
                "SESSION_PERMISSION_DENIED",
                "Remote machine dispatch requires an authenticated session",
                false,
            ));
        }
        let backend_for_uid = Arc::clone(&backend);
        let auth_uid_res = tokio::task::spawn_blocking(move || {
            backend_for_uid.control_plane().authenticated_user_id()
        })
        .await
        .map_err(|e| err_struct("INTERNAL_ERROR", e.to_string(), false))?;
        let auth_uid = match auth_uid_res {
            Ok(Some(uid)) => uid,
            Ok(None) => {
                return Err(err_struct(
                    "SESSION_PERMISSION_DENIED",
                    "Remote machine dispatch requires an authenticated account",
                    false,
                ));
            }
            Err(err) if is_transient_port_error(&err) => {
                return Err(err_struct(
                    "MACHINE_ACCESS_UNAVAILABLE",
                    err.message().to_string(),
                    true,
                ));
            }
            Err(err) => return Err(map_port_err(err)),
        };
        if &auth_uid != requester_uid {
            return Err(err_struct(
                "SESSION_PERMISSION_DENIED",
                "Cross-account remote machine delegation is forbidden",
                false,
            ));
        }

        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn verify_remote_sync_handle_and_machine(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        target_machine_id: &str,
        remote_handle: &Arc<dyn RemoteSyncHandle>,
        requester_uid: &UserId,
        local_project_id: Option<&str>,
        wake_cache: Option<&mut BatchCloudWakeCache>,
    ) -> Result<(), McpStructuredError> {
        ensure_remote_machine_ready_or_wake(
            self.deps.backend.as_ref(),
            data_plane,
            workspace_id,
            requester_uid,
            target_machine_id,
            local_project_id,
            remote_handle,
            wake_cache,
        )
        .await
    }

    async fn verify_remote_preconditions(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        requester_uid: &UserId,
        target_machine_id: &str,
        local_project_id: Option<&str>,
        wake_cache: Option<&mut BatchCloudWakeCache>,
    ) -> Result<Arc<dyn RemoteSyncHandle>, McpStructuredError> {
        if self.deps.backend.is_none() {
            return Err(err_struct(
                "UNSUPPORTED",
                "Remote machine dispatch requires a connected cloud backend",
                false,
            ));
        }
        let Some(remote_handle) = self.remote_sync_handle_cloned() else {
            return Err(err_struct(
                "UNSUPPORTED",
                "Remote machine dispatch requires an active cloud sync handle",
                false,
            ));
        };
        self.verify_remote_backend_and_identity(workspace_id, requester_uid)
            .await?;
        self.verify_remote_sync_handle_and_machine(
            data_plane,
            workspace_id,
            target_machine_id,
            &remote_handle,
            requester_uid,
            local_project_id,
            wake_cache,
        )
        .await?;
        Ok(remote_handle)
    }

    async fn sync_remote_machine_flock(
        &self,
        remote_handle: &Arc<dyn RemoteSyncHandle>,
        workspace_id: &WorkspaceId,
        target_machine_id: &str,
    ) -> Result<(), McpStructuredError> {
        let rh = Arc::clone(remote_handle);
        let ws = workspace_id.0.clone();
        let mid = target_machine_id.to_string();
        let sync_res =
            tokio::task::spawn_blocking(move || rh.ensure_remote_machine_flock_synced(&ws, &mid))
                .await
                .map_err(|e| err_struct("INTERNAL_ERROR", e.to_string(), false))?;
        sync_res.map_err(|err| {
            err_struct(
                "SYNC_UNAVAILABLE",
                err.message().to_string(),
                is_transient_port_error(&err),
            )
        })
    }

    async fn sync_remote_session_doc(
        &self,
        remote_handle: &Arc<dyn RemoteSyncHandle>,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Result<(), McpStructuredError> {
        let rh = Arc::clone(remote_handle);
        let ws = workspace_id.0.clone();
        let sid = session_id.to_string();
        let sync_res =
            tokio::task::spawn_blocking(move || rh.ensure_remote_session_synced(&ws, &sid))
                .await
                .map_err(|e| err_struct("INTERNAL_ERROR", e.to_string(), false))?;
        sync_res.map_err(|err| {
            err_struct(
                "SYNC_UNAVAILABLE",
                err.message().to_string(),
                is_transient_port_error(&err),
            )
        })
    }

    async fn verify_remote_delegated_access(
        &self,
        workspace_id: &WorkspaceId,
        requester_uid: &UserId,
        target_machine_id: &str,
        local_project_id: Option<&str>,
    ) -> Result<(), McpStructuredError> {
        let Some(backend) = self.deps.backend.as_ref().map(Arc::clone) else {
            return Err(err_struct(
                "UNSUPPORTED",
                "Remote machine dispatch requires a connected cloud backend",
                false,
            ));
        };
        let check = MachineAccessCheck {
            workspace_id: workspace_id.clone(),
            requester_user_id: requester_uid.clone(),
            machine_id: Some(MachineId(target_machine_id.to_string())),
            local_project_id: local_project_id.map(|p| LocalProjectId(p.to_string())),
        };
        let decision = tokio::task::spawn_blocking(move || {
            backend
                .control_plane()
                .verify_delegated_machine_access(&check)
        })
        .await
        .map_err(|e| err_struct("INTERNAL_ERROR", e.to_string(), false))?;

        match decision {
            Ok(MachineAccessDecision::Allowed) => Ok(()),
            Ok(MachineAccessDecision::Denied { reason }) => Err(err_struct(
                "SESSION_PERMISSION_DENIED",
                format!("Machine access denied for {target_machine_id}: {reason}"),
                false,
            )),
            Err(err) if is_transient_port_error(&err) => Err(err_struct(
                "MACHINE_ACCESS_UNAVAILABLE",
                err.message().to_string(),
                true,
            )),
            Err(err)
                if matches!(
                    err.kind(),
                    PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                ) =>
            {
                Err(err_struct(
                    "SESSION_PERMISSION_DENIED",
                    err.message().to_string(),
                    false,
                ))
            }
            Err(err) => Err(map_port_err(err)),
        }
    }

    /// Validates remote target permissions, presence, machine-flock config/project ownership,
    /// and MCP server selection for `lody_session_create`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn prepare_remote_create_target(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        requester_uid: &UserId,
        target_machine_id: &str,
        wc_obj: &serde_json::Map<String, Value>,
        agent_cfg_selector: &str,
        req_mcp_server_ids: Option<&[String]>,
        wake_cache: Option<&mut BatchCloudWakeCache>,
    ) -> Result<RemoteCreateTarget, McpStructuredError> {
        let wc_kind = wc_obj.get("kind").and_then(Value::as_str).map(str::trim);
        let hint_local_project_id = (wc_kind == Some("local"))
            .then(|| {
                wc_obj
                    .get("projectId")
                    .or_else(|| wc_obj.get("localProjectId"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .flatten();
        let remote_handle = self
            .verify_remote_preconditions(
                data_plane,
                workspace_id,
                requester_uid,
                target_machine_id,
                hint_local_project_id,
                wake_cache,
            )
            .await?;
        self.sync_remote_machine_flock(&remote_handle, workspace_id, target_machine_id)
            .await?;

        let (project_value, local_project_id): (Option<Value>, Option<String>) = match wc_kind {
            Some("chat") => {
                if wc_obj.get("projectId").is_some_and(|v| !v.is_null())
                    || wc_obj.get("localProjectId").is_some_and(|v| !v.is_null())
                    || wc_obj.get("worktree").is_some_and(|v| !v.is_null())
                    || wc_obj.get("branch").is_some_and(|v| !v.is_null())
                {
                    return Err(err_struct(
                        "INVALID_INPUT",
                        "workContext.kind='chat' cannot specify projectId, worktree, or branch",
                        false,
                    ));
                }
                (None, None)
            }
            Some("local") => {
                let Some(pid) = wc_obj
                    .get("projectId")
                    .or_else(|| wc_obj.get("localProjectId"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return Err(err_struct(
                        "INVALID_INPUT",
                        "workContext.projectId is required when kind='local'",
                        false,
                    ));
                };
                let use_worktree = match wc_obj.get("worktree") {
                    None | Some(Value::Null) => false,
                    Some(Value::Bool(b)) => *b,
                    Some(_) => {
                        return Err(err_struct(
                            "INVALID_INPUT",
                            "workContext.worktree must be a boolean",
                            false,
                        ));
                    }
                };
                let branch = match wc_obj.get("branch") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) => {
                        let trimmed = s.trim();
                        if trimmed.is_empty() {
                            return Err(err_struct(
                                "INVALID_INPUT",
                                "workContext.branch cannot be empty",
                                false,
                            ));
                        }
                        Some(trimmed.to_string())
                    }
                    Some(_) => {
                        return Err(err_struct(
                            "INVALID_INPUT",
                            "workContext.branch must be a string",
                            false,
                        ));
                    }
                };
                // Remote local projects exist exclusively in the target machine's synced Flock;
                // never fall back to the caller's own SQLite project store.
                let _proj = verify_remote_local_project_ownership(
                    data_plane,
                    workspace_id,
                    target_machine_id,
                    pid,
                )?;

                // Strictly adhere to TS ProjectRefSchema (`kind`, `localProjectId`, optional
                // `useWorktree`, `branch`) so remote executors accept the metadata cleanly.
                let mut proj_map = serde_json::Map::from_iter([
                    ("kind".to_string(), json!("local")),
                    ("localProjectId".to_string(), json!(pid)),
                ]);
                if use_worktree {
                    proj_map.insert("useWorktree".to_string(), json!(true));
                }
                if let Some(ref b) = branch {
                    proj_map.insert("branch".to_string(), json!(b));
                }
                (Some(Value::Object(proj_map)), Some(pid.to_string()))
            }
            Some("github") => (
                Some(
                    self.resolve_github_project(workspace_id, requester_uid, wc_obj)
                        .await?,
                ),
                None,
            ),
            Some("gitlab") => {
                let caps = remote_machine_capabilities(data_plane, workspace_id, target_machine_id);
                crate::mcp_session_orchestration::check_remote_gitlab_capability(
                    caps.as_ref(),
                    target_machine_id,
                )?;
                (
                    Some(crate::mcp_session_orchestration::resolve_gitlab_project(
                        wc_obj,
                    )?),
                    None,
                )
            }
            _ => {
                return Err(err_struct(
                    "INVALID_INPUT",
                    "workContext.kind must be 'chat', 'local', 'github' or 'gitlab'",
                    false,
                ));
            }
        };

        self.verify_remote_delegated_access(
            workspace_id,
            requester_uid,
            target_machine_id,
            local_project_id.as_deref(),
        )
        .await?;

        let agent_config = resolve_agent_config(
            data_plane,
            workspace_id,
            target_machine_id,
            agent_cfg_selector,
        )?;
        verify_agent_config_machine_ownership(
            &agent_config,
            target_machine_id,
            agent_cfg_selector,
        )?;

        let mcp_server_ids = match req_mcp_server_ids {
            Some(ids) => Some(normalize_mcp_server_ids(
                data_plane,
                workspace_id,
                target_machine_id,
                ids,
            )?),
            None => None,
        };

        Ok(RemoteCreateTarget {
            target_machine_id: target_machine_id.to_string(),
            project_value,
            agent_config,
            mcp_server_ids,
        })
    }

    pub(crate) fn resolve_remote_create_history_backend(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        target_machine_id: &str,
        invoking_history_backend: Option<&str>,
    ) -> Option<String> {
        if invoking_history_backend != Some("roost") {
            return Some("loro".to_string());
        }
        let Some(caps) = remote_machine_capabilities(data_plane, workspace_id, target_machine_id)
        else {
            return Some("loro".to_string());
        };
        let supports_roost = caps
            .get("sessionHistory")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            >= 5;
        if !supports_roost {
            return Some("loro".to_string());
        }
        let encrypted = matches!(
            self.resolve_workspace_mode(workspace_id),
            Ok(WorkspaceSecurityMode::Encrypted { .. })
        );
        if encrypted
            && caps
                .get("e2eeRoostStreams")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                < 1
        {
            return Some("loro".to_string());
        }
        Some("roost".to_string())
    }

    /// Validates remote target permissions, presence, session sync, and config ownership for
    /// `lody_session_chat`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn prepare_remote_chat_target(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        requester_uid: &UserId,
        target_sid: &str,
        target_meta: &NormalizedSessionMeta,
        delivery_mode: &str,
        req_mcp_server_ids: Option<&[String]>,
        wake_cache: Option<&mut BatchCloudWakeCache>,
    ) -> Result<RemoteChatTarget, McpStructuredError> {
        let is_roost = target_meta.history_backend.as_deref() == Some("roost");

        let target_machine_id = target_meta.machine_id.as_str();
        let local_project_id = extract_local_project_id_from_meta(target_meta);
        let remote_handle = self
            .verify_remote_preconditions(
                data_plane,
                workspace_id,
                requester_uid,
                target_machine_id,
                local_project_id.as_deref(),
                wake_cache,
            )
            .await?;
        self.verify_remote_delegated_access(
            workspace_id,
            requester_uid,
            target_machine_id,
            local_project_id.as_deref(),
        )
        .await?;

        self.sync_remote_machine_flock(&remote_handle, workspace_id, target_machine_id)
            .await?;
        // Roost stores its queue and cancelRequest in the session document too.
        if delivery_mode == "interrupt" {
            self.sync_remote_session_doc(&remote_handle, workspace_id, target_sid)
                .await?;
        }
        if is_roost {
            self.sync_remote_roost_history_for_read(workspace_id, target_sid)
                .await;
        } else if delivery_mode != "interrupt" {
            self.sync_remote_session_for_read(
                workspace_id,
                target_sid,
                Some(target_machine_id),
                target_meta.history_backend.as_deref(),
            )
            .await;
            if data_plane
                .read_loro_session_history_entries(workspace_id, target_sid)
                .is_err()
            {
                self.sync_remote_session_doc(&remote_handle, workspace_id, target_sid)
                    .await?;
            }
        }

        let Some(agent_config_id) = target_meta.agent_config_id.as_deref() else {
            return Err(err_struct(
                "INVALID_INPUT",
                format!("Target session '{target_sid}' has no agentConfigId"),
                false,
            ));
        };
        let agent_config =
            resolve_agent_config(data_plane, workspace_id, target_machine_id, agent_config_id)?;
        verify_agent_config_machine_ownership(&agent_config, target_machine_id, agent_config_id)?;

        let mcp_server_ids = match req_mcp_server_ids {
            Some(ids) => Some(normalize_mcp_server_ids(
                data_plane,
                workspace_id,
                target_machine_id,
                ids,
            )?),
            None => None,
        };

        let (entries, _) = self
            .read_session_raw_history_entries(
                workspace_id,
                target_sid,
                target_meta.history_backend.as_deref(),
            )
            .await
            .unwrap_or_default();
        let target_busy = remote_session_is_busy(&entries);

        let interrupt = if target_busy
            && delivery_mode == "interrupt"
            && target_meta.has_explicit_owner
            && target_meta.owner_user_id == requester_uid.0
        {
            RemoteInterrupt::observe(data_plane, workspace_id, target_meta, &entries)
        } else {
            None
        };
        Ok(RemoteChatTarget {
            interrupt,
            target_machine_id: target_machine_id.to_string(),
            agent_config,
            mcp_server_ids,
            target_busy,
            entries,
        })
    }

    /// Pushes remote session doc and workspace Meta deltas to cloud (`session-{sid}` before
    /// `Meta`) and ensures SSE observation stays active.
    pub(crate) async fn dispatch_remote_session_write(
        &self,
        workspace_id: &WorkspaceId,
        target_sid: &str,
    ) -> PortResult<()> {
        self.dispatch_remote_session_write_with_fence(workspace_id, target_sid, None)
            .await
    }

    async fn dispatch_remote_session_write_with_fence(
        &self,
        workspace_id: &WorkspaceId,
        target_sid: &str,
        deadline_ms: Option<i64>,
    ) -> PortResult<()> {
        if self.root_cancel.is_cancelled() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Daemon shutdown in progress before remote dispatch",
            ));
        }
        if let Some(dl_ms) = deadline_ms
            && self.deps.clock.now_epoch_ms().as_i64() >= dl_ms
        {
            return Err(PortError::new(
                PortErrorKind::Timeout,
                "Operation deadline elapsed before remote dispatch",
            ));
        }
        let Some(remote_handle) = self.remote_sync_handle_cloned() else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Remote machine dispatch requires an active cloud sync handle",
            ));
        };
        let is_roost = self
            .data_plane
            .as_ref()
            .and_then(|dp| read_session_history_backend(dp, workspace_id, target_sid))
            .as_deref()
            == Some("roost");
        let push_sink = self.push_sink_slot.read().clone();
        let ws = workspace_id.0.clone();
        let sid = target_sid.to_string();
        let clock = Arc::clone(&self.deps.clock);
        let cancel = self.root_cancel.clone();
        let res = tokio::task::spawn_blocking(move || {
            // Re-verify shutdown and deadline inside the blocking task right before transport I/O
            // in case blocking-pool queueing crossed the deadline or shutdown fired.
            if cancel.is_cancelled() {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Daemon shutdown in progress before remote dispatch",
                ));
            }
            if let Some(dl_ms) = deadline_ms
                && clock.now_epoch_ms().as_i64() >= dl_ms
            {
                return Err(PortError::new(
                    PortErrorKind::Timeout,
                    "Operation deadline elapsed before remote dispatch",
                ));
            }
            if is_roost && let Some(sink) = push_sink.as_ref() {
                let roost_room = DataPlaneRoom::RoostStream {
                    session_id: sid.clone(),
                };
                sink.notify_room_updated(&ws, roost_room.clone());
                sink.sync_room_for_read_blocking(
                    &ws,
                    roost_room,
                    0,
                    crate::remote_read_sync::TRANSIENT_ROOST_ROOM_RETAIN_MS,
                )
                .log_warn_if_err("mcp_remote_dispatch.roost_read_wake");
            }
            remote_handle.dispatch_remote_session_rooms(&ws, &sid)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        if let Err(ref err) = res {
            Err::<(), _>(err.clone()).log_warn_if_err("mcp_remote_dispatch.dispatch_rooms");
        }
        res
    }

    async fn revalidate_active_remote_operation_before_push(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        ws: &WorkspaceId,
        op: &StoredOperationRecord,
        ctx: &RemoteOpTargetContext,
    ) -> Result<(), McpStructuredError> {
        let requester_uid = UserId(op.requester_user_id.clone());
        self.verify_remote_backend_and_identity(ws, &requester_uid)
            .await?;

        let meta_fields = data_plane
            .read_session_meta_fields_map(ws, &ctx.target_sid)
            .map_err(map_port_err)?;
        let Some(fields) = meta_fields.as_ref() else {
            return Err(err_struct(
                "SESSION_NOT_FOUND",
                format!(
                    "Remote target session '{}' metadata is missing",
                    ctx.target_sid
                ),
                false,
            ));
        };
        let normalized_meta = normalize_meta_from_fields(
            &ctx.target_sid,
            fields,
            self.deps.clock.now_epoch_ms().as_i64(),
        );
        if normalized_meta.machine_id != ctx.expected_machine_id {
            return Err(err_struct(
                "SESSION_PERMISSION_DENIED",
                format!(
                    "Target session '{}' machine binding changed from '{}' to '{}'",
                    ctx.target_sid, ctx.expected_machine_id, normalized_meta.machine_id
                ),
                false,
            ));
        }
        if !normalized_meta.owner_user_id.is_empty()
            && normalized_meta.owner_user_id != requester_uid.0
        {
            return Err(err_struct(
                "SESSION_PERMISSION_DENIED",
                "Target session ownership does not match operation requester",
                false,
            ));
        }

        let meta_local_project_id = extract_local_project_id_from_meta(&normalized_meta);
        if let (Some(cmd_pid), Some(meta_pid)) = (
            ctx.cmd_local_project_id.as_deref(),
            meta_local_project_id.as_deref(),
        ) && cmd_pid != meta_pid
        {
            return Err(err_struct(
                "SESSION_PERMISSION_DENIED",
                "Target session project binding no longer matches operation command",
                false,
            ));
        }
        let local_project_id = meta_local_project_id.or_else(|| ctx.cmd_local_project_id.clone());

        let meta_agent_cfg = non_empty_trimmed_owned(normalized_meta.agent_config_id.as_deref());
        if let (Some(cmd_cfg), Some(meta_cfg)) = (
            ctx.cmd_agent_config_id.as_deref(),
            meta_agent_cfg.as_deref(),
        ) && cmd_cfg != meta_cfg
        {
            return Err(err_struct(
                "INVALID_INPUT",
                "Target session agentConfigId binding no longer matches operation command",
                false,
            ));
        }
        let agent_cfg_id = ctx.cmd_agent_config_id.clone().or(meta_agent_cfg);

        self.verify_remote_delegated_access(
            ws,
            &requester_uid,
            &ctx.expected_machine_id,
            local_project_id.as_deref(),
        )
        .await?;

        // Backend and ownership/permission invariants passed; an unattached sync handle during
        // daemon startup or transient disconnect must leave accepted ops pending rather than fail.
        let Some(remote_handle) = self.remote_sync_handle_cloned() else {
            return Err(err_struct(
                "SYNC_UNAVAILABLE",
                "Remote machine dispatch sync handle is not ready yet",
                true,
            ));
        };
        self.verify_remote_sync_handle_and_machine(
            data_plane,
            ws,
            &ctx.expected_machine_id,
            &remote_handle,
            &requester_uid,
            local_project_id.as_deref(),
            None,
        )
        .await?;

        self.sync_remote_machine_flock(&remote_handle, ws, &ctx.expected_machine_id)
            .await?;

        if let Some(pid) = local_project_id.as_deref() {
            drop(verify_remote_local_project_ownership(
                data_plane,
                ws,
                &ctx.expected_machine_id,
                pid,
            )?);
        }
        if let Some(cfg_id) = agent_cfg_id.as_deref() {
            let cfg = resolve_agent_config(data_plane, ws, &ctx.expected_machine_id, cfg_id)?;
            verify_agent_config_machine_ownership(&cfg, &ctx.expected_machine_id, cfg_id)?;
        }

        Ok(())
    }

    fn release_watch_if_matching_sink(&self, entry: HeldRemoteWatch) {
        let Some(sink) = self.push_sink_slot.read().clone() else {
            return;
        };
        if !std::sync::Weak::ptr_eq(&entry.sink, &Arc::downgrade(&sink)) {
            return;
        }
        let room = entry.room();
        let can_release = match entry.generation {
            HeldWatchGeneration::Unsupported => {
                entry.is_roost
                    || sink.room_observer_generation(&entry.workspace_id.0, &room)
                        == RoomObserverGeneration::Unsupported
            }
            HeldWatchGeneration::Active(expected_gen) => {
                sink.room_observer_generation(&entry.workspace_id.0, &room)
                    == RoomObserverGeneration::Active(expected_gen)
            }
        };
        if can_release {
            sink.release_room_observer(&entry.workspace_id.0, room);
        }
    }

    pub(crate) fn has_live_delegated_operation_watch(
        &self,
        requester_session_id: &str,
        operation_id: &str,
    ) -> bool {
        let entry = self
            .remote_retry_state
            .held_session_watches
            .lock()
            .get(&(requester_session_id.to_string(), operation_id.to_string()))
            .cloned();
        let Some(entry) = entry else {
            return false;
        };
        let Some(sink) = self.push_sink_slot.read().clone() else {
            return false;
        };
        if !std::sync::Weak::ptr_eq(&entry.sink, &Arc::downgrade(&sink)) {
            return false;
        }
        match entry.generation {
            HeldWatchGeneration::Unsupported => true,
            HeldWatchGeneration::Active(expected_gen) => {
                let room = entry.room();
                sink.room_observer_generation(&entry.workspace_id.0, &room)
                    == RoomObserverGeneration::Active(expected_gen)
            }
        }
    }

    fn remote_op_meta_signals_completion(&self, op: &StoredOperationRecord) -> bool {
        if op.state != OperationState::Active {
            return false;
        }
        let Some(dp) = self.data_plane.as_ref() else {
            return false;
        };
        let Some(ctx) = build_remote_op_target_context(dp, &self.deps.machine_id.0, op) else {
            return false;
        };
        if !ctx.input_durable || ctx.standalone {
            return false;
        }
        let ws = WorkspaceId(op.workspace_id.clone());
        let Ok(Some(fields)) = dp.read_session_meta_fields_map(&ws, &ctx.target_sid) else {
            return false;
        };
        let is_archived = fields.get("isArchived").and_then(Value::as_bool) == Some(true);
        let handled = fields.get("lastHandledUserMsgId").and_then(Value::as_str)
            == Some(ctx.user_turn_id.as_str());
        let failed = fields.get("lastFailedUserMsgId").and_then(Value::as_str)
            == Some(ctx.user_turn_id.as_str());
        let canceled = fields.get("lastCanceledTurn").and_then(Value::as_str)
            == Some(ctx.user_turn_id.as_str());
        is_archived || handled || failed || canceled
    }

    fn remote_op_needs_recovery_retry(&self, op: &StoredOperationRecord) -> bool {
        if op.state != OperationState::Active {
            return false;
        }
        let Some(dp) = self.data_plane.as_ref() else {
            return false;
        };
        let Some(ctx) = build_remote_op_target_context(dp, &self.deps.machine_id.0, op) else {
            return false;
        };
        !ctx.input_durable
            || (!ctx.standalone
                && self.push_sink_slot.read().is_some()
                && !self
                    .has_live_delegated_operation_watch(&op.requester_session_id, &op.operation_id))
    }

    pub(crate) fn retain_delegated_operation_watch(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        workspace_id: &WorkspaceId,
        target_sid: &str,
    ) {
        let Some(sink) = self.push_sink_slot.read().clone() else {
            return;
        };
        let is_roost = self
            .data_plane
            .as_ref()
            .and_then(|dp| read_session_history_backend(dp, workspace_id, target_sid))
            .as_deref()
            == Some("roost");
        let room = session_watch_room(target_sid, is_roost);
        let sink_ref = Arc::downgrade(&sink);
        let gen_before = sink.room_observer_generation(&workspace_id.0, &room);
        let key = (requester_session_id.to_string(), operation_id.to_string());
        let already_live = {
            let held = self.remote_retry_state.held_session_watches.lock();
            held.get(&key).is_some_and(|existing| {
                std::sync::Weak::ptr_eq(&existing.sink, &sink_ref)
                    && existing.is_roost == is_roost
                    && match (existing.generation, gen_before) {
                        (
                            HeldWatchGeneration::Unsupported,
                            RoomObserverGeneration::Unsupported | RoomObserverGeneration::Inactive,
                        ) if is_roost => true,
                        (HeldWatchGeneration::Unsupported, RoomObserverGeneration::Unsupported) => {
                            true
                        }
                        (HeldWatchGeneration::Active(a), RoomObserverGeneration::Active(b)) => {
                            a == b
                        }
                        _ => false,
                    }
            })
        };
        if already_live {
            return;
        }
        sink.retain_room_observer(&workspace_id.0, room.clone());
        let recorded_gen = match sink.room_observer_generation(&workspace_id.0, &room) {
            RoomObserverGeneration::Unsupported => HeldWatchGeneration::Unsupported,
            RoomObserverGeneration::Active(g) => HeldWatchGeneration::Active(g),
            RoomObserverGeneration::Inactive if is_roost => HeldWatchGeneration::Unsupported,
            RoomObserverGeneration::Inactive => {
                self.remote_retry_state
                    .held_session_watches
                    .lock()
                    .remove(&key);
                return;
            }
        };
        self.remote_retry_state.held_session_watches.lock().insert(
            key,
            HeldRemoteWatch {
                workspace_id: workspace_id.clone(),
                target_sid: target_sid.to_string(),
                is_roost,
                sink: sink_ref,
                generation: recorded_gen,
            },
        );
        self.remote_retry_state.bump_deadline_epoch();
        self.ensure_remote_deadline_reaper_running();
    }

    pub(crate) fn release_delegated_operation_watch(
        &self,
        requester_session_id: &str,
        operation_id: &str,
    ) {
        let removed = self
            .remote_retry_state
            .held_session_watches
            .lock()
            .remove(&(requester_session_id.to_string(), operation_id.to_string()));
        if let Some(entry) = removed {
            self.release_watch_if_matching_sink(entry);
            self.remote_retry_state.bump_deadline_epoch();
        }
    }

    /// Releases every retained delegated session observer on daemon shutdown.
    pub(crate) fn release_all_delegated_operation_watches(&self) {
        let drained: Vec<HeldRemoteWatch> = {
            let mut held = self.remote_retry_state.held_session_watches.lock();
            std::mem::take(&mut *held).into_values().collect()
        };
        self.remote_retry_state.bump_deadline_epoch();
        for entry in drained {
            self.release_watch_if_matching_sink(entry);
        }
    }

    /// Ensures overdue held operations expire and release their observers even without caller polling.
    pub(crate) fn ensure_remote_deadline_reaper_running(&self) {
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let Some((token, mut deadline_rx)) = self
            .remote_retry_state
            .try_acquire_deadline_reaper(self.root_cancel.is_cancelled())
        else {
            return;
        };
        let this = self.clone();
        drop(rt.spawn(async move {
            let mut guard = DeadlineReaperGuard {
                state: Arc::clone(&this.remote_retry_state),
                token,
                armed: true,
            };
            loop {
                if this.root_cancel.is_cancelled() {
                    this.release_all_delegated_operation_watches();
                    return;
                }
                // Observe watch state BEFORE scanning inbox and held watches so concurrent
                // insertions or releases never miss a wakeup between scan and select!.
                drop(deadline_rx.borrow_and_update());
                let now_ms = this.deps.clock.now_epoch_ms().as_i64();
                let this_reap = this.clone();
                let (has_held_watches, min_remaining_ms) = tokio::task::spawn_blocking(move || {
                    let watched_workspaces: BTreeSet<WorkspaceId> = this_reap
                        .remote_retry_state
                        .held_session_watches
                        .lock()
                        .values()
                        .map(|entry| entry.workspace_id.clone())
                        .collect();
                    let expired = match this_reap.deps.inbox.expire_overdue_operations(now_ms) {
                        Ok(count) => count,
                        Err(err) => {
                            Err::<(), _>(err)
                                .log_warn_if_err("mcp_remote_dispatch.deadline_reaper");
                            0
                        }
                    };
                    if expired > 0 {
                        for ws in &watched_workspaces {
                            this_reap.wake_workspace_supervisor(ws);
                        }
                    }
                    this_reap.sync_held_delegated_operation_watches();
                    let held_keys: BTreeSet<(String, String)> = this_reap
                        .remote_retry_state
                        .held_session_watches
                        .lock()
                        .keys()
                        .cloned()
                        .collect();
                    if held_keys.is_empty() {
                        return (false, None);
                    }
                    let min_remaining_ms = this_reap
                        .deps
                        .inbox
                        .list_active_operations()
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|op| {
                            held_keys.contains(&(
                                op.requester_session_id.clone(),
                                op.operation_id.clone(),
                            ))
                        })
                        .filter_map(|op| parse_iso_ms(&op.deadline_at))
                        .map(|dl| dl.saturating_sub(now_ms).max(1) as u64)
                        .min();
                    (true, min_remaining_ms)
                })
                .await
                .unwrap_or((false, None));

                let next_wait_ms = if !has_held_watches {
                    let mut reaper = this.remote_retry_state.deadline_reaper_state.lock();
                    if this
                        .remote_retry_state
                        .held_session_watches
                        .lock()
                        .is_empty()
                    {
                        // Disarm under the reaper lock before returning so an overlapping
                        // newly-spawned reaper's ownership token can never be cleared on Drop.
                        guard.disarm_locked(&mut reaper);
                        return;
                    }
                    continue;
                } else {
                    min_remaining_ms
                        .unwrap_or(MAX_REMOTE_PUSH_BACKOFF_MS)
                        .clamp(1, MAX_REMOTE_PUSH_BACKOFF_MS)
                };

                tokio::select! {
                    _ = this.root_cancel.cancelled() => {
                        this.release_all_delegated_operation_watches();
                        return;
                    }
                    changed = deadline_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(next_wait_ms)) => {}
                }
            }
        }));
    }

    /// Releases any retained remote session observers whose operation is no longer Active
    /// (settled, cancelled, expired, or revoked).
    pub(crate) fn sync_held_delegated_operation_watches(&self) {
        let Ok(active) = self.deps.inbox.list_active_operations() else {
            return;
        };
        let active_keys: BTreeSet<(String, String)> = active
            .into_iter()
            .map(|op| (op.requester_session_id, op.operation_id))
            .collect();
        let stale: Vec<HeldRemoteWatch> = {
            let mut held = self.remote_retry_state.held_session_watches.lock();
            let stale_keys: Vec<(String, String)> = held
                .keys()
                .filter(|k| !active_keys.contains(*k))
                .cloned()
                .collect();
            stale_keys
                .into_iter()
                .filter_map(|k| held.remove(&k))
                .collect()
        };
        for entry in stale {
            self.release_watch_if_matching_sink(entry);
        }
    }

    /// Reconciles, re-validates, and pushes an `Active` remote operation when its local write
    /// has not yet been confirmed on cloud or its completion has not yet settled.
    pub(crate) async fn recover_remote_active_operation(
        &self,
        op: &StoredOperationRecord,
        fail_non_retryable_in_inbox: bool,
    ) -> Result<StoredOperationRecord, McpStructuredError> {
        if op.state != OperationState::Active {
            self.release_delegated_operation_watch(&op.requester_session_id, &op.operation_id);
            return Ok(op.clone());
        }
        let Some(dp) = self.data_plane.as_ref().map(Arc::clone) else {
            return Ok(op.clone());
        };
        let Some(ctx) = build_remote_op_target_context(&dp, &self.deps.machine_id.0, op) else {
            return Ok(op.clone());
        };
        let ws = WorkspaceId(op.workspace_id.clone());

        if let Some(rh) = self.remote_sync_handle_cloned() {
            let rh_meta = Arc::clone(&rh);
            let ws_meta = op.workspace_id.clone();
            drop(
                tokio::task::spawn_blocking(move || rh_meta.refresh_workspace_meta(&ws_meta)).await,
            );
        }
        let initial_roost =
            read_session_history_backend(&dp, &ws, &ctx.target_sid).as_deref() == Some("roost");
        if initial_roost {
            self.sync_remote_roost_history_for_read(&ws, &ctx.target_sid)
                .await;
        } else {
            self.sync_remote_session_for_read(
                &ws,
                &ctx.target_sid,
                Some(&ctx.expected_machine_id),
                None,
            )
            .await;
        }

        let mut latest_op = op.clone();
        let this_rec = self.clone();
        let dp_rec = Arc::clone(&dp);
        let op_rec = latest_op.clone();
        if let Some(reconciled) = tokio::task::spawn_blocking(move || {
            this_rec.reconcile_single_active_operation(&dp_rec, &op_rec, false)
        })
        .await
        .unwrap_or(None)
        {
            latest_op = reconciled;
            if latest_op.state == OperationState::Finished {
                self.release_delegated_operation_watch(&op.requester_session_id, &op.operation_id);
                return Ok(latest_op);
            }
        }

        if let Some(expired_res) = self.stop_if_operation_expired(&latest_op).await {
            return expired_res;
        }

        let meta_opt = dp
            .read_session_meta_fields_map(&ws, &ctx.target_sid)
            .ok()
            .flatten()
            .map(|fields| {
                normalize_meta_from_fields(
                    &ctx.target_sid,
                    &fields,
                    self.deps.clock.now_epoch_ms().as_i64(),
                )
            });
        let is_roost =
            meta_opt.as_ref().and_then(|m| m.history_backend.as_deref()) == Some("roost");
        if is_roost && !initial_roost {
            self.sync_remote_roost_history_for_read(&ws, &ctx.target_sid)
                .await;
        }
        let entries = if is_roost {
            dp.roost_read_raw_entries(&ws, &ctx.target_sid)
        } else {
            dp.read_loro_session_history_entries(&ws, &ctx.target_sid)
        }
        .unwrap_or_default();

        if remote_turn_already_progressed(meta_opt.as_ref(), &entries, &ctx.user_turn_id) {
            if !ctx.input_durable {
                let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                let deps_upd = Arc::clone(&self.deps);
                let req_sid = op.requester_session_id.clone();
                let op_id = op.operation_id.clone();
                let item_index = ctx.item_index;
                let target_sid = ctx.target_sid.clone();
                let user_turn_id = ctx.user_turn_id.clone();
                if let Ok(Some(marked)) = tokio::task::spawn_blocking(move || {
                    deps_upd
                        .inbox
                        .update_operation_item_target(
                            &req_sid,
                            &op_id,
                            item_index,
                            Some(&target_sid),
                            Some(&user_turn_id),
                            true,
                            now_ms,
                        )
                        .ok()
                        .flatten()
                })
                .await
                {
                    latest_op = marked;
                }
            }
            if latest_op.state == OperationState::Active {
                if let Err(err) = self
                    .revalidate_active_remote_operation_before_push(&dp, &ws, &latest_op, &ctx)
                    .await
                {
                    if !err.retryable {
                        self.release_delegated_operation_watch(
                            &op.requester_session_id,
                            &op.operation_id,
                        );
                    }
                    return Err(err);
                }
                if let Some(expired_res) = self.stop_if_operation_expired(&latest_op).await {
                    return expired_res;
                }
                if !ctx.standalone {
                    self.retain_delegated_operation_watch(
                        &op.requester_session_id,
                        &op.operation_id,
                        &ws,
                        &ctx.target_sid,
                    );
                }
            }
            return Ok(latest_op);
        }

        let locally_materialized = local_session_has_materialized_turn(
            &dp,
            &ws,
            op.kind,
            &ctx.target_sid,
            &ctx.user_turn_id,
            meta_opt.as_ref(),
            &entries,
        );
        if !locally_materialized {
            return Ok(latest_op);
        }

        if let Err(err) = self
            .revalidate_active_remote_operation_before_push(&dp, &ws, &latest_op, &ctx)
            .await
        {
            if fail_non_retryable_in_inbox && !err.retryable && !ctx.input_durable {
                let op_err = OperationItemError {
                    code: err.code.clone(),
                    message: err.message.clone(),
                    retryable: false,
                };
                self.settle_failed_operation_async(
                    crate::mcp_session_orchestration::FailedOperationSettlement {
                        requester_session_id: &op.requester_session_id,
                        operation_id: &op.operation_id,
                        target_sid: &ctx.target_sid,
                        user_turn_id: &ctx.user_turn_id,
                        op_err,
                        standalone: ctx.standalone,
                        now_ms: self.deps.clock.now_epoch_ms().as_i64(),
                        log_label: "mcp_remote_dispatch.fail_revalidation",
                    },
                )
                .await;
                self.release_delegated_operation_watch(&op.requester_session_id, &op.operation_id);
            } else if !err.retryable {
                self.release_delegated_operation_watch(&op.requester_session_id, &op.operation_id);
            }
            return Err(err);
        }

        // Re-verify fresh inbox state and current clock after async revalidation and before
        // dispatching so operations that expired, settled, or cancelled during `.await` never push.
        let deps_fresh = Arc::clone(&self.deps);
        let req_sid_fresh = op.requester_session_id.clone();
        let op_id_fresh = op.operation_id.clone();
        let fresh_res = tokio::task::spawn_blocking(move || {
            deps_fresh
                .inbox
                .get_operation_for_requester(&req_sid_fresh, &op_id_fresh)
        })
        .await
        .unwrap_or_else(|e| Err(PortError::new(PortErrorKind::Internal, e.to_string())));
        match fresh_res {
            Ok(Some(fresh)) => {
                if fresh.state != OperationState::Active {
                    self.release_delegated_operation_watch(
                        &op.requester_session_id,
                        &op.operation_id,
                    );
                    return Ok(fresh);
                }
                latest_op = fresh;
            }
            Ok(None) => {
                self.release_delegated_operation_watch(&op.requester_session_id, &op.operation_id);
                return Err(err_struct(
                    "OPERATION_NOT_FOUND",
                    format!("Operation '{}' not found", op.operation_id),
                    false,
                ));
            }
            Err(err) => {
                Err::<(), _>(err.clone()).log_warn_if_err("mcp_remote_dispatch.pre_push_reload_op");
                return Err(Self::map_inbox_port_err(err));
            }
        }
        if let Some(expired_res) = self.stop_if_operation_expired(&latest_op).await {
            return expired_res;
        }
        if self.root_cancel.is_cancelled() {
            return Err(err_struct(
                "UNAVAILABLE",
                "Daemon shutdown in progress before remote dispatch",
                true,
            ));
        }

        if ctx.input_durable && !ctx.standalone {
            self.retain_delegated_operation_watch(
                &op.requester_session_id,
                &op.operation_id,
                &ws,
                &ctx.target_sid,
            );
        }

        match self
            .dispatch_remote_session_write_with_fence(
                &ws,
                &ctx.target_sid,
                parse_iso_ms(&latest_op.deadline_at),
            )
            .await
        {
            Ok(()) => {
                let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                let this_post = self.clone();
                let dp_post = Arc::clone(&dp);
                let mut latest_post = latest_op.clone();
                let req_sid = op.requester_session_id.clone();
                let op_id = op.operation_id.clone();
                let input_durable = ctx.input_durable;
                let standalone = ctx.standalone;
                let item_index = ctx.item_index;
                let target_sid = ctx.target_sid.clone();
                let user_turn_id = ctx.user_turn_id.clone();
                let (settled_early, updated_latest) = tokio::task::spawn_blocking(move || {
                    if !input_durable {
                        if standalone {
                            if let Ok(Some(settled)) = this_post.deps.inbox.settle_operation_direct(
                                &req_sid,
                                &op_id,
                                OperationItemStatus::Succeeded,
                                Some(&target_sid),
                                Some(&user_turn_id),
                                None,
                                None,
                                None,
                                true,
                                true,
                                now_ms,
                            ) {
                                return (Some(settled), latest_post);
                            }
                        } else if let Ok(Some(marked)) =
                            this_post.deps.inbox.update_operation_item_target(
                                &req_sid,
                                &op_id,
                                item_index,
                                Some(&target_sid),
                                Some(&user_turn_id),
                                true,
                                now_ms,
                            )
                        {
                            latest_post = marked;
                        }
                    }
                    if let Some(reconciled) =
                        this_post.reconcile_single_active_operation(&dp_post, &latest_post, false)
                    {
                        latest_post = reconciled;
                    }
                    (None, latest_post)
                })
                .await
                .unwrap_or((None, latest_op.clone()));

                if let Some(settled) = settled_early {
                    self.release_delegated_operation_watch(
                        &op.requester_session_id,
                        &op.operation_id,
                    );
                    return Ok(settled);
                }
                latest_op = updated_latest;
                if latest_op.state == OperationState::Active {
                    if !ctx.standalone {
                        self.retain_delegated_operation_watch(
                            &op.requester_session_id,
                            &op.operation_id,
                            &ws,
                            &ctx.target_sid,
                        );
                    }
                } else {
                    self.release_delegated_operation_watch(
                        &op.requester_session_id,
                        &op.operation_id,
                    );
                }
            }
            Err(_) => {
                if let Some(expired_res) = self.stop_if_operation_expired(&latest_op).await {
                    return expired_res;
                }
            }
        }
        Ok(latest_op)
    }

    /// Startup recovery helper invoked when [`RemoteSyncHandle`] is attached. Serializes per
    /// operation lock with concurrent retries so unpushed remote writes are flushed cleanly.
    pub(crate) async fn recover_remote_active_operation_on_startup(
        &self,
        op: &StoredOperationRecord,
    ) {
        if self.root_cancel.is_cancelled() {
            return;
        }
        let Ok(_permit) = self.remote_retry_state.recovery_semaphore.acquire().await else {
            return;
        };
        if self.root_cancel.is_cancelled() {
            return;
        }
        let _op_guard = self
            .acquire_mcp_op_lock(&op.requester_session_id, &op.operation_id)
            .await;
        if self.root_cancel.is_cancelled() {
            return;
        }
        let deps_load = Arc::clone(&self.deps);
        let req_sid_load = op.requester_session_id.clone();
        let op_id_load = op.operation_id.clone();
        let load_res = tokio::task::spawn_blocking(move || {
            deps_load
                .inbox
                .get_operation_for_requester(&req_sid_load, &op_id_load)
        })
        .await
        .unwrap_or_else(|e| Err(PortError::new(PortErrorKind::Internal, e.to_string())));
        let current = match load_res {
            Ok(Some(found)) => found,
            Ok(None) => {
                self.release_delegated_operation_watch(&op.requester_session_id, &op.operation_id);
                return;
            }
            Err(err) => {
                Err::<(), _>(err.clone()).log_warn_if_err("mcp_remote_dispatch.startup_load_op");
                if let Some(expired_res) = self.stop_if_operation_expired(op).await {
                    drop(expired_res);
                    return;
                }
                if is_transient_port_error(&err) && self.remote_op_needs_recovery_retry(op) {
                    self.schedule_bounded_remote_op_retry(
                        &op.requester_session_id,
                        &op.operation_id,
                    );
                }
                return;
            }
        };
        match self.recover_remote_active_operation(&current, true).await {
            Ok(updated) => {
                if self.remote_op_needs_recovery_retry(&updated) {
                    self.schedule_bounded_remote_op_retry(
                        &updated.requester_session_id,
                        &updated.operation_id,
                    );
                }
            }
            Err(err) => {
                if err.retryable && self.remote_op_needs_recovery_retry(&current) {
                    self.schedule_bounded_remote_op_retry(
                        &current.requester_session_id,
                        &current.operation_id,
                    );
                }
                Err::<(), _>(PortError::new(PortErrorKind::Unavailable, err.message))
                    .log_warn_if_err("mcp_remote_dispatch.startup_recovery");
            }
        }
    }

    /// Resolves a matched existing MCP operation on retry (re-validating and re-pushing active
    /// remote writes when needed, acknowledging finished receipts, or returning `Ok(None)` when
    /// un-materialized local/remote input should continue into the materialization path).
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn resolve_matched_mcp_operation_retry(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        mut op: StoredOperationRecord,
        is_remote: bool,
        requester_uid: &UserId,
        ack_label: &'static str,
        now_ms: i64,
    ) -> Result<Option<StoredOperationRecord>, McpStructuredError> {
        if op.requester_user_id != requester_uid.0 {
            return Err(err_struct(
                "SESSION_PERMISSION_DENIED",
                "Operation belongs to a different account",
                false,
            ));
        }
        if is_remote && op.state == OperationState::Active {
            let already_durable = op.items.first().is_some_and(|it| it.input_durable);
            if already_durable {
                op = self.recover_remote_active_operation(&op, false).await?;
            } else if let Some(sid) = op
                .items
                .first()
                .and_then(|it| it.target_session_id.as_deref())
            {
                let target_backend = read_session_history_backend(data_plane, workspace_id, sid);
                if target_backend.as_deref() == Some("roost") {
                    self.sync_remote_roost_history_for_read(workspace_id, sid)
                        .await;
                } else {
                    self.sync_remote_session_for_read(
                        workspace_id,
                        sid,
                        None,
                        target_backend.as_deref(),
                    )
                    .await;
                }
                if let Some(reconciled) =
                    self.reconcile_single_active_operation(data_plane, &op, false)
                {
                    op = reconciled;
                }
            }
        }
        let already_done = op.state == OperationState::Finished
            || op.items.first().is_some_and(|it| it.input_durable);
        if !already_done {
            return Ok(None);
        }
        if op.state == OperationState::Finished {
            let deps_ack = Arc::clone(&self.deps);
            let req_sid = op.requester_session_id.clone();
            let op_id = op.operation_id.clone();
            if let Some(res) = tokio::task::spawn_blocking(move || {
                deps_ack
                    .inbox
                    .acknowledge_operation_receipt(&req_sid, &op_id, now_ms)
            })
            .await
            .warn_on_err("mcp_remote_dispatch.ack_receipt_join")
            {
                res.log_warn_if_err(ack_label);
            }
        }
        Ok(Some(op))
    }

    /// Reacquires `op_lock`, reloads the latest operation row (failing closed on inbox errors or
    /// disappearance instead of reusing stale pre-lock Active state), re-verifies all 4 retry
    /// identity invariants, and reconciles/acknowledges the retry.
    pub(crate) async fn resolve_locked_mcp_operation_retry(
        &self,
        check: LockedMcpRetryCheck<'_>,
    ) -> Result<Option<StoredOperationRecord>, McpStructuredError> {
        let _op_guard = self
            .acquire_mcp_op_lock(check.invoking_session_id, check.operation_id)
            .await;
        let deps_load = Arc::clone(&self.deps);
        let req_sid = check.invoking_session_id.to_string();
        let op_id = check.operation_id.to_string();
        let load_res = tokio::task::spawn_blocking(move || {
            deps_load
                .inbox
                .get_operation_for_requester(&req_sid, &op_id)
        })
        .await
        .unwrap_or_else(|e| Err(PortError::new(PortErrorKind::Internal, e.to_string())));
        let existing_op = match load_res {
            Ok(Some(reloaded)) => reloaded,
            Ok(None) => {
                self.release_delegated_operation_watch(
                    check.invoking_session_id,
                    check.operation_id,
                );
                return Err(err_struct(
                    "OPERATION_NOT_FOUND",
                    format!("Operation '{}' not found", check.operation_id),
                    false,
                ));
            }
            Err(err) => {
                return Err(Self::map_inbox_port_err(err));
            }
        };
        if !lody_ports::operation_retry_identity_matches(
            &existing_op,
            &check.workspace_id.0,
            check.expected_kind,
            check.expected_fingerprint,
            &check.requester_uid.0,
            check.source_turn_id,
        ) || crate::mcp_session_orchestration::parse_canonical_command_object(
            &existing_op.canonical_command_json,
        )
        .is_none()
        {
            return Err(err_struct(
                "OPERATION_ID_REUSED",
                format!(
                    "operationId '{}' was already used with different parameters",
                    check.operation_id
                ),
                false,
            ));
        }
        self.resolve_matched_mcp_operation_retry(
            check.data_plane,
            check.workspace_id,
            existing_op,
            check.is_remote,
            check.requester_uid,
            check.ack_label,
            check.now_ms,
        )
        .await
    }

    /// Dispatches remote session/Meta rooms first (failing closed before marking `input_durable`
    /// or settling standalone), or immediately marks local writes durable.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn finalize_session_write_operation(
        &self,
        invoking_session_id: &str,
        operation_id: &str,
        workspace_id: &WorkspaceId,
        target_sid: &str,
        user_turn_id: &str,
        is_remote: bool,
        standalone: bool,
    ) -> PortResult<Option<StoredOperationRecord>> {
        if is_remote
            && self
                .dispatch_remote_session_write(workspace_id, target_sid)
                .await
                .is_err()
        {
            self.schedule_bounded_remote_op_retry(invoking_session_id, operation_id);
            return Ok(None);
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let deps_fin = Arc::clone(&self.deps);
        let req_sid = invoking_session_id.to_string();
        let op_id = operation_id.to_string();
        let tgt_sid = target_sid.to_string();
        let turn_id = user_turn_id.to_string();
        let out = tokio::task::spawn_blocking(move || {
            if standalone {
                deps_fin.inbox.settle_operation_direct(
                    &req_sid,
                    &op_id,
                    OperationItemStatus::Succeeded,
                    Some(&tgt_sid),
                    Some(&turn_id),
                    None,
                    None,
                    None,
                    true,
                    true,
                    now_ms,
                )
            } else {
                deps_fin.inbox.update_operation_item_target(
                    &req_sid,
                    &op_id,
                    0,
                    Some(&tgt_sid),
                    Some(&turn_id),
                    true,
                    now_ms,
                )
            }
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        if is_remote && !standalone {
            self.retain_delegated_operation_watch(
                invoking_session_id,
                operation_id,
                workspace_id,
                target_sid,
            );
        }
        Ok(out)
    }

    pub(crate) async fn dispatch_remote_session_cancel_signal(
        &self,
        workspace_id: &WorkspaceId,
        target_sid: &str,
        user_turn_id: &str,
    ) -> Result<(), McpStructuredError> {
        self.verify_remote_workspace_security_mode(workspace_id, "Remote session cancel")?;
        let Some(dp) = &self.data_plane else {
            return Err(err_struct(
                "UNAVAILABLE",
                "Data plane is unavailable for remote session cancel",
                true,
            ));
        };
        let mut updates = BTreeMap::new();
        updates.insert("lastCanceledTurn".to_string(), json!(user_turn_id));
        dp.update_loro_session_meta_fields(workspace_id, target_sid, &updates)
            .map_err(map_port_err)?;
        if let Some(push_sink) = self.push_sink_slot.read().clone() {
            push_sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
        }
        Ok(())
    }

    /// Reconciles active MCP operations whose target matches `session_id` after a session room
    /// update arrives (for example from cloud SSE on remote execution completion).
    pub(crate) fn reconcile_active_operations_for_session(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        let Some(dp) = &self.data_plane else {
            return;
        };
        let Ok(active) = self.deps.inbox.list_active_operations() else {
            return;
        };
        for op in &active {
            if op.workspace_id != workspace_id.0 {
                continue;
            }
            let matches_first = op
                .items
                .first()
                .and_then(|it| it.target_session_id.as_deref())
                == Some(session_id);
            let settled_any = if matches_first && op.items.len() == 1 {
                self.reconcile_single_active_operation(dp, op, false)
                    .is_some_and(|r| r.state == OperationState::Finished)
            } else if op
                .items
                .iter()
                .any(|it| it.target_session_id.as_deref() == Some(session_id))
            {
                self.reconcile_batch_items_for_session(dp, op, session_id)
            } else {
                false
            };
            if settled_any {
                self.wake_workspace_supervisor(workspace_id);
                crate::mcp_session_orchestration::notify_wait_operation(
                    &op.requester_session_id,
                    &op.operation_id,
                );
            }
        }
    }

    pub(crate) fn schedule_bounded_remote_op_retry(
        &self,
        requester_session_id: &str,
        operation_id: &str,
    ) {
        let key = (requester_session_id.to_string(), operation_id.to_string());
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let Some(mut reconnect_rx) = self
            .remote_retry_state
            .subscribe_and_register_inflight(key.clone())
        else {
            return;
        };
        let this = self.clone();
        drop(rt.spawn(async move {
            let _guard = InflightRetryGuard {
                state: Arc::clone(&this.remote_retry_state),
                key: key.clone(),
            };
            let mut attempt: u32 = 0;
            loop {
                let now_ms = this.deps.clock.now_epoch_ms().as_i64();
                let deps_c1 = Arc::clone(&this.deps);
                let key_c1 = key.clone();
                let check_res = tokio::task::spawn_blocking(move || {
                    deps_c1
                        .inbox
                        .get_operation_for_requester(&key_c1.0, &key_c1.1)
                })
                .await
                .unwrap_or_else(|e| Err(PortError::new(PortErrorKind::Internal, e.to_string())));
                let cur_check = match check_res {
                    Ok(Some(found)) => Some(found),
                    Ok(None) => return,
                    Err(err) => {
                        let transient = is_transient_port_error(&err);
                        Err::<(), _>(err).log_warn_if_err("mcp_remote_dispatch.retry_check_op");
                        if !transient {
                            return;
                        }
                        None
                    }
                };
                let deadline_ms = if let Some(ref cur) = cur_check {
                    if !this.remote_op_needs_recovery_retry(cur) {
                        return;
                    }
                    let dl = parse_iso_ms(&cur.deadline_at);
                    if let Some(dl_ms) = dl
                        && now_ms >= dl_ms
                    {
                        drop(this.stop_if_operation_expired(cur).await);
                        return;
                    }
                    dl
                } else {
                    None
                };
                let backoff_ms = MIN_REMOTE_PUSH_BACKOFF_MS
                    .saturating_mul(1u64 << attempt.min(5))
                    .min(MAX_REMOTE_PUSH_BACKOFF_MS);
                let sleep_ms = deadline_ms
                    .map(|dl| backoff_ms.min(dl.saturating_sub(now_ms).max(1) as u64))
                    .unwrap_or(backoff_ms);

                tokio::select! {
                    _ = this.root_cancel.cancelled() => return,
                    changed = reconnect_rx.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {}
                }
                if this.root_cancel.is_cancelled() {
                    return;
                }

                let should_stop = {
                    let Ok(_permit) = this.remote_retry_state.recovery_semaphore.acquire().await
                    else {
                        return;
                    };
                    let _op_guard = this.acquire_mcp_op_lock(&key.0, &key.1).await;
                    // Observe watch state BEFORE reading inbox + running recovery so any reconnect
                    // or Meta change landing during recovery wakes the next backoff immediately.
                    drop(reconnect_rx.borrow_and_update());
                    let deps_c2 = Arc::clone(&this.deps);
                    let key_c2 = key.clone();
                    let reload_res = tokio::task::spawn_blocking(move || {
                        deps_c2
                            .inbox
                            .get_operation_for_requester(&key_c2.0, &key_c2.1)
                    })
                    .await
                    .unwrap_or_else(|e| {
                        Err(PortError::new(PortErrorKind::Internal, e.to_string()))
                    });
                    match reload_res {
                        Ok(Some(cur)) => {
                            if !this.remote_op_needs_recovery_retry(&cur) {
                                return;
                            }
                            if let Some(expired_res) = this.stop_if_operation_expired(&cur).await {
                                drop(expired_res);
                                return;
                            }
                            match this.recover_remote_active_operation(&cur, true).await {
                                Ok(updated) => !this.remote_op_needs_recovery_retry(&updated),
                                Err(err) => !err.retryable,
                            }
                        }
                        Ok(None) => return,
                        Err(err) => {
                            let transient = is_transient_port_error(&err);
                            Err::<(), _>(err).log_warn_if_err("mcp_remote_dispatch.retry_load_op");
                            !transient
                        }
                    }
                };
                if should_stop {
                    return;
                }
                attempt = attempt.saturating_add(1);
            }
        }));
    }

    #[cfg(test)]
    pub(crate) async fn wait_for_bounded_remote_op_retry_exit_after<F: FnOnce()>(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        schedule: F,
    ) {
        let key = (requester_session_id.to_string(), operation_id.to_string());
        let mut exit_rx = self.remote_retry_state.retry_exit_tx.subscribe();
        schedule();
        loop {
            drop(exit_rx.borrow_and_update());
            if !self.remote_retry_state.inflight.lock().contains(&key) {
                return;
            }
            if exit_rx.changed().await.is_err() {
                return;
            }
        }
    }

    pub(crate) fn attach_data_plane_push_sink(&self, sink: Arc<dyn DataPlanePushSink>) {
        *self.push_sink_slot.write() = Some(Arc::clone(&sink));
        self.roost_history.attach_push_sink(Arc::clone(&sink));
        if let Some(runner) = &self.loro_runner {
            runner.set_push_sink(Arc::clone(&sink));
        }
        self.sync_held_delegated_operation_watches();
        if self.remote_sync_handle_cloned().is_some()
            && let Ok(active) = self.deps.inbox.list_active_operations()
            && let Ok(rt) = tokio::runtime::Handle::try_current()
        {
            let pending: Vec<_> = active
                .into_iter()
                .filter(|op| self.remote_op_needs_recovery_retry(op))
                .collect();
            if !pending.is_empty() {
                let this = self.clone();
                drop(rt.spawn(async move {
                    for op in &pending {
                        this.recover_remote_active_operation_on_startup(op).await;
                    }
                }));
            }
        }
    }

    pub(crate) fn attach_remote_sync_handle(&self, handle: Arc<dyn RemoteSyncHandle>) {
        *self.remote_sync_handle.write() = Some(Arc::clone(&handle));
        if let Some(runner) = &self.loro_runner {
            runner.set_remote_sync(handle);
        }
        crate::remote_sync_runner::reconcile_cloud_catalog_mounts(self);
        self.remote_retry_state.bump_reconnect_epoch();
        self.request_all_workspaces_remote_reconnect();
        self.enable_attachment_backfill_for_mounted_workspaces();
        if let Ok(active) = self.deps.inbox.list_active_operations()
            && !active.is_empty()
            && let Ok(rt) = tokio::runtime::Handle::try_current()
        {
            let this = self.clone();
            drop(rt.spawn(async move {
                for op in &active {
                    this.recover_remote_active_operation_on_startup(op).await;
                }
                if let Err(err) = tokio::task::spawn_blocking(move || {
                    this.reconcile_active_operations_from_history();
                })
                .await
                {
                    lody_telemetry::tracing::warn!(
                        error = %err,
                        "mcp_remote_dispatch.reconcile_history_join"
                    );
                }
            }));
        }
    }

    pub(crate) fn handle_data_plane_room_changed(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
    ) {
        if workspace_id.0 == "*" && matches!(room, DataPlaneRoom::Meta) {
            crate::remote_sync_runner::reconcile_cloud_catalog_mounts(self);
        } else {
            crate::remote_sync_runner::sync_cloud_workspace_mount_state(self, workspace_id);
            if matches!(room, DataPlaneRoom::Meta) {
                crate::remote_sync_runner::reconcile_cloud_catalog_mounts(self);
            }
        }
        if let DataPlaneRoom::RoostStream { session_id } = room {
            self.roost_history
                .notify_external_change(workspace_id, &lody_ports::SessionId(session_id.clone()));
        }
        if let Some(runner) = &self.loro_runner {
            runner.notify_room_changed(workspace_id, room);
        }
        match room {
            DataPlaneRoom::Doc { doc_id } => {
                if let Some(session_id) = doc_id.strip_prefix("session-") {
                    self.reconcile_active_operations_for_session(workspace_id, session_id);
                    self.sync_held_delegated_operation_watches();
                }
            }
            DataPlaneRoom::RoostStream { session_id } => {
                self.reconcile_active_operations_for_session(workspace_id, session_id);
                self.sync_held_delegated_operation_watches();
            }
            DataPlaneRoom::Meta => {
                let inflight = self
                    .remote_retry_state
                    .snapshot_inflight_and_bump_reconnect();
                if let Ok(active) = self.deps.inbox.list_active_operations()
                    && let Ok(rt) = tokio::runtime::Handle::try_current()
                {
                    let pending: Vec<_> = active
                        .into_iter()
                        .filter(|op| {
                            op.workspace_id == workspace_id.0
                                && (self.remote_op_needs_recovery_retry(op)
                                    || self.remote_op_meta_signals_completion(op))
                                && !inflight.contains(&(
                                    op.requester_session_id.clone(),
                                    op.operation_id.clone(),
                                ))
                        })
                        .collect();
                    if !pending.is_empty() {
                        let this = self.clone();
                        drop(rt.spawn(async move {
                            for op in &pending {
                                this.recover_remote_active_operation_on_startup(op).await;
                            }
                        }));
                    }
                }
                if self
                    .deps
                    .inbox
                    .pending_operation_receipts(workspace_id, &self.deps.machine_id.0)
                    .is_ok_and(|rows| !rows.is_empty())
                {
                    self.wake_workspace_supervisor(workspace_id);
                }
            }
            DataPlaneRoom::FlockDoc { flock_doc_id } => {
                if flock_doc_id == &format!("{}:mf:{}", workspace_id.0, self.deps.machine_id.0) {
                    crate::machine_agent_config::resume_pending_provider_setups(self, workspace_id);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn retry_coordinator_watch_retains_prior_signals_without_busy_waiting() {
        let coord = RemoteRetryCoordinator::default();
        let mut r1 = coord.reconnect_tx.subscribe();
        let mut r2 = coord.reconnect_tx.subscribe();
        let mut d1 = coord.deadline_tx.subscribe();
        let mut d2 = coord.deadline_tx.subscribe();

        // Emit before awaiting changed(): both subscribers must receive the wakeup (zero signal loss).
        coord.bump_reconnect_epoch();
        coord.bump_deadline_epoch();
        assert!(r1.changed().await.is_ok());
        assert!(r2.changed().await.is_ok());
        assert!(d1.changed().await.is_ok());
        assert!(d2.changed().await.is_ok());

        // Observing watch state prior to reading clears pending edge cleanly without busy-waiting.
        coord.bump_reconnect_epoch();
        coord.bump_deadline_epoch();
        drop(r1.borrow_and_update());
        drop(d1.borrow_and_update());
        let idle_r1 = tokio::select! {
            biased;
            _ = r1.changed() => panic!("seen reconnect epoch must not busy-wait"),
            () = tokio::task::yield_now() => true,
        };
        assert!(idle_r1);

        let idle_d1 = tokio::select! {
            biased;
            _ = d1.changed() => panic!("seen deadline epoch must not busy-wait"),
            () = tokio::task::yield_now() => true,
        };
        assert!(idle_d1);

        // Unobserved subscriber r2 still wakes immediately on the earlier bump.
        assert!(r2.changed().await.is_ok());
        assert!(d2.changed().await.is_ok());
    }

    #[tokio::test]
    async fn subscribe_and_register_inflight_receives_concurrent_meta_bump() {
        let coord = Arc::new(RemoteRetryCoordinator::default());
        let key = ("sess-req-1".to_string(), "op-1".to_string());

        let Some(mut rx) = coord.subscribe_and_register_inflight(key.clone()) else {
            panic!("first registration should subscribe and succeed");
        };
        assert!(
            coord.subscribe_and_register_inflight(key.clone()).is_none(),
            "duplicate inflight registration must be rejected"
        );

        let inflight = coord.snapshot_inflight_and_bump_reconnect();
        assert!(inflight.contains(&key));
        assert!(
            rx.changed().await.is_ok(),
            "subscriber registered before Meta snapshot must observe bump"
        );

        let guard = InflightRetryGuard {
            state: Arc::clone(&coord),
            key: key.clone(),
        };
        drop(guard);
        assert!(coord.subscribe_and_register_inflight(key).is_some());
    }

    struct NoopSink;

    impl DataPlanePushSink for NoopSink {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    #[test]
    fn deadline_reaper_guard_disarm_and_drop_preserve_newer_owner() {
        let coord = Arc::new(RemoteRetryCoordinator::default());
        let watch_key = ("sess-req-1".to_string(), "op-1".to_string());
        let watch = HeldRemoteWatch {
            workspace_id: WorkspaceId("ws-test".to_string()),
            target_sid: "sess-target-1".to_string(),
            is_roost: false,
            sink: std::sync::Weak::<NoopSink>::new(),
            generation: HeldWatchGeneration::Unsupported,
        };

        assert!(coord.try_acquire_deadline_reaper(false).is_none());
        coord
            .held_session_watches
            .lock()
            .insert(watch_key.clone(), watch);
        assert!(coord.try_acquire_deadline_reaper(true).is_none());

        let Some((token1, _rx1)) = coord.try_acquire_deadline_reaper(false) else {
            panic!("first reaper acquisition should succeed");
        };
        assert!(coord.try_acquire_deadline_reaper(false).is_none());

        let mut guard1 = DeadlineReaperGuard {
            state: Arc::clone(&coord),
            token: token1,
            armed: true,
        };

        // Normal empty-exit path disarms under lock before another reaper can acquire ownership.
        {
            let mut reaper = coord.deadline_reaper_state.lock();
            guard1.disarm_locked(&mut reaper);
            assert!(reaper.active_token.is_none());
        }

        // Simulate a new reaper acquiring ownership BEFORE the old guard finishes dropping.
        let Some((token2, _rx2)) = coord.try_acquire_deadline_reaper(false) else {
            panic!("new reaper acquisition after disarm should succeed");
        };
        assert_ne!(token1, token2);

        drop(guard1);
        assert_eq!(
            coord.deadline_reaper_state.lock().active_token,
            Some(token2),
            "disarmed old guard drop must not clear newer reaper ownership"
        );

        // Even an armed stale guard with an older token cannot clobber the active owner.
        let stale_armed = DeadlineReaperGuard {
            state: Arc::clone(&coord),
            token: token1,
            armed: true,
        };
        drop(stale_armed);
        assert_eq!(
            coord.deadline_reaper_state.lock().active_token,
            Some(token2),
            "stale token guard drop must not clear newer reaper ownership"
        );

        // Cancel / abnormal exit path drops armed owning guard and releases active_token.
        let guard2 = DeadlineReaperGuard {
            state: Arc::clone(&coord),
            token: token2,
            armed: true,
        };
        drop(guard2);
        assert!(coord.deadline_reaper_state.lock().active_token.is_none());
        coord.held_session_watches.lock().remove(&watch_key);
    }

    #[test]
    fn remote_session_is_busy_matches_ts_active_assistant_contract() {
        let now_ms = 1_770_000_010_000i64;

        // 1. User-only pending or processing entries with no assistant entry -> idle (dispatched).
        assert!(!remote_session_is_busy(&[
            json!({ "role": "user", "id": "u1", "status": "pending" }),
        ]));
        assert!(!remote_session_is_busy(&[
            json!({ "role": "user", "id": "u1", "status": "processing" }),
        ]));

        // 2. Latest assistant finished === true OR numeric endedAt -> idle (dispatched).
        assert!(!remote_session_is_busy(&[
            json!({ "role": "user", "id": "u1", "status": "handled" }),
            json!({ "role": "assistant", "id": "a1", "finished": true }),
        ]));
        assert!(!remote_session_is_busy(&[
            json!({ "role": "user", "id": "u1", "status": "handled" }),
            json!({ "role": "assistant", "id": "a1", "endedAt": now_ms - 1_000 }),
        ]));

        // 3. Status strings like `failed`/`completed` without `finished: true` or numeric `endedAt`
        //    are still treated as unfinished per TS `resolveActiveAssistantTurnId` -> busy (queued).
        assert!(remote_session_is_busy(&[
            json!({ "role": "assistant", "id": "a1", "status": "failed" }),
        ]));
        assert!(remote_session_is_busy(&[
            json!({ "role": "assistant", "id": "a1", "status": "completed" }),
        ]));

        // 4. Explicit unfinished assistant entry -> busy (queued).
        assert!(remote_session_is_busy(&[
            json!({ "role": "user", "id": "u1", "status": "handled" }),
            json!({ "role": "assistant", "id": "a1", "finished": false }),
        ]));

        // 5. Earlier unfinished assistant followed by newer terminal assistant -> idle (dispatched).
        assert!(!remote_session_is_busy(&[
            json!({ "role": "assistant", "id": "a0", "finished": false }),
            json!({ "role": "user", "id": "u1", "status": "handled" }),
            json!({ "role": "assistant", "id": "a1", "endedAt": now_ms }),
        ]));
    }
}

#[cfg(test)]
#[path = "mcp_remote_dispatch_expiry_tests.rs"]
mod expiry_fence_tests;
