use crate::DaemonDependencies;
use crate::McpStdioMountBuilder;
use crate::kernel_action_exec::LoroActionStep;
use crate::kernel_action_exec::{
    PersistentAcpSink, SessionSlot, WarmLoroAgent, dp_promote_first_queued,
    execute_or_classify_loro_action, launch_loro_acp_session_port, terminate_port_blocking,
};
use crate::mcp_mounts::build_session_mcp_mounts;
use crate::session_history_sink::{
    LoroHistorySink, RoostMutatedCallback, STREAM_FLUSH_BYTES, SessionHistorySink,
    cancel_pending_permission_sink, publish_running_presence_sink,
};
use lody_app::McpHttpEndpointConfig;
use lody_kernel::{Generation, KernelAction, PresencePublishReason, SessionPhase, WarmAgentHandle};
use lody_ports::{
    AcpEventSink, AcpSessionPort, AgentConfigRecord, DataPlanePushSink, DataPlaneRoom,
    DataPlaneSyncPort, LoroMetaSessionInfo, LoroPendingUserTurn, McpServerMount, PortResult,
    SessionId, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::{Mutex, RwLock};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

pub(crate) type SessionSlotMap = BTreeMap<(String, String), Arc<Mutex<SessionSlot>>>;
pub(crate) type RpcPendingTurnMap = BTreeMap<(String, String), Vec<LoroPendingUserTurn>>;

/// Tracks archive tombstones recorded via `AppCommand::ArchiveSession`.
/// The boolean value indicates whether `DataPlaneSyncPort` confirmed persisting
/// `isArchived = true` so an authoritative Loro Meta restore (`isArchived = false`)
/// can clear it without weakening disconnected-engine tombstones.
pub(crate) type ArchiveTombstoneMap = Arc<RwLock<BTreeMap<(WorkspaceId, SessionId), bool>>>;

/// Serializes Meta-room reconciliation per workspace and tracks once-per-workspace
/// cleanup of legacy `archiveSession` / `deleteSession` machine flock commands.
#[derive(Default)]
pub(crate) struct WorkspaceMetaLifecycleState {
    meta_locks: Mutex<BTreeMap<String, Arc<tokio::sync::Mutex<()>>>>,
    legacy_commands_discarded: Mutex<BTreeSet<String>>,
}

impl WorkspaceMetaLifecycleState {
    pub(crate) fn lock_for(&self, workspace_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.meta_locks.lock();
        Arc::clone(
            locks
                .entry(workspace_id.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    pub(crate) fn take_legacy_discard_token(&self, workspace_id: &str) -> bool {
        self.legacy_commands_discarded
            .lock()
            .insert(workspace_id.to_string())
    }
}

pub(crate) fn clear_archive_tombstone(
    tombstones: &ArchiveTombstoneMap,
    workspace_id: &WorkspaceId,
    session_id: &str,
) {
    tombstones
        .write()
        .remove(&(workspace_id.clone(), SessionId(session_id.to_string())));
}

pub(crate) fn remove_all_rpc_pending_turns(
    rpc_pending_turns: &Mutex<RpcPendingTurnMap>,
    workspace_id: &str,
    session_id: &str,
) {
    rpc_pending_turns
        .lock()
        .remove(&(workspace_id.to_string(), session_id.to_string()));
}

pub(crate) fn remove_rpc_pending_turn(
    rpc_pending_turns: &Mutex<RpcPendingTurnMap>,
    workspace_id: &str,
    session_id: &str,
    turn_id: &str,
) {
    let mut map = rpc_pending_turns.lock();
    let key = (workspace_id.to_string(), session_id.to_string());
    if let Some(list) = map.get_mut(&key) {
        list.retain(|t| t.turn_id != turn_id);
        if list.is_empty() {
            map.remove(&key);
        }
    }
}

pub(crate) fn take_next_rpc_pending_turn(
    rpc_pending_turns: &Mutex<RpcPendingTurnMap>,
    workspace_id: &str,
    session_id: &str,
    last_handled: Option<&str>,
) -> Option<LoroPendingUserTurn> {
    let mut map = rpc_pending_turns.lock();
    let key = (workspace_id.to_string(), session_id.to_string());
    let list = map.get_mut(&key)?;
    while !list.is_empty() {
        let next = list.remove(0);
        if last_handled == Some(next.turn_id.as_str()) {
            continue;
        }
        if list.is_empty() {
            map.remove(&key);
        }
        return Some(next);
    }
    map.remove(&key);
    None
}

pub(crate) fn has_rpc_pending_turn(
    rpc_pending_turns: &Mutex<RpcPendingTurnMap>,
    workspace_id: &str,
    session_id: &str,
) -> bool {
    rpc_pending_turns
        .lock()
        .get(&(workspace_id.to_string(), session_id.to_string()))
        .is_some_and(|list| !list.is_empty())
}

pub(crate) async fn stop_slot_idle_pump(slot: &Arc<Mutex<SessionSlot>>) {
    let pump = slot.lock().idle_pump.take();
    if let Some(p) = pump {
        p.stop_notify.notify_one();
        drop(p.join.await);
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn spawn_warm_loro_agent(
    deps: &Arc<DaemonDependencies>,
    mcp_endpoint: &Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<&Arc<McpStdioMountBuilder>>,
    warm_agent_seq: &AtomicU64,
    shutdown_token: &CancellationToken,
    workspace_id: &WorkspaceId,
    session_id: &str,
    cfg: &AgentConfigRecord,
    cwd: &Path,
    fingerprint: &str,
    external_mcp_mounts: Vec<McpServerMount>,
    mcp_selection_digest: String,
    resume_session_id: Option<&str>,
    generation: Generation,
    slot: &Arc<Mutex<SessionSlot>>,
) -> Result<WarmAgentHandle, String> {
    if shutdown_token.is_cancelled() {
        return Err("runner is shutting down".to_string());
    }
    let mcp_mounts = build_session_mcp_mounts(
        mcp_endpoint,
        mcp_stdio_mount_builder,
        &deps.machine_id,
        workspace_id,
        &SessionId(session_id.to_owned()),
        cwd,
        &external_mcp_mounts,
    );
    let resume_owned = resume_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let (ev_tx, ev_rx) = mpsc::unbounded_channel();
    let active_generation = Arc::new(AtomicU64::new(generation.0));
    let sink = PersistentAcpSink::new(ev_tx, Arc::clone(&active_generation));
    let sink_for_spawn = Arc::clone(&sink) as Arc<dyn AcpEventSink>;

    let port = launch_loro_acp_session_port(
        Arc::clone(deps),
        cfg.clone(),
        cwd.to_path_buf(),
        mcp_mounts,
        resume_owned,
        sink_for_spawn,
    )
    .await?;
    let seq = warm_agent_seq.fetch_add(1, Ordering::Relaxed);
    let instance_id = format!("loro-warm-{seq}");
    let exited = Arc::new(AtomicBool::new(false));
    let installed = {
        let mut guard = slot.lock();
        let still_preparing = !shutdown_token.is_cancelled()
            && matches!(
                &guard.state.phase,
                SessionPhase::Preparing { generation: g, .. } if *g == generation
            );
        if still_preparing {
            guard.warm = Some(WarmLoroAgent {
                instance_id: instance_id.clone(),
                fingerprint: fingerprint.to_string(),
                mcp_selection_digest: mcp_selection_digest.clone(),
                cwd: cwd.to_path_buf(),
                port: Arc::clone(&port),
                active_generation: Arc::clone(&active_generation),
                events_rx: Arc::new(tokio::sync::Mutex::new(ev_rx)),
                exited,
            });
            guard
                .native_watch_tx
                .send_replace((guard.state.native_activity, false));
            true
        } else {
            false
        }
    };
    if !installed {
        active_generation.store(0, Ordering::SeqCst);
        terminate_port_blocking(
            port,
            "loro_runner.stale_spawn_terminate_join",
            "loro_runner.stale_spawn_terminate",
        )
        .await;
        return Err("agent preparation cancelled or superseded".to_string());
    }

    let requester_uid = {
        let guard = slot.lock();
        if guard.state.default_requester_user_id.is_empty() {
            "local-host".to_string()
        } else {
            guard.state.default_requester_user_id.clone()
        }
    };
    Ok(WarmAgentHandle {
        agent_instance_id: instance_id,
        adapter_id: fingerprint.to_string(),
        mcp_selection_digest,
        owner_user_id: requester_uid,
        advertises_session_activity: true,
    })
}

pub(crate) async fn publish_loro_presence_for_reason(
    deps: &Arc<DaemonDependencies>,
    sink: &LoroHistorySink,
    slot: &Arc<Mutex<SessionSlot>>,
    reason: PresencePublishReason,
) {
    let acp_sid = slot
        .lock()
        .warm
        .as_ref()
        .map(|w| w.port.acp_session_id().to_string());
    publish_running_presence_sink(sink, &deps.clock, acp_sid.as_deref(), reason).await;
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_running_loro_action(
    deps: &Arc<DaemonDependencies>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    assistant_id: &str,
    slot: &Arc<Mutex<SessionSlot>>,
    sink: &LoroHistorySink,
    port: Option<&Arc<dyn AcpSessionPort>>,
    action: KernelAction,
    text_buf: &mut String,
    thought_buf: &mut String,
) {
    match execute_or_classify_loro_action(sink, &deps.clock, Some(assistant_id), true, action).await
    {
        LoroActionStep::AppendAssistantOutput { turn_id, text } => {
            text_buf.push_str(&text);
            if text_buf.len() >= STREAM_FLUSH_BYTES {
                let chunk = std::mem::take(text_buf);
                sink.append_assistant_text(&turn_id, assistant_id, &chunk)
                    .await;
            }
        }
        LoroActionStep::AppendAssistantThought { turn_id, text } => {
            thought_buf.push_str(&text);
            if thought_buf.len() >= STREAM_FLUSH_BYTES {
                let chunk = std::mem::take(thought_buf);
                sink.append_assistant_thought(&turn_id, assistant_id, &chunk)
                    .await;
            }
        }
        LoroActionStep::CancelPendingPermission {
            turn_id,
            request_id,
        } => {
            let perm_meta = slot.lock().pending_perm_meta.remove(&request_id);
            let now_ms = deps.clock.now_epoch_ms().as_u64();
            cancel_pending_permission_sink(
                sink,
                workspace_id,
                session_id,
                &turn_id,
                assistant_id,
                request_id,
                perm_meta,
                port,
                now_ms,
            )
            .await;
        }
        LoroActionStep::PublishRunningPresence { reason } => {
            publish_loro_presence_for_reason(deps, sink, slot, reason).await;
        }
        LoroActionStep::RetireAgent { agent_instance_id } => {
            SessionSlot::retire_warm_from_slot(slot, Some(&agent_instance_id)).await;
        }
        LoroActionStep::DetachAgentBackgroundCleanup { agent_instance_id } => {
            SessionSlot::detach_warm_from_slot(slot, &agent_instance_id);
        }
        LoroActionStep::Done
        | LoroActionStep::PrepareNewAgent { .. }
        | LoroActionStep::ReuseWarmAgent { .. }
        | LoroActionStep::StartAgentPrompt { .. }
        | LoroActionStep::PublishPermissionPrompt
        | LoroActionStep::ForwardPermissionReply { .. }
        | LoroActionStep::SendAgentSteer { .. }
        | LoroActionStep::SteerRejected { .. }
        | LoroActionStep::InterruptAgent
        | LoroActionStep::BeginSettling { .. }
        | LoroActionStep::FinalizeTurn { .. } => {}
    }
}

pub(crate) async fn execute_background_or_config_loro_action(
    deps: &Arc<DaemonDependencies>,
    slot: &Arc<Mutex<SessionSlot>>,
    sink: &LoroHistorySink,
    action: &KernelAction,
) {
    match execute_or_classify_loro_action(sink, &deps.clock, None, false, action.clone()).await {
        LoroActionStep::RetireAgent { agent_instance_id } => {
            SessionSlot::retire_warm_from_slot(slot, Some(&agent_instance_id)).await;
        }
        LoroActionStep::DetachAgentBackgroundCleanup { agent_instance_id } => {
            SessionSlot::detach_warm_from_slot(slot, &agent_instance_id);
        }
        LoroActionStep::PublishRunningPresence { reason } => {
            publish_loro_presence_for_reason(deps, sink, slot, reason).await;
        }
        LoroActionStep::Done
        | LoroActionStep::PrepareNewAgent { .. }
        | LoroActionStep::ReuseWarmAgent { .. }
        | LoroActionStep::StartAgentPrompt { .. }
        | LoroActionStep::AppendAssistantOutput { .. }
        | LoroActionStep::AppendAssistantThought { .. }
        | LoroActionStep::PublishPermissionPrompt
        | LoroActionStep::ForwardPermissionReply { .. }
        | LoroActionStep::CancelPendingPermission { .. }
        | LoroActionStep::SendAgentSteer { .. }
        | LoroActionStep::SteerRejected { .. }
        | LoroActionStep::InterruptAgent
        | LoroActionStep::BeginSettling { .. }
        | LoroActionStep::FinalizeTurn { .. } => {}
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn promote_first_queued_loro(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    push_sink: &Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    roost_mutated: &Arc<RwLock<Option<RoostMutatedCallback>>>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
    slot: &Arc<Mutex<SessionSlot>>,
) -> bool {
    let now_ms = deps.clock.now_epoch_ms().as_u64();
    let new_turn_id = slot.lock().state.promotion_allocator.next_turn_id(now_ms);
    let promoted = dp_promote_first_queued(
        Arc::clone(data_plane),
        workspace_id.clone(),
        session_id.to_string(),
        is_roost,
        new_turn_id,
        deps.clock.now_iso_utc(),
    )
    .await;
    if let Some(promoted_id) = promoted {
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            session_id = session_id,
            promoted_id = %promoted_id,
            "promoted queued inbox message"
        );
        {
            let mut guard = slot.lock();
            guard.queued_inputs = guard.queued_inputs.saturating_sub(1);
        }
        if is_roost && let Some(cb) = roost_mutated.read().clone() {
            cb(workspace_id, session_id);
        }
        let mut fields = BTreeMap::new();
        fields.insert("latestUserMsgId".to_string(), json!(promoted_id));
        data_plane
            .update_loro_session_meta_fields(workspace_id, session_id, &fields)
            .log_warn_if_err("loro_runner.promote_mq_update_meta");
        if let Some(sink) = push_sink.read().clone() {
            sink.notify_room_updated(
                &workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{session_id}"),
                },
            );
            sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
        }
        return true;
    }
    false
}

pub(crate) fn evict_slot_if_same(
    slots: &Mutex<SessionSlotMap>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    slot: &Arc<Mutex<SessionSlot>>,
) {
    let key = (workspace_id.0.clone(), session_id.to_string());
    let mut map = slots.lock();
    let matches = map.get(&key).is_some_and(|cur| Arc::ptr_eq(cur, slot));
    if matches {
        map.remove(&key);
    }
}

pub(crate) fn evict_archived_idle_slot(
    slots: &Mutex<SessionSlotMap>,
    workspace_id: &WorkspaceId,
    session_id: &str,
) {
    let key = (workspace_id.0.clone(), session_id.to_string());
    let mut map = slots.lock();
    let should_evict = map.get(&key).is_some_and(|slot| {
        let guard = slot.lock();
        guard.state.is_archived() && !guard.drain_active
    });
    if should_evict {
        map.remove(&key);
    }
}

pub(crate) fn evict_unstarted_idle_slot(
    slots: &Mutex<SessionSlotMap>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    slot: &Arc<Mutex<SessionSlot>>,
) {
    let key = (workspace_id.0.clone(), session_id.to_string());
    let mut map = slots.lock();
    let should_evict = map.get(&key).is_some_and(|cur| {
        if !Arc::ptr_eq(cur, slot) {
            return false;
        }
        let guard = cur.lock();
        !guard.drain_active
            && !guard.state.is_busy()
            && guard.warm.is_none()
            && guard.idle_pump.is_none()
    });
    if should_evict {
        map.remove(&key);
    }
}

pub(crate) fn workspace_slot_session_ids(
    slots: &Mutex<SessionSlotMap>,
    workspace_id: &WorkspaceId,
) -> Vec<String> {
    slots
        .lock()
        .keys()
        .filter(|(ws, _)| ws == &workspace_id.0)
        .map(|(_, sid)| sid.clone())
        .collect()
}

pub(crate) async fn wait_for_slot_drain_finish(slot: &Arc<Mutex<SessionSlot>>, budget: Duration) {
    let mut rx = slot.lock().drain_active_tx.subscribe();
    if *rx.borrow() {
        drop(tokio::time::timeout(budget, rx.wait_for(|active| !*active)).await);
    }
}

pub(crate) async fn dp_list_machine_sessions_checked(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    mid: String,
) -> PortResult<Vec<LoroMetaSessionInfo>> {
    match tokio::task::spawn_blocking(move || dp.list_machine_sessions_needing_dispatch(&ws, &mid))
        .await
    {
        Ok(res) => res,
        Err(err) => Err(lody_ports::PortError::new(
            lody_ports::PortErrorKind::Internal,
            err.to_string(),
        )),
    }
}

pub(crate) async fn dp_read_session_meta_entry(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    sid: String,
) -> PortResult<Option<LoroMetaSessionInfo>> {
    match tokio::task::spawn_blocking(move || dp.read_session_meta_entry(&ws, &sid)).await {
        Ok(res) => res,
        Err(err) => Err(lody_ports::PortError::new(
            lody_ports::PortErrorKind::Internal,
            err.to_string(),
        )),
    }
}

pub(crate) async fn dp_discard_legacy_flock_commands(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    mid: String,
) -> usize {
    let res = tokio::task::spawn_blocking(move || {
        dp.discard_legacy_machine_flock_session_commands(&ws, &mid)
    })
    .await;
    match res {
        Ok(Ok(count)) => count,
        Ok(Err(err)) => {
            Err::<(), _>(err).log_warn_if_err("loro_runner.discard_legacy_flock_commands");
            0
        }
        Err(err) => {
            lody_telemetry::tracing::warn!(
                error = %err,
                "loro_runner.discard_legacy_flock_commands_join"
            );
            0
        }
    }
}
