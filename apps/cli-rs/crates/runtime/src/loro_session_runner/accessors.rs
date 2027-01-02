use super::{
    ArchiveTombstoneMap, DaemonDependencies, LocalProjectDeleteCoordinator, LoroSessionRunner,
    PreviewCleanupCallback, RoostMutatedCallback, STREAM_FLUSH_INTERVAL,
};
use crate::kernel_action_exec::{
    LoroActionStep, SessionSlot, TaggedAcpEvent, execute_or_classify_loro_action,
    forward_loro_permission_reply, is_turn_scoped_acp_event, map_idle_acp_event_to_kernel,
    spawn_background_port_terminate,
};
use crate::loro_session_lifecycle::{
    SessionSlotMap, SupervisorWakeCallback, collect_active_session_ids,
    collect_busy_or_draining_session_ids, is_busy_or_draining, wait_for_slot_drain_finish,
};
use crate::machine_monitor::ResidentAgent;
use crate::session_history_sink::{
    LoroHistorySink, PermissionOwner, active_turn_id, publish_running_presence_for_slot,
};
use crate::tonbo_hold::TonboHoldManager;
use futures_util::future::join_all;
use lody_kernel::{Generation, KernelAction, KernelEvent, SessionPhase};
use lody_ports::{
    AcpGoalPromptControl, AcpInboundEvent, AcpSessionPort, DataPlanePushSink, DataPlaneRoom,
    DataPlaneSyncPort, PermissionDecision, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tokio::sync::{Notify, mpsc};

/// The agent processes a Workspace's Sessions keep running, for the machine monitor.
pub(crate) fn resident_agents(
    slots: &Mutex<SessionSlotMap>,
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &str,
) -> Vec<ResidentAgent> {
    let workspace = WorkspaceId(workspace_id.to_string());
    let candidates: Vec<_> = slots
        .lock()
        .iter()
        .filter(|((ws, _), _)| ws == workspace_id)
        .map(|((_, session_id), slot)| (session_id.clone(), Arc::clone(slot)))
        .collect();
    candidates
        .into_iter()
        .filter_map(|(session_id, slot)| {
            let (pid, status, last_activity_at_ms) = {
                let guard = slot.lock();
                let warm = guard.warm.as_ref()?;
                if warm.exited.load(Ordering::SeqCst) {
                    return None;
                }
                let (status, last_activity) = match &guard.state.phase {
                    SessionPhase::Idle { .. } => ("idle", None),
                    SessionPhase::Preparing { .. } => ("initializing", None),
                    SessionPhase::Running(turn) => {
                        let status = if turn.cancelling {
                            "stopping"
                        } else if turn.pending_permissions.is_empty() {
                            "running"
                        } else {
                            "waiting_permission"
                        };
                        (status, Some(turn.last_output_at_ms))
                    }
                    SessionPhase::Settling { .. } => ("finalizing", None),
                    SessionPhase::Archived => ("stopping", None),
                };
                (warm.port.process_id()?, status, last_activity)
            };
            let meta = data_plane
                .read_session_meta_entry(&workspace, &session_id)
                .debug_on_err("machine_monitor.read_session_meta")
                .flatten();
            let named = |value: &String| (!value.is_empty()).then(|| value.clone());
            Some(ResidentAgent {
                parent_session_id: meta.as_ref().and_then(|m| m.parent_session_id.clone()),
                cli_type: meta.as_ref().and_then(|m| named(&m.cli_type)),
                agent_type: meta.as_ref().and_then(|m| named(&m.agent_type)),
                session_id,
                status,
                last_activity_at_ms,
                pid,
            })
        })
        .collect()
}

fn valid_local_permission_selection(
    meta: &crate::session_history_sink::PendingPermMeta,
    decision: &PermissionDecision,
) -> bool {
    if decision.cancelled {
        return true;
    }
    let Some(opt_id) = decision
        .selected_option_id
        .as_deref()
        .filter(|s| valid_perm_option_id(s))
    else {
        return false;
    };
    let (safe_options, options_valid) = sanitize_perm_options(&meta.options);
    if !options_valid {
        return false;
    }
    let Some(selected_kind) = safe_options.iter().find_map(|opt| {
        (opt.get("optionId").and_then(Value::as_str) == Some(opt_id))
            .then(|| opt.get("kind").and_then(Value::as_str))
            .flatten()
    }) else {
        return false;
    };
    let is_allow = matches!(selected_kind, "allow_once" | "allow_always");
    if !is_allow {
        return true;
    }
    let has_ask_meta = meta
        .interaction
        .tool_call
        .pointer("/permissionRequest/_meta")
        .is_some();
    crate::sanitize_perm_title(meta.title.as_deref()).is_some() || has_ask_meta
}

fn valid_perm_option_id(raw: &str) -> bool {
    !raw.is_empty() && raw.len() <= 256 && raw.trim() == raw && !raw.contains('\0')
}

/// Validates ACP permission options as a unit: unique `optionId`, non-empty `name`,
/// closed `kind` (`allow_once`/`allow_always`/`reject_once`/`reject_always`), and `1..=16`
/// entries. Returns `(vec![], false)` on any malformed entry so callers disable approval
/// while keeping the pending item visible for safe cancellation.
fn sanitize_perm_options(raw_options: &[Value]) -> (Vec<Value>, bool) {
    if raw_options.is_empty() || raw_options.len() > 16 {
        return (Vec::new(), false);
    }
    let mut options = Vec::with_capacity(raw_options.len());
    let mut seen = std::collections::BTreeSet::new();
    for opt in raw_options {
        let Some(option_id) = opt
            .get("optionId")
            .and_then(Value::as_str)
            .filter(|s| valid_perm_option_id(s))
        else {
            return (Vec::new(), false);
        };
        if !seen.insert(option_id) {
            return (Vec::new(), false);
        }
        let Some(name) = crate::sanitize_perm_text(
            opt.get("name").and_then(Value::as_str),
            crate::MAX_PERM_TITLE_BYTES,
        ) else {
            return (Vec::new(), false);
        };
        let Some(kind) = crate::sanitize_perm_option_kind(opt.get("kind").and_then(Value::as_str))
        else {
            return (Vec::new(), false);
        };
        let mut out = serde_json::Map::new();
        out.insert("optionId".to_string(), Value::String(option_id.to_owned()));
        out.insert("name".to_string(), Value::String(name));
        out.insert("kind".to_string(), Value::String(kind));
        options.push(Value::Object(out));
    }
    (options, true)
}

impl LoroSessionRunner {
    pub(crate) fn with_data_dir(mut self, data_dir: Option<PathBuf>) -> Self {
        self.diff_stats.set_data_dir(data_dir.clone());
        self.notifications.set_data_dir(data_dir.clone());
        self.data_dir = data_dir;
        self
    }

    pub(crate) fn with_diff_stats(
        mut self,
        diff_stats: Arc<crate::turn_diff_stats::DiffStatsCoordinator>,
    ) -> Self {
        self.diff_stats = diff_stats;
        self
    }

    pub(crate) fn with_local_e2ee_control(
        mut self,
        slot: Arc<parking_lot::RwLock<Option<Arc<dyn crate::LocalE2eeControlPort>>>>,
    ) -> Self {
        self.local_e2ee_control = slot;
        self
    }

    pub(crate) fn with_tonbo_hold(self, hold: Arc<TonboHoldManager>) -> Self {
        self.set_tonbo_hold(hold);
        self
    }

    pub(crate) fn set_tonbo_hold(&self, hold: Arc<TonboHoldManager>) {
        *self.tonbo_hold.write() = Arc::clone(&hold);
        let slots = self.slots.lock();
        for slot in slots.values() {
            slot.lock().set_tonbo_hold(Arc::clone(&hold));
        }
    }

    pub(crate) fn current_tonbo_hold(&self) -> Arc<TonboHoldManager> {
        Arc::clone(&self.tonbo_hold.read())
    }

    pub(super) fn note_known_workspace(&self, workspace_id: &WorkspaceId) {
        if !workspace_id.0.is_empty() && workspace_id.0 != "*" {
            self.known_workspaces.lock().insert(workspace_id.0.clone());
        }
    }

    pub(crate) fn set_history_sync_timeout(&self, timeout: Duration) {
        *self.history_sync_timeout.write() = timeout;
    }

    pub(crate) fn set_degraded_retry_delay(&self, delay: Duration) {
        *self.degraded_retry_delay.write() = delay;
    }

    pub(crate) fn set_offered_message_wait(&self, wait: Duration) {
        *self.offered_message_wait.write() = wait;
    }

    pub(super) fn wake_history_sync_slot(&self, workspace_id: &WorkspaceId, session_id: &str) {
        if let Some(slot) = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned()
        {
            slot.lock()
                .history_sync_tx
                .send_modify(|seq| *seq = seq.wrapping_add(1));
        }
    }

    pub(super) fn resolve_workspace_mode(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceSecurityMode> {
        crate::cloud_mounts::resolve_workspace_mode(self.deps.engine.as_ref(), workspace_id)
    }

    pub(super) fn current_permission_timeout_ms(&self) -> Option<u64> {
        self.permission_timeout
            .read()
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
    }

    /// Restores the idle ACP pump after any exit path of `execute_turn` when a live warm agent
    /// remains in `SessionPhase::Idle`, or clears stale out-of-turn activity and releases its
    /// Tonbo hold if no pump can run (archived, ownership lost, shutdown, or exited warm agent).
    pub(super) fn reconcile_post_turn_idle_pump(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        slot: &Arc<Mutex<SessionSlot>>,
    ) {
        let should_spawn = {
            let mut guard = slot.lock();
            if !matches!(guard.state.phase, SessionPhase::Idle { .. }) {
                false
            } else {
                let can_pump = !self.shutdown_token.is_cancelled()
                    && !guard.ownership_lost
                    && !guard.state.is_archived()
                    && guard
                        .warm
                        .as_ref()
                        .is_some_and(|w| !w.exited.load(Ordering::SeqCst));
                if !can_pump {
                    if let SessionPhase::Idle {
                        retained_turn: Some(retained),
                        ..
                    } = &mut guard.state.phase
                    {
                        retained.late_activity_until_ms = None;
                    }
                    guard.state.native_activity = lody_kernel::NativeSessionActivity::Unsupported;
                    guard.sync_work_hold(session_id);
                    false
                } else {
                    guard.idle_pump.is_none()
                }
            }
        };
        if should_spawn {
            self.spawn_idle_pump_if_warm(
                workspace_id.clone(),
                session_id.to_string(),
                Arc::clone(slot),
            );
        }
    }

    pub(super) fn is_workspace_encrypted(&self, workspace_id: &WorkspaceId) -> bool {
        matches!(
            self.deps.engine.read_workspace_security_mode(workspace_id),
            Ok(lody_ports::WorkspaceSecurityMode::Encrypted { .. })
        )
    }

    pub(crate) fn slot_for(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Arc<Mutex<SessionSlot>> {
        self.note_known_workspace(workspace_id);
        let encrypted = self.is_workspace_encrypted(workspace_id);
        let perm_ms = self.current_permission_timeout_ms();
        let mut map = self.slots.lock();
        let slot = Arc::clone(
            map.entry((workspace_id.0.clone(), session_id.to_string()))
                .or_insert_with(|| {
                    Arc::new(Mutex::new(SessionSlot::new(session_id, encrypted, perm_ms)))
                }),
        );
        {
            let mut guard = slot.lock();
            guard.set_tonbo_hold(self.current_tonbo_hold());
            guard.state.workspace_encrypted = encrypted;
            guard.state.permission_timeout_ms = perm_ms;
        }
        slot
    }

    pub(super) fn existing_targets(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Vec<(WorkspaceId, Arc<Mutex<SessionSlot>>)> {
        let map = self.slots.lock();
        if workspace_id.0 == "*" || workspace_id.0.is_empty() {
            map.iter()
                .filter(|((_, sid), _)| sid == session_id)
                .map(|((ws, _), s)| (WorkspaceId(ws.clone()), Arc::clone(s)))
                .collect()
        } else {
            map.get(&(workspace_id.0.clone(), session_id.to_string()))
                .map(|s| vec![(workspace_id.clone(), Arc::clone(s))])
                .unwrap_or_default()
        }
    }

    pub(crate) fn pending_permissions(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        now_ms: u64,
        limit: usize,
    ) -> Vec<Value> {
        let mut items = Vec::new();
        for (_, slot) in self.existing_targets(workspace_id, session_id) {
            let guard = slot.lock();
            let mut seen_ids = std::collections::HashSet::new();
            if let SessionPhase::Running(running) = &guard.state.phase {
                for (request_id, pending) in &running.pending_permissions {
                    if pending
                        .deadline_ms
                        .is_some_and(|deadline| now_ms >= deadline)
                    {
                        continue;
                    }
                    let Some(meta) = guard.pending_perm_meta.get(request_id) else {
                        continue;
                    };
                    if meta.owner.generation != running.generation
                        || meta.tool_call_id != pending.tool_call_id
                    {
                        continue;
                    }
                    let (options, options_valid) = sanitize_perm_options(&meta.options);
                    let title = crate::sanitize_perm_title(meta.title.as_deref());
                    let tool_kind = crate::sanitize_perm_kind(meta.tool_kind.as_deref());
                    let has_ask_meta = meta
                        .interaction
                        .tool_call
                        .pointer("/permissionRequest/_meta")
                        .is_some();
                    let context_complete = (title.is_some() || has_ask_meta) && options_valid;
                    let mut entry = serde_json::json!({
                        "requestId": request_id,
                        "toolCallId": pending.tool_call_id,
                        "userTurnId": meta.owner.user_turn_id,
                        "assistantId": meta.owner.assistant_id,
                        "turnId": meta.interaction.turn_id,
                        "generation": meta.owner.generation.0,
                        "requestedAtMs": pending.requested_at_ms,
                        "deadlineMs": pending.deadline_ms,
                        "contextComplete": context_complete,
                        "options": options,
                    });
                    if let Some(obj) = entry.as_object_mut() {
                        if let Some(t) = title {
                            obj.insert("title".to_string(), Value::String(t));
                        }
                        if let Some(k) = tool_kind {
                            obj.insert("kind".to_string(), Value::String(k));
                        }
                        if meta.interaction.tool_call.is_object() {
                            obj.insert("toolCall".to_string(), meta.interaction.tool_call.clone());
                        }
                    }
                    seen_ids.insert(request_id.clone());
                    items.push((pending.requested_at_ms, request_id.clone(), entry));
                }
            }
            let live_instance = guard
                .warm
                .as_ref()
                .filter(|w| !w.exited.load(Ordering::SeqCst))
                .map(|w| w.instance_id.as_str());
            for (request_id, async_entry) in &guard.async_elicitations {
                if live_instance != Some(async_entry.agent_instance_id.as_str())
                    || seen_ids.contains(request_id)
                {
                    continue;
                }
                let meta = &async_entry.perm;
                let (options, options_valid) = sanitize_perm_options(&meta.options);
                let title = crate::sanitize_perm_title(meta.title.as_deref().or_else(|| {
                    meta.interaction
                        .tool_call
                        .get("title")
                        .and_then(Value::as_str)
                }));
                let tool_kind =
                    crate::sanitize_perm_kind(meta.tool_kind.as_deref().or_else(|| {
                        meta.interaction
                            .tool_call
                            .get("kind")
                            .and_then(Value::as_str)
                    }));
                let has_ask_meta = meta
                    .interaction
                    .tool_call
                    .pointer("/permissionRequest/_meta")
                    .is_some();
                let context_complete = (title.is_some() || has_ask_meta) && options_valid;
                let mut entry = serde_json::json!({
                    "requestId": request_id,
                    "toolCallId": meta.tool_call_id,
                    "userTurnId": meta.owner.user_turn_id,
                    "assistantId": meta.owner.assistant_id,
                    "turnId": meta.interaction.turn_id,
                    "generation": meta.owner.generation.0,
                    "requestedAtMs": meta.interaction.created_at,
                    "deadlineMs": Value::Null,
                    "contextComplete": context_complete,
                    "options": options,
                });
                if let Some(obj) = entry.as_object_mut() {
                    if let Some(t) = title {
                        obj.insert("title".to_string(), Value::String(t));
                    }
                    if let Some(k) = tool_kind {
                        obj.insert("kind".to_string(), Value::String(k));
                    }
                    if meta.interaction.tool_call.is_object() {
                        obj.insert("toolCall".to_string(), meta.interaction.tool_call.clone());
                    }
                }
                items.push((meta.interaction.created_at, request_id.clone(), entry));
            }
        }
        items.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
        items
            .into_iter()
            .take(limit)
            .map(|(_, _, val)| val)
            .collect()
    }

    pub(crate) fn hold_local_permission(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        expected: (&PermissionOwner, &str),
        request_id: &str,
    ) -> bool {
        let (expected_owner, expected_tool_call_id) = expected;
        for (_, slot) in self.existing_targets(workspace_id, session_id) {
            let mut guard = slot.lock();
            let is_turn_scoped = matches!(
                &guard.state.phase,
                SessionPhase::Running(running)
                    if !running.cancelling
                        && running.generation == expected_owner.generation
                        && running
                            .pending_permissions
                            .get(request_id)
                            .is_some_and(|p| p.tool_call_id == expected_tool_call_id)
            ) && guard.pending_perm_meta.get(request_id).is_some_and(|meta| {
                meta.owner == *expected_owner && meta.tool_call_id == expected_tool_call_id
            });
            if is_turn_scoped {
                if let Some(meta) = guard.pending_perm_meta.get_mut(request_id) {
                    super::interactions::strip_auto_resolve_meta(&mut meta.interaction.tool_call);
                }
                drop(self.step_locked(
                    &mut guard,
                    session_id,
                    KernelEvent::HoldPendingPermission {
                        request_id: request_id.to_owned(),
                    },
                    "hold_pending_permission",
                ));
                return true;
            }
            let live_instance = guard
                .warm
                .as_ref()
                .filter(|w| !w.exited.load(Ordering::SeqCst))
                .map(|w| w.instance_id.as_str());
            let is_async = guard
                .async_elicitations
                .get(request_id)
                .is_some_and(|entry| {
                    live_instance == Some(entry.agent_instance_id.as_str())
                        && entry.perm.owner == *expected_owner
                        && entry.perm.tool_call_id == expected_tool_call_id
                });
            if is_async {
                if let Some(entry) = guard.async_elicitations.get_mut(request_id) {
                    super::interactions::strip_auto_resolve_meta(
                        &mut entry.perm.interaction.tool_call,
                    );
                }
                return true;
            }
        }
        false
    }

    pub(crate) async fn reply_permission(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        decision: &PermissionDecision,
    ) -> bool {
        self.apply_permission_reply_with_mode(
            workspace_id,
            session_id,
            decision,
            None,
            None,
            true,
            false,
        )
        .await
    }

    pub(crate) async fn reply_local_permission(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        expected: (&PermissionOwner, &str),
        decision: &PermissionDecision,
    ) -> bool {
        self.apply_permission_reply_with_mode(
            workspace_id,
            session_id,
            decision,
            Some(expected),
            None,
            true,
            true,
        )
        .await
    }

    pub(super) async fn apply_permission_reply(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        decision: &PermissionDecision,
        stored: Option<(&PermissionOwner, &str)>,
        direct: Option<(&str, &serde_json::Value)>,
    ) -> bool {
        self.apply_permission_reply_with_mode(
            workspace_id,
            session_id,
            decision,
            stored,
            direct,
            stored.is_none() && direct.is_none(),
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn apply_permission_reply_with_mode(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        decision: &PermissionDecision,
        stored: Option<(&PermissionOwner, &str)>,
        direct: Option<(&str, &serde_json::Value)>,
        persist: bool,
        check_option_and_deadline: bool,
    ) -> bool {
        let targets = self.existing_targets(workspace_id, session_id);
        for (ws, slot) in targets {
            // Direct requests hold the same gate through receipt publication.
            let gate = Arc::clone(&slot.lock().interaction_gate);
            let _claim = if direct.is_none() {
                Some(gate.lock().await)
            } else {
                None
            };
            let async_match = {
                let mut guard = slot.lock();
                let turn_scoped_present = matches!(&guard.state.phase, SessionPhase::Running(running)
                    if running.pending_permissions.contains_key(&decision.request_id)
                        && guard.pending_perm_meta.contains_key(&decision.request_id));
                if turn_scoped_present {
                    None
                } else {
                    let live_instance = guard
                        .warm
                        .as_ref()
                        .filter(|w| !w.exited.load(Ordering::SeqCst))
                        .map(|w| w.instance_id.as_str());
                    let matches = guard
                        .async_elicitations
                        .get(&decision.request_id)
                        .is_some_and(|entry| {
                            live_instance == Some(entry.agent_instance_id.as_str())
                                && direct.is_none_or(|(id, _)| {
                                    entry.perm.interaction.interaction_id == id
                                })
                                && stored.is_none_or(|(owner, tool)| {
                                    owner == &entry.perm.owner && tool == entry.perm.tool_call_id
                                })
                                && (!check_option_and_deadline
                                    || valid_local_permission_selection(&entry.perm, decision))
                        });
                    if matches {
                        guard
                            .async_elicitations
                            .remove(&decision.request_id)
                            .map(|entry| {
                                (
                                    entry.perm,
                                    entry.port,
                                    entry.agent_instance_id,
                                    guard.is_roost,
                                    active_turn_id(&guard.state).map(ToOwned::to_owned),
                                )
                            })
                    } else {
                        None
                    }
                }
            };
            if let Some((perm_meta, port, agent_instance_id, is_roost, active_tid)) = async_match {
                let sink = self.history_sink_for(&ws, session_id, is_roost);
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                let persisted = if let Some((_, outcome)) = direct {
                    sink.persist_interaction_outcome(&perm_meta, outcome, now_ms)
                        .await
                        && slot.lock().warm.as_ref().is_some_and(|w| {
                            !w.exited.load(Ordering::SeqCst) && w.instance_id == agent_instance_id
                        })
                } else {
                    true
                };
                let resolve_req_id = decision.request_id.clone();
                let resolve_tcid = perm_meta.tool_call_id.clone();
                let resolve_opt = decision.selected_option_id.clone();
                let forwarded = if forward_loro_permission_reply(
                    &sink,
                    &perm_meta,
                    Some(&port),
                    &ws,
                    session_id,
                    persist && direct.is_none(),
                    decision.request_id.clone(),
                    decision.selected_option_id.clone().filter(|_| persisted),
                    decision.cancelled || !persisted,
                    decision.notes.clone(),
                    decision.meta.clone().filter(|_| persisted),
                    now_ms,
                )
                .await
                {
                    self.notifications.spawn_permission_resolved_for_turn(
                        ws.clone(),
                        session_id.to_string(),
                        perm_meta.owner.user_turn_id.clone(),
                        resolve_req_id.clone(),
                        resolve_tcid,
                    );
                    if let Some(cb) = self.interaction_resolved.read().clone() {
                        cb(
                            &ws,
                            session_id,
                            active_tid.as_deref(),
                            &resolve_req_id,
                            &perm_meta.options,
                            resolve_opt.as_deref().filter(|_| persisted),
                            decision.cancelled || !persisted,
                        );
                    }
                    persisted
                } else {
                    false
                };
                slot.lock().drain_wake.notify_one();
                if forwarded {
                    self.current_tonbo_hold()
                        .mark_activity("permission-resolved");
                    return true;
                }
                continue;
            }
            let (actions, is_roost, port, active_tid, perm_meta) = {
                let mut guard = slot.lock();
                // Claim the reply in the same critical section as the ownership
                // check. A later turn may reuse both the request and tool IDs.
                let SessionPhase::Running(running) = &guard.state.phase else {
                    continue;
                };
                let Some(pending) = running.pending_permissions.get(&decision.request_id) else {
                    continue;
                };
                let Some(meta) = guard.pending_perm_meta.get(&decision.request_id) else {
                    continue;
                };
                if meta.owner.generation != running.generation
                    || meta.tool_call_id != pending.tool_call_id
                    || direct.is_some_and(|(id, _)| {
                        running.cancelling || meta.interaction.interaction_id != id
                    })
                    || stored.is_some_and(|(owner, tool)| {
                        owner != &meta.owner || tool != meta.tool_call_id
                    })
                {
                    continue;
                }
                if check_option_and_deadline {
                    let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                    if pending
                        .deadline_ms
                        .is_some_and(|deadline| now_ms >= deadline)
                        || !valid_local_permission_selection(meta, decision)
                    {
                        continue;
                    }
                }
                let Some(perm_meta) = guard.pending_perm_meta.remove(&decision.request_id) else {
                    continue;
                };
                let actions = self.step_locked(
                    &mut guard,
                    session_id,
                    KernelEvent::UserRepliedPermission {
                        request_id: decision.request_id.clone(),
                        selected_option_id: decision.selected_option_id.clone(),
                        cancelled: decision.cancelled,
                    },
                    "user_replied_permission",
                );
                (
                    actions,
                    guard.is_roost,
                    guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
                    active_turn_id(&guard.state).map(ToOwned::to_owned),
                    perm_meta,
                )
            };
            let sink = self.history_sink_for(&ws, session_id, is_roost);
            let mut forwarded = false;
            for action in actions {
                match execute_or_classify_loro_action(
                    &sink,
                    &self.deps.clock,
                    active_tid.as_deref(),
                    false,
                    action,
                )
                .await
                {
                    LoroActionStep::ForwardPermissionReply {
                        request_id,
                        selected_option_id,
                        cancelled,
                    } => {
                        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                        let resolve_req_id = request_id.clone();
                        let resolve_tcid = perm_meta.tool_call_id.clone();
                        let resolve_opt = selected_option_id.clone();
                        let persisted = if let Some((_, outcome)) = direct {
                            sink.persist_interaction_outcome(&perm_meta, outcome, now_ms)
                                .await
                                && matches!(&slot.lock().state.phase, SessionPhase::Running(r) if r.generation == perm_meta.owner.generation && !r.cancelling)
                        } else {
                            true
                        };
                        if forward_loro_permission_reply(
                            &sink,
                            &perm_meta,
                            port.as_ref(),
                            &ws,
                            session_id,
                            persist,
                            request_id,
                            selected_option_id.filter(|_| persisted),
                            cancelled || !persisted,
                            decision.notes.clone(),
                            decision.meta.clone().filter(|_| persisted),
                            now_ms,
                        )
                        .await
                        {
                            self.notifications.spawn_permission_resolved_for_turn(
                                ws.clone(),
                                session_id.to_string(),
                                perm_meta.owner.user_turn_id.clone(),
                                resolve_req_id.clone(),
                                resolve_tcid,
                            );
                            if let Some(cb) = self.interaction_resolved.read().clone() {
                                cb(
                                    &ws,
                                    session_id,
                                    active_tid.as_deref(),
                                    &resolve_req_id,
                                    &perm_meta.options,
                                    resolve_opt.as_deref().filter(|_| persisted),
                                    cancelled || !persisted,
                                );
                            }
                            forwarded = persisted;
                        }
                    }
                    LoroActionStep::PublishRunningPresence { reason } => {
                        publish_running_presence_for_slot(
                            &sink,
                            &self.deps.clock,
                            &slot,
                            reason,
                            None,
                        )
                        .await;
                    }
                    LoroActionStep::Done
                    | LoroActionStep::PrepareNewAgent { .. }
                    | LoroActionStep::ReuseWarmAgent { .. }
                    | LoroActionStep::RetireAgent { .. }
                    | LoroActionStep::DetachAgentBackgroundCleanup { .. }
                    | LoroActionStep::StartAgentPrompt { .. }
                    | LoroActionStep::AppendAssistantOutput { .. }
                    | LoroActionStep::AppendAssistantThought { .. }
                    | LoroActionStep::PublishPermissionPrompt
                    | LoroActionStep::CancelPendingPermission { .. }
                    | LoroActionStep::SendAgentSteer { .. }
                    | LoroActionStep::SteerRejected { .. }
                    | LoroActionStep::InterruptAgent
                    | LoroActionStep::BeginSettling { .. }
                    | LoroActionStep::FinalizeTurn { .. } => {}
                }
            }
            slot.lock().drain_wake.notify_one();
            if forwarded {
                self.current_tonbo_hold()
                    .mark_activity("permission-resolved");
                return true;
            }
        }
        false
    }

    pub(crate) fn deps(&self) -> &Arc<DaemonDependencies> {
        &self.deps
    }

    pub(crate) fn data_plane(&self) -> Arc<dyn DataPlaneSyncPort> {
        Arc::clone(&self.data_plane)
    }

    pub(crate) async fn read_turn_entry_and_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        is_roost: bool,
    ) -> (
        Option<serde_json::Value>,
        Option<serde_json::Map<String, serde_json::Value>>,
    ) {
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        let tid = turn_id.to_string();
        tokio::task::spawn_blocking(move || {
            let find_in = |entries: Vec<serde_json::Value>| {
                entries.into_iter().rev().find(|entry| {
                    entry.get("role").and_then(serde_json::Value::as_str) == Some("user")
                        && entry
                            .get("id")
                            .and_then(serde_json::Value::as_str)
                            .is_some_and(|id| id == tid)
                })
            };
            let raw_entry = if is_roost {
                match dp.roost_read_raw_entry(&ws, &sid, &tid) {
                    Ok(Some(entry))
                        if entry.get("role").and_then(serde_json::Value::as_str)
                            == Some("user") =>
                    {
                        Some(entry)
                    }
                    Ok(None) => None,
                    // Mixed user/non-user duplicate ID or read error: keep exact reverse-scan semantics.
                    Ok(Some(_)) | Err(_) => dp
                        .read_history_entries(&ws, &sid, true)
                        .ok()
                        .and_then(find_in),
                }
            } else {
                dp.read_history_entries(&ws, &sid, false)
                    .ok()
                    .and_then(find_in)
            };
            let meta_fields = dp.read_session_meta_fields_map(&ws, &sid).ok().flatten();
            (raw_entry, meta_fields)
        })
        .await
        .unwrap_or((None, None))
    }

    pub(crate) fn data_dir(&self) -> Option<&Path> {
        self.data_dir.as_deref()
    }

    pub(crate) fn archived_sessions_handle(&self) -> Option<ArchiveTombstoneMap> {
        self.archived_sessions.read().clone()
    }

    pub(crate) fn has_session_slot(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        self.slots
            .lock()
            .contains_key(&(workspace_id.0.clone(), session_id.to_string()))
    }

    pub(crate) fn live_warm_acp_port(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Option<Arc<dyn AcpSessionPort>> {
        let slot = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned()?;
        let guard = slot.lock();
        let warm = guard.warm.as_ref()?;
        if warm.exited.load(Ordering::SeqCst) {
            return None;
        }
        Some(Arc::clone(&warm.port))
    }

    pub(crate) fn register_goal_prompt_control(
        &self,
        turn_id: &str,
        control: AcpGoalPromptControl,
    ) {
        self.goal_prompt_controls
            .lock()
            .insert(turn_id.to_string(), control);
    }

    pub(crate) fn take_goal_prompt_control(&self, turn_id: &str) -> Option<AcpGoalPromptControl> {
        self.goal_prompt_controls.lock().remove(turn_id)
    }

    pub(crate) fn handle_session_info_acp_event(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        ev: &AcpInboundEvent,
        now_ms: u64,
    ) -> bool {
        match ev {
            AcpInboundEvent::GoalUpdated { update } => {
                let push_sink = self.push_sink.read().clone();
                crate::session_goal::persist_goal_update(
                    &self.data_plane,
                    push_sink.as_ref(),
                    workspace_id,
                    session_id,
                    update,
                    now_ms,
                );
                true
            }
            AcpInboundEvent::SessionTitleUpdated { title, source } => {
                let push_sink = self.push_sink.read().clone();
                crate::title_generator::persist_agent_pushed_title(
                    &self.data_plane,
                    push_sink.as_ref(),
                    workspace_id,
                    session_id,
                    title,
                    source.as_deref(),
                );
                true
            }
            AcpInboundEvent::RateLimitsUpdated { rate_limits } => {
                let push_sink = self.push_sink.read().clone();
                if let Ok(Some(meta)) = self
                    .data_plane
                    .read_session_meta_entry(workspace_id, session_id)
                {
                    crate::rate_limits::persist_live_rate_limits_update(
                        self.data_plane.as_ref(),
                        push_sink.as_ref(),
                        &self.provider_quota_updates,
                        workspace_id,
                        &self.deps.machine_id.0,
                        meta.agent_config_id.as_deref(),
                        &meta.agent_type,
                        rate_limits,
                    );
                    if let Some(cid) = meta.agent_config_id.as_deref()
                        && crate::automation_capacity::observe_rate_limits_into_capacity(
                            &self.deps,
                            workspace_id,
                            cid,
                            rate_limits,
                            "push",
                            self.deps.clock.now_epoch_ms().as_i64(),
                        )
                    {
                        crate::loro_session_lifecycle::notify_supervisor_wake(
                            &self.supervisor_wake,
                            workspace_id,
                        );
                    }
                }
                true
            }
            AcpInboundEvent::SubagentEvent { event } => {
                let (is_roost, ready) = {
                    let target = self
                        .existing_targets(workspace_id, session_id)
                        .into_iter()
                        .next();
                    match target {
                        Some((_, slot)) => {
                            let mut guard = slot.lock();
                            (guard.is_roost, guard.subagent_batcher.push(event.clone()))
                        }
                        None => (false, vec![event.clone()]),
                    }
                };
                self.apply_subagent_events_batch(workspace_id, session_id, is_roost, ready, now_ms);
                true
            }
            AcpInboundEvent::ContextWindowUsageUpdated { size, used } => {
                if let Some(snapshot) = self.usage.enqueue_context_window_usage(
                    workspace_id,
                    session_id,
                    *size,
                    *used,
                    now_ms,
                ) {
                    let usage = Arc::clone(&self.usage);
                    let dp = Arc::clone(&self.data_plane);
                    let ps = Arc::clone(&self.push_sink);
                    let ws = workspace_id.clone();
                    let sid = session_id.to_owned();
                    tokio::task::spawn_blocking(move || {
                        usage.persist_context_window_usage(&dp, &ps, &ws, &sid, &snapshot);
                    });
                }
                true
            }
            AcpInboundEvent::SessionUsageUpdated { payload } => {
                let (active_aid, acp_sid, is_roost) = {
                    let target = self
                        .existing_targets(workspace_id, session_id)
                        .into_iter()
                        .next();
                    match target {
                        Some((_, slot)) => {
                            let guard = slot.lock();
                            (
                                guard.active_assistant_id.clone(),
                                guard
                                    .warm
                                    .as_ref()
                                    .map(|w| w.port.acp_session_id().to_owned())
                                    .unwrap_or_default(),
                                guard.is_roost,
                            )
                        }
                        None => (None, String::new(), false),
                    }
                };
                let is_idle_update = active_aid.is_none();
                if let Some(aid) = active_aid {
                    self.usage
                        .record_active_assistant(workspace_id, session_id, &aid);
                    self.usage
                        .record_turn_delta(workspace_id, session_id, &aid, payload);
                } else if let Some(last_aid) =
                    self.usage.last_assistant_id(workspace_id, session_id)
                    && self
                        .usage
                        .record_turn_delta(workspace_id, session_id, &last_aid, payload)
                {
                    let usage = Arc::clone(&self.usage);
                    let dp = Arc::clone(&self.data_plane);
                    let ps = Arc::clone(&self.push_sink);
                    let ws = workspace_id.clone();
                    let sid = session_id.to_owned();
                    tokio::task::spawn_blocking(move || {
                        usage.flush_turn_tokens(&dp, &ps, &ws, &sid, is_roost, Some(&last_aid));
                    });
                }
                let usage = Arc::clone(&self.usage);
                let usage_track = Arc::clone(&self.usage);
                let dp = Arc::clone(&self.data_plane);
                let engine = Arc::clone(&self.deps.engine);
                let backend = self.deps.backend.clone();
                let machine_id = self.deps.machine_id.0.clone();
                let ws = workspace_id.clone();
                let ws_track = workspace_id.clone();
                let sid = session_id.to_owned();
                let sid_track = session_id.to_owned();
                let payload = payload.clone();
                let handle = tokio::task::spawn_blocking(move || {
                    if let Some(key) = usage.stage_cloud_usage_update(
                        &dp,
                        &engine,
                        backend.as_ref(),
                        &machine_id,
                        &ws,
                        &sid,
                        &acp_sid,
                        is_roost,
                        &payload,
                    ) && is_idle_update
                    {
                        usage.spawn_cloud_flush_key(backend.as_ref(), &ws, &sid, key);
                    }
                });
                usage_track.track_staging(&ws_track, &sid_track, handle);
                true
            }
            _ => false,
        }
    }

    pub(crate) fn flush_subagent_batch(&self, workspace_id: &WorkspaceId, session_id: &str) {
        let pending = self
            .existing_targets(workspace_id, session_id)
            .into_iter()
            .next()
            .and_then(|(_, slot)| {
                let mut guard = slot.lock();
                guard
                    .subagent_batcher
                    .flush()
                    .map(|ev| (guard.is_roost, ev))
            });
        if let Some((is_roost, event)) = pending {
            let now_ms = self.deps.clock.now_epoch_ms().as_u64();
            self.apply_subagent_events_batch(
                workspace_id,
                session_id,
                is_roost,
                vec![event],
                now_ms,
            );
        }
    }

    fn apply_subagent_events_batch(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        events: Vec<Value>,
        now_ms: u64,
    ) {
        let mut any_applied = false;
        for event in events {
            if self
                .data_plane
                .mutate_loro_session_doc(
                    workspace_id,
                    session_id,
                    is_roost,
                    &lody_ports::LoroSessionDocMutation::ApplySubagentEvent {
                        assistant_id: None,
                        event,
                        now_ms,
                    },
                )
                .warn_on_err("loro_runner.apply_subagent_event")
                .is_some()
            {
                any_applied = true;
            }
        }
        if any_applied {
            self.notify_room(
                &workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{session_id}"),
                },
            );
        }
    }

    async fn execute_idle_pump_actions(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        actions: &[KernelAction],
    ) -> bool {
        let mut retire_ids = Vec::new();
        for action in actions {
            if let KernelAction::RetireAgent { agent_instance_id } = action {
                retire_ids.push(agent_instance_id.clone());
            } else {
                self.execute_background_or_config_action(slot, sink, action)
                    .await;
            }
        }
        let mut retired = false;
        // Never call `retire_warm_from_slot` from inside `run_idle_pump_loop`:
        // it awaits `idle_pump.join`, which would deadlock on this task.
        for agent_instance_id in retire_ids {
            let warm = {
                let mut guard = slot.lock();
                if guard
                    .warm
                    .as_ref()
                    .is_some_and(|w| w.instance_id == agent_instance_id)
                {
                    guard.idle_pump = None;
                    guard.warm.take()
                } else {
                    None
                }
            };
            if let Some(w) = warm {
                w.active_generation.store(0, Ordering::SeqCst);
                spawn_background_port_terminate(
                    Arc::clone(&w.port),
                    "loro_runner.idle_retire_terminate_join",
                    "loro_runner.idle_retire_terminate",
                );
                retired = true;
            }
        }
        retired
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run_idle_pump_loop(
        &self,
        workspace_id: WorkspaceId,
        session_id: String,
        slot: Arc<Mutex<SessionSlot>>,
        events_rx: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<TaggedAcpEvent>>>,
        generation: Generation,
        is_roost: bool,
        stop_wait: Arc<Notify>,
    ) {
        let sink = self.history_sink_for(&workspace_id, &session_id, is_roost);
        let mut rx = events_rx.lock().await;
        let mut flush_ticker = tokio::time::interval(STREAM_FLUSH_INTERVAL);
        flush_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut unread_batcher = crate::conversation_parity::OutOfTurnUnreadBatcher::default();
        let write_unread = |unread_ms: u64| {
            let is_idle = matches!(slot.lock().state.phase, SessionPhase::Idle { .. });
            let push_sink = self.push_sink.read().clone();
            crate::conversation_parity::maybe_mark_out_of_turn_unread(
                &self.data_plane,
                push_sink.as_ref(),
                &workspace_id,
                &session_id,
                is_idle,
                unread_ms,
            );
        };
        loop {
            let late_deadline = {
                let guard = slot.lock();
                match &guard.state.phase {
                    SessionPhase::Idle {
                        retained_turn: Some(retained),
                        ..
                    } => retained.late_activity_until_ms,
                    _ => None,
                }
            };
            if let Some(until) = late_deadline {
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                if now_ms >= until {
                    let actions = self.step_slot(
                        &slot,
                        &session_id,
                        KernelEvent::AdvanceClock { now_ms },
                        "idle_late_activity_expired",
                    );
                    if self.execute_idle_pump_actions(&slot, &sink, &actions).await {
                        self.flush_subagent_batch(&workspace_id, &session_id);
                        if let Some(ms) = unread_batcher.flush_final() {
                            write_unread(ms);
                        }
                        break;
                    }
                    continue;
                }
            }
            let late_sleep_ms = late_deadline.map(|until| {
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                until.saturating_sub(now_ms).min(250)
            });
            tokio::select! {
                _ = stop_wait.notified() => {
                    self.flush_subagent_batch(&workspace_id, &session_id);
                    if let Some(ms) = unread_batcher.flush_final() {
                        write_unread(ms);
                    }
                    break;
                }
                _ = flush_ticker.tick() => {
                    self.flush_subagent_batch(&workspace_id, &session_id);
                    let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                    if let Some(ms) = unread_batcher.flush_due(now_ms) {
                        write_unread(ms);
                    }
                }
                () = tokio::time::sleep(Duration::from_millis(late_sleep_ms.unwrap_or(250))), if late_sleep_ms.is_some() => {
                    let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                    let actions = self.step_slot(
                        &slot,
                        &session_id,
                        KernelEvent::AdvanceClock { now_ms },
                        "idle_late_activity_tick",
                    );
                    if self.execute_idle_pump_actions(&slot, &sink, &actions).await {
                        self.flush_subagent_batch(&workspace_id, &session_id);
                        if let Some(ms) = unread_batcher.flush_final() {
                            write_unread(ms);
                        }
                        break;
                    }
                }
                maybe_ev = rx.recv() => {
                    let Some((ev_gen, ev)) = maybe_ev.map(TaggedAcpEvent::into_parts) else {
                        self.flush_subagent_batch(&workspace_id, &session_id);
                        if let Some(ms) = unread_batcher.flush_final() {
                            write_unread(ms);
                        }
                        let actions = self.step_slot(
                            &slot,
                            &session_id,
                            KernelEvent::NativeWorkProcessExited {
                                generation,
                                exit_code: None,
                            },
                            "idle_acp_channel_closed",
                        );
                        let _retired = self.execute_idle_pump_actions(&slot, &sink, &actions).await;
                        break;
                    };
                    if ev_gen != generation && is_turn_scoped_acp_event(&ev) {
                        continue;
                    }
                    let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                    self.current_tonbo_hold().mark_activity("acp-update");
                    if self.handle_session_info_acp_event(&workspace_id, &session_id, &ev, now_ms) {
                        continue;
                    }
                    if crate::conversation_parity::should_mark_session_unread(&ev)
                        && matches!(slot.lock().state.phase, SessionPhase::Idle { .. })
                        && let Some(ms) = unread_batcher.on_chunk(now_ms)
                    {
                        write_unread(ms);
                    }
                    let Some(kernel_ev) = map_idle_acp_event_to_kernel(ev, generation, now_ms, || {
                        if let Some(w) = slot.lock().warm.as_ref() {
                            w.exited.store(true, Ordering::SeqCst);
                        }
                    }) else {
                        continue;
                    };
                    let should_break =
                        matches!(kernel_ev, KernelEvent::NativeWorkProcessExited { .. });
                    if should_break {
                        self.flush_subagent_batch(&workspace_id, &session_id);
                        if let Some(ms) = unread_batcher.flush_final() {
                            write_unread(ms);
                        }
                    }
                    let actions = self.step_slot(&slot, &session_id, kernel_ev, "idle_acp_pump");
                    let retired = self.execute_idle_pump_actions(&slot, &sink, &actions).await;
                    if retired && !should_break {
                        self.flush_subagent_batch(&workspace_id, &session_id);
                        if let Some(ms) = unread_batcher.flush_final() {
                            write_unread(ms);
                        }
                    }
                    if should_break || retired {
                        break;
                    }
                }
            }
        }
    }

    pub(crate) fn notify_room_public(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.notify_room(workspace_id, room);
    }

    pub(crate) fn local_project_delete_coordinator(&self) -> &Arc<LocalProjectDeleteCoordinator> {
        &self.local_project_delete
    }

    pub(crate) fn set_archived_sessions(&self, tombstones: ArchiveTombstoneMap) {
        *self.archived_sessions.write() = Some(tombstones);
    }

    pub(crate) fn set_provider_quota_updates(
        &mut self,
        revisions: crate::rate_limits::ProviderQuotaRevisions,
    ) {
        self.provider_quota_updates = revisions;
    }

    pub(crate) fn known_workspace_ids(&self) -> Vec<String> {
        self.known_workspaces.lock().iter().cloned().collect()
    }

    pub(crate) fn find_session_workspace(&self, session_id: &str) -> Option<WorkspaceId> {
        {
            let slots = self.slots.lock();
            for (ws, sid) in slots.keys() {
                if sid == session_id && !ws.trim().is_empty() && ws != "*" {
                    return Some(WorkspaceId(ws.clone()));
                }
            }
        }
        {
            let pending = self.rpc_pending_turns.lock();
            for (ws, sid) in pending.keys() {
                if sid == session_id && !ws.trim().is_empty() && ws != "*" {
                    return Some(WorkspaceId(ws.clone()));
                }
            }
        }
        {
            let recovered = self.startup_recovered_sessions.lock();
            for (ws, sid, _) in recovered.iter() {
                if sid == session_id && !ws.trim().is_empty() && ws != "*" {
                    return Some(WorkspaceId(ws.clone()));
                }
            }
        }
        None
    }

    pub(crate) fn is_session_archived(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        self.slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .is_some_and(|slot| slot.lock().state.is_archived())
    }

    pub(crate) fn set_permission_timeout(&self, timeout: Option<Duration>) {
        *self.permission_timeout.write() = timeout;
        let timeout_ms = timeout.map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
        let map = self.slots.lock();
        for slot in map.values() {
            slot.lock().state.permission_timeout_ms = timeout_ms;
        }
    }

    pub(crate) fn set_push_sink(&self, sink: Arc<dyn DataPlanePushSink>) {
        *self.push_sink.write() = Some(sink);
    }

    pub(crate) fn set_remote_sync(&self, handle: Arc<dyn lody_ports::RemoteSyncHandle>) {
        *self.remote_sync.write() = Some(handle);
    }

    pub(crate) fn clear_push_sink(&self) {
        *self.push_sink.write() = None;
    }

    pub(crate) fn set_roost_mutated_callback(&self, cb: RoostMutatedCallback) {
        *self.roost_mutated.write() = Some(cb);
    }

    pub(crate) fn set_supervisor_wake_callback(&self, cb: SupervisorWakeCallback) {
        *self.supervisor_wake.write() = Some(cb);
    }

    pub(crate) fn set_preview_cleanup_callback(&self, cb: PreviewCleanupCallback) {
        *self.preview_cleanup.write() = Some(cb);
    }

    pub(crate) fn set_interaction_resolved_callback(&self, cb: super::InteractionResolvedCallback) {
        *self.interaction_resolved.write() = Some(cb);
    }

    pub(crate) fn set_plugin_mcp_callbacks(
        &self,
        resolve: super::PluginMcpResolveCallback,
        release: super::PluginMcpReleaseCallback,
    ) {
        *self.plugin_mcp_resolve.write() = Some(resolve);
        *self.plugin_mcp_release.write() = Some(release);
    }

    pub(crate) fn release_session_plugin_mcp(&self, workspace_id: &WorkspaceId, session_id: &str) {
        if let Some(cb) = self.plugin_mcp_release.read().clone() {
            cb(workspace_id, session_id, false);
        }
    }

    pub(crate) fn set_workflow_provider_callbacks(
        &self,
        acquire: super::WorkflowProviderAcquireCallback,
        release: super::WorkflowProviderReleaseCallback,
    ) {
        *self.workflow_provider_acquire.write() = Some(acquire);
        *self.workflow_provider_release.write() = Some(release);
    }

    pub(crate) fn record_workflow_provider_lease(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        lease_id: String,
    ) {
        let prev = self
            .workflow_provider_leases
            .lock()
            .insert((workspace_id.0.clone(), session_id.to_owned()), lease_id);
        if let Some(old_lease) = prev
            && let Some(cb) = self.workflow_provider_release.read().clone()
        {
            cb(&old_lease);
        }
    }

    pub(crate) fn release_workflow_provider_lease(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        let lease = self
            .workflow_provider_leases
            .lock()
            .remove(&(workspace_id.0.clone(), session_id.to_owned()));
        if let Some(lease_id) = lease
            && let Some(cb) = self.workflow_provider_release.read().clone()
        {
            cb(&lease_id);
        }
    }

    /// Terminates the session's active ACP agent process when the plugin worker revokes
    /// its workflow provider lease (e.g. plugin disabled, reloaded, or uninstalled).
    pub(crate) fn revoke_workflow_provider_lease(
        &self,
        lease_id: &str,
        workspace_id: &WorkspaceId,
        session_id: &str,
        tokio_handle: Option<&tokio::runtime::Handle>,
    ) {
        let matched = {
            let mut leases = self.workflow_provider_leases.lock();
            let key = (workspace_id.0.clone(), session_id.to_owned());
            match leases.get(&key) {
                Some(current) if lease_id.is_empty() || current == lease_id => {
                    leases.remove(&key);
                    true
                }
                _ => false,
            }
        };
        if !matched {
            return;
        }
        let runner = self.clone();
        let ws = workspace_id.clone();
        let sid = session_id.to_owned();
        let handle = tokio_handle
            .cloned()
            .or_else(|| tokio::runtime::Handle::try_current().ok());
        if let Some(handle) = handle {
            drop(handle.spawn(async move {
                runner.close_session_all_resources(&ws, &sid, false).await;
            }));
        }
    }

    #[cfg(test)]
    pub(crate) fn invoke_settlement_hook_for_test(&self, settlement: super::LoroTurnSettlement) {
        if let Some(hook) = self.settlement_hook.read().clone() {
            hook(settlement);
        }
    }

    pub(crate) fn set_host_instance(&self, host_instance: String) {
        *self.host_instance.write() = Some(host_instance);
    }

    pub(crate) fn close_session_preview(&self, workspace_id: &WorkspaceId, session_id: &str) {
        let Some(cb) = self.preview_cleanup.read().clone() else {
            return;
        };
        cb(
            workspace_id,
            session_id,
            "session_ended",
            self.data_dir.clone(),
            self.current_tonbo_hold(),
        );
    }

    #[cfg(test)]
    pub(crate) fn has_session(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        let key = (workspace_id.0.clone(), session_id.to_string());
        if self.slots.lock().contains_key(&key) {
            return true;
        }
        if self.rpc_pending_turns.lock().contains_key(&key) {
            return true;
        }
        false
    }

    pub(crate) fn active_session_ids(&self) -> Vec<String> {
        collect_active_session_ids(&self.slots, self.deps.clock.now_epoch_ms().as_u64())
    }

    pub(crate) fn busy_or_draining_session_ids(&self) -> Vec<String> {
        collect_busy_or_draining_session_ids(&self.slots, self.deps.clock.now_epoch_ms().as_u64())
    }

    pub(crate) fn is_workspace_busy(&self, workspace_id: &WorkspaceId) -> bool {
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let slots = self.slots.lock();
        slots.iter().any(|((workspace, _), slot)| {
            *workspace == workspace_id.0 && is_busy_or_draining(&slot.lock(), now_ms)
        })
    }

    pub(crate) fn spawn_tracked_task<F>(&self, handle: &tokio::runtime::Handle, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let task_id = self.next_background_task_id.fetch_add(1, Ordering::Relaxed);
        let tasks = Arc::clone(&self.background_tasks);
        let mut map = self.background_tasks.lock();
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let join = handle.spawn(async move {
            struct TaskCleanup {
                tasks: Arc<Mutex<BTreeMap<u64, tokio::task::JoinHandle<()>>>>,
                task_id: u64,
            }
            impl Drop for TaskCleanup {
                fn drop(&mut self) {
                    self.tasks.lock().remove(&self.task_id);
                }
            }
            let _cleanup = TaskCleanup { tasks, task_id };
            if let Err(payload) =
                futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(fut)).await
            {
                let reason = payload
                    .downcast_ref::<&str>()
                    .copied()
                    .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
                    .unwrap_or("non-string panic payload");
                lody_telemetry::tracing::error!(
                    task_id,
                    reason,
                    "tracked runtime background task panicked"
                );
            }
        });
        map.insert(task_id, join);
    }

    pub(crate) fn spawn_tracked_service<F, Fut>(
        &self,
        handle: &tokio::runtime::Handle,
        name: &'static str,
        make_future: F,
    ) where
        F: FnMut(tokio_util::sync::CancellationToken) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let task_id = self.next_background_task_id.fetch_add(1, Ordering::Relaxed);
        let tasks = Arc::clone(&self.background_tasks);
        let mut map = self.background_tasks.lock();
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let cancel = self.shutdown_token.clone();
        let _enter = handle.enter();
        let join = lody_task_scope::spawn_tracked_named(name, async move {
            struct TaskCleanup {
                tasks: Arc<Mutex<BTreeMap<u64, tokio::task::JoinHandle<()>>>>,
                task_id: u64,
            }
            impl Drop for TaskCleanup {
                fn drop(&mut self) {
                    self.tasks.lock().remove(&self.task_id);
                }
            }
            let _cleanup = TaskCleanup { tasks, task_id };
            lody_task_scope::run_service_loop(
                name,
                cancel,
                lody_task_scope::ServiceBackoff::default(),
                make_future,
            )
            .await;
        });
        map.insert(task_id, join);
    }

    #[cfg(test)]
    pub(crate) fn background_task_count(&self) -> usize {
        self.background_tasks.lock().len()
    }

    pub(crate) async fn shutdown(&self) {
        self.shutdown_token.cancel();
        self.diff_stats.cancel_all();
        *self.settlement_hook.write() = None;
        let slots: Vec<(WorkspaceId, String, Arc<Mutex<SessionSlot>>)> = {
            let map = self.slots.lock();
            map.iter()
                .map(|((ws, sid), s)| (WorkspaceId(ws.clone()), sid.clone(), Arc::clone(s)))
                .collect()
        };
        let mut idle_pumps = Vec::new();
        let mut terminate_tasks = Vec::new();
        let mut drain_slots = Vec::with_capacity(slots.len());
        for (_, sid, slot) in slots {
            let actions = self.step_slot(&slot, &sid, KernelEvent::ShutdownRequested, "shutdown");
            let mut guard = slot.lock();
            if let Some(pump) = guard.idle_pump.take() {
                pump.stop_notify.notify_one();
                pump.join.abort();
                idle_pumps.push(pump.join);
            }
            guard.turn_cancel.cancel();
            guard.resolve_cancel_waiters();
            guard.drain_wake.notify_one();
            let _retired = actions
                .iter()
                .any(|a| matches!(a, KernelAction::RetireAgent { .. }));
            let warm = guard.warm.take();
            drop(guard);
            drain_slots.push(slot);
            if let Some(w) = warm {
                w.active_generation.store(0, Ordering::SeqCst);
                let port = Arc::clone(&w.port);
                terminate_tasks.push(tokio::task::spawn_blocking(move || {
                    port.terminate()
                        .log_debug_if_err("loro_runner.shutdown_terminate");
                }));
            }
        }
        drop(join_all(idle_pumps).await);
        drop(join_all(terminate_tasks).await);
        // Wait for in-flight `drain_session_loop` tasks (including post-turn
        // `set_idle_meta_and_presence` writes) to exit so a stopped runtime
        // cannot clobber subsequent meta updates after `shutdown().await`.
        let drain_budget = self.settling_timeout.max(self.cancel_drain_timeout);
        drop(
            join_all(
                drain_slots
                    .iter()
                    .map(|slot| wait_for_slot_drain_finish(slot, drain_budget)),
            )
            .await,
        );
        self.usage
            .flush_all_pending_bounded(self.deps.backend.as_ref(), Duration::from_secs(2))
            .await;
        let bg_tasks: Vec<tokio::task::JoinHandle<()>> = {
            let mut map = self.background_tasks.lock();
            std::mem::take(&mut *map).into_values().collect()
        };
        if !bg_tasks.is_empty() {
            let grace = self.settling_timeout.min(Duration::from_millis(500));
            let mut bg_tasks = bg_tasks;
            if tokio::time::timeout(grace, join_all(bg_tasks.iter_mut()))
                .await
                .is_err()
            {
                let mut pending = Vec::new();
                for task in bg_tasks {
                    if !task.is_finished() {
                        task.abort();
                        pending.push(task);
                    }
                }
                if !pending.is_empty() {
                    drop(join_all(pending).await);
                }
            }
        }
    }
}
