use crate::{DaemonDependencies, McpStdioMountBuilder, parse_agent_config_record};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use lody_app::McpHttpEndpointConfig;
use lody_kernel::{LoroRunnerEffect, LoroRunnerEvent, LoroRunnerMachine};
use lody_ports::{
    AcpEventSink, AcpInboundEvent, AcpPromptBlock, AcpSessionPort, AgentConfigRecord,
    DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, LoroMetaSessionInfo, LoroPendingUserTurn,
    LoroSessionDocMutation, MachineFlockSessionCommand, McpHttpHeader, McpServerMount,
    McpServerTransport, PermissionDecision, ResolveLocalImageRequest, SessionAttachmentPort,
    SessionId, SessionLiveActivity, SessionLiveStatus, WorkspaceId,
};
use lody_telemetry::{
    ParityTraceEvent, ResultObserveExt as _, emit_parity_event, session_turn_span,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

const STREAM_FLUSH_INTERVAL: Duration = Duration::from_millis(45);

struct RoutingAcpSink {
    target: Mutex<Option<mpsc::UnboundedSender<AcpInboundEvent>>>,
}

impl RoutingAcpSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            target: Mutex::new(None),
        })
    }

    fn set_sender(&self, tx: Option<mpsc::UnboundedSender<AcpInboundEvent>>) {
        *self.target.lock() = tx;
    }
}

impl AcpEventSink for RoutingAcpSink {
    fn on_acp_event(&self, event: AcpInboundEvent) {
        if let Some(tx) = self.target.lock().as_ref() {
            tx.send(event)
                .log_trace_if_err("loro_runner.acp_event_send");
        }
    }
}

struct WarmLoroAgent {
    fingerprint: String,
    cwd: PathBuf,
    port: Arc<dyn AcpSessionPort>,
    sink: Arc<RoutingAcpSink>,
}

struct SessionSlot {
    fsm: LoroRunnerMachine,
    warm: Option<WarmLoroAgent>,
    interrupt_cancel: bool,
    queued_inputs: usize,
}

impl SessionSlot {
    fn new(session_id: &str) -> Self {
        Self {
            fsm: LoroRunnerMachine::new(session_id),
            warm: None,
            interrupt_cancel: false,
            queued_inputs: 0,
        }
    }
}

type SessionSlotMap = BTreeMap<(String, String), Arc<Mutex<SessionSlot>>>;
type RpcPendingTurnMap = BTreeMap<(String, String), Vec<LoroPendingUserTurn>>;
type RoostMutatedCallback = Arc<dyn Fn(&WorkspaceId, &str) + Send + Sync>;

#[derive(Clone)]
pub(crate) struct LoroSessionRunner {
    deps: Arc<DaemonDependencies>,
    data_plane: Arc<dyn DataPlaneSyncPort>,
    attachments: Arc<dyn SessionAttachmentPort>,
    push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    roost_mutated: Arc<RwLock<Option<RoostMutatedCallback>>>,
    mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    slots: Arc<Mutex<SessionSlotMap>>,
    rpc_pending_turns: Arc<Mutex<RpcPendingTurnMap>>,
}

impl LoroSessionRunner {
    pub(crate) fn new(
        deps: Arc<DaemonDependencies>,
        data_plane: Arc<dyn DataPlaneSyncPort>,
        attachments: Arc<dyn SessionAttachmentPort>,
        mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
        mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    ) -> Self {
        Self {
            deps,
            data_plane,
            attachments,
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            mcp_endpoint,
            mcp_stdio_mount_builder,
            slots: Arc::new(Mutex::new(BTreeMap::new())),
            rpc_pending_turns: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    pub(crate) fn set_push_sink(&self, sink: Arc<dyn DataPlanePushSink>) {
        *self.push_sink.write() = Some(sink);
    }

    pub(crate) fn set_roost_mutated_callback(&self, cb: RoostMutatedCallback) {
        *self.roost_mutated.write() = Some(cb);
    }

    pub(crate) fn active_session_ids(&self) -> Vec<String> {
        let map = self.slots.lock();
        let mut active = Vec::new();
        for ((_, sid), slot) in &*map {
            if slot.lock().fsm.is_busy() {
                active.push(sid.clone());
            }
        }
        active
    }

    fn has_rpc_pending_turn(&self, workspace_id: &str, session_id: &str) -> bool {
        self.rpc_pending_turns
            .lock()
            .get(&(workspace_id.to_string(), session_id.to_string()))
            .is_some_and(|list| !list.is_empty())
    }

    fn remove_rpc_pending_turn(&self, workspace_id: &str, session_id: &str, turn_id: &str) {
        let mut map = self.rpc_pending_turns.lock();
        let key = (workspace_id.to_string(), session_id.to_string());
        if let Some(list) = map.get_mut(&key) {
            list.retain(|t| t.turn_id != turn_id);
            if list.is_empty() {
                map.remove(&key);
            }
        }
    }

    fn take_next_rpc_pending_turn(
        &self,
        workspace_id: &str,
        session_id: &str,
        last_handled: Option<&str>,
    ) -> Option<LoroPendingUserTurn> {
        let mut map = self.rpc_pending_turns.lock();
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

    pub(crate) fn offer_rpc_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn: LoroPendingUserTurn,
    ) -> String {
        if let Ok(Some(meta)) = self
            .data_plane
            .read_session_meta_entry(workspace_id, session_id)
        {
            if meta.machine_id != self.deps.machine_id.0 {
                return "not-owned".to_string();
            }
            if meta.is_archived
                || meta.last_handled_user_msg_id.as_deref() == Some(turn.turn_id.as_str())
            {
                return "already-terminal".to_string();
            }
        }
        let already_in_doc = self
            .data_plane
            .read_pending_loro_session_turns(workspace_id, session_id)
            .ok()
            .is_some_and(|turns| turns.iter().any(|t| t.turn_id == turn.turn_id));
        let already_in_rpc = {
            let mut map = self.rpc_pending_turns.lock();
            let list = map
                .entry((workspace_id.0.clone(), session_id.to_string()))
                .or_default();
            if list.iter().any(|t| t.turn_id == turn.turn_id) {
                true
            } else {
                if !already_in_doc {
                    list.push(turn);
                }
                false
            }
        };
        self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
        if already_in_doc || already_in_rpc {
            "duplicate".to_string()
        } else {
            "accepted".to_string()
        }
    }

    fn slot_for(&self, workspace_id: &str, session_id: &str) -> Arc<Mutex<SessionSlot>> {
        let mut map = self.slots.lock();
        Arc::clone(
            map.entry((workspace_id.to_string(), session_id.to_string()))
                .or_insert_with(|| Arc::new(Mutex::new(SessionSlot::new(session_id)))),
        )
    }

    fn notify_room(&self, workspace_id: &str, room: DataPlaneRoom) {
        if let Some(sink) = self.push_sink.read().clone() {
            sink.notify_room_updated(workspace_id, room);
        }
    }

    fn push_presence(&self, workspace_id: &str, session_id: &str, status: Option<Value>) {
        if let Some(sink) = self.push_sink.read().clone() {
            sink.push_session_presence(workspace_id, session_id, status);
        }
    }

    pub(crate) fn notify_room_changed(&self, workspace_id: &WorkspaceId, room: &DataPlaneRoom) {
        let runner = self.clone();
        let ws = workspace_id.clone();
        let room_owned = room.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                runner.handle_room_changed(ws, room_owned).await;
            });
        }
    }

    pub(crate) fn cancel_session(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        let targets: Vec<Arc<Mutex<SessionSlot>>> =
            if workspace_id.0 == "*" || workspace_id.0.is_empty() {
                self.slots
                    .lock()
                    .iter()
                    .filter(|((_, sid), _)| sid == session_id)
                    .map(|(_, s)| Arc::clone(s))
                    .collect()
            } else {
                vec![self.slot_for(&workspace_id.0, session_id)]
            };
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let mut any = false;
        for slot in targets {
            let port = {
                let mut guard = slot.lock();
                if !guard.fsm.is_busy() && guard.warm.is_none() {
                    continue;
                }
                guard
                    .fsm
                    .step(LoroRunnerEvent::CancelRequested { marker: None }, now_ms)
                    .log_debug_if_err("loro_runner.cancel_fsm");
                any = true;
                guard.warm.as_ref().map(|w| Arc::clone(&w.port))
            };
            if let Some(p) = port {
                p.cancel_turn().log_debug_if_err("loro_runner.cancel_turn");
            }
        }
        any
    }

    pub(crate) fn live_status(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        include_activity: bool,
    ) -> SessionLiveStatus {
        let now = self.deps.clock.now_epoch_ms().as_u64();
        let slot_opt = {
            let map = self.slots.lock();
            if workspace_id.0 == "*" || workspace_id.0.is_empty() {
                map.iter()
                    .find(|((_, sid), _)| sid == session_id)
                    .map(|((ws, _), s)| (WorkspaceId(ws.clone()), Arc::clone(s)))
            } else {
                map.get(&(workspace_id.0.clone(), session_id.to_string()))
                    .map(|s| (workspace_id.clone(), Arc::clone(s)))
            }
        };

        let (
            resolved_ws,
            state,
            reason,
            turn_started_at,
            last_output_at,
            current_action,
            cached_queued,
        ) = if let Some((ws, slot)) = slot_opt {
            let guard = slot.lock();
            let snap = guard.fsm.live_snapshot();
            (
                ws,
                snap.state.to_string(),
                None,
                snap.turn_started_at,
                snap.last_output_at,
                snap.current_action,
                Some(guard.queued_inputs),
            )
        } else {
            (
                workspace_id.clone(),
                "unknown".to_string(),
                Some("No active session presence or pending daemon work was observed.".to_string()),
                None,
                None,
                None,
                None,
            )
        };

        let activity = if include_activity {
            let queued_inputs = match cached_queued {
                Some(q) => q,
                None => self
                    .data_plane
                    .read_loro_session_control(&resolved_ws, session_id)
                    .map(|c| c.queued_count)
                    .unwrap_or(0),
            };
            Some(SessionLiveActivity {
                turn_started_at,
                last_output_at,
                current_action,
                queued_inputs,
            })
        } else {
            None
        };

        SessionLiveStatus {
            state,
            observed_at_ms: now,
            reason,
            activity,
        }
    }

    pub(crate) fn reply_permission(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        decision: &PermissionDecision,
    ) -> bool {
        let targets: Vec<(WorkspaceId, Arc<Mutex<SessionSlot>>)> =
            if workspace_id.0 == "*" || workspace_id.0.is_empty() {
                self.slots
                    .lock()
                    .iter()
                    .filter(|((_, sid), _)| sid == session_id)
                    .map(|((ws, _), s)| (WorkspaceId(ws.clone()), Arc::clone(s)))
                    .collect()
            } else {
                vec![(
                    workspace_id.clone(),
                    self.slot_for(&workspace_id.0, session_id),
                )]
            };
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        for (ws, slot) in targets {
            let (port, publish_running) = {
                let mut guard = slot.lock();
                let effects = guard
                    .fsm
                    .step(
                        LoroRunnerEvent::PermissionResolved {
                            request_id: decision.request_id.clone(),
                        },
                        now_ms,
                    )
                    .unwrap_or_default();
                let publish_running = effects
                    .iter()
                    .any(|e| matches!(e, LoroRunnerEffect::PublishRunningMeta));
                (
                    guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
                    publish_running,
                )
            };
            if let Some(p) = port {
                let ok = p.reply_permission(decision).is_ok();
                if ok {
                    emit_parity_event(&ParityTraceEvent::PermissionResolved {
                        workspace_id: ws.0.clone(),
                        session_id: session_id.to_string(),
                        request_id: decision.request_id.clone(),
                        option_id: decision
                            .selected_option_id
                            .clone()
                            .unwrap_or_else(|| "cancelled".to_string()),
                    });
                    if publish_running {
                        let mut fields = BTreeMap::new();
                        fields.insert("status".to_string(), json!({ "type": "running" }));
                        self.data_plane
                            .update_loro_session_meta_fields(&ws, session_id, &fields)
                            .log_warn_if_err("loro_runner.permission_reply_update_meta");
                        self.push_presence(&ws.0, session_id, Some(json!({ "type": "running" })));
                        self.notify_room(&ws.0, DataPlaneRoom::Meta);
                    }
                    return true;
                }
            }
        }
        false
    }

    pub(crate) fn shutdown(&self) {
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let slots: Vec<Arc<Mutex<SessionSlot>>> = {
            let map = self.slots.lock();
            map.values().cloned().collect::<Vec<_>>()
        };
        for slot in slots {
            let warm = {
                let mut guard = slot.lock();
                guard
                    .fsm
                    .step(LoroRunnerEvent::ShutdownRequested, now_ms)
                    .log_debug_if_err("loro_runner.shutdown_fsm");
                guard.warm.take()
            };
            if let Some(w) = warm {
                w.port
                    .terminate()
                    .log_debug_if_err("loro_runner.shutdown_terminate");
            }
        }
    }

    async fn handle_room_changed(&self, workspace_id: WorkspaceId, room: DataPlaneRoom) {
        let mid = self.deps.machine_id.0.clone();
        match room {
            DataPlaneRoom::FlockDoc { flock_doc_id } => {
                let expected = format!("{}:mf:{mid}", workspace_id.0);
                if flock_doc_id != expected {
                    return;
                }
                let dp = Arc::clone(&self.data_plane);
                let ws_clone = workspace_id.clone();
                let mid_clone = mid.clone();
                let cmds = tokio::task::spawn_blocking(move || {
                    dp.drain_machine_flock_session_commands(&ws_clone, &mid_clone)
                })
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
                if !cmds.is_empty() {
                    for cmd in cmds {
                        let sid = match cmd {
                            MachineFlockSessionCommand::Archive { session_id }
                            | MachineFlockSessionCommand::Delete { session_id } => session_id,
                        };
                        let slot = self.slot_for(&workspace_id.0, &sid);
                        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                        let warm = {
                            let mut guard = slot.lock();
                            guard
                                .fsm
                                .step(LoroRunnerEvent::ArchiveRequested, now_ms)
                                .log_debug_if_err("loro_runner.flock_archive_fsm");
                            guard.warm.take()
                        };
                        if let Some(w) = warm
                            && let Some(res) =
                                tokio::task::spawn_blocking(move || w.port.terminate())
                                    .await
                                    .warn_on_err("loro_runner.flock_cmd_terminate_join")
                        {
                            res.log_debug_if_err("loro_runner.flock_cmd_terminate");
                        }
                        self.push_presence(&workspace_id.0, &sid, None);
                    }
                    self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);
                    self.notify_room(
                        &workspace_id.0,
                        DataPlaneRoom::FlockDoc {
                            flock_doc_id: expected,
                        },
                    );
                }
            }
            DataPlaneRoom::Meta => {
                let dp = Arc::clone(&self.data_plane);
                let ws_clone = workspace_id.clone();
                let mid_clone = mid.clone();
                let sessions = tokio::task::spawn_blocking(move || {
                    dp.list_machine_sessions_needing_dispatch(&ws_clone, &mid_clone)
                })
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();

                for info in sessions {
                    if info.is_archived {
                        let slot_opt = self
                            .slots
                            .lock()
                            .get(&(workspace_id.0.clone(), info.session_id.clone()))
                            .cloned();
                        if let Some(slot) = slot_opt {
                            let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                            let warm = {
                                let mut guard = slot.lock();
                                guard
                                    .fsm
                                    .step(LoroRunnerEvent::ArchiveRequested, now_ms)
                                    .log_debug_if_err("loro_runner.meta_archive_fsm");
                                guard.warm.take()
                            };
                            if let Some(w) = warm
                                && let Some(res) =
                                    tokio::task::spawn_blocking(move || w.port.terminate())
                                        .await
                                        .warn_on_err("loro_runner.archived_terminate_join")
                            {
                                res.log_debug_if_err("loro_runner.archived_terminate");
                            }
                            self.push_presence(&workspace_id.0, &info.session_id, None);
                        }
                        continue;
                    }
                    if let Some(cancel_marker) = &info.last_canceled_turn {
                        self.maybe_apply_cancel_marker(
                            &workspace_id,
                            &info.session_id,
                            cancel_marker,
                            true,
                        );
                    }
                    let needs_check = (info.latest_user_msg_id.is_some()
                        && info.latest_user_msg_id != info.last_handled_user_msg_id)
                        || info.message_queue_updated_at.is_some()
                        || self.has_rpc_pending_turn(&workspace_id.0, &info.session_id);
                    if needs_check {
                        self.schedule_session_drain(workspace_id.clone(), info.session_id.clone());
                    }
                }
            }
            DataPlaneRoom::Doc { doc_id } => {
                let Some(session_id) = doc_id.strip_prefix("session-").map(ToOwned::to_owned)
                else {
                    return;
                };
                let dp = Arc::clone(&self.data_plane);
                let ws_clone = workspace_id.clone();
                let sid_clone = session_id.clone();
                if let Ok(Ok(ctrl)) = tokio::task::spawn_blocking(move || {
                    dp.read_loro_session_control(&ws_clone, &sid_clone)
                })
                .await
                {
                    {
                        let slot = self.slot_for(&workspace_id.0, &session_id);
                        slot.lock().queued_inputs = ctrl.queued_count;
                    }
                    if let Some(cancel_id) = ctrl.cancel_request_id {
                        let pause_inbox = ctrl.cancel_pause_inbox.unwrap_or(true);
                        self.maybe_apply_cancel_marker(
                            &workspace_id,
                            &session_id,
                            &cancel_id,
                            pause_inbox,
                        );
                    }
                    for (req_id, outcome) in ctrl.resolved_permissions {
                        let pending = {
                            let slot = self.slot_for(&workspace_id.0, &session_id);
                            slot.lock().fsm.has_pending_permission(&req_id)
                        };
                        if pending {
                            let cancelled =
                                outcome.get("outcome").and_then(Value::as_str) == Some("cancelled");
                            let option_id = outcome
                                .get("optionId")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned);
                            self.reply_permission(
                                &workspace_id,
                                &session_id,
                                &PermissionDecision {
                                    request_id: req_id,
                                    selected_option_id: option_id,
                                    cancelled,
                                    notes: None,
                                },
                            );
                        }
                    }
                }
                self.schedule_session_drain(workspace_id, session_id);
            }
        }
    }

    fn maybe_apply_cancel_marker(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        marker: &str,
        pause_inbox: bool,
    ) {
        if marker.trim().is_empty() {
            return;
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let slot = self.slot_for(&workspace_id.0, session_id);
        let port = {
            let mut guard = slot.lock();
            let effects = guard
                .fsm
                .step(
                    LoroRunnerEvent::CancelRequested {
                        marker: Some(marker.to_string()),
                    },
                    now_ms,
                )
                .unwrap_or_default();
            if effects
                .iter()
                .any(|e| matches!(e, LoroRunnerEffect::SendAcpCancel))
            {
                lody_telemetry::tracing::info!(
                    workspace_id = %workspace_id.0,
                    session_id = session_id,
                    marker = marker,
                    pause_inbox = pause_inbox,
                    "canceling active turn"
                );
                guard.interrupt_cancel = !pause_inbox;
                guard.warm.as_ref().map(|w| Arc::clone(&w.port))
            } else {
                None
            }
        };
        if let Some(p) = port {
            p.cancel_turn()
                .log_debug_if_err("loro_runner.cancel_marker_turn");
        }
    }

    fn schedule_session_drain(&self, workspace_id: WorkspaceId, session_id: String) {
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let slot = self.slot_for(&workspace_id.0, &session_id);
        let should_spawn = {
            let mut guard = slot.lock();
            let effects = guard
                .fsm
                .step(LoroRunnerEvent::ScheduleDrain, now_ms)
                .unwrap_or_default();
            effects
                .iter()
                .any(|e| matches!(e, LoroRunnerEffect::StartDrainLoop))
        };
        if !should_spawn {
            return;
        }
        let runner = self.clone();
        tokio::spawn(async move {
            runner
                .drain_session_loop(workspace_id, session_id, slot)
                .await;
        });
    }

    async fn drain_session_loop(
        &self,
        workspace_id: WorkspaceId,
        session_id: String,
        slot: Arc<Mutex<SessionSlot>>,
    ) {
        let mut skip_auto_promote = false;
        loop {
            let info = self
                .lookup_owned_session_meta(&workspace_id, &session_id)
                .await;
            let Some(meta) = info else {
                break;
            };
            if meta.is_archived {
                break;
            }

            let dp = Arc::clone(&self.data_plane);
            let ws_clone = workspace_id.clone();
            let sid_clone = session_id.clone();
            let pending = tokio::task::spawn_blocking(move || {
                dp.read_pending_loro_session_turns(&ws_clone, &sid_clone)
            })
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();

            let next_turn = if let Some(turn) = pending.into_iter().next() {
                self.remove_rpc_pending_turn(&workspace_id.0, &session_id, &turn.turn_id);
                Some(turn)
            } else {
                self.take_next_rpc_pending_turn(
                    &workspace_id.0,
                    &session_id,
                    meta.last_handled_user_msg_id.as_deref(),
                )
            };

            let is_roost = meta.history_backend.as_deref() == Some("roost");
            if let Some(turn) = next_turn {
                self.execute_turn(&workspace_id, &session_id, &meta, turn, &slot)
                    .await;
                let (was_cancelled, was_interrupt) = {
                    let mut guard = slot.lock();
                    let cancelled = guard.fsm.last_turn_was_cancelled();
                    let interrupt = std::mem::take(&mut guard.interrupt_cancel);
                    (cancelled, interrupt)
                };
                skip_auto_promote = was_cancelled && !was_interrupt;
                if !skip_auto_promote
                    && self
                        .promote_first_queued(&workspace_id, &session_id, is_roost)
                        .await
                {
                    continue;
                }
                continue;
            }

            if !skip_auto_promote
                && self
                    .promote_first_queued(&workspace_id, &session_id, is_roost)
                    .await
            {
                continue;
            }

            let now_ms = self.deps.clock.now_epoch_ms().as_u64();
            let continue_loop = {
                let mut guard = slot.lock();
                let effects = guard
                    .fsm
                    .step(LoroRunnerEvent::DrainExhausted, now_ms)
                    .unwrap_or_default();
                effects
                    .iter()
                    .any(|e| matches!(e, LoroRunnerEffect::ContinueDrainLoop))
            };
            if continue_loop {
                skip_auto_promote = false;
                continue;
            }
            return;
        }

        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        slot.lock()
            .fsm
            .step(LoroRunnerEvent::DrainExhausted, now_ms)
            .log_debug_if_err("loro_runner.drain_exit_fsm");
    }

    async fn promote_first_queued(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
    ) -> bool {
        let dp_q = Arc::clone(&self.data_plane);
        let ws_q = workspace_id.clone();
        let sid_q = session_id.to_string();
        let new_turn_id = format!("queued-{}", self.deps.clock.now_epoch_ms().as_u64());
        let ts = self.deps.clock.now_iso_utc();
        let promoted = match tokio::task::spawn_blocking(move || {
            dp_q.mutate_loro_session_doc(
                &ws_q,
                &sid_q,
                is_roost,
                &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                    new_turn_id,
                    timestamp: ts,
                },
            )
        })
        .await
        {
            Ok(Ok(opt)) => opt,
            Ok(Err(err)) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = session_id,
                    error = %err,
                    "failed promoting queued inbox message"
                );
                None
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = session_id,
                    error = %err,
                    "promote queued inbox task join failed"
                );
                None
            }
        };
        if let Some(promoted_id) = promoted {
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id.0,
                session_id = session_id,
                promoted_id = %promoted_id,
                "promoted queued inbox message"
            );
            {
                let slot = self.slot_for(&workspace_id.0, session_id);
                let mut guard = slot.lock();
                guard.queued_inputs = guard.queued_inputs.saturating_sub(1);
            }
            if is_roost && let Some(cb) = self.roost_mutated.read().clone() {
                cb(workspace_id, session_id);
            }
            let mut fields = BTreeMap::new();
            fields.insert("latestUserMsgId".to_string(), json!(promoted_id));
            self.data_plane
                .update_loro_session_meta_fields(workspace_id, session_id, &fields)
                .log_warn_if_err("loro_runner.promote_mq_update_meta");
            self.notify_room(
                &workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{session_id}"),
                },
            );
            self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);
            return true;
        }
        false
    }

    async fn lookup_owned_session_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Option<LoroMetaSessionInfo> {
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let mid = self.deps.machine_id.0.clone();
        let target = session_id.to_string();
        tokio::task::spawn_blocking(move || dp.read_session_meta_entry(&ws, &target))
            .await
            .ok()
            .and_then(Result::ok)
            .flatten()
            .filter(|info| info.machine_id == mid)
    }

    fn build_mcp_mounts(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        cwd: &Path,
    ) -> Vec<McpServerMount> {
        if let Some(endpoint) = self.mcp_endpoint.read().clone() {
            let workdir_b64 = URL_SAFE_NO_PAD.encode(cwd.to_string_lossy().as_bytes());
            let headers = vec![
                McpHttpHeader {
                    name: "Authorization".to_string(),
                    value: format!("Bearer {}", endpoint.token),
                },
                McpHttpHeader {
                    name: "x-lody-mcp-session-id".to_string(),
                    value: session_id.to_string(),
                },
                McpHttpHeader {
                    name: "x-lody-mcp-workspace-id".to_string(),
                    value: workspace_id.0.clone(),
                },
                McpHttpHeader {
                    name: "x-lody-mcp-machine-id".to_string(),
                    value: self.deps.machine_id.0.clone(),
                },
                McpHttpHeader {
                    name: "x-lody-mcp-workdir-b64".to_string(),
                    value: workdir_b64,
                },
            ];
            return vec![McpServerMount {
                name: "lody".to_string(),
                transport: McpServerTransport::Http {
                    url: endpoint.url,
                    bearer_token: Some(endpoint.token),
                    headers,
                },
            }];
        }
        self.mcp_stdio_mount_builder
            .as_ref()
            .and_then(|builder| {
                builder(
                    &SessionId(session_id.to_string()),
                    workspace_id,
                    &self.deps.machine_id,
                    cwd,
                )
            })
            .into_iter()
            .collect()
    }

    async fn resolve_turn_config(
        &self,
        workspace_id: &WorkspaceId,
        meta: &LoroMetaSessionInfo,
        turn: &LoroPendingUserTurn,
    ) -> AgentConfigRecord {
        if let Some(cfg_id) = &meta.agent_config_id {
            let dp = Arc::clone(&self.data_plane);
            let ws = workspace_id.clone();
            let mid = self.deps.machine_id.0.clone();
            let cid = cfg_id.clone();
            if let Ok(Ok(Some(raw))) =
                tokio::task::spawn_blocking(move || dp.read_agent_config(&ws, &mid, &cid)).await
            {
                return parse_agent_config_record(cfg_id, &raw);
            }
        }
        AgentConfigRecord {
            id: meta
                .agent_config_id
                .clone()
                .unwrap_or_else(|| format!("inline:{}", meta.agent_type)),
            cli_type: turn
                .cli_type
                .clone()
                .unwrap_or_else(|| meta.cli_type.clone()),
            agent_type: turn
                .agent_type
                .clone()
                .unwrap_or_else(|| meta.agent_type.clone()),
            name: meta.agent_type.clone(),
            env: BTreeMap::new(),
            custom_acp: None,
            runtime_overrides: None,
        }
    }

    async fn resolve_session_cwd(
        &self,
        workspace_id: &WorkspaceId,
        meta: &LoroMetaSessionInfo,
    ) -> PathBuf {
        if let Some(pid) = &meta.local_project_id {
            let dp = Arc::clone(&self.data_plane);
            let ws = workspace_id.clone();
            let mid = self.deps.machine_id.0.clone();
            let pid_owned = pid.clone();
            if let Ok(Ok(Some(root))) = tokio::task::spawn_blocking(move || {
                dp.read_local_project_root(&ws, &mid, &pid_owned)
            })
            .await
                && root.exists()
            {
                return root;
            }
        }
        if let Some(path_str) = &meta.local_project_path {
            let candidate = PathBuf::from(path_str);
            if candidate.exists() {
                return candidate;
            }
        }
        self.deps.default_cwd.clone()
    }

    async fn execute_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        meta: &LoroMetaSessionInfo,
        turn: LoroPendingUserTurn,
        slot: &Arc<Mutex<SessionSlot>>,
    ) {
        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let turn_id = turn.turn_id.clone();
        let assistant_id = format!("assistant-{turn_id}");
        let doc_room = DataPlaneRoom::Doc {
            doc_id: format!("session-{session_id}"),
        };
        let started_ms = self.deps.clock.now_epoch_ms().as_u64();
        let started_iso = self.deps.clock.now_iso_utc();

        {
            let mut guard = slot.lock();
            if guard
                .fsm
                .step(
                    LoroRunnerEvent::TurnDequeued {
                        turn_id: turn_id.clone(),
                        assistant_id: assistant_id.clone(),
                    },
                    started_ms,
                )
                .warn_on_err("loro_runner.turn_dequeued_fsm")
                .is_none()
            {
                return;
            }
        }

        let turn_span = session_turn_span(&workspace_id.0, session_id, &turn_id);
        turn_span.in_scope(|| {
            emit_parity_event(&ParityTraceEvent::TurnAdmitted {
                workspace_id: workspace_id.0.clone(),
                session_id: session_id.to_string(),
                turn_id: turn_id.clone(),
            });
        });

        drop(
            self.mutate_doc(
                workspace_id,
                session_id,
                is_roost,
                LoroSessionDocMutation::SetUserTurnStatus {
                    turn_id: turn_id.clone(),
                    status: "processing".to_string(),
                    mark_read: true,
                },
            )
            .await,
        );
        let init_status = json!({ "type": "initializing", "stage": "acp" });
        let mut start_meta = BTreeMap::new();
        start_meta.insert("status".to_string(), init_status.clone());
        start_meta.insert("processingUserMsgId".to_string(), json!(turn_id));
        start_meta.insert("lastRunningSeen".to_string(), json!(started_ms));
        self.update_meta(workspace_id, session_id, start_meta).await;
        self.push_presence(&workspace_id.0, session_id, Some(init_status));
        self.notify_room(&workspace_id.0, doc_room.clone());
        self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);

        let model_info = turn.model_id.as_ref().map(|m| {
            json!({
                "modelId": m,
                "name": m,
            })
        });
        drop(
            self.mutate_doc(
                workspace_id,
                session_id,
                is_roost,
                LoroSessionDocMutation::EnsureAssistantTurn {
                    assistant_id: assistant_id.clone(),
                    user_turn_id: turn_id.clone(),
                    timestamp: started_iso,
                    started_at: started_ms,
                    model_info,
                },
            )
            .await,
        );
        self.notify_room(&workspace_id.0, doc_room.clone());

        let cfg = self.resolve_turn_config(workspace_id, meta, &turn).await;
        let cwd = self.resolve_session_cwd(workspace_id, meta).await;
        let fingerprint = format!("{}:{}:{}", cfg.id, cfg.cli_type, cfg.agent_type);

        let (port, sink_router) = match self
            .acquire_or_spawn_agent(
                workspace_id,
                session_id,
                &cfg,
                &cwd,
                &fingerprint,
                meta.acp_session_id.as_deref(),
                slot,
            )
            .await
        {
            Ok(pair) => pair,
            Err(err_msg) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = session_id,
                    turn_id = %turn_id,
                    adapter_id = %cfg.agent_type,
                    error = %err_msg,
                    "failed to start acp agent for turn"
                );
                self.finish_turn_with_outcome(
                    workspace_id,
                    session_id,
                    is_roost,
                    &turn_id,
                    &assistant_id,
                    "failed",
                    Some(format!("Failed to start ACP agent: {err_msg}")),
                    slot,
                )
                .await;
                return;
            }
        };

        let acp_sid = port.acp_session_id().to_string();
        let port_for_cfg = Arc::clone(&port);
        let model_opt = turn.model_id.clone();
        let mode_opt = turn.mode_id.clone();
        let extra_opts = turn.config_option_values.clone();
        tokio::task::spawn_blocking(move || {
            if let Some(model_id) = model_opt
                && !model_id.trim().is_empty()
            {
                port_for_cfg
                    .set_config_option("model", &json!(model_id))
                    .log_debug_if_err("loro_runner.set_model_option");
            }
            if let Some(mode_id) = mode_opt
                && !mode_id.trim().is_empty()
            {
                port_for_cfg
                    .set_config_option("mode", &json!(mode_id))
                    .log_debug_if_err("loro_runner.set_mode_option");
            }
            for (k, v) in extra_opts {
                if k == "model" || k == "mode" {
                    continue;
                }
                port_for_cfg
                    .set_config_option(&k, &v)
                    .log_debug_if_err("loro_runner.set_config_option");
            }
        })
        .await
        .log_warn_if_err("loro_runner.apply_config_options_join");

        {
            let now_ms = self.deps.clock.now_epoch_ms().as_u64();
            slot.lock()
                .fsm
                .step(LoroRunnerEvent::AcpReady, now_ms)
                .log_debug_if_err("loro_runner.acp_ready_fsm");
        }
        let running_status = json!({ "type": "running" });
        let mut run_meta = BTreeMap::new();
        run_meta.insert("status".to_string(), running_status.clone());
        run_meta.insert("acpSessionId".to_string(), json!(acp_sid));
        run_meta.insert(
            "lastRunningSeen".to_string(),
            json!(self.deps.clock.now_epoch_ms().as_u64()),
        );
        self.update_meta(workspace_id, session_id, run_meta).await;
        self.push_presence(&workspace_id.0, session_id, Some(running_status));
        self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<AcpInboundEvent>();
        sink_router.set_sender(Some(ev_tx));

        let prompt_blocks = self
            .build_prompt_blocks(workspace_id, session_id, &turn)
            .await;
        let port_for_prompt = Arc::clone(&port);
        let send_res =
            tokio::task::spawn_blocking(move || port_for_prompt.send_prompt_blocks(&prompt_blocks))
                .await
                .unwrap_or_else(|e| {
                    Err(lody_ports::PortError::new(
                        lody_ports::PortErrorKind::Internal,
                        e.to_string(),
                    ))
                });
        if let Err(err) = send_res {
            sink_router.set_sender(None);
            self.drop_warm_agent(slot);
            self.finish_turn_with_outcome(
                workspace_id,
                session_id,
                is_roost,
                &turn_id,
                &assistant_id,
                "failed",
                Some(format!("ACP prompt dispatch failed: {}", err.message)),
                slot,
            )
            .await;
            return;
        }

        let mut text_buf = String::new();
        let mut thought_buf = String::new();
        let mut flush_ticker = tokio::time::interval(STREAM_FLUSH_INTERVAL);
        flush_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let (final_status, final_err) = loop {
            tokio::select! {
                _ = flush_ticker.tick() => {
                    if !thought_buf.is_empty() || !text_buf.is_empty() {
                        self.flush_buffers(workspace_id, session_id, is_roost, &assistant_id, &mut thought_buf, &mut text_buf).await;
                    }
                }
                maybe_ev = ev_rx.recv() => {
                    let Some(ev) = maybe_ev else {
                        self.drop_warm_agent(slot);
                        break ("failed", Some("ACP event channel closed unexpectedly".to_string()));
                    };
                    match ev {
                        AcpInboundEvent::MessageChunk { text } => {
                            if !thought_buf.is_empty() {
                                self.flush_buffers(workspace_id, session_id, is_roost, &assistant_id, &mut thought_buf, &mut text_buf).await;
                            }
                            let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                            slot.lock()
                                .fsm
                                .step(LoroRunnerEvent::OutputObserved, now_ms)
                                .log_trace_if_err("loro_runner.msg_output_fsm");
                            text_buf.push_str(&text);
                        }
                        AcpInboundEvent::ThoughtChunk { text } => {
                            if !text_buf.is_empty() {
                                self.flush_buffers(workspace_id, session_id, is_roost, &assistant_id, &mut thought_buf, &mut text_buf).await;
                            }
                            let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                            slot.lock()
                                .fsm
                                .step(LoroRunnerEvent::OutputObserved, now_ms)
                                .log_trace_if_err("loro_runner.thought_output_fsm");
                            thought_buf.push_str(&text);
                        }
                        AcpInboundEvent::ToolCallDetail {
                            tool_call_id,
                            title,
                            status,
                            kind,
                            raw_input,
                            raw_output,
                            content,
                        } => {
                            self.flush_buffers(workspace_id, session_id, is_roost, &assistant_id, &mut thought_buf, &mut text_buf).await;
                            let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                            drop(
                                self.mutate_doc(
                                    workspace_id,
                                    session_id,
                                    is_roost,
                                    LoroSessionDocMutation::UpsertAssistantToolCall {
                                        assistant_id: assistant_id.clone(),
                                        tool_call_id,
                                        title,
                                        status,
                                        kind,
                                        raw_input,
                                        raw_output,
                                        content,
                                        permission_request: None,
                                        now_ms,
                                    },
                                )
                                .await,
                            );
                            self.notify_room(&workspace_id.0, doc_room.clone());
                        }
                        AcpInboundEvent::PlanUpdated { entries } => {
                            self.flush_buffers(workspace_id, session_id, is_roost, &assistant_id, &mut thought_buf, &mut text_buf).await;
                            drop(
                                self.mutate_doc(
                                    workspace_id,
                                    session_id,
                                    is_roost,
                                    LoroSessionDocMutation::UpsertAssistantPlan {
                                        assistant_id: assistant_id.clone(),
                                        entries,
                                    },
                                )
                                .await,
                            );
                            self.notify_room(&workspace_id.0, doc_room.clone());
                        }
                        AcpInboundEvent::PermissionOptions {
                            request_id,
                            tool_call_id,
                            title,
                            options,
                        } => {
                            emit_parity_event(&ParityTraceEvent::PermissionRequested {
                                workspace_id: workspace_id.0.clone(),
                                session_id: session_id.to_string(),
                                request_id: request_id.clone(),
                            });
                            self.flush_buffers(workspace_id, session_id, is_roost, &assistant_id, &mut thought_buf, &mut text_buf).await;
                            let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                            {
                                slot.lock()
                                    .fsm
                                    .step(
                                        LoroRunnerEvent::PermissionRequested {
                                            request_id: request_id.clone(),
                                            tool_call_id: tool_call_id.clone(),
                                        },
                                        now_ms,
                                    )
                                    .log_debug_if_err("loro_runner.permission_requested_fsm");
                            }
                            let pr = json!({
                                "requestId": request_id,
                                "options": options,
                            });
                            drop(
                                self.mutate_doc(
                                    workspace_id,
                                    session_id,
                                    is_roost,
                                    LoroSessionDocMutation::UpsertAssistantToolCall {
                                        assistant_id: assistant_id.clone(),
                                        tool_call_id,
                                        title: Some(title),
                                        status: "pending".to_string(),
                                        kind: None,
                                        raw_input: None,
                                        raw_output: None,
                                        content: None,
                                        permission_request: Some(pr),
                                        now_ms,
                                    },
                                )
                                .await,
                            );
                            let perm_status = json!({ "type": "requestPermission" });
                            let mut perm_meta = BTreeMap::new();
                            perm_meta.insert("status".to_string(), perm_status.clone());
                            self.update_meta(workspace_id, session_id, perm_meta).await;
                            self.push_presence(&workspace_id.0, session_id, Some(perm_status));
                            self.notify_room(&workspace_id.0, doc_room.clone());
                            self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);
                        }
                        AcpInboundEvent::PromptFinished { stop_reason } => {
                            self.flush_buffers(workspace_id, session_id, is_roost, &assistant_id, &mut thought_buf, &mut text_buf).await;
                            let cancelled = stop_reason == "cancelled"
                                || slot.lock().fsm.is_cancelling();
                            if cancelled {
                                break ("canceled", None);
                            }
                            break ("handled", None);
                        }
                        AcpInboundEvent::PromptFailed { message } => {
                            self.flush_buffers(workspace_id, session_id, is_roost, &assistant_id, &mut thought_buf, &mut text_buf).await;
                            break ("failed", Some(message));
                        }
                        AcpInboundEvent::ProcessExited {
                            exit_code,
                            prompt_was_in_flight,
                        } => {
                            self.flush_buffers(workspace_id, session_id, is_roost, &assistant_id, &mut thought_buf, &mut text_buf).await;
                            self.drop_warm_agent(slot);
                            if slot.lock().fsm.is_cancelling() {
                                break ("canceled", None);
                            }
                            if prompt_was_in_flight {
                                break (
                                    "failed",
                                    Some(format!(
                                        "ACP process exited unexpectedly (code: {:?})",
                                        exit_code
                                    )),
                                );
                            }
                            break ("handled", None);
                        }
                        AcpInboundEvent::ToolStatus { .. }
                        | AcpInboundEvent::PermissionRequest { .. }
                        | AcpInboundEvent::SessionActivity { .. } => {}
                    }
                }
            }
        };

        sink_router.set_sender(None);
        self.finish_turn_with_outcome(
            workspace_id,
            session_id,
            is_roost,
            &turn_id,
            &assistant_id,
            final_status,
            final_err,
            slot,
        )
        .await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn acquire_or_spawn_agent(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        cfg: &AgentConfigRecord,
        cwd: &Path,
        fingerprint: &str,
        resume_session_id: Option<&str>,
        slot: &Arc<Mutex<SessionSlot>>,
    ) -> Result<(Arc<dyn AcpSessionPort>, Arc<RoutingAcpSink>), String> {
        let old_warm = {
            let mut guard = slot.lock();
            if let Some(existing) = &guard.warm
                && existing.fingerprint == fingerprint
                && existing.cwd == cwd
            {
                return Ok((Arc::clone(&existing.port), Arc::clone(&existing.sink)));
            }
            guard.warm.take()
        };
        if let Some(old) = old_warm
            && let Some(res) = tokio::task::spawn_blocking(move || old.port.terminate())
                .await
                .warn_on_err("loro_runner.old_warm_terminate_join")
        {
            res.log_debug_if_err("loro_runner.old_warm_terminate");
        }

        let mcp_mounts = self.build_mcp_mounts(workspace_id, session_id, cwd);
        let deps = Arc::clone(&self.deps);
        let cfg_owned = cfg.clone();
        let cwd_owned = cwd.to_path_buf();
        let resume_owned = resume_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let routing_sink = RoutingAcpSink::new();
        let sink_for_spawn = Arc::clone(&routing_sink) as Arc<dyn AcpEventSink>;

        let launched = tokio::task::spawn_blocking(move || {
            let mut spec = deps
                .artifacts
                .resolve_acp_launch_spec(&cfg_owned, &cwd_owned, mcp_mounts)?;
            let mut merged_env = (deps.agent_env_builder)(&spec.command);
            for (k, v) in spec.env {
                merged_env.insert(k, v);
            }
            spec.env = merged_env;
            spec.resume_session_id = resume_owned;
            deps.acp.launch_session(&spec, sink_for_spawn)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.message)?;

        let port: Arc<dyn AcpSessionPort> = Arc::from(launched);
        {
            let mut guard = slot.lock();
            guard.warm = Some(WarmLoroAgent {
                fingerprint: fingerprint.to_string(),
                cwd: cwd.to_path_buf(),
                port: Arc::clone(&port),
                sink: Arc::clone(&routing_sink),
            });
        }
        Ok((port, routing_sink))
    }

    fn drop_warm_agent(&self, slot: &Arc<Mutex<SessionSlot>>) {
        let warm = slot.lock().warm.take();
        if let Some(w) = warm {
            std::thread::spawn(move || {
                w.port
                    .terminate()
                    .log_debug_if_err("loro_runner.drop_warm_terminate");
            });
        }
    }

    async fn flush_buffers(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        assistant_id: &str,
        thought_buf: &mut String,
        text_buf: &mut String,
    ) {
        let mut changed = false;
        if !thought_buf.is_empty() {
            let chunk = std::mem::take(thought_buf);
            drop(
                self.mutate_doc(
                    workspace_id,
                    session_id,
                    is_roost,
                    LoroSessionDocMutation::AppendAssistantThought {
                        assistant_id: assistant_id.to_string(),
                        text: chunk,
                    },
                )
                .await,
            );
            changed = true;
        }
        if !text_buf.is_empty() {
            let chunk = std::mem::take(text_buf);
            drop(
                self.mutate_doc(
                    workspace_id,
                    session_id,
                    is_roost,
                    LoroSessionDocMutation::AppendAssistantText {
                        assistant_id: assistant_id.to_string(),
                        text: chunk,
                    },
                )
                .await,
            );
            changed = true;
        }
        if changed {
            self.notify_room(
                &workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{session_id}"),
                },
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn finish_turn_with_outcome(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        turn_id: &str,
        assistant_id: &str,
        user_status: &str,
        error_text: Option<String>,
        slot: &Arc<Mutex<SessionSlot>>,
    ) {
        let ended_ms = self.deps.clock.now_epoch_ms().as_u64();
        if user_status == "failed" {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                session_id = session_id,
                turn_id = turn_id,
                error = ?error_text,
                "turn finished with failure"
            );
        }
        drop(
            self.mutate_doc(
                workspace_id,
                session_id,
                is_roost,
                LoroSessionDocMutation::FinishAssistantTurn {
                    assistant_id: assistant_id.to_string(),
                    ended_at: ended_ms,
                    error_text,
                },
            )
            .await,
        );
        drop(
            self.mutate_doc(
                workspace_id,
                session_id,
                is_roost,
                LoroSessionDocMutation::SetUserTurnStatus {
                    turn_id: turn_id.to_string(),
                    status: user_status.to_string(),
                    mark_read: true,
                },
            )
            .await,
        );
        emit_parity_event(&ParityTraceEvent::TurnFinished {
            workspace_id: workspace_id.0.clone(),
            session_id: session_id.to_string(),
            turn_id: turn_id.to_string(),
            outcome: user_status.to_string(),
        });

        let mut end_meta = BTreeMap::new();
        end_meta.insert("status".to_string(), json!({ "type": "idle" }));
        end_meta.insert("processingUserMsgId".to_string(), Value::Null);
        end_meta.insert("lastHandledUserMsgId".to_string(), json!(turn_id));
        end_meta.insert("lastMessageAt".to_string(), json!(ended_ms));
        if user_status == "failed" {
            end_meta.insert("lastFailedUserMsgId".to_string(), json!(turn_id));
        }
        self.update_meta(workspace_id, session_id, end_meta).await;
        self.push_presence(&workspace_id.0, session_id, None);
        self.notify_room(
            &workspace_id.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
        );
        self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);

        slot.lock()
            .fsm
            .step(
                LoroRunnerEvent::TurnCompleted {
                    cancelled: user_status == "canceled",
                },
                ended_ms,
            )
            .log_debug_if_err("loro_runner.turn_completed_fsm");
    }

    async fn mutate_doc(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        mutation: LoroSessionDocMutation,
    ) -> Option<String> {
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        let out = tokio::task::spawn_blocking(move || {
            dp.mutate_loro_session_doc(&ws, &sid, is_roost, &mutation)
        })
        .await
        .ok()?;
        if is_roost
            && out.is_ok()
            && let Some(cb) = self.roost_mutated.read().clone()
        {
            cb(workspace_id, session_id);
        }
        out.ok().flatten()
    }

    async fn update_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        fields: BTreeMap<String, Value>,
    ) {
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        if let Some(res) = tokio::task::spawn_blocking(move || {
            dp.update_loro_session_meta_fields(&ws, &sid, &fields)
        })
        .await
        .warn_on_err("loro_runner.update_meta_join")
        {
            res.log_warn_if_err("loro_runner.update_meta");
        }
    }

    async fn build_prompt_blocks(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn: &LoroPendingUserTurn,
    ) -> Vec<AcpPromptBlock> {
        if turn.input_blocks.is_empty() {
            return vec![AcpPromptBlock::Text {
                text: turn.prompt.clone(),
            }];
        }
        let attachments = Arc::clone(&self.attachments);
        let ws = workspace_id.clone();
        let sid = SessionId(session_id.to_string());
        let raw_blocks = turn.input_blocks.clone();
        let fallback_text = turn.prompt.clone();
        tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            for block in raw_blocks {
                let kind = block.get("type").and_then(Value::as_str).unwrap_or("");
                match kind {
                    "text" => {
                        if let Some(text) = block.get("text").and_then(Value::as_str) {
                            out.push(AcpPromptBlock::Text {
                                text: text.to_string(),
                            });
                        }
                    }
                    "image" => {
                        let mime_type = block
                            .get("mimeType")
                            .and_then(Value::as_str)
                            .unwrap_or("image/png")
                            .to_string();
                        if let Some(inline_data) = block
                            .get("data")
                            .or_else(|| block.get("base64"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                        {
                            out.push(AcpPromptBlock::Image {
                                data: inline_data.to_string(),
                                mime_type,
                            });
                            continue;
                        }
                        let image_id = block
                            .get("imageId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let local_image_id = block
                            .get("localImageId")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned);
                        let storage_session_id = block
                            .get("storageSessionId")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned);
                        let machine_id = block
                            .get("machineId")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned);
                        if !image_id.is_empty() || local_image_id.is_some() {
                            let req = ResolveLocalImageRequest {
                                workspace_id: ws.clone(),
                                session_id: sid.clone(),
                                image_id,
                                local_image_id,
                                storage_session_id,
                                machine_id,
                            };
                            if let Ok(path) = attachments.resolve_local_image(&req)
                                && let Ok(bytes) = std::fs::read(&path)
                                && !bytes.is_empty()
                            {
                                out.push(AcpPromptBlock::Image {
                                    data: STANDARD.encode(&bytes),
                                    mime_type,
                                });
                            }
                        }
                    }
                    _ => {}
                }
            }
            if out.is_empty() {
                out.push(AcpPromptBlock::Text {
                    text: fallback_text,
                });
            }
            out
        })
        .await
        .unwrap_or_else(|_| {
            vec![AcpPromptBlock::Text {
                text: turn.prompt.clone(),
            }]
        })
    }
}
