//! In-memory tracked session state and bounded subscription store for `WorkspaceSessionCoordinator`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use lody_mobile_projection::roost_history::RawRoostTurn;
use lody_mobile_projection::{RoostHistorySyncState, SessionProjectionTracker, SteerReceipt};
use lody_ports::SessionId;
use serde_json::Value;
use tokio::task::JoinHandle;

use super::MAX_BACKGROUND_SESSION_SYNCS;
use crate::session_sync_recovery::{
    EmissionEdgeSignature, HaltSource, RoostWindowMergeOutcome, WorkspaceE2eeHalt,
    merge_latest_roost_turns_into,
};
use crate::session_sync_roost::{RoostVisiblePage, healthy_roost_sync_state};

pub(super) struct TrackedSession {
    pub(super) tracker: SessionProjectionTracker,
    pub(super) doc_value: Option<Value>,
    pub(super) display: super::history::DisplayCache,
    pub(super) roost_turns: Vec<RawRoostTurn>,
    pub(super) roost_has_more: Option<bool>,
    pub(super) roost_oldest_cursor: Option<String>,
    pub(super) roost_window_gen: u64,
    pub(super) halt_gen: u64,
    pub(super) e2ee_halted: bool,
    pub(super) halt_source: Option<HaltSource>,
    pub(super) write_blocked_by_e2ee: bool,
    pub(super) roost_loading: bool,
    pub(super) roost_sync_state: RoostHistorySyncState,
    pub(super) suppressed_turn_ids: HashSet<String>,
    pub(super) authoritative_primary_by_business_id: HashMap<String, String>,
    pub(super) roost_total_billable_user_turns: Option<usize>,
    pub(super) last_known_user_mcp_server_ids: Option<Vec<String>>,
    pub(super) last_applied_roost_watermark: Option<u64>,
    pub(super) last_attempted_epoch: u64,
    pub(super) recovery_backoff_step: u32,
    pub(super) history_start: Option<u64>,
    pub(super) history_anchor_id: Option<String>,
    pub(super) synced: bool,
    pub(super) status: String,
    pub(super) reason: Option<String>,
    pub(super) presence_entries: Vec<(String, Value)>,
    pub(super) presence_expiry: tokio::sync::watch::Sender<Option<u64>>,
    pub(super) last_edge_sig: Option<EmissionEdgeSignature>,
    pub(super) has_published: bool,
    pub(super) dirty: bool,
    pub(super) pending_since_ms: Option<u64>,
    pub(super) last_publish_ms: Option<u64>,
    pub(super) is_working: bool,
    pub(super) steer_receipts: HashMap<String, SteerReceipt>,
    pub(super) rpc_delivered_turns: HashSet<String>,
    pub(super) uncertain_inputs: HashSet<String>,
    // Device-local edit authorization. Never import another editor's lease from the document.
    pub(super) queue_leases: HashMap<String, String>,
    pub(super) order_seq: u64,
    pub(super) tasks: Vec<JoinHandle<()>>,
    pub(super) flush_task: Option<JoinHandle<()>>,
}

impl TrackedSession {
    // A refresh and the live observer can finish in either order. Check the
    // cursor under the session lock before replacing any turns or index state.
    pub(super) fn merge_roost_head(&mut self, page: RoostVisiblePage, cursor: Option<u64>) -> bool {
        if !page.non_empty {
            return false;
        }
        if let Some(cur) = cursor {
            if self
                .last_applied_roost_watermark
                .is_some_and(|applied| cur < applied)
            {
                return false;
            }
            self.last_applied_roost_watermark = Some(cur);
        }
        // A mixed history uses Roost identities. The observer reloads any
        // compact Loro rows before the first non-empty Roost page is published.
        self.display.indexed = false;
        let outcome = merge_latest_roost_turns_into(&mut self.roost_turns, page.turns);
        match outcome {
            RoostWindowMergeOutcome::Extended => {
                if self.roost_oldest_cursor.is_none() {
                    self.roost_has_more = Some(page.has_more);
                    self.roost_oldest_cursor = page.oldest_cursor;
                }
                self.authoritative_primary_by_business_id
                    .extend(page.authoritative_primary_by_business_id);
            }
            RoostWindowMergeOutcome::DiscontinuousReset | RoostWindowMergeOutcome::Subsumed => {
                if matches!(outcome, RoostWindowMergeOutcome::DiscontinuousReset)
                    || self.roost_oldest_cursor != page.oldest_cursor
                {
                    self.roost_window_gen = self.roost_window_gen.wrapping_add(1);
                }
                self.roost_has_more = Some(page.has_more);
                self.roost_oldest_cursor = page.oldest_cursor;
                self.authoritative_primary_by_business_id =
                    page.authoritative_primary_by_business_id;
            }
        }
        self.suppressed_turn_ids = page.suppressed_turn_ids;
        true
    }

    pub(super) fn new(
        order_seq: u64,
        history_start: Option<u64>,
        history_anchor_id: Option<String>,
        read_only_role: bool,
    ) -> Self {
        Self {
            tracker: SessionProjectionTracker::new(),
            doc_value: None,
            display: Default::default(),
            roost_turns: Vec::new(),
            roost_has_more: None,
            roost_oldest_cursor: None,
            roost_window_gen: 0,
            halt_gen: 0,
            e2ee_halted: false,
            halt_source: None,
            write_blocked_by_e2ee: false,
            roost_loading: false,
            roost_sync_state: healthy_roost_sync_state(false, read_only_role),
            suppressed_turn_ids: HashSet::new(),
            authoritative_primary_by_business_id: HashMap::new(),
            roost_total_billable_user_turns: None,
            last_known_user_mcp_server_ids: None,
            last_applied_roost_watermark: None,
            last_attempted_epoch: 0,
            recovery_backoff_step: 0,
            history_start,
            history_anchor_id,
            synced: false,
            status: "syncing".to_string(),
            reason: None,
            presence_entries: Vec::new(),
            presence_expiry: tokio::sync::watch::channel(None).0,
            last_edge_sig: None,
            has_published: false,
            dirty: false,
            pending_since_ms: None,
            last_publish_ms: None,
            is_working: false,
            steer_receipts: HashMap::new(),
            rpc_delivered_turns: HashSet::new(),
            uncertain_inputs: HashSet::new(),
            queue_leases: HashMap::new(),
            order_seq,
            tasks: Vec::new(),
            flush_task: None,
        }
    }

    pub(super) fn take_tasks(&mut self) -> Vec<JoinHandle<()>> {
        let mut drained = std::mem::take(&mut self.tasks);
        if let Some(flush) = self.flush_task.take() {
            drained.push(flush);
        }
        drained
    }

    pub(super) fn abort_tasks(&mut self) {
        for task in self.take_tasks() {
            task.abort();
        }
    }
}

#[derive(Default)]
pub(super) struct WorkspaceSessionStore {
    pub(super) current: Option<SessionId>,
    pub(super) reserved: BTreeSet<SessionId>,
    pub(super) sessions: BTreeMap<SessionId, TrackedSession>,
    pub(super) next_order_seq: u64,
    pub(super) last_subscriptions_sig: Option<(Vec<String>, Vec<String>)>,
    pub(super) workspace_e2ee_halt: Option<WorkspaceE2eeHalt>,
}

impl WorkspaceSessionStore {
    pub(super) fn bump_order(&mut self) -> u64 {
        self.next_order_seq = self.next_order_seq.saturating_add(1);
        self.next_order_seq
    }

    pub(super) fn subscription_lists(&self) -> (Vec<String>, Vec<String>) {
        let mut ordered_retained: Vec<(&SessionId, &TrackedSession)> =
            self.sessions.iter().collect();
        ordered_retained.sort_by_key(|(_, s)| s.order_seq);

        let mut ids: Vec<String> = Vec::with_capacity(ordered_retained.len());
        if let Some(ref cur) = self.current
            && self.sessions.contains_key(cur)
        {
            ids.push(cur.0.clone());
        }
        for (sid, _) in ordered_retained {
            if self.current.as_ref() != Some(sid) {
                ids.push(sid.0.clone());
            }
        }
        let reserved: Vec<String> = self.reserved.iter().map(|s| s.0.clone()).collect();
        (ids, reserved)
    }

    pub(super) fn trim_background_retained(&mut self) -> Vec<SessionId> {
        let mut evicted = Vec::new();

        // First evict idle, already-synced, non-current, non-reserved sessions (matches `session.ts:trimSessions`).
        let idle_candidates: Vec<SessionId> = self
            .sessions
            .iter()
            .filter(|(sid, st)| {
                self.current.as_ref() != Some(*sid)
                    && !self.reserved.contains(*sid)
                    && st.synced
                    && !st.is_working
            })
            .map(|(sid, _)| sid.clone())
            .collect();
        for sid in idle_candidates {
            if let Some(mut removed) = self.sessions.remove(&sid) {
                removed.abort_tasks();
                evicted.push(sid);
            }
        }

        // Enforce bounded capacity (`MAX_BACKGROUND_SESSION_SYNCS`) over remaining non-current, non-reserved sessions.
        let mut background: Vec<(SessionId, u64)> = self
            .sessions
            .iter()
            .filter(|(sid, _)| self.current.as_ref() != Some(*sid) && !self.reserved.contains(*sid))
            .map(|(sid, st)| (sid.clone(), st.order_seq))
            .collect();
        if background.len() > MAX_BACKGROUND_SESSION_SYNCS {
            background.sort_by_key(|(_, order)| *order);
            let drop_count = background.len() - MAX_BACKGROUND_SESSION_SYNCS;
            for (sid, _) in background.into_iter().take(drop_count) {
                if let Some(mut removed) = self.sessions.remove(&sid) {
                    removed.abort_tasks();
                    evicted.push(sid);
                }
            }
        }

        evicted
    }
}
