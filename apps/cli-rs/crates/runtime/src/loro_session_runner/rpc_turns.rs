use super::{LoroSessionRunner, active_turn_id};
use lody_kernel::{SessionPhase, TurnOutcome};
use lody_ports::{
    LoroPendingUserTurn, PortError, PortErrorKind, PortResult, RpcTurnState, WorkspaceId,
};
use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;

// Match the TS watcher. Offers may arrive even before their session metadata.
const OFFER_LIFETIME_MS: u64 = 10 * 60_000;

pub(super) struct RpcOffer {
    turn: LoroPendingUserTurn,
    expires_at: u64,
}

pub(super) type RpcPendingTurnMap = BTreeMap<(String, String), VecDeque<RpcOffer>>;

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
            let mut map = self.rpc_pending_turns.lock();
            let Some(list) = map.get_mut(&key) else {
                return Ok(None);
            };
            if !list
                .front()
                .is_some_and(|o| o.turn.turn_id == id && o.expires_at == expires_at)
            {
                continue;
            }
            let offer = list.pop_front();
            if list.is_empty() {
                map.remove(&key);
            }
            if state == RpcTurnState::AwaitingHistory
                && expires_at > self.deps.clock.now_epoch_ms().as_u64()
            {
                return Ok(offer.map(|o| o.turn));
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
            if meta.machine_id != self.deps.machine_id.0 || meta.is_archived {
                return Ok("not-owned".to_owned());
            }
            if meta.last_handled_user_msg_id.as_deref() == Some(&turn.turn_id) {
                return Ok("already-terminal".to_owned());
            }
        }
        let key = (workspace_id.0.clone(), session_id.to_owned());
        let slot = self.slots.lock().get(&key).cloned();
        if slot.is_some_and(|s| active_turn_id(&s.lock().state) == Some(&turn.turn_id)) {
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
