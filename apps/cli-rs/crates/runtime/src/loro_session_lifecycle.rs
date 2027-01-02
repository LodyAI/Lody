use crate::DaemonDependencies;
use crate::kernel_action_exec::LoroActionStep;
use crate::kernel_action_exec::{
    SessionSlot, dp_promote_first_queued, execute_or_classify_loro_action,
};
use crate::session_history_sink::{
    LoroHistorySink, RoostMutatedCallback, STREAM_FLUSH_BYTES, SessionHistorySink as _,
    cancel_pending_permission_sink, publish_running_presence_for_slot,
};
use lody_kernel::KernelAction;
use lody_ports::{
    AcpSessionPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, LoroMetaSessionInfo,
    MachineSessionLifecycleScan, PortResult, SessionId, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::{Mutex, RwLock};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

pub(crate) type SessionSlotMap = BTreeMap<(String, String), Arc<Mutex<SessionSlot>>>;

/// Tracks archive tombstones recorded via `AppCommand::ArchiveSession`.
/// The boolean value indicates whether `DataPlaneSyncPort` confirmed persisting
/// `isArchived = true` so an authoritative Loro Meta restore (`isArchived = false`)
/// can clear it without weakening disconnected-engine tombstones.
pub(crate) type ArchiveTombstoneMap = Arc<RwLock<BTreeMap<(WorkspaceId, SessionId), bool>>>;
pub(crate) type SupervisorWakeCallback = Arc<dyn Fn(&WorkspaceId) + Send + Sync>;

pub(crate) fn notify_supervisor_wake(
    slot: &Arc<RwLock<Option<SupervisorWakeCallback>>>,
    workspace_id: &WorkspaceId,
) {
    if let Some(cb) = slot.read().as_ref().cloned() {
        cb(workspace_id);
    }
}

pub(crate) struct DrainSupervisorWakeGuard {
    supervisor_wake: Arc<RwLock<Option<SupervisorWakeCallback>>>,
    workspace_id: WorkspaceId,
    pub ran_any_turn: bool,
}

impl DrainSupervisorWakeGuard {
    pub(crate) fn new(
        supervisor_wake: &Arc<RwLock<Option<SupervisorWakeCallback>>>,
        workspace_id: &WorkspaceId,
    ) -> Self {
        Self {
            supervisor_wake: Arc::clone(supervisor_wake),
            workspace_id: workspace_id.clone(),
            ran_any_turn: false,
        }
    }
}

impl Drop for DrainSupervisorWakeGuard {
    fn drop(&mut self) {
        if self.ran_any_turn {
            notify_supervisor_wake(&self.supervisor_wake, &self.workspace_id);
        }
    }
}

pub(crate) fn collect_active_session_ids(
    slots: &Mutex<SessionSlotMap>,
    now_ms: u64,
) -> Vec<String> {
    let map = slots.lock();
    let mut active = Vec::new();
    for ((_, sid), slot) in &*map {
        let guard = slot.lock();
        if guard.in_flight_turn_id.is_some()
            || guard.state.is_busy()
            || guard.state.has_live_out_of_turn_work(now_ms)
        {
            active.push(sid.clone());
        }
    }
    active
}

pub(crate) fn collect_busy_or_draining_session_ids(
    slots: &Mutex<SessionSlotMap>,
    now_ms: u64,
) -> Vec<String> {
    let map = slots.lock();
    let mut busy = Vec::new();
    for ((_, sid), slot) in &*map {
        if is_busy_or_draining(&slot.lock(), now_ms) {
            busy.push(sid.clone());
        }
    }
    busy
}

pub(crate) fn is_busy_or_draining(slot: &SessionSlot, now_ms: u64) -> bool {
    slot.drain_active
        || slot.in_flight_turn_id.is_some()
        || slot.state.is_busy()
        || slot.state.has_live_out_of_turn_work(now_ms)
}

#[derive(Default)]
struct MetaNotifyGate {
    running: bool,
    pending: bool,
}

/// Serializes Meta-room reconciliation per workspace, coalesces bursty `Meta` change
/// notifications into a single-flight loop, and tracks once-per-workspace cleanup of
/// legacy `archiveSession` / `deleteSession` machine flock commands.
#[derive(Default)]
pub(crate) struct WorkspaceMetaLifecycleState {
    meta_locks: Mutex<BTreeMap<String, Arc<tokio::sync::Mutex<()>>>>,
    meta_gates: Mutex<BTreeMap<String, MetaNotifyGate>>,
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

    pub(crate) fn try_begin_meta_scan(&self, workspace_id: &str) -> bool {
        let mut gates = self.meta_gates.lock();
        let gate = gates.entry(workspace_id.to_string()).or_default();
        if gate.running {
            gate.pending = true;
            return false;
        }
        gate.running = true;
        gate.pending = false;
        true
    }

    pub(crate) fn finish_or_continue_meta_scan(&self, workspace_id: &str) -> bool {
        let mut gates = self.meta_gates.lock();
        let Some(gate) = gates.get_mut(workspace_id) else {
            return false;
        };
        if gate.pending {
            gate.pending = false;
            return true;
        }
        gate.running = false;
        false
    }

    pub(crate) fn abort_meta_scan(&self, workspace_id: &str) {
        let mut gates = self.meta_gates.lock();
        if let Some(gate) = gates.get_mut(workspace_id) {
            gate.running = false;
            gate.pending = false;
        }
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
            publish_running_presence_for_slot(sink, &deps.clock, slot, reason, None).await;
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
            publish_running_presence_for_slot(sink, &deps.clock, slot, reason, None).await;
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
    expected_user_turn_id: Option<&str>,
) -> PortResult<bool> {
    let now_ms = deps.clock.now_epoch_ms().as_u64();
    let new_turn_id = slot.lock().state.promotion_allocator.next_turn_id(now_ms);
    let promoted = dp_promote_first_queued(
        Arc::clone(data_plane),
        workspace_id.clone(),
        session_id.to_string(),
        is_roost,
        new_turn_id,
        deps.clock.now_iso_utc(),
        Some(now_ms),
        expected_user_turn_id.map(str::to_owned),
    )
    .await?;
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
        let entry = if is_roost {
            data_plane.roost_read_raw_entry(workspace_id, session_id, &promoted_id)
        } else {
            data_plane.read_loro_session_history_entry(workspace_id, session_id, &promoted_id)
        };
        match entry {
            Ok(Some(entry)) if crate::loro_cancel::is_human_history_entry(&entry) => {
                slot.lock().state.inbox.paused = false;
                crate::loro_cancel::clear_pause_inbox_and_mq(deps, workspace_id, session_id);
            }
            Ok(_) => {}
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = session_id,
                    promoted_id = %promoted_id,
                    error = %err,
                    "failed reading promoted history entry for inbox unpause check"
                );
            }
        }
        if is_roost && let Some(cb) = roost_mutated.read().clone() {
            cb(workspace_id, session_id);
        }
        // The engine publishes before queue removal. Repeating
        // that write here can rewind a newer activation.
        if let Some(sink) = push_sink.read().clone() {
            sink.notify_room_updated(
                &workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{session_id}"),
                },
            );
            sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
        }
        return Ok(true);
    }
    Ok(false)
}

pub(crate) fn evict_slot_if_same(
    slots: &Mutex<SessionSlotMap>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    slot: &Arc<Mutex<SessionSlot>>,
) -> bool {
    let key = (workspace_id.0.clone(), session_id.to_string());
    let mut map = slots.lock();
    let matches = map.get(&key).is_some_and(|cur| Arc::ptr_eq(cur, slot));
    if matches {
        map.remove(&key);
    }
    matches
}

pub(crate) fn evict_slot_and_take_rescan(
    slots: &Mutex<SessionSlotMap>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    slot: &Arc<Mutex<SessionSlot>>,
) -> (bool, bool) {
    let key = (workspace_id.0.clone(), session_id.to_string());
    let mut map = slots.lock();
    let matches = map.get(&key).is_some_and(|cur| Arc::ptr_eq(cur, slot));
    if !matches {
        return (false, false);
    }
    let rescan = std::mem::take(&mut slot.lock().drain_rescan_requested);
    map.remove(&key);
    (true, rescan)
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
        // A stopping slot belongs to its stopper, which schedules what arrives meanwhile.
        !guard.ownership_lost && !guard.stopping && guard.state.is_archived() && !guard.drain_active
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
        !guard.ownership_lost
            && !guard.drain_active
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

pub(crate) async fn dp_scan_machine_session_lifecycle(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    mid: String,
) -> PortResult<MachineSessionLifecycleScan> {
    match tokio::task::spawn_blocking(move || dp.scan_machine_session_lifecycle(&ws, &mid)).await {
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
