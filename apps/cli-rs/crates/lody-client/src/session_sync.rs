use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, merge_loro_and_roost_entries,
    reconstruct_roost_entries_with_options,
};
use lody_mobile_projection::session::session_presence_with_expiry;
use lody_mobile_projection::{
    DEFAULT_ROOST_WINDOW, ItemDetailParams, ItemDetailResult, LoadOlderSessionParams,
    MachinePresence, OpenSessionParams, RestoreSessionSubscriptionsParams, RoostHistorySyncState,
    SessionCacheEventPayload, SessionEventPayload, SessionLiveStatusBanner,
    SessionLiveStatusParams, SessionLiveStatusResult, SessionProjectionInput,
    SessionProjectionOutput, SessionProjectionTracker, SessionSubscriptionsEventPayload,
    SteerReceipt, build_item_detail_with_options, inspect_session_live_status,
    next_older_window_start, project_session_snapshot, resolve_session_presence_detail,
    session_cache_event_envelope, session_event_envelope, session_subscriptions_envelope,
};
use lody_ports::{
    ClockPort, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{RemoteStatus, RepoError, RoostQuery, TxId, WireValue};
use loro_repo_client::{ClientError, Namespace, Observed, ReadMode};
use parking_lot::{Mutex, RwLock};
use serde_json::{Map, Value};
use tokio::sync::Semaphore;
use tokio::task::{JoinHandle, JoinSet};
use tokio_util::sync::CancellationToken;

use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
use crate::error::map_client_err;
use crate::event_bus::ClientEventBus;
use crate::port::{ClientEventKind, WorkspaceRolePolicy};
use crate::rooms::{
    json_from_wire_value, session_doc, session_presence_room, session_roost_id,
    wire_path_from_segments,
};
use crate::roost_index_client::read_roost_event_cursor;
use crate::rpc::roost_access::{
    CustodyVerdict, RoostReadSync, find_latest_roost_user_turn, is_roost_session,
    resolve_e2ee_custody_state,
};
pub(crate) use crate::session_sync_recovery::SessionSyncHub;
use crate::session_sync_recovery::{
    HaltGateSnapshot, HaltSource, MAX_BACKGROUND_RECOVERY_PERMITS, NamespaceOpenMeta,
    RecoveryWaiterGuard, RefreshPriority, RoostWindowMergeOutcome, SessionRefreshGate,
    SessionRoomPullOutcome, WorkspaceE2eeHalt, doc_has_meaningful_data,
    doc_or_roost_is_working_quick, evaluate_session_recovery_trigger, extract_context_window_usage,
    extract_mcp_server_ids_from_entry, merge_latest_roost_turns_into, parse_roost_obs_cursor_value,
    prepend_older_roost_turns_into, pull_session_rooms_with_catchup,
    refused_sync_state_for_auth_error, run_remote_status_observer,
    try_drain_and_clear_unconfirmed_uploads,
};
use crate::session_sync_roost::{
    RoostReadError, collect_roost_paging_seeds, e2ee_sealing_is_held, healthy_roost_sync_state,
    read_visible_roost_page,
};

pub(crate) const MAX_BACKGROUND_SESSION_SYNCS: usize = 3;
pub(crate) const STREAM_COALESCE_MS: u64 = 120;
const BACKGROUND_COALESCE_MS: u64 = 500;

#[derive(Debug, Clone, PartialEq, Eq)]
struct EmissionEdgeSignature {
    status: String,
    send_ready: Option<bool>,
    control_ready: Option<bool>,
    awaiting_user_since: Option<i64>,
    live_status: Option<SessionLiveStatusBanner>,
    is_working: bool,
    history_sync_phase: Option<String>,
    history_sync_write_blocked: Option<bool>,
}

pub(crate) struct TrackedSession {
    tracker: SessionProjectionTracker,
    pub(crate) doc_value: Option<Value>,
    pub(crate) roost_turns: Vec<RawRoostTurn>,
    roost_has_more: Option<bool>,
    roost_oldest_cursor: Option<String>,
    roost_window_gen: u64,
    halt_gen: u64,
    pub(crate) e2ee_halted: bool,
    halt_source: Option<HaltSource>,
    write_blocked_by_e2ee: bool,
    roost_loading: bool,
    pub(crate) roost_sync_state: RoostHistorySyncState,
    suppressed_turn_ids: HashSet<String>,
    authoritative_primary_by_business_id: HashMap<String, String>,
    roost_total_billable_user_turns: Option<usize>,
    last_known_user_mcp_server_ids: Option<Vec<String>>,
    last_applied_roost_watermark: Option<u64>,
    last_attempted_epoch: u64,
    recovery_backoff_step: u32,
    history_start: Option<u64>,
    history_anchor_id: Option<String>,
    pub(crate) synced: bool,
    status: String,
    reason: Option<String>,
    presence_entries: Vec<(String, Value)>,
    presence_expiry: tokio::sync::watch::Sender<Option<u64>>,
    last_edge_sig: Option<EmissionEdgeSignature>,
    has_published: bool,
    pub(crate) dirty: bool,
    pending_since_ms: Option<u64>,
    last_publish_ms: Option<u64>,
    is_working: bool,
    pub(crate) billable_turn_count: Option<usize>,
    pub(crate) steer_receipts: HashMap<String, SteerReceipt>,
    pub(crate) rpc_delivered_turns: HashSet<String>,
    pub(crate) uncertain_inputs: HashSet<String>,
    order_seq: u64,
    pub(crate) tasks: Vec<JoinHandle<()>>,
    flush_task: Option<JoinHandle<()>>,
}

impl TrackedSession {
    pub(crate) fn new(
        order_seq: u64,
        history_start: Option<u64>,
        history_anchor_id: Option<String>,
        read_only_role: bool,
    ) -> Self {
        Self {
            tracker: SessionProjectionTracker::new(),
            doc_value: None,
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
            billable_turn_count: None,
            steer_receipts: HashMap::new(),
            rpc_delivered_turns: HashSet::new(),
            uncertain_inputs: HashSet::new(),
            order_seq,
            tasks: Vec::new(),
            flush_task: None,
        }
    }

    fn take_tasks(&mut self) -> Vec<JoinHandle<()>> {
        let mut drained = std::mem::take(&mut self.tasks);
        if let Some(flush) = self.flush_task.take() {
            drained.push(flush);
        }
        drained
    }

    fn abort_tasks(&mut self) {
        for task in self.take_tasks() {
            task.abort();
        }
    }
}

#[derive(Default)]
pub(crate) struct WorkspaceSessionStore {
    current: Option<SessionId>,
    reserved: BTreeSet<SessionId>,
    pub(crate) sessions: BTreeMap<SessionId, TrackedSession>,
    next_order_seq: u64,
    last_subscriptions_sig: Option<(Vec<String>, Vec<String>)>,
    pub(crate) workspace_e2ee_halt: Option<WorkspaceE2eeHalt>,
}

impl WorkspaceSessionStore {
    fn bump_order(&mut self) -> u64 {
        self.next_order_seq = self.next_order_seq.saturating_add(1);
        self.next_order_seq
    }

    fn subscription_lists(&self) -> (Vec<String>, Vec<String>) {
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

    fn trim_background_retained(&mut self) -> Vec<SessionId> {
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

pub(crate) struct WorkspaceSessionCoordinator {
    pub(crate) workspace_id: WorkspaceId,
    pub(crate) ns: RwLock<(Namespace, NamespaceOpenMeta)>,
    clock: Arc<dyn ClockPort>,
    event_bus: Arc<ClientEventBus>,
    pub(crate) e2ee_engine: Arc<dyn ClientE2eeEngine>,
    role_policies: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>,
    default_role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
    runtime_gen: Arc<Mutex<u64>>,
    pub(crate) catalog_coord: RwLock<Option<Arc<WorkspaceCatalogCoordinator>>>,
    pub(crate) remote_configured: AtomicBool,
    pub(crate) ns_gen: AtomicU64,
    pub(crate) workspace_halt_gen: AtomicU64,
    remote_recovery_epoch: AtomicU64,
    pub(crate) local_owner_hex: RwLock<Option<String>>,
    workspace_cancel: CancellationToken,
    pub(crate) namespace_cancel: Mutex<CancellationToken>,
    pub(crate) remote_status_task: Mutex<Option<JoinHandle<()>>>,
    pub(crate) recovery_tasks: Mutex<JoinSet<()>>,
    pub(crate) store: Mutex<WorkspaceSessionStore>,
    session_refresh_locks: Mutex<HashMap<SessionId, Arc<SessionRefreshGate>>>,
    background_recovery_permits: Arc<Semaphore>,
    in_flight_roost_uploads: Mutex<HashMap<SessionId, HashSet<String>>>,
    stopped_receive_halted: Arc<Mutex<HashSet<WorkspaceId>>>,
}

impl WorkspaceSessionCoordinator {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        workspace_id: WorkspaceId,
        ns: Namespace,
        ns_meta: NamespaceOpenMeta,
        clock: Arc<dyn ClockPort>,
        event_bus: Arc<ClientEventBus>,
        e2ee_engine: Arc<dyn ClientE2eeEngine>,
        role_policies: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>,
        default_role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
        runtime_gen: Arc<Mutex<u64>>,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
        remote_configured: bool,
        stopped_receive_halted: Arc<Mutex<HashSet<WorkspaceId>>>,
    ) -> Arc<Self> {
        let workspace_cancel = CancellationToken::new();
        let initial_ns_cancel = workspace_cancel.child_token();
        let mut initial_store = WorkspaceSessionStore::default();
        if ns.is_receive_halted() {
            initial_store.workspace_e2ee_halt =
                Some(WorkspaceE2eeHalt::receive_halted_placeholder());
        }
        let coord = Arc::new(Self {
            workspace_id,
            ns: RwLock::new((ns, ns_meta)),
            clock,
            event_bus,
            e2ee_engine,
            role_policies,
            default_role_policy,
            runtime_gen,
            catalog_coord: RwLock::new(catalog_coord),
            remote_configured: AtomicBool::new(remote_configured),
            ns_gen: AtomicU64::new(0),
            workspace_halt_gen: AtomicU64::new(0),
            remote_recovery_epoch: AtomicU64::new(0),
            local_owner_hex: RwLock::new(None),
            workspace_cancel,
            namespace_cancel: Mutex::new(initial_ns_cancel),
            remote_status_task: Mutex::new(None),
            recovery_tasks: Mutex::new(JoinSet::new()),
            store: Mutex::new(initial_store),
            session_refresh_locks: Mutex::new(HashMap::new()),
            background_recovery_permits: Arc::new(Semaphore::new(MAX_BACKGROUND_RECOVERY_PERMITS)),
            in_flight_roost_uploads: Mutex::new(HashMap::new()),
            stopped_receive_halted,
        });
        coord.spawn_remote_status_observer();
        coord
    }

    pub(crate) fn workspace_id(&self) -> &WorkspaceId {
        &self.workspace_id
    }

    pub(crate) fn current_remote_recovery_epoch(&self) -> u64 {
        self.remote_recovery_epoch.load(Ordering::Acquire)
    }

    pub(crate) fn bump_remote_recovery_epoch(&self) -> u64 {
        self.remote_recovery_epoch
            .fetch_add(1, Ordering::AcqRel)
            .saturating_add(1)
    }

    fn current_namespace_cancel(&self) -> CancellationToken {
        self.namespace_cancel.lock().clone()
    }

    pub(crate) fn rotate_namespace_cancel(&self) -> CancellationToken {
        let mut guard = self.namespace_cancel.lock();
        guard.cancel();
        let next = self.workspace_cancel.child_token();
        *guard = next.clone();
        next
    }

    fn session_refresh_gate(&self, session_id: &SessionId) -> Arc<SessionRefreshGate> {
        let mut gates = self.session_refresh_locks.lock();
        Arc::clone(
            gates
                .entry(session_id.clone())
                .or_insert_with(|| Arc::new(SessionRefreshGate::new())),
        )
    }

    fn prune_session_refresh_gates(&self, evicted: &[SessionId]) {
        if evicted.is_empty() {
            return;
        }
        let mut gates = self.session_refresh_locks.lock();
        let mut in_flight = self.in_flight_roost_uploads.lock();
        for sid in evicted {
            gates.remove(sid);
            in_flight.remove(sid);
        }
    }

    pub(crate) fn mark_roost_upload_in_flight(
        &self,
        session_id: &SessionId,
        physical_turn_id: &str,
    ) {
        self.in_flight_roost_uploads
            .lock()
            .entry(session_id.clone())
            .or_default()
            .insert(physical_turn_id.to_ascii_lowercase());
    }

    pub(crate) fn unmark_roost_upload_in_flight(
        &self,
        session_id: &SessionId,
        physical_turn_id: &str,
    ) {
        let mut map = self.in_flight_roost_uploads.lock();
        if let Some(set) = map.get_mut(session_id) {
            set.remove(&physical_turn_id.to_ascii_lowercase());
            if set.is_empty() {
                map.remove(session_id);
            }
        }
    }

    pub(crate) fn in_flight_uploads_for(&self, session_id: &SessionId) -> HashSet<String> {
        self.in_flight_roost_uploads
            .lock()
            .get(session_id)
            .cloned()
            .unwrap_or_default()
    }

    pub(crate) fn is_remote_configured(&self) -> bool {
        self.remote_configured.load(Ordering::Acquire)
    }

    pub(crate) fn is_workspace_receive_halted(&self) -> bool {
        if self.is_ns_receive_halted() {
            return true;
        }
        self.store
            .lock()
            .workspace_e2ee_halt
            .as_ref()
            .is_some_and(|halt| {
                halt.source == HaltSource::ReceiveHalted || halt.reason == "e2ee_upgrade_required"
            })
    }

    pub(crate) fn is_ns_receive_halted(&self) -> bool {
        self.ns.read().0.is_receive_halted()
    }

    pub(crate) fn workspace_e2ee_halt_snapshot(&self) -> Option<WorkspaceE2eeHalt> {
        self.store.lock().workspace_e2ee_halt.clone()
    }

    pub(crate) fn is_encrypted_workspace(&self) -> bool {
        matches!(
            self.e2ee_engine.workspace_security_mode(&self.workspace_id),
            WorkspaceSecurityMode::Encrypted { .. }
        )
    }

    pub(crate) fn roost_projection_options(&self) -> RoostProjectionOptions {
        RoostProjectionOptions {
            encrypted: self.is_encrypted_workspace(),
            local_owner_hex: self.local_owner_hex.read().clone(),
            ..Default::default()
        }
    }

    fn roost_projection_options_for_state(&self, st: &TrackedSession) -> RoostProjectionOptions {
        RoostProjectionOptions {
            encrypted: self.is_encrypted_workspace(),
            local_owner_hex: self.local_owner_hex.read().clone(),
            suppressed_turn_ids: st.suppressed_turn_ids.clone(),
            authoritative_primary_by_business_id: (!st
                .authoritative_primary_by_business_id
                .is_empty())
            .then(|| st.authoritative_primary_by_business_id.clone()),
        }
    }

    pub(crate) fn roost_projection_options_for(
        &self,
        session_id: &SessionId,
    ) -> RoostProjectionOptions {
        let store = self.store.lock();
        if let Some(st) = store.sessions.get(session_id) {
            self.roost_projection_options_for_state(st)
        } else {
            self.roost_projection_options()
        }
    }

    pub(crate) async fn ensure_local_owner_hex(&self) {
        if !self.is_encrypted_workspace() || self.local_owner_hex.read().is_some() {
            return;
        }
        let halt_gen = self.workspace_halt_gen.load(Ordering::Acquire);
        if let Ok(reply) = self
            .e2ee_engine
            .execute_s5_rpc(
                crate::e2ee_runtime::ROOST_WRITER_SEED,
                serde_json::json!({}),
            )
            .await
            && let Some(seed_b64) = reply
                .get("seedB64")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            && let Ok(owner_hex) = crate::rpc::derive_owner_hex_from_seed(seed_b64)
        {
            // Fence against concurrent `halt_for_logout` / `halt_for_e2ee` so an in-flight
            // foreground refresh cannot write a stale/deleted owner key back after logout.
            let mut slot = self.local_owner_hex.write();
            if self.workspace_halt_gen.load(Ordering::Acquire) == halt_gen {
                *slot = Some(owner_hex);
            }
        }
    }

    pub(crate) fn collect_sessions_to_recover_on_remote_status(
        &self,
        statuses: &[RemoteStatus],
        armed_sessions: &mut HashSet<SessionId>,
        current_epoch: u64,
    ) -> Vec<(SessionId, Duration)> {
        if self.is_ns_receive_halted() {
            armed_sessions.clear();
            return Vec::new();
        }
        let mut store = self.store.lock();
        if store.workspace_e2ee_halt.is_some() {
            armed_sessions.clear();
            return Vec::new();
        }
        let tracked_keys: HashSet<SessionId> = store.sessions.keys().cloned().collect();
        armed_sessions.retain(|sid| tracked_keys.contains(sid));
        let mut ready = Vec::new();
        for (sid, st) in &mut store.sessions {
            if let Some(delay) = evaluate_session_recovery_trigger(
                &self.workspace_id,
                sid,
                statuses,
                armed_sessions,
                st.e2ee_halted,
                &st.roost_sync_state.phase,
                &mut st.last_attempted_epoch,
                &mut st.recovery_backoff_step,
                current_epoch,
            ) {
                ready.push((sid.clone(), delay));
            }
        }
        ready
    }

    pub(crate) fn clear_session_refresh_waiters(&self) {
        let gates = self.session_refresh_locks.lock();
        for gate in gates.values() {
            gate.clear_waiter();
        }
    }

    pub(crate) fn spawn_recovery_task(
        self: &Arc<Self>,
        sid: SessionId,
        delay: Duration,
        cancel: CancellationToken,
    ) {
        if cancel.is_cancelled()
            || self.workspace_cancel.is_cancelled()
            || tokio::runtime::Handle::try_current().is_err()
        {
            return;
        }
        let gate = self.session_refresh_gate(&sid);
        gate.mark_dirty(true);
        let Some(waiter_token) = gate.try_claim_waiter() else {
            return;
        };
        let coord = Arc::clone(self);
        let mut set = self.recovery_tasks.lock();
        if cancel.is_cancelled() || self.workspace_cancel.is_cancelled() {
            gate.release_waiter(waiter_token);
            return;
        }
        while set.try_join_next().is_some() {}
        set.spawn(async move {
            let mut waiter_guard = RecoveryWaiterGuard::new(Arc::clone(&gate), waiter_token);
            if !delay.is_zero() {
                tokio::select! {
                    () = cancel.cancelled() => return,
                    () = tokio::time::sleep(delay) => {}
                }
            }
            if cancel.is_cancelled() {
                return;
            }
            let _bg_permit = tokio::select! {
                () = cancel.cancelled() => return,
                res = Arc::clone(&coord.background_recovery_permits).acquire_owned() => {
                    match res {
                        Ok(p) => p,
                        Err(_) => return,
                    }
                }
            };
            let _session_guard = tokio::select! {
                () = cancel.cancelled() => return,
                guard = gate.lock.lock() => guard,
            };
            waiter_guard.release_now();
            while let Some(next_pull) = gate.take_pending_for(true) {
                let stop = cancel.is_cancelled()
                    || coord.workspace_cancel.is_cancelled()
                    || coord.is_ns_receive_halted()
                    || {
                        let store = coord.store.lock();
                        store.workspace_e2ee_halt.is_some() || !store.sessions.contains_key(&sid)
                    };
                if stop {
                    break;
                }
                drop(coord.refresh_session_once(&sid, next_pull, true).await);
            }
        });
    }

    fn spawn_remote_status_observer(self: &Arc<Self>) {
        let prev = {
            let store = self.store.lock();
            let ns = self.ns.read().0.clone();
            let cancel = self.current_namespace_cancel();
            let mut remote_slot = self.remote_status_task.lock();
            let old = remote_slot.take();
            if ns.is_receive_halted()
                || store.workspace_e2ee_halt.is_some()
                || cancel.is_cancelled()
                || self.workspace_cancel.is_cancelled()
                || !self.remote_configured.load(Ordering::Acquire)
                || tokio::runtime::Handle::try_current().is_err()
            {
                old
            } else {
                let coord = Arc::clone(self);
                let handle = tokio::spawn(run_remote_status_observer(coord, ns, cancel));
                *remote_slot = Some(handle);
                old
            }
        };
        if let Some(task) = prev {
            task.abort();
        }
    }

    fn is_read_only_role(&self) -> bool {
        let policy = self
            .role_policies
            .read()
            .get(&self.workspace_id)
            .copied()
            .unwrap_or_else(|| *self.default_role_policy.read());
        policy == WorkspaceRolePolicy::ReadOnlyRole
    }

    pub(crate) fn namespace(&self) -> Namespace {
        self.ns.read().0.clone()
    }

    pub(crate) fn namespace_with_gen(&self) -> (Namespace, u64) {
        let guard = self.ns.read();
        let ns_gen = self.ns_gen.load(Ordering::Acquire);
        (guard.0.clone(), ns_gen)
    }

    pub(crate) fn namespace_if_matches(&self, expected: &NamespaceOpenMeta) -> Option<Namespace> {
        let guard = self.ns.read();
        (guard.1 == *expected).then(|| guard.0.clone())
    }

    /// All-direction namespace rebind (`false->true`, `true->false`, `true->true`, `false->false`)
    /// (`REQ-SYNC-04`): atomically cancels old namespace tasks, preserves `workspace_e2ee_halt` and
    /// `st.e2ee_halted`, drops old `Namespace`/handles outside locks, and rebinds observers only
    /// for non-halted sessions.
    pub(crate) fn replace_namespace(
        self: &Arc<Self>,
        ns: Namespace,
        ns_meta: NamespaceOpenMeta,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
        remote_configured: bool,
    ) {
        if self.workspace_cancel.is_cancelled() {
            return;
        }
        self.sync_receive_halted_state(Some(&ns));

        // Canonical lock order `store -> ns -> namespace_cancel / remote_status_task / recovery_tasks`:
        // atomically swap `self.ns` + `remote_configured`, rotate `namespace_cancel`, and drain
        // `st.tasks` & `remote_status_task` so concurrent observer spawns can NEVER pair `old_ns`
        // with `next_cancel`.
        let (
            next_cancel,
            prev_remote,
            old_ns,
            ns_is_halted,
            old_remote_task,
            mut old_recovery,
            drained_handles,
            non_halted_ids,
            recovery_ids,
            emit_offline_ids,
        ) = {
            let mut store = self.store.lock();
            let (old_ns, ns_is_halted) = {
                let mut ns_guard = self.ns.write();
                let halted = ns_guard.0.is_receive_halted() || ns.is_receive_halted();
                if halted {
                    ns.set_receive_halted(true);
                }
                let old = std::mem::replace(&mut *ns_guard, (ns, ns_meta)).0;
                self.ns_gen.fetch_add(1, Ordering::AcqRel);
                (old, halted)
            };
            let prev_remote = self
                .remote_configured
                .swap(remote_configured, Ordering::AcqRel);
            let next_cancel = self.rotate_namespace_cancel();
            let old_remote_task = self.remote_status_task.lock().take();
            let old_recovery = std::mem::take(&mut *self.recovery_tasks.lock());
            let ws_halted = store.workspace_e2ee_halt.is_some();
            let read_only = self.is_read_only_role();
            let mut handles = Vec::new();
            let mut rebind = Vec::new();
            let mut recover = Vec::new();
            let mut offline_emit = Vec::new();
            for (sid, st) in &mut store.sessions {
                handles.extend(st.take_tasks());
                st.last_applied_roost_watermark = None;
                if !ws_halted && !st.e2ee_halted {
                    rebind.push(sid.clone());
                    if remote_configured {
                        if st.roost_sync_state.phase == "retrying" || !st.synced {
                            recover.push(sid.clone());
                        }
                    } else {
                        st.roost_sync_state = healthy_roost_sync_state(
                            st.synced,
                            read_only || st.write_blocked_by_e2ee,
                        );
                        offline_emit.push(sid.clone());
                    }
                } else if !ws_halted && st.e2ee_halted && remote_configured {
                    recover.push(sid.clone());
                }
            }
            (
                next_cancel,
                prev_remote,
                old_ns,
                ns_is_halted,
                old_remote_task,
                old_recovery,
                handles,
                rebind,
                recover,
                offline_emit,
            )
        };

        // Abort all old handles and drop old Namespace strictly outside every mutex.
        if let Some(task) = old_remote_task {
            task.abort();
        }
        old_recovery.abort_all();
        drop(old_recovery);
        self.clear_session_refresh_waiters();
        for h in drained_handles {
            h.abort();
        }
        drop(old_ns);

        let still_halted = ns_is_halted && self.sync_receive_halted_from_ns();
        if catalog_coord.is_some() {
            *self.catalog_coord.write() = catalog_coord;
        }
        if still_halted {
            return;
        }

        self.spawn_remote_status_observer();
        for sid in &non_halted_ids {
            self.spawn_session_observers(sid);
        }

        if remote_configured {
            let mut targets = if !prev_remote {
                non_halted_ids
            } else {
                Vec::new()
            };
            for sid in recovery_ids {
                if !targets.contains(&sid) {
                    targets.push(sid);
                }
            }
            for sid in targets {
                self.spawn_recovery_task(sid, Duration::ZERO, next_cancel.clone());
            }
        } else if prev_remote {
            for sid in emit_offline_ids {
                self.schedule_session_emit(&sid, true);
            }
        }
    }

    fn current_gen(&self) -> u64 {
        *self.runtime_gen.lock()
    }

    fn emit_envelope(&self, envelope: &lody_mobile_projection::RuntimeEventEnvelope) {
        if let Ok(event_json) = envelope.to_json_string() {
            drop(self.event_bus.emit(ClientEventKind::Runtime { event_json }));
        }
    }

    fn emit_subscriptions_if_changed(&self, force: bool) {
        let generation = self.current_gen();
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let ws_name = self.workspace_id.0.clone();

        let payload_opt = {
            let mut store = self.store.lock();
            let lists = store.subscription_lists();
            if !force && store.last_subscriptions_sig.as_ref() == Some(&lists) {
                None
            } else {
                store.last_subscriptions_sig = Some(lists.clone());
                Some(SessionSubscriptionsEventPayload {
                    ids: lists.0,
                    reserved: lists.1,
                })
            }
        };

        if let Some(payload) = payload_opt
            && let Ok(env) =
                session_subscriptions_envelope(generation, Some(ws_name), Some(now_ms), &payload)
        {
            self.emit_envelope(&env);
        }
    }

    fn project_and_build_event(
        &self,
        session_id: &SessionId,
    ) -> Option<(
        lody_mobile_projection::RuntimeEventEnvelope,
        bool,
        Option<EmissionEdgeSignature>,
    )> {
        let generation = self.current_gen();
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let ws_name = self.workspace_id.0.clone();

        let catalog_coord = self.catalog_coord.read().clone();
        let session_meta = catalog_coord
            .as_ref()
            .and_then(|c| c.session_meta_fields(&session_id.0));
        let catalog_presence = catalog_coord
            .as_ref()
            .map(|c| c.presence_snapshot())
            .unwrap_or_default();

        let mut store = self.store.lock();
        let is_current = store.current.as_ref() == Some(session_id);
        let st = store.sessions.get_mut(session_id)?;
        let roost_options = self.roost_projection_options_for_state(st);
        let steer_receipts = st.steer_receipts.clone();
        let rpc_delivered = st.rpc_delivered_turns.clone();

        // Combine session room presence + workspace meta presence to derive liveStatus banner.
        let combined_presence: Vec<(&str, Option<&Value>)> = st
            .presence_entries
            .iter()
            .chain(catalog_presence.iter())
            .map(|(k, v)| (k.as_str(), Some(v)))
            .collect();
        let live = session_presence_with_expiry(combined_presence, &session_id.0, now_ms);
        let expiry = live.as_ref().map(|(_, expires)| *expires);
        st.presence_expiry.send_if_modified(|current| {
            if *current == expiry {
                return false;
            }
            *current = expiry;
            true
        });
        let presence_live_json = live.and_then(|(banner, _)| serde_json::to_value(banner).ok());

        let context_window = extract_context_window_usage(
            st.doc_value
                .as_ref()
                .and_then(|d| d.pointer("/session/contextWindowUsage")),
        )
        .or_else(|| {
            extract_context_window_usage(
                session_meta
                    .as_ref()
                    .and_then(|m| m.get("contextWindowUsage")),
            )
        });

        let history_sync = Some(st.roost_sync_state.clone());

        let model_id = session_meta
            .as_ref()
            .and_then(|m| m.get("lastModel"))
            .and_then(|lm| lm.get("modelId").or_else(|| lm.get("id")))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let model_label = session_meta
            .as_ref()
            .and_then(|m| m.get("lastModel"))
            .and_then(|lm| lm.get("modelLabel").or_else(|| lm.get("name")))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let output: SessionProjectionOutput = project_session_snapshot(
            &mut st.tracker,
            SessionProjectionInput {
                doc: st.doc_value.as_ref(),
                roost_turns: &st.roost_turns,
                roost_options,
                session_meta: session_meta.as_ref(),
                presence_live_status: presence_live_json.as_ref(),
                status: &st.status,
                reason: st.reason.as_deref(),
                synced: st.synced,
                history_loading: st.roost_loading,
                roost_has_more: st.roost_has_more,
                roost_total_billable_user_turns: st.roost_total_billable_user_turns,
                last_known_user_mcp_server_ids: st.last_known_user_mcp_server_ids.as_deref(),
                history_sync,
                history_start: st.history_start,
                history_anchor_id: st.history_anchor_id.as_deref(),
                steer_receipts: &steer_receipts,
                rpc_delivered_turns: &rpc_delivered,
                context_window,
                model_id,
                model_label,
            },
        );

        st.is_working = output.is_working;
        st.billable_turn_count = output.envelope.billable_turn_count;
        if st.history_anchor_id.is_none() {
            st.history_anchor_id = output.history_anchor_id.clone();
        }
        if st.roost_has_more.is_none() && st.history_start.is_none() {
            st.history_start = output.history_start;
        }

        let new_edge = EmissionEdgeSignature {
            status: output.envelope.status.clone(),
            send_ready: output.envelope.send_ready,
            control_ready: output.envelope.control_ready,
            awaiting_user_since: output.envelope.awaiting_user_since,
            live_status: output.envelope.live_status.clone(),
            is_working: output.is_working,
            history_sync_phase: output
                .envelope
                .history_sync
                .as_ref()
                .map(|s| s.phase.clone()),
            history_sync_write_blocked: output
                .envelope
                .history_sync
                .as_ref()
                .and_then(|s| s.write_blocked),
        };
        let edge_changed = st.last_edge_sig.as_ref() != Some(&new_edge);
        st.last_edge_sig = Some(new_edge.clone());
        st.dirty = false;
        st.pending_since_ms = None;
        st.last_publish_ms = Some(now_ms);
        st.has_published = true;

        let serialized = serde_json::to_string(&output.envelope).ok()?;
        let envelope = if is_current {
            session_event_envelope(
                generation,
                Some(ws_name),
                Some(now_ms),
                &SessionEventPayload {
                    session_id: session_id.0.clone(),
                    session: serialized,
                    synced: output.synced,
                    history_start: output.history_start,
                    history_anchor_id: output.history_anchor_id,
                    background_work: output.background_work,
                },
            )
            .ok()?
        } else {
            session_cache_event_envelope(
                generation,
                Some(ws_name),
                Some(now_ms),
                &SessionCacheEventPayload {
                    session_id: session_id.0.clone(),
                    session: Some(serialized),
                    synced: Some(output.synced),
                    background_work: output.background_work,
                },
            )
            .ok()?
        };

        Some((envelope, edge_changed, Some(new_edge)))
    }

    pub(crate) fn flush_session_now(self: &Arc<Self>, session_id: &SessionId) {
        {
            let mut store = self.store.lock();
            if let Some(st) = store.sessions.get_mut(session_id)
                && let Some(task) = st.flush_task.take()
            {
                task.abort();
            }
        }
        if let Some((envelope, _, _)) = self.project_and_build_event(session_id) {
            self.emit_envelope(&envelope);
        }
    }

    fn compute_edge_changed_hint(&self, session_id: &SessionId) -> bool {
        let store = self.store.lock();
        let Some(st) = store.sessions.get(session_id) else {
            return false;
        };
        if !st.has_published {
            return true;
        }
        let Some(prev) = &st.last_edge_sig else {
            return true;
        };
        prev.status != st.status
    }

    pub(crate) fn schedule_session_emit(self: &Arc<Self>, session_id: &SessionId, immediate: bool) {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let edge_hint = self.compute_edge_changed_hint(session_id);

        enum Decision {
            Skip,
            FlushNow,
            DeferMs(u64),
        }

        let decision = {
            let mut store = self.store.lock();
            if self.workspace_cancel.is_cancelled() {
                return;
            }
            let is_current = store.current.as_ref() == Some(session_id);
            let Some(st) = store.sessions.get_mut(session_id) else {
                return;
            };
            st.dirty = true;
            if st.pending_since_ms.is_none() {
                st.pending_since_ms = Some(now_ms);
            }

            let window_ms = if is_current {
                STREAM_COALESCE_MS
            } else {
                BACKGROUND_COALESCE_MS
            };
            let since_publish = st
                .last_publish_ms
                .map(|last| now_ms.saturating_sub(last))
                .unwrap_or(window_ms);

            if immediate || !st.has_published || edge_hint || since_publish >= window_ms {
                if let Some(task) = st.flush_task.take() {
                    task.abort();
                }
                Decision::FlushNow
            } else if st.flush_task.is_some() {
                Decision::Skip
            } else {
                Decision::DeferMs(window_ms.saturating_sub(since_publish).max(1))
            }
        };

        match decision {
            Decision::Skip => {}
            Decision::FlushNow => {
                // Project first so we detect turning working -> idle or liveStatus transitions immediately.
                self.flush_session_now(session_id);
            }
            Decision::DeferMs(wait_ms) => {
                let coord = Arc::clone(self);
                let sid = session_id.clone();
                let handle = tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(wait_ms)).await;
                    let still_dirty = {
                        let mut store = coord.store.lock();
                        if let Some(st) = store.sessions.get_mut(&sid) {
                            st.flush_task = None;
                            st.dirty
                        } else {
                            false
                        }
                    };
                    if still_dirty {
                        coord.flush_session_now(&sid);
                    }
                });
                let mut store = self.store.lock();
                if !self.workspace_cancel.is_cancelled()
                    && let Some(st) = store.sessions.get_mut(session_id)
                {
                    st.flush_task = Some(handle);
                } else {
                    handle.abort();
                }
            }
        }
    }

    async fn read_doc_snapshot(
        &self,
        session_id: &SessionId,
        read_mode: ReadMode,
    ) -> Result<Option<Value>, RoostReadError> {
        let root_path = wire_path_from_segments(&[])?.0;
        let ns = self.namespace();
        let handle = session_doc(&ns, session_id);
        match handle.read(root_path, read_mode).await {
            Ok(snap) => Ok(Some(json_from_wire_value(WireValue(snap.value))?)),
            Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                Err(RoostReadError::ReceiveHalted)
            }
            Err(err) => {
                let mapped = map_client_err(err);
                if mapped.kind == PortErrorKind::NotFound {
                    Ok(None)
                } else {
                    Err(RoostReadError::Port(mapped))
                }
            }
        }
    }

    async fn read_roost_page(
        &self,
        session_id: &SessionId,
        before: Option<String>,
        limit: usize,
        read_mode: ReadMode,
        seed_superseded: &HashSet<String>,
        seed_business_ids: &HashSet<String>,
    ) -> Result<crate::session_sync_roost::RoostVisiblePage, RoostReadError> {
        let ns = self.namespace();
        let local_owner_hex = self.local_owner_hex.read().clone();
        read_visible_roost_page(
            &ns,
            &self.workspace_id,
            session_id,
            before,
            limit,
            read_mode,
            self.is_encrypted_workspace(),
            local_owner_hex,
            seed_superseded,
            seed_business_ids,
        )
        .await
    }

    pub(crate) fn apply_terminal_halt_to_session(
        st: &mut TrackedSession,
        reason: &str,
        sync_state: RoostHistorySyncState,
        purge_decrypted_cache: bool,
        source: HaltSource,
    ) -> Vec<JoinHandle<()>> {
        let handles = st.take_tasks();
        st.halt_gen = st.halt_gen.wrapping_add(1);
        st.roost_window_gen = st.roost_window_gen.wrapping_add(1);
        st.e2ee_halted = true;
        st.halt_source = Some(source);
        st.write_blocked_by_e2ee = true;
        st.synced = false;
        st.status = "offline".to_string();
        st.reason = Some(reason.to_string());
        st.roost_sync_state = sync_state;
        st.roost_loading = false;
        if purge_decrypted_cache {
            st.doc_value = None;
            st.roost_turns.clear();
            st.roost_oldest_cursor = None;
            st.roost_has_more = None;
            st.suppressed_turn_ids.clear();
            st.authoritative_primary_by_business_id.clear();
            st.roost_total_billable_user_turns = None;
            st.billable_turn_count = None;
            st.last_known_user_mcp_server_ids = None;
            st.last_applied_roost_watermark = None;
            st.presence_entries.clear();
            st.steer_receipts.clear();
            st.rpc_delivered_turns.clear();
            st.uncertain_inputs.clear();
        }
        handles
    }

    /// Synchronously aborts all observers, purges decrypted caches, and clears
    /// `local_owner_hex` for every tracked session during logout (before `emit_state`).
    pub(crate) fn halt_for_logout(&self) {
        self.workspace_halt_gen.fetch_add(1, Ordering::AcqRel);
        *self.local_owner_hex.write() = None;
        let sync_state = RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "refused".to_string(),
            http_status: None,
            write_blocked: Some(true),
        };
        let (old_remote, mut old_recovery, handles) = {
            let mut store = self.store.lock();
            drop(self.rotate_namespace_cancel());
            let old_remote = self.remote_status_task.lock().take();
            let old_recovery = std::mem::take(&mut *self.recovery_tasks.lock());
            store.workspace_e2ee_halt = Some(WorkspaceE2eeHalt {
                reason: "e2ee_workspace_locked".to_string(),
                sync_state: sync_state.clone(),
                purge_decrypted_cache: true,
                source: HaltSource::Custody,
            });
            let mut drained = Vec::new();
            for st in store.sessions.values_mut() {
                drained.extend(Self::apply_terminal_halt_to_session(
                    st,
                    "e2ee_workspace_locked",
                    sync_state.clone(),
                    true,
                    HaltSource::Custody,
                ));
            }
            (old_remote, old_recovery, drained)
        };
        if let Some(task) = old_remote {
            task.abort();
        }
        old_recovery.abort_all();
        drop(old_recovery);
        self.clear_session_refresh_waiters();
        for h in handles {
            h.abort();
        }
    }

    pub(crate) fn set_read_only(self: &Arc<Self>, read_only: bool) {
        let sids: Vec<SessionId> = {
            let mut store = self.store.lock();
            let mut ids = Vec::new();
            for (sid, st) in &mut store.sessions {
                // `write_blocked_by_e2ee` (`SealingHeld` / `!can_seal_writes` / `e2ee_halted`)
                // is strictly immune to `set_read_only(false)` (`REQ-SYNC-05`).
                let next_wb = (read_only
                    || st.write_blocked_by_e2ee
                    || st.e2ee_halted
                    || st.roost_sync_state.phase == "refused")
                    .then_some(true);
                if st.roost_sync_state.write_blocked != next_wb {
                    st.roost_sync_state.write_blocked = next_wb;
                    ids.push(sid.clone());
                }
            }
            ids
        };
        for sid in sids {
            self.schedule_session_emit(&sid, true);
        }
    }

    fn record_refresh_failure_with_sync(
        self: &Arc<Self>,
        session_id: &SessionId,
        err: &PortError,
        sync_state: Option<RoostHistorySyncState>,
        force_offline: bool,
        purge_cache: bool,
        immediate: bool,
    ) {
        let (should_emit, handles) = {
            let mut store = self.store.lock();
            let Some(st) = store.sessions.get_mut(session_id) else {
                return;
            };
            let has_local = st.synced
                || st.doc_value.as_ref().is_some_and(doc_has_meaningful_data)
                || !st.roost_turns.is_empty();
            if force_offline {
                let sync = sync_state.unwrap_or_else(|| RoostHistorySyncState {
                    source: "streams".to_string(),
                    phase: "refused".to_string(),
                    http_status: None,
                    write_blocked: Some(true),
                });
                let drained = Self::apply_terminal_halt_to_session(
                    st,
                    &err.message,
                    sync,
                    purge_cache,
                    HaltSource::Custody,
                );
                (true, drained)
            } else if st.e2ee_halted {
                (false, Vec::new())
            } else {
                st.reason = Some(err.message.clone());
                let sync_changed = if let Some(sync) = sync_state {
                    let changed = st.roost_sync_state != sync;
                    st.roost_sync_state = sync;
                    changed
                } else {
                    false
                };
                if !has_local {
                    st.synced = false;
                    st.status = "error".to_string();
                    (true, Vec::new())
                } else {
                    (sync_changed, Vec::new())
                }
            }
        };
        for h in handles {
            h.abort();
        }
        if should_emit {
            self.schedule_session_emit(session_id, immediate);
        }
    }

    fn record_refresh_failure(
        self: &Arc<Self>,
        session_id: &SessionId,
        err: &PortError,
        immediate: bool,
    ) {
        let sync_state = refused_sync_state_for_auth_error(err);
        self.record_refresh_failure_with_sync(session_id, err, sync_state, false, false, immediate);
    }

    pub(crate) async fn refresh_session(
        self: &Arc<Self>,
        session_id: &SessionId,
        pull_once: bool,
        immediate: bool,
    ) -> PortResult<()> {
        self.refresh_session_with_priority(
            session_id,
            pull_once,
            immediate,
            RefreshPriority::Foreground,
        )
        .await
    }

    pub(crate) async fn refresh_session_with_priority(
        self: &Arc<Self>,
        session_id: &SessionId,
        pull_once: bool,
        immediate: bool,
        priority: RefreshPriority,
    ) -> PortResult<()> {
        let cancel = self.current_namespace_cancel();
        let _bg_permit = if priority == RefreshPriority::Background {
            let permit = tokio::select! {
                () = cancel.cancelled() => return Ok(()),
                res = Arc::clone(&self.background_recovery_permits).acquire_owned() => {
                    match res {
                        Ok(p) => p,
                        Err(_) => return Ok(()),
                    }
                }
            };
            Some(permit)
        } else {
            None
        };

        let gate = self.session_refresh_gate(session_id);
        let _session_guard = gate.lock.lock().await;
        // Clear ONLY pending dirty flags subsumed by this pass (`pull_once == false` or offline
        // `remote_configured == false` must NEVER steal `dirty_pull` owned by `spawn_recovery_task`, `INV-4`).
        let effective_pull = pull_once && self.remote_configured.load(Ordering::Acquire);
        let _cleared_pending = gate.take_pending_for(effective_pull);

        let result = self
            .refresh_session_once(session_id, pull_once, immediate)
            .await;

        // Run at most ONE coalesced follow-up pass scoped to `effective_pull`.
        let followup_pull = pull_once && self.remote_configured.load(Ordering::Acquire);
        if let Some(next_pull) = gate.take_pending_for(followup_pull)
            && !cancel.is_cancelled()
            && !self.is_ns_receive_halted()
            && self.store.lock().workspace_e2ee_halt.is_none()
        {
            drop(
                self.refresh_session_once(session_id, next_pull, false)
                    .await,
            );
        }
        result
    }

    async fn refresh_session_once(
        self: &Arc<Self>,
        session_id: &SessionId,
        pull_once: bool,
        immediate: bool,
    ) -> PortResult<()> {
        self.sync_receive_halted_from_ns();
        let (ns, start_ns_gen) = self.namespace_with_gen();
        let (start_ws_halt_gen, ns_halted, halt_gate) = {
            let store = self.store.lock();
            let start_gen = self.workspace_halt_gen.load(Ordering::Acquire);
            let ns_halted = ns.is_receive_halted();
            let st = store.sessions.get(session_id);
            let gate = HaltGateSnapshot {
                ws_halt: store
                    .workspace_e2ee_halt
                    .clone()
                    .or_else(|| ns_halted.then(WorkspaceE2eeHalt::receive_halted_placeholder)),
                ns_halted,
                session_halt_gen: st.map(|s| s.halt_gen),
                session_halted: st.is_some_and(|s| s.e2ee_halted),
                session_halt_source: st.and_then(|s| s.halt_source),
                session_reason: st.and_then(|s| s.reason.clone()),
            };
            (start_gen, ns_halted, gate)
        };
        let remote = self.remote_configured.load(Ordering::Acquire);
        let encrypted = self.is_encrypted_workspace();
        let read_only_role = self.is_read_only_role();

        let e2ee_state: Option<E2eeStateV2> =
            match resolve_e2ee_custody_state(self.e2ee_engine.as_ref(), &self.workspace_id).await {
                CustodyVerdict::Plaintext => None,
                CustodyVerdict::Active(state) => Some(state),
                CustodyVerdict::Terminal {
                    reason,
                    sync_state,
                    purge_cache,
                } => {
                    let err = PortError::new(PortErrorKind::Forbidden, reason.clone());
                    self.halt_for_e2ee_with_source(
                        &reason,
                        sync_state,
                        purge_cache,
                        HaltSource::Custody,
                    );
                    return Err(err);
                }
            };

        // Strict unhalt gate (`REQ-E2EE-27`): offline / `LocalOnly` refreshes NEVER clear a
        // latched `workspace_e2ee_halt` OR a halted sibling session's `st.e2ee_halted`.
        if let Some(reason) = halt_gate.entry_block_reason(pull_once, remote, e2ee_state.as_ref()) {
            self.sync_receive_halted_from_ns();
            self.flush_session_now(session_id);
            return Err(PortError::new(PortErrorKind::Forbidden, reason));
        }

        if encrypted {
            self.ensure_local_owner_hex().await;
        }

        let mut sealing_held = e2ee_sealing_is_held(e2ee_state.as_ref());
        let mut write_blocked = read_only_role || sealing_held;
        let mut remote_sync_err: Option<PortError> = None;
        let mut next_sync_state = healthy_roost_sync_state(true, write_blocked);
        let mut sync_had_zero_blocked_rooms = false;
        let failed_sync_start_epoch = self.current_remote_recovery_epoch();

        if pull_once && remote {
            match pull_session_rooms_with_catchup(
                &ns,
                self.e2ee_engine.as_ref(),
                &self.workspace_id,
                session_id,
                encrypted,
                read_only_role,
                e2ee_state,
            )
            .await
            {
                SessionRoomPullOutcome::Continue {
                    sealing_held: sh,
                    write_blocked: wb,
                    next_sync_state: nss,
                    remote_sync_err: rse,
                    sync_had_zero_blocked_rooms: zero_blocked,
                } => {
                    sealing_held = sh;
                    write_blocked = wb;
                    next_sync_state = nss;
                    remote_sync_err = rse;
                    sync_had_zero_blocked_rooms = zero_blocked;
                }
                SessionRoomPullOutcome::ReceiveHalted => {
                    let err = self.handle_receive_halted(session_id, immediate).await;
                    return Err(err);
                }
                SessionRoomPullOutcome::TerminalE2ee {
                    reason,
                    sync_state,
                    purge_cache,
                } => {
                    let err = PortError::new(PortErrorKind::Forbidden, reason.clone());
                    self.halt_for_e2ee_with_source(
                        &reason,
                        sync_state,
                        purge_cache,
                        HaltSource::Custody,
                    );
                    return Err(err);
                }
                SessionRoomPullOutcome::TerminalHttp { err, sync_state } => {
                    self.record_refresh_failure_with_sync(
                        session_id,
                        &err,
                        Some(sync_state),
                        false,
                        false,
                        immediate,
                    );
                    return Err(err);
                }
            }
        }

        // `HaltSource::ReceiveHalted` may ONLY clear when an online sync succeeded cleanly
        // with `blocked_rooms == 0` (applies to both workspace halt and halted sibling sessions).
        if let Some(reason) =
            halt_gate.post_pull_block_reason(remote_sync_err.is_some(), sync_had_zero_blocked_rooms)
        {
            self.sync_receive_halted_from_ns();
            self.flush_session_now(session_id);
            return Err(PortError::new(PortErrorKind::Forbidden, reason));
        }

        // Online pulls already ran strictly via `pull_session_rooms_with_catchup` above (which
        // ensures both rooms exist in local SQLite before `sync_rooms(..., pull_only: true)`).
        // Always read `LocalOnly` here so `ReadMode::PullOnce` never swallows HTTP 403/503 (`INV-2`).
        let doc_opt = match self
            .read_doc_snapshot(session_id, ReadMode::LocalOnly)
            .await
        {
            Ok(doc) => doc,
            Err(RoostReadError::ReceiveHalted) => {
                let err = self.handle_receive_halted(session_id, immediate).await;
                return Err(err);
            }
            Err(RoostReadError::Port(err)) => {
                self.record_refresh_failure(session_id, &err, immediate);
                return Err(err);
            }
        };

        let empty_set = HashSet::new();
        let mut roost_page = match self
            .read_roost_page(
                session_id,
                None,
                DEFAULT_ROOST_WINDOW,
                ReadMode::LocalOnly,
                &empty_set,
                &empty_set,
            )
            .await
        {
            Ok(page) => page,
            Err(RoostReadError::ReceiveHalted) => {
                let err = self.handle_receive_halted(session_id, immediate).await;
                return Err(err);
            }
            Err(RoostReadError::Port(err)) => {
                self.record_refresh_failure(session_id, &err, immediate);
                return Err(err);
            }
        };

        // Reconcile `lody_mc_supp_v1` on healthy online sync drain (`REQ-E2EE-19`, `REQ-WRITE-14`):
        // only triggers an extra push when this room actually has suppressed unconfirmed records.
        if !roost_page.suppressed_turn_ids.is_empty()
            && pull_once
            && remote
            && !read_only_role
            && !sealing_held
            && remote_sync_err.is_none()
            && next_sync_state.phase == "ready"
        {
            let in_flight = self.in_flight_uploads_for(session_id);
            if try_drain_and_clear_unconfirmed_uploads(
                &ns,
                &self.workspace_id,
                session_id,
                &in_flight,
            )
            .await
                && let Ok(refreshed) = self
                    .read_roost_page(
                        session_id,
                        None,
                        DEFAULT_ROOST_WINDOW,
                        ReadMode::LocalOnly,
                        &empty_set,
                        &empty_set,
                    )
                    .await
            {
                roost_page = refreshed;
            }
        }

        let latest_roost = roost_page.turns;
        let latest_has_more = roost_page.has_more;
        let oldest_in_head = roost_page.oldest_cursor;
        let roost_non_empty = roost_page.non_empty;
        let latest_suppressed = roost_page.suppressed_turn_ids;
        let latest_authoritative = roost_page.authoritative_primary_by_business_id;
        let roost_cursor_watermark = if roost_non_empty {
            let roost = ns.roost(session_roost_id(&self.workspace_id, session_id));
            read_roost_event_cursor(&roost).await.ok()
        } else {
            None
        };

        // Backfill off-window `last_known_user_mcp_server_ids` when >40 non-user tail turns push
        // the latest user turn out of the loaded window (`REQ-CONS-08`).
        let mut fallback_user_mcp_ids: Option<Option<Vec<String>>> = None;
        if roost_non_empty {
            let proj_opts = RoostProjectionOptions {
                encrypted,
                local_owner_hex: self.local_owner_hex.read().clone(),
                suppressed_turn_ids: latest_suppressed.clone(),
                authoritative_primary_by_business_id: (!latest_authoritative.is_empty())
                    .then(|| latest_authoritative.clone()),
            };
            let window_entries = reconstruct_roost_entries_with_options(&latest_roost, &proj_opts);
            let has_user_in_window = window_entries
                .iter()
                .any(|e| e.get("role").and_then(Value::as_str) == Some("user"));
            if has_user_in_window {
                fallback_user_mcp_ids = Some(None);
            } else if latest_has_more {
                let local_owner_hex = self.local_owner_hex.read().clone();
                match find_latest_roost_user_turn(
                    &ns,
                    &self.workspace_id,
                    session_id,
                    RoostReadSync::LocalOnly,
                    encrypted,
                    local_owner_hex,
                )
                .await
                {
                    Ok(Some(user_entry)) => {
                        fallback_user_mcp_ids =
                            Some(Some(extract_mcp_server_ids_from_entry(&user_entry)));
                    }
                    Ok(None) => {
                        fallback_user_mcp_ids = Some(None);
                    }
                    Err(RoostReadError::ReceiveHalted) => {
                        let err = self.handle_receive_halted(session_id, immediate).await;
                        return Err(err);
                    }
                    Err(RoostReadError::Port(_)) => {}
                }
            }
        }

        if let Some(reason) = halt_gate.commit_block_reason(
            remote_sync_err.is_some(),
            sync_had_zero_blocked_rooms,
            None,
        ) {
            self.sync_receive_halted_from_ns();
            self.flush_session_now(session_id);
            return Err(PortError::new(PortErrorKind::Forbidden, reason));
        }

        let has_local_data = {
            let store = self.store.lock();
            let in_mem = store.sessions.get(session_id).is_some_and(|st| {
                st.synced
                    || st.doc_value.as_ref().is_some_and(doc_has_meaningful_data)
                    || !st.roost_turns.is_empty()
            });
            in_mem
                || doc_opt.as_ref().is_some_and(doc_has_meaningful_data)
                || (roost_non_empty && !latest_roost.is_empty())
        };
        if !has_local_data && let Some(err) = remote_sync_err {
            let should_retry_epoch = {
                let mut store = self.store.lock();
                let cur_epoch = self.current_remote_recovery_epoch();
                if next_sync_state.phase == "retrying"
                    && cur_epoch > failed_sync_start_epoch
                    && let Some(st) = store.sessions.get_mut(session_id)
                    && st.last_attempted_epoch < cur_epoch
                {
                    st.last_attempted_epoch = cur_epoch;
                    true
                } else {
                    false
                }
            };
            self.record_refresh_failure_with_sync(
                session_id,
                &err,
                Some(next_sync_state),
                false,
                false,
                immediate,
            );
            if should_retry_epoch {
                self.spawn_recovery_task(
                    session_id.clone(),
                    Duration::ZERO,
                    self.current_namespace_cancel(),
                );
            }
            return Err(err);
        }

        let ephem = ns
            .ephemeral(session_presence_room(session_id), "presence")
            .read()
            .await
            .map(|e| crate::rooms::PresenceRows::from_wire_entries(&e))
            .unwrap_or_default();

        let latest_e2ee_state =
            match resolve_e2ee_custody_state(self.e2ee_engine.as_ref(), &self.workspace_id).await {
                CustodyVerdict::Plaintext => {
                    sealing_held = false;
                    None
                }
                CustodyVerdict::Active(latest_state) => {
                    sealing_held = e2ee_sealing_is_held(Some(&latest_state));
                    Some(latest_state)
                }
                CustodyVerdict::Terminal {
                    reason: term_reason,
                    sync_state: term_sync,
                    purge_cache: purge,
                } => {
                    let err = PortError::new(PortErrorKind::Forbidden, term_reason.clone());
                    self.halt_for_e2ee_with_source(
                        &term_reason,
                        term_sync,
                        purge,
                        HaltSource::Custody,
                    );
                    return Err(err);
                }
            };
        if sealing_held {
            next_sync_state.write_blocked = Some(true);
        }

        // Final sticky-halt unhalt gate (`REQ-E2EE-27`, `REQ-SYNC-06`): re-verify right before
        // committing live state so `LocalOnly` fallback errors, `blocked_rooms > 0`, or
        // `AwaitingKeys` NEVER clear `workspace_e2ee_halt` / sibling `st.e2ee_halted` or respawn observers.
        if let Some(reason) = halt_gate.commit_block_reason(
            remote_sync_err.is_some(),
            sync_had_zero_blocked_rooms,
            latest_e2ee_state.as_ref(),
        ) {
            self.sync_receive_halted_from_ns();
            self.flush_session_now(session_id);
            return Err(PortError::new(PortErrorKind::Forbidden, reason));
        }

        if !halt_gate.is_halted() && self.sync_receive_halted_from_ns() {
            self.flush_session_now(session_id);
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_upgrade_required",
            ));
        }

        let clear_receive_halted =
            pull_once && remote && remote_sync_err.is_none() && sync_had_zero_blocked_rooms;
        let (was_halted, cleared_receive_halted, schedule_epoch_catchup, sibling_halted_ids) = {
            let mut store = self.store.lock();
            // Lock order is strictly `store -> ns` (no caller acquires `store` while holding `ns`).
            // Holding `ns_guard` across validation, store commit, and `set_receive_halted(false)`
            // makes unhalting atomic with respect to `replace_namespace`'s `self.ns.write()`.
            let ns_guard = self.ns.read();
            let ws_was_halted = store.workspace_e2ee_halt.is_some();
            let ws_halt_reason = store.workspace_e2ee_halt.as_ref().map(|h| h.reason.clone());
            let Some(st) = store.sessions.get_mut(session_id) else {
                return Ok(());
            };
            let cur_ws_halt_gen = self.workspace_halt_gen.load(Ordering::Acquire);
            if cur_ws_halt_gen != start_ws_halt_gen
                || halt_gate.session_halt_gen.is_some_and(|g| st.halt_gen != g)
            {
                let reason = st
                    .reason
                    .clone()
                    .unwrap_or_else(|| "e2ee_workspace_locked".to_string());
                return Err(PortError::new(PortErrorKind::Forbidden, reason));
            }
            let commit_ns_halted = ns_guard.0.is_receive_halted();
            let ns_rotated = self.ns_gen.load(Ordering::Acquire) != start_ns_gen;
            let needs_ns_unhalt = halt_gate.requires_zero_blocked_rooms() || commit_ns_halted;
            if (commit_ns_halted && !ns_halted)
                || (needs_ns_unhalt && (!clear_receive_halted || ns_rotated))
            {
                let reason = ws_halt_reason
                    .or_else(|| st.reason.clone())
                    .unwrap_or_else(|| "e2ee_upgrade_required".to_string());
                return Err(PortError::new(PortErrorKind::Forbidden, reason));
            }
            if let Some(doc_val) = doc_opt {
                st.doc_value = Some(doc_val);
            } else if st.doc_value.is_none() {
                st.doc_value = Some(Value::Object(Map::new()));
            }
            if roost_non_empty {
                match merge_latest_roost_turns_into(&mut st.roost_turns, latest_roost) {
                    RoostWindowMergeOutcome::DiscontinuousReset => {
                        st.roost_window_gen = st.roost_window_gen.wrapping_add(1);
                        st.roost_has_more = Some(latest_has_more);
                        st.roost_oldest_cursor = oldest_in_head;
                        st.authoritative_primary_by_business_id = latest_authoritative;
                    }
                    RoostWindowMergeOutcome::Subsumed => {
                        if st.roost_oldest_cursor != oldest_in_head {
                            st.roost_window_gen = st.roost_window_gen.wrapping_add(1);
                        }
                        st.roost_has_more = Some(latest_has_more);
                        st.roost_oldest_cursor = oldest_in_head;
                        st.authoritative_primary_by_business_id = latest_authoritative;
                    }
                    RoostWindowMergeOutcome::Extended => {
                        if st.roost_oldest_cursor.is_none() {
                            st.roost_has_more = Some(latest_has_more);
                            st.roost_oldest_cursor = oldest_in_head;
                        }
                        st.authoritative_primary_by_business_id
                            .extend(latest_authoritative);
                    }
                }
                st.suppressed_turn_ids = latest_suppressed;
                if let Some(cur) = roost_cursor_watermark {
                    st.last_applied_roost_watermark = Some(
                        st.last_applied_roost_watermark
                            .map_or(cur, |prev| prev.max(cur)),
                    );
                }
                if let Some(mcp_override) = fallback_user_mcp_ids {
                    st.last_known_user_mcp_server_ids = mcp_override;
                }
            }
            let prev_halted = st.e2ee_halted || ws_was_halted;
            st.e2ee_halted = false;
            st.halt_source = None;
            st.write_blocked_by_e2ee = sealing_held;
            let preserve_remote_health =
                !pull_once && remote && (!st.synced || st.roost_sync_state.phase != "ready");
            if preserve_remote_health {
                st.roost_sync_state.write_blocked =
                    (write_blocked || st.roost_sync_state.phase == "refused").then_some(true);
            } else {
                if next_sync_state.phase == "ready" {
                    st.recovery_backoff_step = 0;
                }
                st.roost_sync_state = next_sync_state;
                st.reason = remote_sync_err.map(|e| e.message);
                st.synced = true;
                st.status = "live".to_string();
            }
            let cur_epoch = self.current_remote_recovery_epoch();
            let epoch_catchup = !preserve_remote_health
                && st.roost_sync_state.phase == "retrying"
                && cur_epoch > failed_sync_start_epoch
                && st.last_attempted_epoch < cur_epoch;
            if epoch_catchup {
                st.last_attempted_epoch = cur_epoch;
            }
            st.presence_entries = ephem;
            let sibling_halted =
                if halt_gate.ws_halt.is_some() && store.workspace_e2ee_halt.take().is_some() {
                    store
                        .sessions
                        .iter()
                        .filter(|(sid, s)| *sid != session_id && s.e2ee_halted)
                        .map(|(sid, _)| sid.clone())
                        .collect()
                } else {
                    Vec::new()
                };
            let did_clear_receive_halted = if clear_receive_halted
                && (prev_halted || ns_halted || commit_ns_halted)
                && cur_ws_halt_gen == start_ws_halt_gen
                && !ns_rotated
            {
                ns_guard.0.set_receive_halted(false);
                true
            } else {
                false
            };
            drop(ns_guard);
            (
                prev_halted,
                did_clear_receive_halted,
                epoch_catchup,
                sibling_halted,
            )
        };

        if cleared_receive_halted && !self.is_ns_receive_halted() {
            self.stopped_receive_halted
                .lock()
                .remove(&self.workspace_id);
        }
        if was_halted {
            self.spawn_remote_status_observer();
            self.spawn_session_observers(session_id);
        }
        if !sibling_halted_ids.is_empty() {
            let cancel = self.current_namespace_cancel();
            for sibling_sid in sibling_halted_ids {
                self.spawn_recovery_task(sibling_sid, Duration::ZERO, cancel.clone());
            }
        }
        if schedule_epoch_catchup {
            self.spawn_recovery_task(
                session_id.clone(),
                Duration::ZERO,
                self.current_namespace_cancel(),
            );
        }
        self.schedule_session_emit(session_id, immediate);
        Ok(())
    }

    fn spawn_session_observers(self: &Arc<Self>, session_id: &SessionId) {
        let mut store = self.store.lock();
        // Canonical lock order `store -> ns -> namespace_cancel`: read `self.ns` AFTER locking
        // `self.store` so this observer spawn can NEVER pair a stale `old_ns` with `next_cancel`
        // rotated by `replace_namespace`.
        let ns = self.ns.read().0.clone();
        if store.workspace_e2ee_halt.is_some() || ns.is_receive_halted() {
            return;
        }
        let Some(st) = store.sessions.get_mut(session_id) else {
            return;
        };
        if st.e2ee_halted || !st.tasks.is_empty() {
            return;
        }
        let cancel = self.current_namespace_cancel();
        if cancel.is_cancelled() {
            return;
        }
        let mut spawned = Vec::new();

        // 1. Session Doc observer (`session-{sid}`)
        let doc_coord = Arc::clone(self);
        let doc_sid = session_id.clone();
        let doc_cancel = cancel.clone();
        let mut doc_obs = session_doc(&ns, session_id).observe_paths();
        spawned.push(tokio::spawn(async move {
            let mut last_tx = TxId::ZERO;
            loop {
                let next_ev = tokio::select! {
                    () = doc_cancel.cancelled() => break,
                    ev = doc_obs.next() => ev,
                };
                let Some(ev) = next_ev else {
                    break;
                };
                let mut should_refresh = false;
                match ev {
                    Observed::Snapshot(tx_id) => {
                        if tx_id > last_tx {
                            last_tx = tx_id;
                            should_refresh = true;
                        }
                    }
                    Observed::Delta(delta) => {
                        if delta.tx_id > last_tx {
                            last_tx = delta.tx_id;
                            should_refresh = true;
                        }
                    }
                    Observed::Invalidated => {
                        should_refresh = true;
                    }
                }
                if should_refresh {
                    let obs_gen = {
                        let s = doc_coord.store.lock();
                        if s.workspace_e2ee_halt.is_some() {
                            None
                        } else {
                            s.sessions
                                .get(&doc_sid)
                                .filter(|st| !st.e2ee_halted)
                                .map(|st| {
                                    (
                                        doc_coord.workspace_halt_gen.load(Ordering::Acquire),
                                        st.halt_gen,
                                    )
                                })
                        }
                    };
                    let Some((obs_ws_gen, obs_st_gen)) = obs_gen else {
                        continue;
                    };
                    match doc_coord
                        .read_doc_snapshot(&doc_sid, ReadMode::LocalOnly)
                        .await
                    {
                        Ok(Some(doc_val)) => {
                            let applied = {
                                let mut s = doc_coord.store.lock();
                                if s.workspace_e2ee_halt.is_none()
                                    && let Some(st) = s.sessions.get_mut(&doc_sid)
                                    && !st.e2ee_halted
                                    && doc_coord.workspace_halt_gen.load(Ordering::Acquire)
                                        == obs_ws_gen
                                    && st.halt_gen == obs_st_gen
                                {
                                    let roost_opts =
                                        doc_coord.roost_projection_options_for_state(st);
                                    let prev_working = st.is_working;
                                    st.doc_value = Some(doc_val);
                                    let next_working = doc_or_roost_is_working_quick(
                                        st.doc_value.as_ref(),
                                        &st.roost_turns,
                                        &roost_opts,
                                    );
                                    Some(prev_working && !next_working)
                                } else {
                                    None
                                }
                            };
                            if let Some(edge_flip) = applied {
                                doc_coord.schedule_session_emit(&doc_sid, edge_flip);
                            }
                        }
                        Err(RoostReadError::ReceiveHalted) => {
                            drop(doc_coord.handle_receive_halted(&doc_sid, true).await);
                            break;
                        }
                        Ok(None) | Err(RoostReadError::Port(_)) => {}
                    }
                }
            }
        }));

        // 2. Roost History observer (`{ws}:sh:{sid}`): watermark-based (NEVER drops initial
        // `Observed::Snapshot`, `REQ-SYNC-03`).
        let roost_coord = Arc::clone(self);
        let roost_sid = session_id.clone();
        let roost_cancel = cancel.clone();
        let mut roost_obs = ns
            .roost(session_roost_id(&self.workspace_id, session_id))
            .observe(RoostQuery::Changes, true);
        spawned.push(tokio::spawn(async move {
            loop {
                let next_ev = tokio::select! {
                    () = roost_cancel.cancelled() => break,
                    ev = roost_obs.next() => ev,
                };
                let Some(ev) = next_ev else {
                    break;
                };
                let observed_cursor = match &ev {
                    Observed::Snapshot(v) | Observed::Delta(v) => {
                        json_from_wire_value(WireValue(v.clone()))
                            .ok()
                            .as_ref()
                            .and_then(parse_roost_obs_cursor_value)
                    }
                    Observed::Invalidated => None,
                };
                let obs_gen = {
                    let s = roost_coord.store.lock();
                    if s.workspace_e2ee_halt.is_some() {
                        None
                    } else {
                        s.sessions.get(&roost_sid).and_then(|st| {
                            if st.e2ee_halted {
                                return None;
                            }
                            let should_apply =
                                match (observed_cursor, st.last_applied_roost_watermark) {
                                    (None, _) => true,
                                    (Some(cur), Some(prev)) => cur > prev || !st.synced,
                                    (Some(cur), None) => cur > 0 || !st.synced,
                                };
                            should_apply.then(|| {
                                (
                                    roost_coord.workspace_halt_gen.load(Ordering::Acquire),
                                    st.halt_gen,
                                )
                            })
                        })
                    }
                };
                let Some((obs_ws_gen, obs_st_gen)) = obs_gen else {
                    continue;
                };
                let empty_set = HashSet::new();
                match roost_coord
                    .read_roost_page(
                        &roost_sid,
                        None,
                        DEFAULT_ROOST_WINDOW,
                        ReadMode::LocalOnly,
                        &empty_set,
                        &empty_set,
                    )
                    .await
                {
                    Ok(page) if page.non_empty => {
                        let applied = {
                            let mut s = roost_coord.store.lock();
                            if s.workspace_e2ee_halt.is_none()
                                && let Some(st) = s.sessions.get_mut(&roost_sid)
                                && !st.e2ee_halted
                                && roost_coord.workspace_halt_gen.load(Ordering::Acquire)
                                    == obs_ws_gen
                                && st.halt_gen == obs_st_gen
                            {
                                let prev_working = st.is_working;
                                match merge_latest_roost_turns_into(&mut st.roost_turns, page.turns)
                                {
                                    RoostWindowMergeOutcome::DiscontinuousReset => {
                                        st.roost_window_gen = st.roost_window_gen.wrapping_add(1);
                                        st.roost_has_more = Some(page.has_more);
                                        st.roost_oldest_cursor = page.oldest_cursor;
                                        st.authoritative_primary_by_business_id =
                                            page.authoritative_primary_by_business_id;
                                    }
                                    RoostWindowMergeOutcome::Subsumed => {
                                        if st.roost_oldest_cursor != page.oldest_cursor {
                                            st.roost_window_gen =
                                                st.roost_window_gen.wrapping_add(1);
                                        }
                                        st.roost_has_more = Some(page.has_more);
                                        st.roost_oldest_cursor = page.oldest_cursor;
                                        st.authoritative_primary_by_business_id =
                                            page.authoritative_primary_by_business_id;
                                    }
                                    RoostWindowMergeOutcome::Extended => {
                                        if st.roost_oldest_cursor.is_none() {
                                            st.roost_has_more = Some(page.has_more);
                                            st.roost_oldest_cursor = page.oldest_cursor;
                                        }
                                        st.authoritative_primary_by_business_id
                                            .extend(page.authoritative_primary_by_business_id);
                                    }
                                }
                                st.suppressed_turn_ids = page.suppressed_turn_ids;
                                if let Some(cur) = observed_cursor {
                                    st.last_applied_roost_watermark = Some(
                                        st.last_applied_roost_watermark
                                            .map_or(cur, |prev| prev.max(cur)),
                                    );
                                }
                                let roost_opts = roost_coord.roost_projection_options_for_state(st);
                                let next_working = doc_or_roost_is_working_quick(
                                    st.doc_value.as_ref(),
                                    &st.roost_turns,
                                    &roost_opts,
                                );
                                Some(prev_working && !next_working)
                            } else {
                                None
                            }
                        };
                        if let Some(edge_flip) = applied {
                            roost_coord.schedule_session_emit(&roost_sid, edge_flip);
                        }
                    }
                    Err(RoostReadError::ReceiveHalted) => {
                        drop(roost_coord.handle_receive_halted(&roost_sid, true).await);
                        break;
                    }
                    Ok(_) | Err(RoostReadError::Port(_)) => {}
                }
            }
        }));

        // 3. Session ephemeral presence observer (`session-{sid}` "presence")
        let ephem_coord = Arc::clone(self);
        let ephem_sid = session_id.clone();
        let ephem_cancel = cancel.clone();
        let mut ephem_obs = ns
            .ephemeral(session_presence_room(session_id), "presence")
            .observe();
        spawned.push(tokio::spawn(async move {
            let mut presence = crate::rooms::PresenceRows::default();
            loop {
                let next_ev = tokio::select! {
                    () = ephem_cancel.cancelled() => break,
                    ev = ephem_obs.next() => ev,
                };
                let Some(ev) = next_ev else {
                    break;
                };
                if let Some(converted) = presence.apply(ev) {
                    let applied = {
                        let mut s = ephem_coord.store.lock();
                        if s.workspace_e2ee_halt.is_none()
                            && let Some(st) = s.sessions.get_mut(&ephem_sid)
                            && !st.e2ee_halted
                        {
                            st.presence_entries = converted;
                            true
                        } else {
                            false
                        }
                    };
                    if applied {
                        ephem_coord.schedule_session_emit(&ephem_sid, true);
                    }
                }
            }
        }));

        // An agent that exits without clearing presence sends no further
        // events. Wake only at the current heartbeat deadline, then re-read
        // both rooms so a renewal racing the timer never clears a live turn.
        let mut expiry = st.presence_expiry.subscribe();
        let expiry_coord = Arc::clone(self);
        let expiry_sid = session_id.clone();
        let expiry_cancel = cancel.clone();
        spawned.push(tokio::spawn(async move {
            loop {
                let deadline = *expiry.borrow_and_update();
                let wait = async {
                    let Some(deadline) = deadline else {
                        return std::future::pending::<()>().await;
                    };
                    let now = expiry_coord.clock.now_epoch_ms().as_u64();
                    tokio::time::sleep(Duration::from_millis(deadline.saturating_sub(now))).await;
                };
                tokio::select! {
                    () = expiry_cancel.cancelled() => break,
                    res = expiry.changed() => if res.is_err() { break; },
                    () = wait => {
                        let active = {
                            let store = expiry_coord.store.lock();
                            store.workspace_e2ee_halt.is_none()
                                && store.sessions.get(&expiry_sid).is_some_and(|s| !s.e2ee_halted)
                        };
                        if !active {
                            break;
                        }
                        expiry_coord.schedule_session_emit(&expiry_sid, true);
                    }
                }
            }
        }));

        // 4. Meta & workspace presence watch from WorkspaceCatalogCoordinator
        if let Some(cat) = self.catalog_coord.read().clone() {
            let mut rx = cat.subscribe_changes();
            let cat_coord = Arc::clone(self);
            let cat_sid = session_id.clone();
            let cat_cancel = cancel;
            spawned.push(tokio::spawn(async move {
                loop {
                    let changed = tokio::select! {
                        () = cat_cancel.cancelled() => break,
                        res = rx.changed() => res.is_ok(),
                    };
                    if !changed {
                        break;
                    }
                    let (tracked, active) = {
                        let s = cat_coord.store.lock();
                        if s.workspace_e2ee_halt.is_some() {
                            (s.sessions.contains_key(&cat_sid), false)
                        } else {
                            match s.sessions.get(&cat_sid) {
                                Some(st) => (true, !st.e2ee_halted),
                                None => (false, false),
                            }
                        }
                    };
                    if !tracked {
                        break;
                    }
                    if active {
                        cat_coord.schedule_session_emit(&cat_sid, false);
                    }
                }
            }));
        }

        st.tasks = spawned;
    }

    async fn verify_custody_before_session_access(self: &Arc<Self>) -> PortResult<()> {
        if let CustodyVerdict::Terminal {
            reason,
            sync_state,
            purge_cache,
        } = resolve_e2ee_custody_state(self.e2ee_engine.as_ref(), &self.workspace_id).await
        {
            let err = PortError::new(PortErrorKind::Forbidden, reason.clone());
            self.halt_for_e2ee_with_source(&reason, sync_state, purge_cache, HaltSource::Custody);
            return Err(err);
        }
        Ok(())
    }

    /// Ensures `session_id` has a tracked entry in `self.store` before recording `input_id` as
    /// uncertain (e.g. `createSession` when `[doc]` / `[roost]` upload is unconfirmed prior to
    /// `open_session`), so the uncertain receipt is never silently dropped.
    pub(crate) fn ensure_tracked_and_mark_uncertain_input(
        self: &Arc<Self>,
        session_id: &SessionId,
        input_id: String,
    ) {
        let evicted = {
            let mut store = self.store.lock();
            if let Some(st) = store.sessions.get_mut(session_id) {
                st.uncertain_inputs.insert(input_id);
                Vec::new()
            } else {
                let order_seq = store.bump_order();
                let active_halt = store.workspace_e2ee_halt.clone();
                let mut created =
                    TrackedSession::new(order_seq, None, None, self.is_read_only_role());
                if let Some(ref halt) = active_halt {
                    drop(Self::apply_terminal_halt_to_session(
                        &mut created,
                        &halt.reason,
                        halt.sync_state.clone(),
                        halt.purge_decrypted_cache,
                        halt.source,
                    ));
                }
                created.uncertain_inputs.insert(input_id);
                store.sessions.insert(session_id.clone(), created);
                store.trim_background_retained()
            }
        };
        if !evicted.is_empty() {
            self.prune_session_refresh_gates(&evicted);
        }
    }

    pub(crate) async fn open_session(
        self: &Arc<Self>,
        params: OpenSessionParams,
        make_current: bool,
    ) -> PortResult<()> {
        self.sync_receive_halted_from_ns();
        let sid = SessionId(params.session_id.clone());
        let evicted = {
            let mut store = self.store.lock();
            let order_seq = store.bump_order();
            if make_current {
                store.current = Some(sid.clone());
            }
            let active_halt = store.workspace_e2ee_halt.clone();
            if let Some(existing) = store.sessions.get_mut(&sid) {
                existing.order_seq = order_seq;
                if params.history_start.is_some() {
                    existing.history_start = params.history_start;
                }
                if params.history_anchor_id.is_some() {
                    existing.history_anchor_id = params.history_anchor_id.clone();
                }
            } else {
                let mut created = TrackedSession::new(
                    order_seq,
                    params.history_start,
                    params.history_anchor_id,
                    self.is_read_only_role(),
                );
                if let Some(ref halt) = active_halt {
                    drop(Self::apply_terminal_halt_to_session(
                        &mut created,
                        &halt.reason,
                        halt.sync_state.clone(),
                        halt.purge_decrypted_cache,
                        halt.source,
                    ));
                }
                store.sessions.insert(sid.clone(), created);
            }
            store.trim_background_retained()
        };
        self.prune_session_refresh_gates(&evicted);

        self.verify_custody_before_session_access().await?;
        self.sync_receive_halted_from_ns();
        self.spawn_session_observers(&sid);
        self.emit_subscriptions_if_changed(false);
        self.refresh_session(&sid, true, true).await?;
        self.emit_subscriptions_if_changed(false);
        Ok(())
    }

    pub(crate) fn close_session(self: &Arc<Self>, session_id: Option<&str>) {
        let (changed, evicted) = {
            let mut store = self.store.lock();
            let mut changed = false;
            let mut evicted = Vec::new();
            if let Some(cur) = store.current.clone()
                && session_id.is_none_or(|s| s == cur.0)
            {
                let should_evict = store.sessions.get(&cur).is_some_and(|st| {
                    st.synced && !st.is_working && !store.reserved.contains(&cur)
                });
                store.current = None;
                if should_evict && let Some(mut removed) = store.sessions.remove(&cur) {
                    removed.abort_tasks();
                    evicted.push(cur);
                }
                changed = true;
            }
            let trimmed = store.trim_background_retained();
            if !trimmed.is_empty() {
                evicted.extend(trimmed);
                changed = true;
            }
            (changed, evicted)
        };
        self.prune_session_refresh_gates(&evicted);
        if changed {
            self.emit_subscriptions_if_changed(false);
        }
    }

    pub(crate) async fn ensure_session(self: &Arc<Self>, session_id: String) -> PortResult<()> {
        self.sync_receive_halted_from_ns();
        let sid = SessionId(session_id.clone());
        {
            let mut store = self.store.lock();
            store.reserved.insert(sid.clone());
            let order_seq = store.bump_order();
            let read_only = self.is_read_only_role();
            let active_halt = store.workspace_e2ee_halt.clone();
            let entry = store.sessions.entry(sid.clone()).or_insert_with(|| {
                let mut created = TrackedSession::new(order_seq, None, None, read_only);
                if let Some(ref halt) = active_halt {
                    drop(Self::apply_terminal_halt_to_session(
                        &mut created,
                        &halt.reason,
                        halt.sync_state.clone(),
                        halt.purge_decrypted_cache,
                        halt.source,
                    ));
                }
                created
            });
            entry.order_seq = order_seq;
        }
        self.verify_custody_before_session_access().await?;
        let ns_halted = self.sync_receive_halted_from_ns();
        let already_synced = !ns_halted && {
            let store = self.store.lock();
            store.workspace_e2ee_halt.is_none()
                && store
                    .sessions
                    .get(&sid)
                    .is_some_and(|st| st.synced && !st.e2ee_halted)
        };
        self.spawn_session_observers(&sid);
        self.emit_subscriptions_if_changed(false);
        if !already_synced {
            self.refresh_session(&sid, true, true).await?;
        }
        Ok(())
    }

    pub(crate) fn release_reserve(self: &Arc<Self>, session_id: &str) {
        let sid = SessionId(session_id.to_string());
        let (removed_reserve, evicted) = {
            let mut store = self.store.lock();
            let mut evicted = Vec::new();
            let was_reserved = store.reserved.remove(&sid);
            if was_reserved {
                let is_current = store.current.as_ref() == Some(&sid);
                let should_evict = !is_current
                    && store
                        .sessions
                        .get(&sid)
                        .is_some_and(|st| st.synced && !st.is_working);
                if should_evict && let Some(mut removed) = store.sessions.remove(&sid) {
                    removed.abort_tasks();
                    evicted.push(sid.clone());
                }
                evicted.extend(store.trim_background_retained());
            }
            (was_reserved, evicted)
        };
        self.prune_session_refresh_gates(&evicted);
        if removed_reserve {
            self.emit_subscriptions_if_changed(false);
        }
    }

    pub(crate) async fn load_older_session(
        self: &Arc<Self>,
        params: LoadOlderSessionParams,
    ) -> PortResult<()> {
        let sid = SessionId(params.session_id.clone());
        let encrypted = self.is_encrypted_workspace();
        self.verify_custody_before_session_access().await?;
        enum Mode {
            NotReady,
            NoOp,
            ExplicitPosition {
                start: Option<u64>,
                anchor: Option<String>,
            },
            RoostCursor {
                cursor: Option<String>,
                expected_gen: u64,
                expected_halt_gen: u64,
                expected_ws_halt_gen: u64,
                seeded_superseded: HashSet<String>,
                seeded_business_ids: HashSet<String>,
            },
            LoroStep {
                merged: Vec<Value>,
                current_start: Option<u64>,
                current_anchor: Option<String>,
            },
        }

        let is_roost_meta = self
            .catalog_coord
            .read()
            .as_ref()
            .and_then(|c| c.session_meta_fields(&sid.0))
            .is_some_and(|m| is_roost_session(&m));

        self.sync_receive_halted_from_ns();
        let mode = {
            let mut store = self.store.lock();
            if let Some(ref halt) = store.workspace_e2ee_halt {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    halt.reason.clone(),
                ));
            }
            let Some(st) = store.sessions.get_mut(&sid) else {
                return Err(PortError::new(PortErrorKind::Conflict, "session_not_ready"));
            };
            if st.e2ee_halted {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    st.reason
                        .clone()
                        .unwrap_or_else(|| "e2ee_workspace_locked".to_string()),
                ));
            }
            let is_roost = is_roost_meta || st.roost_has_more.is_some();
            let roost_options = self.roost_projection_options_for_state(st);
            if !st.synced {
                Mode::NotReady
            } else if params.history_start.is_some()
                || (!is_roost && params.history_anchor_id.is_some())
            {
                Mode::ExplicitPosition {
                    start: params.history_start,
                    anchor: params.history_anchor_id.clone(),
                }
            } else if st.roost_has_more.is_some() {
                if st.roost_has_more == Some(false) {
                    return Ok(());
                }
                if st.roost_loading {
                    return Ok(());
                }
                st.roost_loading = true;
                let (seeded_superseded, seeded_business_ids) =
                    collect_roost_paging_seeds(&st.roost_turns, encrypted);
                Mode::RoostCursor {
                    cursor: st.roost_oldest_cursor.clone(),
                    expected_gen: st.roost_window_gen,
                    expected_halt_gen: st.halt_gen,
                    expected_ws_halt_gen: self.workspace_halt_gen.load(Ordering::Acquire),
                    seeded_superseded,
                    seeded_business_ids,
                }
            } else if is_roost {
                // Empty/cold Roost session MUST NEVER slip into Loro paging (`REQ-CONS-09`).
                Mode::NoOp
            } else {
                let empty_doc = Value::Object(Map::new());
                let doc = st.doc_value.as_ref().unwrap_or(&empty_doc);
                let loro_history = doc
                    .get("history")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let roost_entries =
                    reconstruct_roost_entries_with_options(&st.roost_turns, &roost_options);
                let merged = merge_loro_and_roost_entries(&loro_history, &roost_entries);
                Mode::LoroStep {
                    merged,
                    current_start: st.history_start,
                    current_anchor: st.history_anchor_id.clone(),
                }
            }
        };

        match mode {
            Mode::NoOp => Ok(()),
            Mode::NotReady => Err(PortError::new(PortErrorKind::Conflict, "session_not_ready")),
            Mode::ExplicitPosition { start, anchor } => {
                {
                    let mut store = self.store.lock();
                    if let Some(st) = store.sessions.get_mut(&sid) {
                        st.history_start = start;
                        st.history_anchor_id = anchor;
                    }
                }
                self.flush_session_now(&sid);
                Ok(())
            }
            Mode::LoroStep {
                merged,
                current_start,
                current_anchor,
            } => {
                let effective_start = current_anchor
                    .as_deref()
                    .and_then(|aid| {
                        merged
                            .iter()
                            .rposition(|e| e.get("id").and_then(Value::as_str) == Some(aid))
                    })
                    .or_else(|| current_start.map(|s| (s as usize).min(merged.len())))
                    .unwrap_or(0);
                if effective_start == 0 {
                    return Ok(());
                }
                let next = next_older_window_start(&merged, effective_start);
                let next_anchor = merged
                    .get(next)
                    .and_then(|e| e.get("id"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                {
                    let mut store = self.store.lock();
                    if let Some(st) = store.sessions.get_mut(&sid) {
                        st.history_start = Some(next as u64);
                        st.history_anchor_id = next_anchor;
                    }
                }
                self.flush_session_now(&sid);
                Ok(())
            }
            Mode::RoostCursor {
                cursor,
                expected_gen,
                expected_halt_gen,
                expected_ws_halt_gen,
                seeded_superseded,
                seeded_business_ids,
            } => {
                // Guarantees `roost_loading` is cleared even if this future is cancelled mid-await.
                struct RoostLoadingResetGuard {
                    coord: Arc<WorkspaceSessionCoordinator>,
                    sid: SessionId,
                    armed: bool,
                }
                impl Drop for RoostLoadingResetGuard {
                    fn drop(&mut self) {
                        if self.armed {
                            let mut store = self.coord.store.lock();
                            if let Some(st) = store.sessions.get_mut(&self.sid) {
                                st.roost_loading = false;
                            }
                        }
                    }
                }
                let mut loading_guard = RoostLoadingResetGuard {
                    coord: Arc::clone(self),
                    sid: sid.clone(),
                    armed: true,
                };
                let res = match self
                    .read_roost_page(
                        &sid,
                        cursor.clone(),
                        DEFAULT_ROOST_WINDOW,
                        ReadMode::LocalOnly,
                        &seeded_superseded,
                        &seeded_business_ids,
                    )
                    .await
                {
                    Ok(page) => Ok(page),
                    Err(RoostReadError::ReceiveHalted) => {
                        loading_guard.armed = false;
                        let err = self.handle_receive_halted(&sid, true).await;
                        return Err(err);
                    }
                    Err(RoostReadError::Port(err)) => Err(err),
                };
                let (should_flush, out) = {
                    let mut store = self.store.lock();
                    loading_guard.armed = false;
                    match res {
                        Ok(page) => {
                            if let Some(st) = store.sessions.get_mut(&sid) {
                                st.roost_loading = false;
                                if self.workspace_halt_gen.load(Ordering::Acquire)
                                    != expected_ws_halt_gen
                                    || st.e2ee_halted
                                    || st.halt_gen != expected_halt_gen
                                {
                                    let reason = st
                                        .reason
                                        .clone()
                                        .unwrap_or_else(|| "e2ee_workspace_locked".to_string());
                                    (false, Err(PortError::new(PortErrorKind::Forbidden, reason)))
                                } else {
                                    // Only apply if a concurrent tail reset did not advance the window.
                                    if st.roost_window_gen == expected_gen
                                        && st.roost_oldest_cursor == cursor
                                    {
                                        if page.non_empty {
                                            if !page.turns.is_empty() {
                                                prepend_older_roost_turns_into(
                                                    &mut st.roost_turns,
                                                    page.turns,
                                                );
                                                st.history_anchor_id = None;
                                            }
                                            if page.oldest_cursor.is_some() {
                                                st.roost_oldest_cursor = page.oldest_cursor;
                                            }
                                            st.roost_has_more = Some(page.has_more);
                                            st.suppressed_turn_ids = page.suppressed_turn_ids;
                                            st.authoritative_primary_by_business_id
                                                .extend(page.authoritative_primary_by_business_id);
                                        } else {
                                            st.roost_has_more = Some(false);
                                        }
                                    }
                                    (true, Ok(()))
                                }
                            } else {
                                (false, Ok(()))
                            }
                        }
                        Err(err) => {
                            let halted = if let Some(st) = store.sessions.get_mut(&sid) {
                                st.roost_loading = false;
                                st.e2ee_halted
                            } else {
                                false
                            };
                            (!halted, Err(err))
                        }
                    }
                };
                if should_flush {
                    self.flush_session_now(&sid);
                }
                out
            }
        }
    }

    pub(crate) async fn restore_sessions(
        self: &Arc<Self>,
        params: RestoreSessionSubscriptionsParams,
    ) -> PortResult<()> {
        let reserved_set: HashSet<&str> = params.reserved.iter().map(String::as_str).collect();
        let current_ref = params.current.as_deref();

        // First align reserved set & close current if cleared
        {
            let mut store = self.store.lock();
            store.reserved = params
                .reserved
                .iter()
                .map(|s| SessionId(s.clone()))
                .collect();
            if current_ref.is_none() {
                store.current = None;
            }
        }

        for id in &params.ids {
            if Some(id.as_str()) == current_ref || reserved_set.contains(id.as_str()) {
                continue;
            }
            if let Err(err) = self
                .open_session(
                    OpenSessionParams {
                        session_id: id.clone(),
                        history_start: None,
                        history_anchor_id: None,
                    },
                    false,
                )
                .await
            {
                // Single-session sync failure must not abort restoring remaining sessions.
                drop(err);
            }
        }

        for id in &params.reserved {
            if Some(id.as_str()) == current_ref {
                continue;
            }
            if let Err(err) = self.ensure_session(id.clone()).await {
                drop(err);
            }
        }

        if let Some(cur) = params.current {
            if let Err(err) = self
                .open_session(
                    OpenSessionParams {
                        session_id: cur,
                        history_start: params.history_start,
                        history_anchor_id: params.history_anchor_id,
                    },
                    true,
                )
                .await
            {
                drop(err);
            }
        } else {
            self.close_session(None);
        }

        self.emit_subscriptions_if_changed(true);
        Ok(())
    }

    pub(crate) fn item_detail(&self, params: &ItemDetailParams) -> PortResult<ItemDetailResult> {
        let sid = SessionId(params.session_id.clone());
        let store = self.store.lock();
        let Some(st) = store.sessions.get(&sid) else {
            return Err(PortError::new(PortErrorKind::Conflict, "session_not_ready"));
        };
        if !st.synced {
            return Err(PortError::new(PortErrorKind::Conflict, "session_not_ready"));
        }
        let roost_options = self.roost_projection_options_for_state(st);
        build_item_detail_with_options(
            st.doc_value.as_ref(),
            &st.roost_turns,
            &roost_options,
            &st.tracker,
            params,
        )
        .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "item_not_found"))
    }

    pub(crate) fn inspect_live_status(
        &self,
        params: &SessionLiveStatusParams,
    ) -> SessionLiveStatusResult {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let sid = SessionId(params.session_id.clone());

        let catalog_coord = self.catalog_coord.read().clone();
        let session_meta = catalog_coord
            .as_ref()
            .and_then(|c| c.session_meta_fields(&params.session_id));
        let catalog_presence = catalog_coord
            .as_ref()
            .map(|c| c.presence_snapshot())
            .unwrap_or_default();
        let machine_presence: Option<MachinePresence> =
            catalog_coord.as_ref().map(|c| c.machine_presence());

        let tracked_presence: Vec<(String, Value)> = self
            .store
            .lock()
            .sessions
            .get(&sid)
            .map(|st| st.presence_entries.clone())
            .unwrap_or_default();

        let combined_presence: Vec<(&str, Option<&Value>)> = tracked_presence
            .iter()
            .chain(catalog_presence.iter())
            .map(|(k, v)| (k.as_str(), Some(v)))
            .collect();
        let presence_detail =
            resolve_session_presence_detail(combined_presence, &params.session_id, now_ms);

        let machine_id_owned = params.machine_id.clone().or_else(|| {
            session_meta
                .as_ref()
                .and_then(|m| m.get("machineId"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        });

        inspect_session_live_status(
            &params.session_id,
            machine_id_owned.as_deref(),
            machine_presence.as_ref(),
            presence_detail,
            session_meta.as_ref(),
            now_ms as i64,
        )
    }

    pub(crate) fn abort_all(&self) {
        self.workspace_cancel.cancel();
        *self.local_owner_hex.write() = None;
        let (old_remote, mut old_recovery, handles) = {
            let mut store = self.store.lock();
            let old_remote = self.remote_status_task.lock().take();
            let old_recovery = std::mem::take(&mut *self.recovery_tasks.lock());
            store.current = None;
            store.reserved.clear();
            let mut drained = Vec::new();
            for (_sid, mut st) in std::mem::take(&mut store.sessions) {
                drained.extend(st.take_tasks());
                st.roost_turns.clear();
            }
            (old_remote, old_recovery, drained)
        };
        self.session_refresh_locks.lock().clear();
        self.in_flight_roost_uploads.lock().clear();
        if let Some(task) = old_remote {
            task.abort();
        }
        old_recovery.abort_all();
        drop(old_recovery);
        for h in handles {
            h.abort();
        }
    }
}

#[cfg(test)]
#[path = "session_sync_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "session_sync_r1_tests.rs"]
mod r1_tests;
