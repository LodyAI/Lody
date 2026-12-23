use super::settlement::LoroTurnSettlement;
use super::{LoroSessionRunner, active_turn_id};
use crate::kernel_action_exec::{SessionSlot, dp_read_pending_turns};
use crate::loro_cancel::{CancelOutcome, persist_pause_inbox_and_mq, record_cancel_marker_seen};
use crate::loro_session_lifecycle::dp_read_session_meta_entry;
use lody_kernel::{SessionPhase, TurnOutcome, turn_id_matches_target};
use lody_ports::{
    DataPlaneRoom, LoroPendingUserTurn, LoroSessionDocMutation, LoroUserTurnRepairOutcome,
    LoroUserTurnStatusRepair, PortError, PortErrorKind, PortResult, RpcTurnState, WorkspaceId,
    is_meta_map_excluding_turn,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;

// Match the TS watcher. Offers may arrive even before their session metadata.
const OFFER_LIFETIME_MS: u64 = 10 * 60_000;
const MAX_TRACKED_TURNS_PER_SESSION: usize = 256;

pub(super) struct RpcOffer {
    turn: LoroPendingUserTurn,
    expires_at: u64,
    accept_seq: u64,
}

pub(super) type RpcPendingTurnMap = BTreeMap<(String, String), VecDeque<RpcOffer>>;

#[derive(Default)]
pub(super) struct BoundedTurnOutcomeMap {
    order: VecDeque<String>,
    outcomes: BTreeMap<String, (&'static str, bool)>,
}

impl BoundedTurnOutcomeMap {
    fn insert(&mut self, turn_id: String, status: &'static str, failed: bool) {
        if !self.outcomes.contains_key(&turn_id) {
            if self.order.len() >= MAX_TRACKED_TURNS_PER_SESSION
                && let Some(oldest) = self.order.pop_front()
            {
                self.outcomes.remove(&oldest);
            }
            self.order.push_back(turn_id.clone());
        }
        self.outcomes.insert(turn_id, (status, failed));
    }

    fn get(&self, turn_id: &str) -> Option<(&'static str, bool)> {
        self.outcomes.get(turn_id).copied()
    }
}

#[derive(Default)]
pub(super) struct BoundedTurnSet {
    order: VecDeque<String>,
    items: BTreeSet<String>,
}

impl BoundedTurnSet {
    fn insert(&mut self, value: String) {
        if self.items.insert(value.clone()) {
            if self.order.len() >= MAX_TRACKED_TURNS_PER_SESSION
                && let Some(oldest) = self.order.pop_front()
            {
                self.items.remove(&oldest);
            }
            self.order.push_back(value);
        }
    }

    fn matches_target(&self, turn_id: &str) -> bool {
        self.items
            .iter()
            .any(|req| turn_id_matches_target(turn_id, req))
    }
}

pub(super) type TerminalTurnMap = BTreeMap<(String, String), BoundedTurnOutcomeMap>;
pub(super) type PreStartCanceledMap = BTreeMap<(String, String), BoundedTurnSet>;

#[derive(Debug, Clone)]
pub(super) struct LateRepairExpectation {
    pub(super) row_status: Option<String>,
    pub(super) exact_row_status: bool,
    pub(super) turn_stamp: Option<serde_json::Value>,
    pub(super) check_turn_stamp: bool,
}

pub(super) struct LateRepairTarget {
    pub(super) turn_id: String,
    pub(super) status: &'static str,
    pub(super) expected: LateRepairExpectation,
}

impl LoroSessionRunner {
    pub(crate) fn is_session_busy_or_active(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> bool {
        let key = (workspace_id.0.clone(), session_id.to_string());
        if self.rpc_pending_turns.lock().contains_key(&key) {
            return true;
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let Some(slot) = self.slots.lock().get(&key).cloned() else {
            return false;
        };
        let guard = slot.lock();
        guard.drain_active || guard.state.is_busy() || guard.state.has_live_out_of_turn_work(now_ms)
    }

    pub(super) fn remove_rpc_pending_turn(
        &self,
        workspace_id: &str,
        session_id: &str,
        turn_id: &str,
    ) -> Option<LoroPendingUserTurn> {
        let mut map = self.rpc_pending_turns.lock();
        let key = (workspace_id.to_string(), session_id.to_string());
        let list = map.get_mut(&key)?;
        let mut removed = None;
        list.retain(|offer| {
            if offer.turn.turn_id == turn_id {
                if removed.is_none() {
                    removed = Some(offer.turn.clone());
                }
                false
            } else {
                true
            }
        });
        if list.is_empty() {
            map.remove(&key);
        }
        removed
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn build_mcp_turn_context(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        workspace_encrypted: bool,
        meta: &lody_ports::LoroMetaSessionInfo,
        turn: &LoroPendingUserTurn,
        raw_entry: Option<&serde_json::Value>,
        from_verified_rpc: bool,
    ) -> crate::mcp_mounts::McpTurnContext {
        let trimmed_uid = turn
            .user_id
            .as_deref()
            .map(str::trim)
            .filter(|uid| !uid.is_empty());
        let (turn_verified, mcp_requester) = if workspace_encrypted {
            if from_verified_rpc {
                (true, trimmed_uid.map(ToOwned::to_owned))
            } else {
                // In encrypted workspaces, a synced row's `userId` is unverified display data.
                // Match TS `execution-intent-verification.ts` + `agent-execution.ts`: verify the
                // cryptographic `e2eeIntent` signature over `inputConfig` against the ledger.
                match raw_entry.and_then(|entry| {
                    self.encrypted_turn_verifier.as_ref().and_then(|verify| {
                        verify(
                            workspace_id,
                            session_id,
                            &turn.turn_id,
                            entry,
                            &turn.mcp_server_ids,
                        )
                    })
                }) {
                    Some(crate::e2ee_gateway::VerifiedEncryptedTurnSigner::Owner(owner_uid)) => {
                        (true, Some(owner_uid.0))
                    }
                    Some(crate::e2ee_gateway::VerifiedEncryptedTurnSigner::Member) => (true, None),
                    Some(crate::e2ee_gateway::VerifiedEncryptedTurnSigner::MachineSelf) => {
                        (true, trimmed_uid.map(ToOwned::to_owned))
                    }
                    None => (false, None),
                }
            }
        } else {
            // Plaintext workspace: match TS `session-dispatch-watcher.ts` (`entry.userId ?? meta.userId`).
            // Local credentials are still gated by `SystemMcpCredentialResolver::verify_owner`.
            let requester = trimmed_uid
                .or_else(|| {
                    meta.owner_user_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|uid| !uid.is_empty())
                })
                .map(ToOwned::to_owned);
            (from_verified_rpc, requester)
        };
        crate::mcp_mounts::McpTurnContext {
            admission: Some(crate::mcp_mounts::McpTurnAdmission {
                engine: Arc::clone(&self.deps.engine),
                was_encrypted: workspace_encrypted,
                trust: self.mcp_workspace_trust.clone(),
                turn_verified,
            }),
            machine_account: self.deps.backend.as_ref().and_then(|backend| {
                mcp_requester.map(|uid| crate::mcp_mounts::McpMachineAccount {
                    machine: self.deps.machine_id.clone(),
                    requester: lody_ports::UserId(uid),
                    backend: Arc::clone(backend),
                    clock: Arc::clone(&self.deps.clock),
                    data_dir: self.data_dir.clone(),
                    http_relay: self.mcp_http_relay.clone(),
                })
            }),
        }
    }

    pub(super) fn clear_all_rpc_pending_turns(&self, workspace_id: &str, session_id: &str) {
        self.rpc_pending_turns
            .lock()
            .remove(&(workspace_id.to_string(), session_id.to_string()));
    }

    pub(super) fn clear_rpc_pending_turns_before_ownership_loss(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        pre_read_seq: u64,
    ) -> bool {
        let key = (workspace_id.0.clone(), session_id.to_string());
        let has_newer = {
            let mut map = self.rpc_pending_turns.lock();
            let Some(list) = map.get_mut(&key) else {
                return false;
            };
            list.retain(|offer| offer.accept_seq > pre_read_seq);
            if list.is_empty() {
                map.remove(&key);
                false
            } else {
                true
            }
        };
        if !has_newer {
            return false;
        }
        let recheck_seq = self.rpc_offer_seq.load(std::sync::atomic::Ordering::SeqCst);
        // Only clear newer offers when current Meta explicitly reports loss, archive, or deletion;
        // transient read errors or missing rows keep post-return offers for the rescan re-check.
        let explicitly_unowned_now = matches!(
            self.data_plane
                .read_session_meta_entry(workspace_id, session_id),
            Ok(Some(info))
                if info.machine_id != self.deps.machine_id.0
                    || info.is_archived
                    || info.is_deleted
        );
        if !explicitly_unowned_now {
            return true;
        }
        let mut map = self.rpc_pending_turns.lock();
        let Some(list) = map.get_mut(&key) else {
            return false;
        };
        list.retain(|offer| offer.accept_seq > recheck_seq);
        if list.is_empty() {
            map.remove(&key);
            false
        } else {
            true
        }
    }

    pub(super) fn has_rpc_pending_turn(&self, workspace_id: &str, session_id: &str) -> bool {
        self.rpc_pending_turns
            .lock()
            .contains_key(&(workspace_id.to_string(), session_id.to_string()))
    }

    pub(super) fn rpc_pending_session_ids_for_workspace(&self, workspace_id: &str) -> Vec<String> {
        self.rpc_pending_turns
            .lock()
            .keys()
            .filter(|(ws, _)| ws == workspace_id)
            .map(|(_, sid)| sid.clone())
            .collect()
    }

    pub(super) fn record_terminal_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        status: &'static str,
        failed: bool,
    ) {
        if turn_id.is_empty() {
            return;
        }
        let mut guard = self.terminal_turns.lock();
        guard
            .entry((workspace_id.0.clone(), session_id.to_string()))
            .or_default()
            .insert(turn_id.to_string(), status, failed);
    }

    pub(super) fn settled_turn_outcome(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> Option<(&'static str, bool)> {
        self.terminal_turns
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .and_then(|map| map.get(turn_id))
    }

    pub(super) fn record_pre_start_canceled(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        target_turn_id: &str,
    ) {
        let trimmed = target_turn_id.trim();
        if trimmed.is_empty() || workspace_id.0 == "*" || workspace_id.0.is_empty() {
            return;
        }
        self.pre_start_canceled_turns
            .lock()
            .entry((workspace_id.0.clone(), session_id.to_string()))
            .or_default()
            .insert(trimmed.to_string());
    }

    pub(super) fn is_pre_start_canceled(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> bool {
        self.pre_start_canceled_turns
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .is_some_and(|set| set.matches_target(turn_id))
    }

    pub(super) fn is_turn_canceled_before_submit(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        slot: &std::sync::Arc<parking_lot::Mutex<crate::kernel_action_exec::SessionSlot>>,
        turn_id: &str,
    ) -> bool {
        let pre_submit = slot.lock().pre_submit_canceled_turn_id.clone();
        pre_submit
            .as_deref()
            .is_some_and(|tid| turn_id_matches_target(turn_id, tid))
            || self.is_pre_start_canceled(workspace_id, session_id, turn_id)
    }

    pub(super) async fn check_fresh_meta_pre_submit_cancel(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        fresh_meta: &lody_ports::LoroMetaSessionInfo,
        turn_id: &str,
        slot: &std::sync::Arc<parking_lot::Mutex<crate::kernel_action_exec::SessionSlot>>,
    ) -> bool {
        let Some(cancel_marker) = fresh_meta
            .last_canceled_turn
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return false;
        };
        if crate::loro_cancel::is_cancel_marker_seen(
            &self.seen_cancel_markers,
            session_id,
            cancel_marker,
        ) {
            return false;
        }
        let res = crate::loro_cancel::resolve_meta_cancel_async(
            std::sync::Arc::clone(&self.data_plane),
            workspace_id.clone(),
            session_id.to_string(),
            cancel_marker,
        )
        .await;
        let crate::loro_cancel::DocCancelResolution::Apply(resolved) = res else {
            return false;
        };
        let matches = resolved
            .target_turn_id
            .as_deref()
            .is_none_or(|req| turn_id_matches_target(turn_id, req));
        if !matches {
            return false;
        }
        drop(record_cancel_marker_seen(
            &self.seen_cancel_markers,
            session_id,
            Some(&resolved.marker),
        ));
        self.record_pre_start_canceled(workspace_id, session_id, turn_id);
        let should_pause = resolved.pause_inbox && resolved.target_turn_id.is_none();
        {
            let mut guard = slot.lock();
            guard.interrupt_cancel = !should_pause;
            if should_pause {
                guard.state.inbox.paused = true;
            }
        }
        if should_pause {
            persist_pause_inbox_and_mq(&self.deps, workspace_id, session_id);
        }
        true
    }

    fn remove_matching_rpc_pending_turns(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        target_turn_id: &str,
    ) -> Vec<LoroPendingUserTurn> {
        let mut removed = Vec::new();
        let mut map = self.rpc_pending_turns.lock();
        let key = (workspace_id.0.clone(), session_id.to_string());
        if let Some(list) = map.get_mut(&key) {
            let mut kept = VecDeque::with_capacity(list.len());
            while let Some(offer) = list.pop_front() {
                if turn_id_matches_target(&offer.turn.turn_id, target_turn_id) {
                    removed.push(offer.turn);
                } else {
                    kept.push_back(offer);
                }
            }
            if kept.is_empty() {
                map.remove(&key);
            } else {
                *list = kept;
            }
        }
        removed
    }

    pub(super) async fn mark_canceled_pending_user_turn_if_owned(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        is_roost: bool,
    ) {
        let dp = std::sync::Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        let tid = turn_id.to_string();
        if let Ok(res) = tokio::task::spawn_blocking(move || {
            dp.mutate_loro_session_doc(
                &ws,
                &sid,
                is_roost,
                &LoroSessionDocMutation::SetUserTurnStatus {
                    turn_id: tid,
                    status: "canceled".to_string(),
                    mark_read: true,
                },
            )
        })
        .await
        {
            res.log_warn_if_err("loro_runner.cancel_pending_user_status");
        }
        if is_roost && let Some(cb) = self.roost_mutated.read().clone() {
            cb(workspace_id, session_id);
        }
        self.notify_room(
            &workspace_id.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
        );
    }

    fn slot_stopped_for_repair(&self, slot: &Arc<Mutex<SessionSlot>>) -> bool {
        if self.shutdown_token.is_cancelled() {
            return true;
        }
        let guard = slot.lock();
        guard.ownership_lost || guard.state.is_archived()
    }

    fn slot_turn_blocked_for_repair(&self, slot: &Arc<Mutex<SessionSlot>>, turn_id: &str) -> bool {
        if self.shutdown_token.is_cancelled() {
            return true;
        }
        let guard = slot.lock();
        guard.ownership_lost
            || guard.state.is_archived()
            || guard.in_flight_turn_id.as_deref() == Some(turn_id)
            || active_turn_id(&guard.state) == Some(turn_id)
    }

    pub(super) async fn repair_late_settled_turn(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        target: LateRepairTarget,
    ) {
        if self.slot_turn_blocked_for_repair(slot, &target.turn_id) {
            return;
        }
        let request = LoroUserTurnStatusRepair {
            turn_id: target.turn_id.clone(),
            target_status: target.status.to_string(),
            mark_read: true,
            expected_machine_id: self.deps.machine_id.0.clone(),
            fallback_is_roost: is_roost,
            expected_row_status: target.expected.row_status,
            exact_row_status: target.expected.exact_row_status,
            expected_turn_stamp: target.expected.turn_stamp,
            check_turn_stamp: target.expected.check_turn_stamp,
        };
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        let shutdown = self.shutdown_token.clone();
        let slot_for_write = Arc::clone(slot);
        let outcome = match tokio::task::spawn_blocking(move || {
            if shutdown.is_cancelled() || {
                let guard = slot_for_write.lock();
                guard.ownership_lost
                    || guard.state.is_archived()
                    || guard.in_flight_turn_id.as_deref() == Some(request.turn_id.as_str())
                    || active_turn_id(&guard.state) == Some(request.turn_id.as_str())
            } {
                return Ok(LoroUserTurnRepairOutcome::default());
            }
            dp.repair_user_turn_status_if_matches(&ws, &sid, &request)
        })
        .await
        {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(err)) => {
                Err::<(), _>(err).log_warn_if_err("loro_runner.repair_late_settled_turn");
                return;
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    session_id,
                    turn_id = %target.turn_id,
                    error = %err,
                    "loro_runner.repair_late_settled_turn_join"
                );
                return;
            }
        };
        if !outcome.applied {
            return;
        }
        if outcome.is_roost
            && let Some(cb) = self.roost_mutated.read().clone()
        {
            cb(workspace_id, session_id);
        }
        self.notify_room(
            &workspace_id.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
        );
    }

    pub(super) fn has_terminal_turns(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        self.terminal_turns
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .is_some_and(|map| !map.outcomes.is_empty())
    }

    /// Reconcile late-arriving CRDT user turns (`pending` / `seen` / `processing` or unread legacy)
    /// that already settled via the RPC fast-path or have terminal evidence in Doc/Meta.
    pub(super) async fn reconcile_late_settled_doc_entries(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        workspace_id: &WorkspaceId,
        session_id: &str,
        meta: &lody_ports::LoroMetaSessionInfo,
        is_roost: bool,
    ) {
        if self.slot_stopped_for_repair(slot) {
            return;
        }
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        let (entries, meta_fields) = match tokio::task::spawn_blocking(move || {
            let meta_fields = dp.read_session_meta_fields_map(&ws, &sid)?;
            let entries = if is_roost {
                dp.roost_read_raw_entries(&ws, &sid)?
            } else {
                dp.read_loro_session_history_entries(&ws, &sid)?
            };
            Ok::<_, PortError>((entries, meta_fields))
        })
        .await
        {
            Ok(Ok(data)) => data,
            Ok(Err(err)) => {
                Err::<(), _>(err).log_warn_if_err("loro_runner.read_history_for_late_repair");
                return;
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    session_id,
                    error = %err,
                    "loro_runner.read_history_for_late_repair_join"
                );
                return;
            }
        };
        if self.slot_stopped_for_repair(slot) {
            return;
        }

        let mut last_positions: BTreeMap<&str, usize> = BTreeMap::new();
        let mut completed_assistants: BTreeSet<&str> = BTreeSet::new();
        for (idx, entry) in entries.iter().enumerate() {
            if let Some(id) = entry.get("id").and_then(serde_json::Value::as_str) {
                last_positions.insert(id, idx);
            }
            // TS (`session-dispatch-watcher.ts`) only treats numeric `endedAt` as proof of
            // `handled`; `finished: true` alone only fences re-dispatch in `admission.rs`.
            let finished_assistant = entry.get("role").and_then(serde_json::Value::as_str)
                == Some("assistant")
                && entry
                    .get("endedAt")
                    .is_some_and(serde_json::Value::is_number);
            if finished_assistant
                && let Some(uid) = entry.get("userTurnId").and_then(serde_json::Value::as_str)
            {
                completed_assistants.insert(uid);
            }
        }

        let mut to_repair: Vec<LateRepairTarget> = Vec::new();
        for (idx, entry) in entries.iter().enumerate() {
            if entry.get("role").and_then(serde_json::Value::as_str) != Some("user") {
                continue;
            }
            let Some(turn_id) = entry.get("id").and_then(serde_json::Value::as_str) else {
                continue;
            };
            if last_positions.get(turn_id) != Some(&idx) {
                continue;
            }
            if entry
                .pointer("/inputConfig/_lodyDeliveryKind")
                .and_then(serde_json::Value::as_str)
                == Some("steer")
            {
                continue;
            }
            if meta.processing_user_msg_id.as_deref() == Some(turn_id) {
                continue;
            }
            if meta_fields
                .as_ref()
                .is_some_and(|fields| is_meta_map_excluding_turn(fields, &workspace_id.0, turn_id))
            {
                continue;
            }
            let row_status = entry.get("status").and_then(serde_json::Value::as_str);
            let awaiting = match row_status {
                Some("pending" | "seen" | "processing") => true,
                None => entry.get("read").and_then(serde_json::Value::as_bool) == Some(false),
                _ => false,
            };
            if !awaiting {
                continue;
            }
            let terminal = self
                .settled_turn_outcome(workspace_id, session_id, turn_id)
                .map(|(status, _)| status)
                .or_else(|| {
                    self.is_pre_start_canceled(workspace_id, session_id, turn_id)
                        .then_some("canceled")
                })
                .or_else(|| completed_assistants.contains(turn_id).then_some("handled"))
                .or_else(|| {
                    (meta.last_handled_user_msg_id.as_deref() == Some(turn_id)).then_some("failed")
                });
            if let Some(status) = terminal {
                to_repair.push(LateRepairTarget {
                    turn_id: turn_id.to_string(),
                    status,
                    expected: LateRepairExpectation {
                        row_status: row_status.map(ToOwned::to_owned),
                        exact_row_status: true,
                        turn_stamp: entry.get("timestamp").cloned(),
                        check_turn_stamp: true,
                    },
                });
            }
        }

        for target in to_repair {
            if self.slot_stopped_for_repair(slot) {
                return;
            }
            self.repair_late_settled_turn(slot, workspace_id, session_id, is_roost, target)
                .await;
        }
    }

    pub(super) async fn handle_empty_targets_targeted_cancel(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        target_turn_id: Option<&str>,
        pause_inbox: bool,
        marker: Option<&str>,
    ) -> CancelOutcome {
        drop(record_cancel_marker_seen(
            &self.seen_cancel_markers,
            session_id,
            marker,
        ));
        if workspace_id.0 == "*" || workspace_id.0.is_empty() {
            return CancelOutcome::default();
        }
        let meta_opt = dp_read_session_meta_entry(
            std::sync::Arc::clone(&self.data_plane),
            workspace_id.clone(),
            session_id.to_string(),
        )
        .await
        .ok()
        .flatten();
        if let Some(ref meta) = meta_opt
            && (meta.machine_id != self.deps.machine_id.0 || meta.is_archived || meta.is_deleted)
        {
            return CancelOutcome::default();
        }
        let Some(req_tid) = target_turn_id else {
            let paused_inbox = pause_inbox;
            if paused_inbox {
                persist_pause_inbox_and_mq(&self.deps, workspace_id, session_id);
            }
            return CancelOutcome {
                applied: false,
                paused_inbox,
            };
        };
        let applied = self
            .cancel_pending_or_queued_target(workspace_id, session_id, req_tid, pause_inbox)
            .await;
        CancelOutcome {
            applied,
            paused_inbox: false,
        }
    }

    pub(super) async fn cancel_pending_or_queued_target(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        target_turn_id: &str,
        user_stop: bool,
    ) -> bool {
        if workspace_id.0 == "*" || workspace_id.0.is_empty() {
            return false;
        }
        let meta_opt = dp_read_session_meta_entry(
            std::sync::Arc::clone(&self.data_plane),
            workspace_id.clone(),
            session_id.to_string(),
        )
        .await
        .ok()
        .flatten();
        if let Some(ref meta) = meta_opt
            && (meta.machine_id != self.deps.machine_id.0 || meta.is_archived || meta.is_deleted)
        {
            return false;
        }
        let is_roost =
            meta_opt.as_ref().and_then(|m| m.history_backend.as_deref()) == Some("roost");

        let mut matched_ids = Vec::new();
        for offer in
            self.remove_matching_rpc_pending_turns(workspace_id, session_id, target_turn_id)
        {
            matched_ids.push(offer.turn_id);
        }

        if meta_opt.is_some() {
            let pending = dp_read_pending_turns(
                std::sync::Arc::clone(&self.data_plane),
                workspace_id.clone(),
                session_id.to_string(),
            )
            .await;
            for turn in pending {
                if turn_id_matches_target(&turn.turn_id, target_turn_id)
                    && self
                        .settled_turn_outcome(workspace_id, session_id, &turn.turn_id)
                        .is_none()
                    && !matched_ids.contains(&turn.turn_id)
                {
                    matched_ids.push(turn.turn_id);
                }
            }
        }

        if matched_ids.is_empty() {
            let already_settled_in_meta = meta_opt.as_ref().is_some_and(|m| {
                m.last_handled_user_msg_id
                    .as_deref()
                    .is_some_and(|id| turn_id_matches_target(id, target_turn_id))
            });
            let already_settled_in_mem = self
                .terminal_turns
                .lock()
                .get(&(workspace_id.0.clone(), session_id.to_string()))
                .is_some_and(|m| {
                    m.outcomes
                        .keys()
                        .any(|tid| turn_id_matches_target(tid, target_turn_id))
                });
            if !already_settled_in_meta && !already_settled_in_mem {
                self.record_pre_start_canceled(workspace_id, session_id, target_turn_id);
            }
            return false;
        }

        for tid in &matched_ids {
            self.record_pre_start_canceled(workspace_id, session_id, tid);
            self.record_terminal_turn(workspace_id, session_id, tid, "canceled", false);
            if meta_opt.is_some() {
                self.mark_canceled_pending_user_turn_if_owned(
                    workspace_id,
                    session_id,
                    tid,
                    is_roost,
                )
                .await;
            }
            self.emit_turn_settlement(LoroTurnSettlement::canceled(
                workspace_id,
                session_id,
                vec![tid.clone()],
                &format!("assistant-{tid}"),
                user_stop,
                "Turn cancelled before start",
            ));
        }
        true
    }

    /// A receipt or a terminal row can sync while this offer waits behind an
    /// active prompt. Recheck at consumption without holding the mailbox lock.
    pub(super) async fn take_next_rpc_pending_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Option<LoroPendingUserTurn>> {
        let key = (workspace_id.0.clone(), session_id.to_owned());
        loop {
            let Some((id, expires_at)) = self
                .rpc_pending_turns
                .lock()
                .get(&key)
                .and_then(|list| list.front())
                .map(|offer| (offer.turn.turn_id.clone(), offer.expires_at))
            else {
                return Ok(None);
            };
            let dp = self.data_plane.clone();
            let ws = workspace_id.clone();
            let sid = session_id.to_owned();
            let check_id = id.clone();
            let state =
                tokio::task::spawn_blocking(move || dp.rpc_turn_state(&ws, &sid, &check_id))
                    .await
                    .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))??;
            let pop = {
                let mut map = self.rpc_pending_turns.lock();
                match map.get_mut(&key) {
                    None => None,
                    Some(list)
                        if !list.front().is_some_and(|o| {
                            o.turn.turn_id == id && o.expires_at == expires_at
                        }) =>
                    {
                        Some(None)
                    }
                    Some(list) => {
                        let offer = list.pop_front();
                        if list.is_empty() {
                            map.remove(&key);
                        }
                        Some(offer)
                    }
                }
            };
            let Some(head_opt) = pop else {
                return Ok(None);
            };
            let Some(offer) = head_opt else {
                continue;
            };
            if state == RpcTurnState::AwaitingHistory
                && expires_at > self.deps.clock.now_epoch_ms().as_u64()
            {
                if self
                    .settled_turn_outcome(workspace_id, session_id, &offer.turn.turn_id)
                    .is_some()
                {
                    continue;
                }
                if self.is_pre_start_canceled(workspace_id, session_id, &offer.turn.turn_id) {
                    let tid = offer.turn.turn_id;
                    if let Ok(Some(meta)) = dp_read_session_meta_entry(
                        std::sync::Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        session_id.to_string(),
                    )
                    .await
                        && meta.machine_id == self.deps.machine_id.0
                        && !meta.is_archived
                        && !meta.is_deleted
                    {
                        let is_roost = meta.history_backend.as_deref() == Some("roost");
                        self.record_terminal_turn(
                            workspace_id,
                            session_id,
                            &tid,
                            "canceled",
                            false,
                        );
                        self.mark_canceled_pending_user_turn_if_owned(
                            workspace_id,
                            session_id,
                            &tid,
                            is_roost,
                        )
                        .await;
                    }
                    continue;
                }
                return Ok(Some(offer.turn));
            }
        }
    }

    pub(crate) fn offer_rpc_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn: LoroPendingUserTurn,
    ) -> PortResult<String> {
        self.note_known_workspace(workspace_id);
        if self.shutdown_token.is_cancelled() {
            return Ok("not-owned".to_owned());
        }
        if let Some(meta) = self
            .data_plane
            .read_session_meta_entry(workspace_id, session_id)?
        {
            if meta.machine_id != self.deps.machine_id.0 || meta.is_archived || meta.is_deleted {
                return Ok("not-owned".to_owned());
            }
            if meta.last_handled_user_msg_id.as_deref() == Some(&turn.turn_id) {
                return Ok("already-terminal".to_owned());
            }
        }
        if self
            .settled_turn_outcome(workspace_id, session_id, &turn.turn_id)
            .is_some()
            || self.is_pre_start_canceled(workspace_id, session_id, &turn.turn_id)
        {
            return Ok("already-terminal".to_owned());
        }
        let key = (workspace_id.0.clone(), session_id.to_owned());
        let slot = self.slots.lock().get(&key).cloned();
        if slot.is_some_and(|s| {
            let guard = s.lock();
            guard.in_flight_turn_id.as_deref() == Some(&turn.turn_id)
                || active_turn_id(&guard.state) == Some(&turn.turn_id)
        }) {
            return Ok("duplicate".to_owned());
        }
        let disposition =
            match self
                .data_plane
                .rpc_turn_state(workspace_id, session_id, &turn.turn_id)?
            {
                RpcTurnState::Retired => return Ok("already-terminal".to_owned()),
                RpcTurnState::InHistory => "duplicate",
                RpcTurnState::AwaitingHistory => {
                    let now = self.deps.clock.now_epoch_ms().as_u64();
                    let mut map = self.rpc_pending_turns.lock();
                    map.retain(|_, list| {
                        list.retain(|o| o.expires_at > now);
                        !list.is_empty()
                    });
                    let list = map.entry(key).or_default();
                    if list.iter().any(|o| o.turn.turn_id == turn.turn_id) {
                        "duplicate"
                    } else {
                        let accept_seq = self
                            .rpc_offer_seq
                            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                            + 1;
                        list.push_back(RpcOffer {
                            turn,
                            expires_at: now.saturating_add(OFFER_LIFETIME_MS),
                            accept_seq,
                        });
                        "accepted"
                    }
                }
            };
        self.schedule_session_drain(workspace_id.clone(), session_id.to_owned());
        if disposition == "accepted" {
            self.current_tonbo_hold().mark_activity("rpc-user-turn");
        }
        Ok(disposition.to_owned())
    }

    pub(crate) fn inspect_active_invocation(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Option<(String, String, Option<PathBuf>)> {
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let map = self.slots.lock();
        let slot = map.get(&(workspace_id.0.clone(), session_id.to_string()))?;
        let guard = slot.lock();
        if guard.turn_cancel.is_cancelled() || guard.interrupt_cancel {
            return None;
        }
        let (turn_id, req_uid) = match &guard.state.phase {
            SessionPhase::Preparing { invocation, .. } => (
                invocation.turn_id.clone(),
                invocation.requester_user_id.clone(),
            ),
            SessionPhase::Running(r) if !r.cancelling => (
                r.invocation.turn_id.clone(),
                r.invocation.requester_user_id.clone(),
            ),
            SessionPhase::Settling {
                invocation,
                outcome,
                ..
            } if !matches!(outcome, TurnOutcome::Canceled) => (
                invocation.turn_id.clone(),
                invocation.requester_user_id.clone(),
            ),
            SessionPhase::Idle {
                retained_turn: Some(r),
                warm_agent: Some(_),
                ..
            } if guard.state.has_live_out_of_turn_work(now_ms) => (
                r.invocation.turn_id.clone(),
                r.invocation.requester_user_id.clone(),
            ),
            _ => return None,
        };
        let uid = if req_uid.trim().is_empty() {
            guard.state.default_requester_user_id.clone()
        } else {
            req_uid
        };
        let workdir = guard.warm.as_ref().map(|w| w.cwd.clone());
        Some((turn_id, uid, workdir))
    }
}

#[cfg(test)]
mod mcp_requester_tests {
    use crate::e2ee_gateway::{
        E2eeLedgerDeviceRecord, E2eeRemoteRpcGateway, E2eeWorkspaceTrustPort,
        E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust, VerifiedEncryptedTurnSigner,
    };
    use lody_core::{ExecutionIntentSubject, IntentKind, turn_execution_content};
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{
        ClockPort, DataPlaneSyncPort, EnginePort, MachineId, UserId, VirtualClock, WorkspaceId,
    };
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::derive_device_p384_key;
    use parking_lot::RwLock;
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::sync::Arc;

    #[test]
    fn encrypted_synced_turn_requires_valid_e2ee_intent_and_never_trusts_row_user_id() {
        let machine_id = MachineId("m-enc".to_string());
        let ws = WorkspaceId("ws-enc".to_string());
        let genesis = [0x42u8; 32];
        let owner_seed = [0x11u8; 32];
        let member_seed = [0x22u8; 32];
        let owner_pk = derive_device_p384_key(&owner_seed, &ProtocolProfile::LODY_V1)
            .public_key()
            .to_vec();
        let member_pk = derive_device_p384_key(&member_seed, &ProtocolProfile::LODY_V1)
            .public_key()
            .to_vec();
        let owner_dev = [0xA1u8; 32];
        let member_dev = [0xB2u8; 32];

        let hub = LoroEngineHub::in_memory(machine_id.clone());
        hub.configure_workspace_e2ee(&ws, genesis, [0x09u8; 32], &[])
            .unwrap();
        let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
        trust.set_workspace_trust(E2eeWorkspaceTrustState {
            workspace_id: ws.clone(),
            genesis,
            owner_membership_id: hex::encode([0xAAu8; 16]),
            generation: hex::encode([0xBBu8; 32]),
            protocol_profile: ProtocolProfile::LODY_V1,
        });
        trust.insert_ledger_head(ws.clone(), 0, [0u8; 32]);
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: owner_dev,
                membership_id: hex::encode([0xAAu8; 16]),
                user_id: UserId("owner-u".to_string()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: owner_pk,
            },
        );
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: member_dev,
                membership_id: hex::encode([0xCCu8; 16]),
                user_id: UserId("member-u".to_string()),
                is_owner: false,
                is_recovery: false,
                revoked: false,
                signing_public_key: member_pk,
            },
        );

        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let dp = Arc::new(RwLock::new(Some(hub as Arc<dyn DataPlaneSyncPort>)));
        let mirror = Arc::new(crate::DaemonStoreMirrorSink::new(
            machine_id.clone(),
            Arc::clone(&clock),
            Arc::new(RwLock::new(Default::default())),
            Arc::clone(&dp),
            Arc::new(RwLock::new(None)),
        ));
        let gw = E2eeRemoteRpcGateway::new(
            machine_id.clone(),
            clock,
            engine,
            dp,
            Arc::clone(&trust) as Arc<dyn E2eeWorkspaceTrustPort>,
            Arc::new(lody_agent::UnavailableSorbetControl),
            mirror,
        );

        let input_config = json!({
            "prompt": "hi",
            "mcpServerIds": ["srv-1"],
        });
        let canonical = turn_execution_content(&input_config, None, None).unwrap();
        let digest: [u8; 32] = Sha256::digest(canonical.as_bytes()).into();
        let sign = |seed: &[u8; 32], dev_id: [u8; 32]| {
            ExecutionIntentSubject {
                genesis,
                workspace_id: ws.0.clone(),
                target_machine_id: machine_id.0.clone(),
                kind: IntentKind::MemberMessage,
                scope: "sess-1".to_string(),
                message_id: "turn-1".to_string(),
                content_digest: digest,
                ledger_position: 0,
                ledger_head: [0u8; 32],
            }
            .sign_record_with_device_seed(seed, dev_id, &ProtocolProfile::LODY_V1)
            .unwrap()
            .encode_base64url()
            .unwrap()
        };

        // 1. Unsigned row claiming owner-u must fail closed.
        let unsigned_row = json!({
            "id": "turn-1",
            "userId": "owner-u",
            "inputConfig": input_config,
        });
        assert_eq!(
            gw.verify_encrypted_turn_requester(
                &ws,
                "sess-1",
                "turn-1",
                &unsigned_row,
                &["srv-1".into()]
            ),
            None
        );

        // 2. Member-signed row spoofing userId="owner-u" resolves to Member (NOT Owner).
        let member_row = json!({
            "id": "turn-1",
            "userId": "owner-u",
            "inputConfig": input_config,
            "e2eeIntent": sign(&member_seed, member_dev),
        });
        assert_eq!(
            gw.verify_encrypted_turn_requester(
                &ws,
                "sess-1",
                "turn-1",
                &member_row,
                &["srv-1".into()]
            ),
            Some(VerifiedEncryptedTurnSigner::Member)
        );

        // 3. Owner-signed row resolves to Owner("owner-u").
        let owner_row = json!({
            "id": "turn-1",
            "userId": "owner-u",
            "inputConfig": input_config,
            "e2eeIntent": sign(&owner_seed, owner_dev),
        });
        assert_eq!(
            gw.verify_encrypted_turn_requester(
                &ws,
                "sess-1",
                "turn-1",
                &owner_row,
                &["srv-1".into()]
            ),
            Some(VerifiedEncryptedTurnSigner::Owner(UserId(
                "owner-u".to_string()
            )))
        );

        // 4. Tampered mcpServerIds fails closed.
        assert_eq!(
            gw.verify_encrypted_turn_requester(
                &ws,
                "sess-1",
                "turn-1",
                &owner_row,
                &["srv-1".into(), "srv-evil".into()]
            ),
            None
        );
    }
}
