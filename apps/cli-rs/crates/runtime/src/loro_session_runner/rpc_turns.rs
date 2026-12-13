use super::settlement::LoroTurnSettlement;
use super::{LoroSessionRunner, active_turn_id};
use crate::kernel_action_exec::dp_read_pending_turns;
use crate::loro_cancel::{CancelOutcome, persist_pause_inbox_and_mq, record_cancel_marker_seen};
use crate::loro_session_lifecycle::dp_read_session_meta_entry;
use lody_kernel::{SessionPhase, TurnOutcome, turn_id_matches_target};
use lody_ports::{
    DataPlaneRoom, LoroPendingUserTurn, LoroSessionDocMutation, PortError, PortErrorKind,
    PortResult, RpcTurnState, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::PathBuf;

// Match the TS watcher. Offers may arrive even before their session metadata.
const OFFER_LIFETIME_MS: u64 = 10 * 60_000;
const MAX_TRACKED_TURNS_PER_SESSION: usize = 256;

pub(super) struct RpcOffer {
    turn: LoroPendingUserTurn,
    expires_at: u64,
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

    pub(super) fn clear_all_rpc_pending_turns(&self, workspace_id: &str, session_id: &str) {
        self.rpc_pending_turns
            .lock()
            .remove(&(workspace_id.to_string(), session_id.to_string()));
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
        {
            let mut guard = slot.lock();
            guard.interrupt_cancel = !resolved.pause_inbox;
            if resolved.pause_inbox {
                guard.state.inbox.paused = true;
            }
        }
        if resolved.pause_inbox {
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

    pub(super) async fn repair_late_settled_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        status: &'static str,
        is_roost: bool,
    ) {
        let dp = std::sync::Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        let tid = turn_id.to_string();
        let st = status.to_string();
        if let Ok(res) = tokio::task::spawn_blocking(move || {
            dp.mutate_loro_session_doc(
                &ws,
                &sid,
                is_roost,
                &LoroSessionDocMutation::SetUserTurnStatus {
                    turn_id: tid,
                    status: st,
                    mark_read: true,
                },
            )
        })
        .await
        {
            res.log_warn_if_err("loro_runner.repair_late_settled_turn");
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
        let mut paused_workspaces = Vec::new();
        let applied = self
            .cancel_pending_or_queued_target(
                workspace_id,
                session_id,
                req_tid,
                pause_inbox,
                &mut paused_workspaces,
            )
            .await;
        for ws in &paused_workspaces {
            persist_pause_inbox_and_mq(&self.deps, ws, session_id);
        }
        CancelOutcome {
            applied,
            paused_inbox: !paused_workspaces.is_empty(),
        }
    }

    pub(super) async fn cancel_pending_or_queued_target(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        target_turn_id: &str,
        pause_inbox: bool,
        paused_workspaces: &mut Vec<WorkspaceId>,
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
                pause_inbox,
                "Turn cancelled before start",
            ));
        }
        if pause_inbox && !paused_workspaces.iter().any(|w| w == workspace_id) {
            paused_workspaces.push(workspace_id.clone());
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
                        list.push_back(RpcOffer {
                            turn,
                            expires_at: now.saturating_add(OFFER_LIFETIME_MS),
                        });
                        "accepted"
                    }
                }
            };
        self.schedule_session_drain(workspace_id.clone(), session_id.to_owned());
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
