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

/// On whose authority an offered turn runs before its signed row has synced.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum OfferAuthority {
    /// Nobody checked the sender: in an encrypted workspace the signed row decides.
    Unverified,
    /// Someone on this machine, or the daemon's own goal continuation.
    Local,
    /// A device the encrypted gateway admitted when the offer arrived. It is admitted again
    /// when the turn starts, because an offer can wait behind a running turn.
    Device(String),
}

#[derive(Clone)]
pub(super) struct RpcOffer {
    pub(super) turn: LoroPendingUserTurn,
    // Once seen in mq, only the stored row may run, even if it later disappears.
    seen_in_queue: bool,
    expires_at: u64,
    accept_seq: u64,
    pub(super) authority: OfferAuthority,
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

    /// Returns the reason a session has active or queued turn work that should
    /// defer a scheduled message, ignoring idle `drain_active` queue scans.
    pub(crate) fn active_turn_work_reason(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Option<&'static str> {
        let key = (workspace_id.0.clone(), session_id.to_string());
        if self.rpc_pending_turns.lock().contains_key(&key) {
            return Some("rpc_pending_turn");
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let slot = self.slots.lock().get(&key).cloned()?;
        let guard = slot.lock();
        if guard.state.is_busy() {
            Some("phase_busy")
        } else if guard.state.has_live_out_of_turn_work(now_ms) {
            Some("out_of_turn_work")
        } else {
            None
        }
    }

    pub(super) fn remove_rpc_pending_turn(
        &self,
        workspace_id: &str,
        session_id: &str,
        turn_id: &str,
    ) {
        let mut map = self.rpc_pending_turns.lock();
        let key = (workspace_id.to_string(), session_id.to_string());
        if let Some(list) = map.get_mut(&key) {
            list.retain(|offer| offer.turn.turn_id != turn_id);
            if list.is_empty() {
                map.remove(&key);
            }
        }
    }

    pub(crate) fn retire_withdrawn_draft(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) {
        self.record_terminal_turn(workspace_id, session_id, turn_id, "canceled", false);
        self.remove_rpc_pending_turn(&workspace_id.0, session_id, turn_id);
        // A different offer may now be first in mq.
        self.wake_history_sync_slot(workspace_id, session_id);
    }

    /// `turn.user_id` is the verified signer in encrypted workspaces: the turn gate replaces the
    /// row's own value before this runs.
    pub(super) fn build_mcp_turn_context(
        &self,
        workspace_encrypted: bool,
        meta: &lody_ports::LoroMetaSessionInfo,
        turn: &LoroPendingUserTurn,
        turn_verified: bool,
    ) -> crate::mcp_mounts::McpTurnContext {
        let non_empty = |uid: Option<&str>| {
            uid.map(str::trim)
                .filter(|uid| !uid.is_empty())
                .map(ToOwned::to_owned)
        };
        let mcp_requester = match non_empty(turn.user_id.as_deref()) {
            None if !workspace_encrypted => non_empty(meta.owner_user_id.as_deref()),
            requester => requester,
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

    pub(crate) fn has_rpc_pending_turn(&self, workspace_id: &str, session_id: &str) -> bool {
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
            self.pause_owned_queue(workspace_id, session_id);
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
        let cacheable_roost = is_roost && !self.is_workspace_encrypted(workspace_id);
        let (prev_cursor, prev_awaiting) = if cacheable_roost {
            let guard = slot.lock();
            (
                guard.late_repair_cursor,
                guard.late_repair_awaiting_ids.clone(),
            )
        } else {
            (None, BTreeSet::new())
        };
        let mut known_terminal_ids = BTreeSet::new();
        if cacheable_roost {
            let key = (workspace_id.0.clone(), session_id.to_string());
            if let Some(map) = self.terminal_turns.lock().get(&key) {
                known_terminal_ids.extend(map.outcomes.keys().cloned());
            }
            if let Some(set) = self.pre_start_canceled_turns.lock().get(&key) {
                for req in &set.items {
                    known_terminal_ids.insert(req.clone());
                    if let Some(stripped) = req.strip_prefix("assistant-")
                        && !stripped.is_empty()
                    {
                        known_terminal_ids.insert(stripped.to_string());
                    }
                }
            }
            if let Some(last_handled) = meta.last_handled_user_msg_id.as_deref()
                && !last_handled.trim().is_empty()
            {
                known_terminal_ids.insert(last_handled.to_string());
            }
        }
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        let meta_for_worker = meta.clone();
        let terminal_outcomes: BTreeMap<String, (&'static str, bool)> = if cacheable_roost {
            self.terminal_turns
                .lock()
                .get(&(workspace_id.0.clone(), session_id.to_string()))
                .map(|map| map.outcomes.clone())
                .unwrap_or_default()
        } else {
            BTreeMap::new()
        };
        let pre_start_canceled: BTreeSet<String> = if cacheable_roost {
            self.pre_start_canceled_turns
                .lock()
                .get(&(workspace_id.0.clone(), session_id.to_string()))
                .map(|set| set.items.clone())
                .unwrap_or_default()
        } else {
            BTreeSet::new()
        };
        let is_entry_awaiting = |entry: &serde_json::Value| -> (Option<String>, bool) {
            let row_status = entry
                .get("status")
                .and_then(serde_json::Value::as_str)
                .map(ToOwned::to_owned);
            let awaiting = match row_status.as_deref() {
                Some("pending" | "seen" | "processing") => true,
                None => entry.get("read").and_then(serde_json::Value::as_bool) == Some(false),
                _ => false,
            };
            (row_status, awaiting)
        };
        enum LateRepairScanOutcome {
            Incremental {
                to_repair: Vec<LateRepairTarget>,
                next_cursor: Option<u64>,
                next_awaiting: BTreeSet<String>,
            },
            Full {
                entries: Vec<serde_json::Value>,
                meta_fields: Option<serde_json::Map<String, serde_json::Value>>,
                stable_cursor: Option<u64>,
            },
        }
        let outcome = match tokio::task::spawn_blocking(move || {
            let meta_fields = dp.read_session_meta_fields_map(&ws, &sid)?;
            if cacheable_roost
                && let Some(prev) = prev_cursor
                && let Some(cursor_now) = dp.roost_read_event_cursor(&ws, &sid)?
                && prev <= cursor_now
            {
                let delta = if prev == cursor_now {
                    Some((cursor_now, Vec::new()))
                } else {
                    match dp.roost_read_late_repair_delta(&ws, &sid, prev, 256, &prev_awaiting)? {
                        lody_ports::RoostLateRepairDelta::Unchanged => Some((prev, Vec::new())),
                        lody_ports::RoostLateRepairDelta::Applied {
                            next_cursor,
                            touched_user_biz_ids,
                        } => Some((next_cursor, touched_user_biz_ids)),
                        lody_ports::RoostLateRepairDelta::NeedFullScan => None,
                    }
                };
                if let Some((target_cursor, touched)) = delta {
                    let mut check_ids = prev_awaiting.clone();
                    check_ids.extend(touched);
                    check_ids.extend(known_terminal_ids);
                    let mut next_awaiting = prev_awaiting;
                    let mut to_repair = Vec::new();
                    let mut fallback = false;
                    for turn_id in check_ids {
                        let Some(entry) = dp.roost_read_raw_entry(&ws, &sid, &turn_id)? else {
                            next_awaiting.remove(&turn_id);
                            continue;
                        };
                        if entry.get("role").and_then(serde_json::Value::as_str) != Some("user") {
                            fallback = true;
                            break;
                        }
                        if entry
                            .pointer("/inputConfig/_lodyDeliveryKind")
                            .and_then(serde_json::Value::as_str)
                            == Some("steer")
                        {
                            next_awaiting.remove(&turn_id);
                            continue;
                        }
                        let (row_status, awaiting) = is_entry_awaiting(&entry);
                        if !awaiting {
                            next_awaiting.remove(&turn_id);
                            continue;
                        }
                        next_awaiting.insert(turn_id.clone());
                        if meta_for_worker.processing_user_msg_id.as_deref()
                            == Some(turn_id.as_str())
                        {
                            continue;
                        }
                        if meta_fields.as_ref().is_some_and(|fields| {
                            is_meta_map_excluding_turn(fields, &ws.0, &turn_id)
                        }) {
                            continue;
                        }
                        let terminal = terminal_outcomes
                            .get(&turn_id)
                            .map(|(status, _)| *status)
                            .or_else(|| {
                                pre_start_canceled
                                    .iter()
                                    .any(|req| turn_id_matches_target(&turn_id, req))
                                    .then_some("canceled")
                            });
                        let terminal = match terminal {
                            Some(status) => Some(status),
                            None => match dp
                                .roost_has_completed_assistant_ended_at(&ws, &sid, &turn_id)?
                            {
                                Some(true) => Some("handled"),
                                Some(false) => {
                                    (meta_for_worker.last_handled_user_msg_id.as_deref()
                                        == Some(turn_id.as_str()))
                                    .then_some("failed")
                                }
                                None => {
                                    fallback = true;
                                    break;
                                }
                            },
                        };
                        if let Some(status) = terminal {
                            to_repair.push(LateRepairTarget {
                                turn_id,
                                status,
                                expected: LateRepairExpectation {
                                    row_status,
                                    exact_row_status: true,
                                    turn_stamp: entry.get("timestamp").cloned(),
                                    check_turn_stamp: true,
                                },
                            });
                        }
                    }
                    if !fallback {
                        let next_cursor = (dp.roost_read_event_cursor(&ws, &sid)?
                            == Some(target_cursor))
                        .then_some(target_cursor);
                        return Ok::<_, PortError>(LateRepairScanOutcome::Incremental {
                            to_repair,
                            next_cursor,
                            next_awaiting,
                        });
                    }
                }
            }
            let cursor_before = if cacheable_roost {
                dp.roost_read_event_cursor(&ws, &sid)?
            } else {
                None
            };
            let entries = dp.read_history_entries(&ws, &sid, is_roost)?;
            let stable_cursor = if cacheable_roost
                && let Some(c) = cursor_before
                && dp.roost_read_event_cursor(&ws, &sid)? == Some(c)
            {
                Some(c)
            } else {
                None
            };
            Ok::<_, PortError>(LateRepairScanOutcome::Full {
                entries,
                meta_fields,
                stable_cursor,
            })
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
        let to_repair = match outcome {
            LateRepairScanOutcome::Incremental {
                to_repair,
                next_cursor,
                next_awaiting,
            } => {
                if let Some(c) = next_cursor {
                    let mut guard = slot.lock();
                    guard.late_repair_cursor = Some(c);
                    guard.late_repair_awaiting_ids = next_awaiting;
                }
                to_repair
            }
            LateRepairScanOutcome::Full {
                entries,
                meta_fields,
                stable_cursor,
            } => {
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
                        && let Some(uid) =
                            entry.get("userTurnId").and_then(serde_json::Value::as_str)
                    {
                        completed_assistants.insert(uid);
                    }
                }

                let mut awaiting_ids: BTreeSet<String> = BTreeSet::new();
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
                    let row_status = entry.get("status").and_then(serde_json::Value::as_str);
                    let awaiting = match row_status {
                        Some("pending" | "seen" | "processing") => true,
                        None => {
                            entry.get("read").and_then(serde_json::Value::as_bool) == Some(false)
                        }
                        _ => false,
                    };
                    if !awaiting {
                        continue;
                    }
                    awaiting_ids.insert(turn_id.to_string());
                    if meta.processing_user_msg_id.as_deref() == Some(turn_id) {
                        continue;
                    }
                    if meta_fields.as_ref().is_some_and(|fields| {
                        is_meta_map_excluding_turn(fields, &workspace_id.0, turn_id)
                    }) {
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
                            (meta.last_handled_user_msg_id.as_deref() == Some(turn_id))
                                .then_some("failed")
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
                if let Some(c) = stable_cursor {
                    let mut guard = slot.lock();
                    guard.late_repair_cursor = Some(c);
                    guard.late_repair_awaiting_ids = awaiting_ids;
                }
                to_repair
            }
        };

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
                self.pause_owned_queue(workspace_id, session_id);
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
        // Release a drain waiting for a withdrawn turn's message.
        self.wake_history_sync_slot(workspace_id, session_id);

        if meta_opt.is_some() {
            match dp_read_pending_turns(
                std::sync::Arc::clone(&self.data_plane),
                workspace_id.clone(),
                session_id.to_string(),
            )
            .await
            {
                Ok(pending) => {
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
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id.0,
                        session_id = session_id,
                        target_turn_id = target_turn_id,
                        error = %err,
                        "failed reading pending turns during targeted cancel"
                    );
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OfferedWaitOutcome {
    Ready,
    PromotedQueued,
}

pub(super) enum RpcPendingTurnPick {
    Offer(Box<RpcOffer>),
    YieldToDrain,
    None,
}

impl LoroSessionRunner {
    async fn offered_turn_state(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> PortResult<RpcTurnState> {
        let dp = self.data_plane.clone();
        let ws = workspace_id.clone();
        let sid = session_id.to_owned();
        let turn_id = turn_id.to_owned();
        tokio::task::spawn_blocking(move || dp.rpc_turn_state(&ws, &sid, &turn_id))
            .await
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
    }

    /// A turn writes its reply as it starts. In Loro history, a reply written before the
    /// client's message arrives is concurrent with it and can sort first on every device.
    /// So an offered turn waits for its message, until the offer is withdrawn, its queue
    /// entry promotes into history, or the bound passes (the message may never arrive).
    async fn wait_for_offered_message(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        is_roost: bool,
        slot: &Arc<Mutex<SessionSlot>>,
        skip_auto_promote: bool,
    ) -> PortResult<OfferedWaitOutcome> {
        let mut synced = slot.lock().history_sync_tx.subscribe();
        // Roost orders entries by sequence, and its client uploads before the offer.
        // A goal continuation is the daemon's own turn and has no message.
        if is_roost || self.goal_prompt_controls.lock().contains_key(turn_id) {
            return Ok(OfferedWaitOutcome::Ready);
        }
        let key = (workspace_id.0.clone(), session_id.to_owned());
        let bound = tokio::time::sleep(*self.offered_message_wait.read());
        tokio::pin!(bound);
        loop {
            synced.borrow_and_update();
            let slot_stopped = {
                let guard = slot.lock();
                guard.stopping || guard.ownership_lost || guard.state.is_archived()
            };
            if slot_stopped {
                return Ok(OfferedWaitOutcome::Ready);
            }
            let state = self
                .offered_turn_state(workspace_id, session_id, turn_id)
                .await?;
            {
                let mut pending = self.rpc_pending_turns.lock();
                let Some(offer) = pending
                    .get_mut(&key)
                    .and_then(|list| list.front_mut())
                    .filter(|offer| offer.turn.turn_id == turn_id)
                else {
                    return Ok(OfferedWaitOutcome::Ready);
                };
                match state {
                    RpcTurnState::Queued => offer.seen_in_queue = true,
                    RpcTurnState::AwaitingHistory if !offer.seen_in_queue => {}
                    _ => return Ok(OfferedWaitOutcome::Ready),
                }
            }
            if !self.shutdown_token.is_cancelled()
                && self
                    .promote_first_queued(
                        workspace_id,
                        session_id,
                        is_roost,
                        slot,
                        skip_auto_promote.then_some(turn_id),
                    )
                    .await?
            {
                return Ok(OfferedWaitOutcome::PromotedQueued);
            }
            tokio::select! {
                _ = synced.changed() => {}
                _ = self.shutdown_token.cancelled() => return Ok(OfferedWaitOutcome::Ready),
                _ = &mut bound => return Ok(OfferedWaitOutcome::Ready),
            }
        }
    }

    /// A receipt or a terminal row can sync while this offer waits behind an
    /// active prompt. Recheck at consumption without holding the mailbox lock.
    pub(super) async fn take_next_rpc_pending_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        slot: &Arc<Mutex<SessionSlot>>,
        skip_auto_promote: bool,
    ) -> PortResult<RpcPendingTurnPick> {
        let key = (workspace_id.0.clone(), session_id.to_owned());
        loop {
            let Some((id, expires_at)) = self
                .rpc_pending_turns
                .lock()
                .get(&key)
                .and_then(|list| list.front())
                .map(|offer| (offer.turn.turn_id.clone(), offer.expires_at))
            else {
                return Ok(RpcPendingTurnPick::None);
            };
            if self
                .wait_for_offered_message(
                    workspace_id,
                    session_id,
                    &id,
                    is_roost,
                    slot,
                    skip_auto_promote,
                )
                .await?
                == OfferedWaitOutcome::PromotedQueued
            {
                return Ok(RpcPendingTurnPick::YieldToDrain);
            }
            let slot_stopped = self.shutdown_token.is_cancelled() || {
                let guard = slot.lock();
                guard.stopping || guard.ownership_lost || guard.state.is_archived()
            };
            if slot_stopped {
                return Ok(RpcPendingTurnPick::None);
            }
            let state = self
                .offered_turn_state(workspace_id, session_id, &id)
                .await?;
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
                return Ok(RpcPendingTurnPick::None);
            };
            let Some(offer) = head_opt else {
                continue;
            };
            if state == RpcTurnState::InHistory {
                return Ok(RpcPendingTurnPick::YieldToDrain);
            }
            if offer.seen_in_queue && state == RpcTurnState::AwaitingHistory {
                self.record_terminal_turn(workspace_id, session_id, &id, "canceled", false);
                continue;
            }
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
                return Ok(RpcPendingTurnPick::Offer(Box::new(offer)));
            }
        }
    }

    /// Puts back an offer whose sender nobody could confirm. It still lapses on time.
    pub(super) fn return_rpc_offer(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        offer: RpcOffer,
    ) {
        self.rpc_pending_turns
            .lock()
            .entry((workspace_id.0.clone(), session_id.to_owned()))
            .or_default()
            .push_front(offer);
    }

    pub(crate) fn unpause_session_inbox(&self, workspace_id: &WorkspaceId, session_id: &str) {
        let key = (workspace_id.0.clone(), session_id.to_owned());
        let mut was_paused = false;
        if let Some(slot) = self.slots.lock().get(&key).cloned() {
            let mut guard = slot.lock();
            if guard.state.inbox.paused {
                guard.state.inbox.paused = false;
                was_paused = true;
            }
        }
        if crate::loro_cancel::clear_pause_inbox_and_mq(&self.deps, workspace_id, session_id)
            || was_paused
        {
            crate::loro_session_lifecycle::notify_supervisor_wake(
                &self.supervisor_wake,
                workspace_id,
            );
        }
    }

    #[cfg(test)]
    pub(crate) fn offer_rpc_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn: LoroPendingUserTurn,
    ) -> PortResult<String> {
        self.offer_rpc_turn_with_verification(
            workspace_id,
            session_id,
            turn,
            None,
            OfferAuthority::Unverified,
        )
    }

    pub(crate) fn offer_rpc_turn_with_verification(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn: LoroPendingUserTurn,
        input_origin: Option<&str>,
        authority: OfferAuthority,
    ) -> PortResult<String> {
        let turn_id_for_log = turn.turn_id.clone();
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
            if input_origin == Some("human") {
                self.unpause_session_inbox(workspace_id, session_id);
            }
            return Ok("duplicate".to_owned());
        }
        let disposition =
            match self
                .data_plane
                .rpc_turn_state(workspace_id, session_id, &turn.turn_id)?
            {
                RpcTurnState::Retired => return Ok("already-terminal".to_owned()),
                RpcTurnState::InHistory => "duplicate",
                state @ (RpcTurnState::Queued | RpcTurnState::AwaitingHistory) => {
                    let seen_in_queue = state == RpcTurnState::Queued;
                    let now = self.deps.clock.now_epoch_ms().as_u64();
                    let mut map = self.rpc_pending_turns.lock();
                    map.retain(|_, list| {
                        list.retain(|o| o.expires_at > now);
                        !list.is_empty()
                    });
                    let list = map.entry(key).or_default();
                    if let Some(existing) = list.iter_mut().find(|o| o.turn.turn_id == turn.turn_id)
                    {
                        existing.seen_in_queue |= seen_in_queue;
                        "duplicate"
                    } else {
                        let accept_seq = self
                            .rpc_offer_seq
                            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                            + 1;
                        list.push_back(RpcOffer {
                            turn,
                            seen_in_queue,
                            expires_at: now.saturating_add(OFFER_LIFETIME_MS),
                            accept_seq,
                            authority,
                        });
                        "accepted"
                    }
                }
            };
        if input_origin == Some("human") && matches!(disposition, "accepted" | "duplicate") {
            self.unpause_session_inbox(workspace_id, session_id);
        }
        self.wake_history_sync_slot(workspace_id, session_id);
        self.schedule_session_drain(workspace_id.clone(), session_id.to_owned());
        if disposition == "accepted" {
            self.current_tonbo_hold().mark_activity("rpc-user-turn");
        }
        lody_telemetry::tracing::debug!(
            target: "lody_diagnostics::pipeline",
            stage = "runner_offer",
            session_id = %session_id,
            input_id = %turn_id_for_log,
            disposition,
            input_origin = input_origin.unwrap_or(""),
            "pipeline stage"
        );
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
