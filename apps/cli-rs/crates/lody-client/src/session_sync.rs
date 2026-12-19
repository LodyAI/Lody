use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, merge_loro_and_roost_entries,
    reconstruct_roost_entries_with_options,
};
use lody_mobile_projection::session::resolve_session_presence_banner;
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
use loro_repo_client::loro_repo_types::{
    RemoteHealthState, RepoError, RoomKey, RoomKind, RoostQuery, TxId, WireValue,
};
use loro_repo_client::{ClientError, Namespace, Observed, ReadMode};
use parking_lot::{Mutex, RwLock};
use serde_json::{Map, Value};
use tokio::sync::Mutex as AsyncMutex;
use tokio::task::JoinHandle;

use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::e2ee::ClientE2eeEngine;
use crate::error::map_client_err;
use crate::event_bus::ClientEventBus;
use crate::port::{ClientEventKind, WorkspaceRolePolicy};
use crate::rooms::{
    DEFAULT_REMOTE_ID, json_from_wire_value, session_doc, session_doc_id, session_presence_room,
    session_roost_id, wire_path_from_segments,
};
use crate::session_sync_roost::{
    ROOST_E2EE_CATCHUP_TIMEOUT_MS, RemoteSessionHealth, RoostBlockedSyncDecision, RoostReadError,
    classify_blocked_sync_decision, classify_remote_session_health, collect_roost_paging_seeds,
    e2ee_sealing_is_held, healthy_roost_sync_state, read_visible_roost_page,
    retrying_roost_sync_state, terminal_e2ee_sync_state,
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

struct TrackedSession {
    tracker: SessionProjectionTracker,
    doc_value: Option<Value>,
    roost_turns: Vec<RawRoostTurn>,
    roost_has_more: Option<bool>,
    roost_oldest_cursor: Option<String>,
    roost_window_gen: u64,
    halt_gen: u64,
    e2ee_halted: bool,
    roost_loading: bool,
    roost_sync_state: RoostHistorySyncState,
    history_start: Option<u64>,
    history_anchor_id: Option<String>,
    synced: bool,
    status: String,
    reason: Option<String>,
    presence_entries: Vec<(String, Value)>,
    last_edge_sig: Option<EmissionEdgeSignature>,
    has_published: bool,
    dirty: bool,
    pending_since_ms: Option<u64>,
    last_publish_ms: Option<u64>,
    is_working: bool,
    billable_turn_count: usize,
    steer_receipts: HashMap<String, SteerReceipt>,
    rpc_delivered_turns: HashSet<String>,
    uncertain_inputs: HashSet<String>,
    order_seq: u64,
    tasks: Vec<JoinHandle<()>>,
    flush_task: Option<JoinHandle<()>>,
}

impl TrackedSession {
    fn new(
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
            roost_loading: false,
            roost_sync_state: healthy_roost_sync_state(false, read_only_role),
            history_start,
            history_anchor_id,
            synced: false,
            status: "syncing".to_string(),
            reason: None,
            presence_entries: Vec::new(),
            last_edge_sig: None,
            has_published: false,
            dirty: false,
            pending_since_ms: None,
            last_publish_ms: None,
            is_working: false,
            billable_turn_count: 0,
            steer_receipts: HashMap::new(),
            rpc_delivered_turns: HashSet::new(),
            uncertain_inputs: HashSet::new(),
            order_seq,
            tasks: Vec::new(),
            flush_task: None,
        }
    }

    fn abort_tasks(&mut self) {
        for task in self.tasks.drain(..) {
            task.abort();
        }
        if let Some(flush) = self.flush_task.take() {
            flush.abort();
        }
    }
}

#[derive(Default)]
struct WorkspaceSessionStore {
    current: Option<SessionId>,
    reserved: BTreeSet<SessionId>,
    sessions: BTreeMap<SessionId, TrackedSession>,
    next_order_seq: u64,
    last_subscriptions_sig: Option<(Vec<String>, Vec<String>)>,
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
    workspace_id: WorkspaceId,
    ns: RwLock<Namespace>,
    clock: Arc<dyn ClockPort>,
    event_bus: Arc<ClientEventBus>,
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
    runtime_gen: Arc<Mutex<u64>>,
    catalog_coord: RwLock<Option<Arc<WorkspaceCatalogCoordinator>>>,
    remote_configured: AtomicBool,
    workspace_halt_gen: AtomicU64,
    local_owner_hex: RwLock<Option<String>>,
    remote_status_task: Mutex<Option<JoinHandle<()>>>,
    store: Mutex<WorkspaceSessionStore>,
    refresh_gate: AsyncMutex<()>,
}

impl WorkspaceSessionCoordinator {
    #[allow(clippy::too_many_arguments)]
    fn new(
        workspace_id: WorkspaceId,
        ns: Namespace,
        clock: Arc<dyn ClockPort>,
        event_bus: Arc<ClientEventBus>,
        e2ee_engine: Arc<dyn ClientE2eeEngine>,
        role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
        runtime_gen: Arc<Mutex<u64>>,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
        remote_configured: bool,
    ) -> Arc<Self> {
        let coord = Arc::new(Self {
            workspace_id,
            ns: RwLock::new(ns),
            clock,
            event_bus,
            e2ee_engine,
            role_policy,
            runtime_gen,
            catalog_coord: RwLock::new(catalog_coord),
            remote_configured: AtomicBool::new(remote_configured),
            workspace_halt_gen: AtomicU64::new(0),
            local_owner_hex: RwLock::new(None),
            remote_status_task: Mutex::new(None),
            store: Mutex::new(WorkspaceSessionStore::default()),
            refresh_gate: AsyncMutex::new(()),
        });
        coord.spawn_remote_status_observer();
        coord
    }

    pub(crate) fn is_remote_configured(&self) -> bool {
        self.remote_configured.load(Ordering::Acquire)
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

    async fn ensure_local_owner_hex(&self) {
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

    fn spawn_remote_status_observer(self: &Arc<Self>) {
        if let Some(prev) = self.remote_status_task.lock().take() {
            prev.abort();
        }
        if !self.remote_configured.load(Ordering::Acquire)
            || tokio::runtime::Handle::try_current().is_err()
        {
            return;
        }
        let coord = Arc::clone(self);
        let handle = tokio::spawn(async move {
            let ns = coord.namespace();
            let Ok(mut obs) = ns.subscribe_remote_status(None).await else {
                return;
            };
            let mut workspace_armed = false;
            let mut armed_sessions: HashSet<SessionId> = HashSet::new();
            let in_flight: Arc<Mutex<HashSet<SessionId>>> = Arc::new(Mutex::new(HashSet::new()));
            while let Some(statuses) = obs.next().await {
                let ws_status = statuses
                    .iter()
                    .find(|s| {
                        s.namespace == coord.workspace_id.0 && s.remote_id == DEFAULT_REMOTE_ID
                    })
                    .or_else(|| {
                        statuses
                            .iter()
                            .find(|s| s.namespace == coord.workspace_id.0)
                    });
                let Some(ws_status) = ws_status else {
                    continue;
                };
                let ws_degraded = ws_status.paused
                    || matches!(
                        ws_status.health,
                        RemoteHealthState::Paused
                            | RemoteHealthState::AuthRequired
                            | RemoteHealthState::WriteDenied
                            | RemoteHealthState::Retrying
                    )
                    || (ws_status.health == RemoteHealthState::ProtectionBlocked
                        && ws_status.blocked_rooms.is_empty());
                if ws_degraded {
                    workspace_armed = true;
                }
                let to_recover: Vec<SessionId> = {
                    let store = coord.store.lock();
                    armed_sessions.retain(|sid| store.sessions.contains_key(sid));
                    let mut ready = Vec::new();
                    for (sid, st) in &store.sessions {
                        match classify_remote_session_health(&coord.workspace_id, sid, &statuses) {
                            RemoteSessionHealth::Degraded => {
                                armed_sessions.insert(sid.clone());
                            }
                            RemoteSessionHealth::Healthy => {
                                let was_armed = workspace_armed || armed_sessions.remove(sid);
                                if was_armed
                                    && !st.e2ee_halted
                                    && st.roost_sync_state.phase == "retrying"
                                {
                                    ready.push(sid.clone());
                                }
                            }
                            RemoteSessionHealth::InProgress => {}
                        }
                    }
                    ready
                };
                if !ws_degraded
                    && matches!(
                        ws_status.health,
                        RemoteHealthState::Current | RemoteHealthState::Idle
                    )
                {
                    workspace_armed = false;
                }
                for sid in to_recover {
                    if !in_flight.lock().insert(sid.clone()) {
                        continue;
                    }
                    let c = Arc::clone(&coord);
                    let in_flight_task = Arc::clone(&in_flight);
                    tokio::spawn(async move {
                        struct InFlightGuard {
                            set: Arc<Mutex<HashSet<SessionId>>>,
                            sid: SessionId,
                        }
                        impl Drop for InFlightGuard {
                            fn drop(&mut self) {
                                self.set.lock().remove(&self.sid);
                            }
                        }
                        let _guard = InFlightGuard {
                            set: in_flight_task,
                            sid: sid.clone(),
                        };
                        drop(c.refresh_session(&sid, true, true).await);
                    });
                }
            }
        });
        *self.remote_status_task.lock() = Some(handle);
    }

    fn is_read_only_role(&self) -> bool {
        *self.role_policy.read() == WorkspaceRolePolicy::ReadOnlyRole
    }

    fn namespace(&self) -> Namespace {
        self.ns.read().clone()
    }

    pub(crate) fn replace_namespace(
        self: &Arc<Self>,
        ns: Namespace,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
        remote_configured: bool,
    ) {
        let prev_remote = self
            .remote_configured
            .swap(remote_configured, Ordering::AcqRel);
        *self.ns.write() = ns;
        if catalog_coord.is_some() {
            *self.catalog_coord.write() = catalog_coord;
        }
        self.spawn_remote_status_observer();
        if !prev_remote && remote_configured {
            let (session_ids, recovery_ids): (Vec<SessionId>, Vec<SessionId>) = {
                let mut store = self.store.lock();
                let mut all_ids = Vec::with_capacity(store.sessions.len());
                let mut recover = Vec::new();
                for (sid, st) in &mut store.sessions {
                    st.abort_tasks();
                    all_ids.push(sid.clone());
                    if !st.e2ee_halted && (st.roost_sync_state.phase == "retrying" || !st.synced) {
                        recover.push(sid.clone());
                    }
                }
                (all_ids, recover)
            };
            for sid in session_ids {
                self.spawn_session_observers(&sid);
            }
            if tokio::runtime::Handle::try_current().is_ok() {
                for sid in recovery_ids {
                    let coord = Arc::clone(self);
                    tokio::spawn(async move {
                        drop(coord.refresh_session(&sid, true, true).await);
                    });
                }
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

        let roost_options = self.roost_projection_options();
        let mut store = self.store.lock();
        let is_current = store.current.as_ref() == Some(session_id);
        let st = store.sessions.get_mut(session_id)?;
        let steer_receipts = st.steer_receipts.clone();
        let rpc_delivered = st.rpc_delivered_turns.clone();

        // Combine session room presence + workspace meta presence to derive liveStatus banner.
        let combined_presence: Vec<(&str, Option<&Value>)> = st
            .presence_entries
            .iter()
            .chain(catalog_presence.iter())
            .map(|(k, v)| (k.as_str(), Some(v)))
            .collect();
        let presence_live_json =
            resolve_session_presence_banner(combined_presence, &session_id.0, now_ms)
                .and_then(|banner| serde_json::to_value(banner).ok());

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
        st.billable_turn_count = output.envelope.billable_turn_count.unwrap_or(0);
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
                if let Some(st) = store.sessions.get_mut(session_id) {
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
        read_visible_roost_page(
            &ns,
            &self.workspace_id,
            session_id,
            before,
            limit,
            read_mode,
            self.is_encrypted_workspace(),
            seed_superseded,
            seed_business_ids,
        )
        .await
    }

    fn apply_terminal_halt_to_session(
        st: &mut TrackedSession,
        reason: &str,
        sync_state: RoostHistorySyncState,
        purge_decrypted_cache: bool,
    ) {
        st.abort_tasks();
        st.halt_gen = st.halt_gen.wrapping_add(1);
        st.roost_window_gen = st.roost_window_gen.wrapping_add(1);
        st.e2ee_halted = true;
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
            st.presence_entries.clear();
            st.steer_receipts.clear();
            st.rpc_delivered_turns.clear();
            st.uncertain_inputs.clear();
        }
    }

    pub(crate) fn halt_for_e2ee(
        self: &Arc<Self>,
        reason: &str,
        sync_state: RoostHistorySyncState,
        purge_decrypted_cache: bool,
    ) {
        self.workspace_halt_gen.fetch_add(1, Ordering::AcqRel);
        if purge_decrypted_cache {
            *self.local_owner_hex.write() = None;
        }
        let sids: Vec<SessionId> = {
            let mut store = self.store.lock();
            let mut ids = Vec::with_capacity(store.sessions.len());
            for (sid, st) in &mut store.sessions {
                Self::apply_terminal_halt_to_session(
                    st,
                    reason,
                    sync_state.clone(),
                    purge_decrypted_cache,
                );
                ids.push(sid.clone());
            }
            ids
        };
        for sid in sids {
            self.flush_session_now(&sid);
        }
    }

    /// Synchronously aborts all observers, purges decrypted caches, and clears
    /// `local_owner_hex` for every tracked session during logout (before `emit_state`).
    pub(crate) fn halt_for_logout(&self) {
        self.workspace_halt_gen.fetch_add(1, Ordering::AcqRel);
        if let Some(task) = self.remote_status_task.lock().take() {
            task.abort();
        }
        *self.local_owner_hex.write() = None;
        let sync_state = RoostHistorySyncState {
            source: "streams".to_string(),
            phase: "refused".to_string(),
            http_status: None,
            write_blocked: Some(true),
        };
        let mut store = self.store.lock();
        for st in store.sessions.values_mut() {
            Self::apply_terminal_halt_to_session(
                st,
                "e2ee_workspace_locked",
                sync_state.clone(),
                true,
            );
        }
    }

    pub(crate) fn set_read_only(self: &Arc<Self>, read_only: bool) {
        let sids: Vec<SessionId> = {
            let mut store = self.store.lock();
            let mut ids = Vec::new();
            for (sid, st) in &mut store.sessions {
                let next_wb = if read_only {
                    Some(true)
                } else if st.e2ee_halted || st.roost_sync_state.phase == "refused" {
                    st.roost_sync_state.write_blocked
                } else {
                    None
                };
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
        let should_emit = {
            let mut store = self.store.lock();
            let Some(st) = store.sessions.get_mut(session_id) else {
                return;
            };
            let has_local = st.synced
                || st
                    .doc_value
                    .as_ref()
                    .is_some_and(|v| v.as_object().is_some_and(|m| !m.is_empty()))
                || !st.roost_turns.is_empty();
            if force_offline {
                let sync = sync_state.unwrap_or_else(|| RoostHistorySyncState {
                    source: "streams".to_string(),
                    phase: "refused".to_string(),
                    http_status: None,
                    write_blocked: Some(true),
                });
                Self::apply_terminal_halt_to_session(st, &err.message, sync, purge_cache);
                true
            } else if st.e2ee_halted {
                false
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
                    true
                } else {
                    sync_changed
                }
            }
        };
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
        self.record_refresh_failure_with_sync(session_id, err, None, false, false, immediate);
    }

    async fn handle_receive_halted(
        self: &Arc<Self>,
        session_id: &SessionId,
        immediate: bool,
    ) -> PortError {
        let state = self
            .e2ee_engine
            .state_v2(&self.workspace_id)
            .await
            .ok()
            .flatten();
        let (reason, sync, purge) = terminal_e2ee_sync_state(state.as_ref()).unwrap_or_else(|| {
            (
                "e2ee_upgrade_required".to_string(),
                RoostHistorySyncState {
                    source: "streams".to_string(),
                    phase: "refused".to_string(),
                    http_status: None,
                    write_blocked: Some(true),
                },
                false,
            )
        });
        let err = PortError::new(PortErrorKind::Forbidden, reason);
        self.record_refresh_failure_with_sync(session_id, &err, Some(sync), true, purge, immediate);
        err
    }

    pub(crate) async fn refresh_session(
        self: &Arc<Self>,
        session_id: &SessionId,
        pull_once: bool,
        immediate: bool,
    ) -> PortResult<()> {
        let _gate = self.refresh_gate.lock().await;
        let start_ws_halt_gen = self.workspace_halt_gen.load(Ordering::Acquire);
        let start_session_halt_gen = self
            .store
            .lock()
            .sessions
            .get(session_id)
            .map(|st| st.halt_gen);
        let ns = self.namespace();
        let remote = self.remote_configured.load(Ordering::Acquire);
        let encrypted = self.is_encrypted_workspace();
        let read_only_role = self.is_read_only_role();

        let mut e2ee_state = if encrypted {
            self.e2ee_engine
                .state_v2(&self.workspace_id)
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        if let Some((term_reason, term_sync, purge)) = terminal_e2ee_sync_state(e2ee_state.as_ref())
        {
            let err = PortError::new(PortErrorKind::Forbidden, term_reason);
            self.record_refresh_failure_with_sync(
                session_id,
                &err,
                Some(term_sync),
                true,
                purge,
                immediate,
            );
            return Err(err);
        }
        if encrypted {
            self.ensure_local_owner_hex().await;
        }

        let sync_rooms_list = || {
            vec![
                RoomKey::doc(session_doc_id(session_id)),
                RoomKey::new(
                    RoomKind::RoostStream,
                    session_roost_id(&self.workspace_id, session_id),
                ),
            ]
        };

        let mut write_blocked = read_only_role || e2ee_sealing_is_held(e2ee_state.as_ref());
        let mut remote_sync_err: Option<PortError> = None;
        let mut next_sync_state = healthy_roost_sync_state(true, write_blocked);

        if pull_once && remote {
            match ns
                .sync_rooms(sync_rooms_list(), Some(DEFAULT_REMOTE_ID), true)
                .await
            {
                Ok(report) if report.blocked_rooms > 0 => {
                    let statuses = ns
                        .remote_status(Some(DEFAULT_REMOTE_ID))
                        .await
                        .unwrap_or_default();
                    let decision = classify_blocked_sync_decision(
                        &self.workspace_id,
                        session_id,
                        &statuses,
                        e2ee_state.as_ref(),
                        read_only_role,
                        report.blocked_rooms,
                        encrypted,
                        false,
                    );
                    match decision {
                        RoostBlockedSyncDecision::UnrelatedRoomsOnly => {}
                        RoostBlockedSyncDecision::Terminal { reason, sync_state } => {
                            let force_offline = matches!(
                                reason.as_str(),
                                "e2ee_upgrade_required"
                                    | "e2ee_device_revoked"
                                    | "e2ee_workspace_locked"
                            );
                            let purge = matches!(
                                reason.as_str(),
                                "e2ee_device_revoked" | "e2ee_workspace_locked"
                            );
                            let err = PortError::new(PortErrorKind::Forbidden, reason);
                            self.record_refresh_failure_with_sync(
                                session_id,
                                &err,
                                Some(sync_state),
                                force_offline,
                                purge,
                                immediate,
                            );
                            return Err(err);
                        }
                        RoostBlockedSyncDecision::TransientRetrying {
                            reason,
                            should_refresh_e2ee,
                            sync_state,
                        } => {
                            let mut resolved_sync_state = sync_state;
                            let mut resolved_reason = Some(reason);
                            if should_refresh_e2ee && encrypted {
                                drop(
                                    tokio::time::timeout(
                                        Duration::from_millis(ROOST_E2EE_CATCHUP_TIMEOUT_MS),
                                        self.e2ee_engine.execute_s5_rpc(
                                            "e2eeRefresh",
                                            serde_json::json!({
                                                "workspaceId": self.workspace_id.0
                                            }),
                                        ),
                                    )
                                    .await,
                                );
                                e2ee_state = self
                                    .e2ee_engine
                                    .state_v2(&self.workspace_id)
                                    .await
                                    .ok()
                                    .flatten();
                                write_blocked =
                                    read_only_role || e2ee_sealing_is_held(e2ee_state.as_ref());
                                if let Some((term_reason, term_sync, purge)) =
                                    terminal_e2ee_sync_state(e2ee_state.as_ref())
                                {
                                    let err = PortError::new(PortErrorKind::Forbidden, term_reason);
                                    self.record_refresh_failure_with_sync(
                                        session_id,
                                        &err,
                                        Some(term_sync),
                                        true,
                                        purge,
                                        immediate,
                                    );
                                    return Err(err);
                                }
                                match ns
                                    .sync_rooms(sync_rooms_list(), Some(DEFAULT_REMOTE_ID), true)
                                    .await
                                {
                                    Ok(retry_report) if retry_report.blocked_rooms == 0 => {
                                        resolved_sync_state =
                                            healthy_roost_sync_state(true, write_blocked);
                                        resolved_reason = None;
                                    }
                                    Ok(retry_report) => {
                                        let retry_statuses = ns
                                            .remote_status(Some(DEFAULT_REMOTE_ID))
                                            .await
                                            .unwrap_or_default();
                                        match classify_blocked_sync_decision(
                                            &self.workspace_id,
                                            session_id,
                                            &retry_statuses,
                                            e2ee_state.as_ref(),
                                            read_only_role,
                                            retry_report.blocked_rooms,
                                            false,
                                            false,
                                        ) {
                                            RoostBlockedSyncDecision::UnrelatedRoomsOnly => {
                                                resolved_sync_state =
                                                    healthy_roost_sync_state(true, write_blocked);
                                                resolved_reason = None;
                                            }
                                            RoostBlockedSyncDecision::Terminal {
                                                reason: retry_reason,
                                                sync_state: retry_sync,
                                            } => {
                                                let force_offline = matches!(
                                                    retry_reason.as_str(),
                                                    "e2ee_upgrade_required"
                                                        | "e2ee_device_revoked"
                                                        | "e2ee_workspace_locked"
                                                );
                                                let purge = matches!(
                                                    retry_reason.as_str(),
                                                    "e2ee_device_revoked" | "e2ee_workspace_locked"
                                                );
                                                let err = PortError::new(
                                                    PortErrorKind::Forbidden,
                                                    retry_reason,
                                                );
                                                self.record_refresh_failure_with_sync(
                                                    session_id,
                                                    &err,
                                                    Some(retry_sync),
                                                    force_offline,
                                                    purge,
                                                    immediate,
                                                );
                                                return Err(err);
                                            }
                                            RoostBlockedSyncDecision::TransientRetrying {
                                                reason: retry_reason,
                                                sync_state: retry_sync,
                                                ..
                                            } => {
                                                resolved_sync_state = retry_sync;
                                                resolved_reason = Some(retry_reason);
                                            }
                                        }
                                    }
                                    Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                                        let err =
                                            self.handle_receive_halted(session_id, immediate).await;
                                        return Err(err);
                                    }
                                    Err(raw_err) => {
                                        let err = map_client_err(raw_err);
                                        if matches!(
                                            err.kind,
                                            PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                                        ) {
                                            let sync = RoostHistorySyncState {
                                                source: "streams".to_string(),
                                                phase: "refused".to_string(),
                                                http_status: Some(
                                                    if err.kind == PortErrorKind::Unauthorized {
                                                        401
                                                    } else {
                                                        403
                                                    },
                                                ),
                                                write_blocked: Some(true),
                                            };
                                            self.record_refresh_failure_with_sync(
                                                session_id,
                                                &err,
                                                Some(sync),
                                                false,
                                                false,
                                                immediate,
                                            );
                                            return Err(err);
                                        }
                                        resolved_sync_state =
                                            retrying_roost_sync_state(write_blocked, None);
                                        resolved_reason = Some(err.message);
                                    }
                                }
                            }
                            next_sync_state = resolved_sync_state;
                            if let Some(reason_msg) = resolved_reason {
                                remote_sync_err =
                                    Some(PortError::new(PortErrorKind::Unavailable, reason_msg));
                            }
                        }
                    }
                }
                Ok(_) => {}
                Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                    let err = self.handle_receive_halted(session_id, immediate).await;
                    return Err(err);
                }
                Err(raw_err) => {
                    let err = map_client_err(raw_err);
                    if matches!(
                        err.kind,
                        PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                    ) {
                        let sync = RoostHistorySyncState {
                            source: "streams".to_string(),
                            phase: "refused".to_string(),
                            http_status: Some(if err.kind == PortErrorKind::Unauthorized {
                                401
                            } else {
                                403
                            }),
                            write_blocked: Some(true),
                        };
                        self.record_refresh_failure_with_sync(
                            session_id,
                            &err,
                            Some(sync),
                            false,
                            false,
                            immediate,
                        );
                        return Err(err);
                    }
                    // Non-security transport failure: record reason and fall back to local reads.
                    next_sync_state = retrying_roost_sync_state(write_blocked, None);
                    remote_sync_err = Some(err);
                }
            }
        }

        let initial_read_mode = if pull_once && remote && remote_sync_err.is_none() {
            ReadMode::PullOnce
        } else {
            ReadMode::LocalOnly
        };

        let doc_opt = match self.read_doc_snapshot(session_id, initial_read_mode).await {
            Ok(doc) => doc,
            Err(RoostReadError::ReceiveHalted) => {
                let err = self.handle_receive_halted(session_id, immediate).await;
                return Err(err);
            }
            Err(RoostReadError::Port(err))
                if initial_read_mode == ReadMode::PullOnce
                    && !matches!(
                        err.kind,
                        PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                    ) =>
            {
                next_sync_state = retrying_roost_sync_state(write_blocked, None);
                remote_sync_err.get_or_insert(err);
                match self
                    .read_doc_snapshot(session_id, ReadMode::LocalOnly)
                    .await
                {
                    Ok(doc) => doc,
                    Err(RoostReadError::ReceiveHalted) => {
                        let err = self.handle_receive_halted(session_id, immediate).await;
                        return Err(err);
                    }
                    Err(RoostReadError::Port(local_err)) => {
                        self.record_refresh_failure(session_id, &local_err, immediate);
                        return Err(local_err);
                    }
                }
            }
            Err(RoostReadError::Port(err)) => {
                self.record_refresh_failure(session_id, &err, immediate);
                return Err(err);
            }
        };

        let roost_read_mode = if remote_sync_err.is_some() {
            ReadMode::LocalOnly
        } else {
            initial_read_mode
        };
        let empty_set = HashSet::new();
        let roost_page = match self
            .read_roost_page(
                session_id,
                None,
                DEFAULT_ROOST_WINDOW,
                roost_read_mode,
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
            Err(RoostReadError::Port(err))
                if roost_read_mode == ReadMode::PullOnce
                    && !matches!(
                        err.kind,
                        PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                    ) =>
            {
                next_sync_state = retrying_roost_sync_state(write_blocked, None);
                remote_sync_err.get_or_insert(err);
                match self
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
                    Err(RoostReadError::Port(local_err)) => {
                        self.record_refresh_failure(session_id, &local_err, immediate);
                        return Err(local_err);
                    }
                }
            }
            Err(RoostReadError::Port(err)) => {
                self.record_refresh_failure(session_id, &err, immediate);
                return Err(err);
            }
        };
        let latest_roost = roost_page.turns;
        let latest_has_more = roost_page.has_more;
        let oldest_in_head = roost_page.oldest_cursor;
        let roost_non_empty = roost_page.non_empty;

        let has_local_data = {
            let store = self.store.lock();
            let in_mem = store.sessions.get(session_id).is_some_and(|st| {
                st.synced
                    || st
                        .doc_value
                        .as_ref()
                        .is_some_and(|v| v.as_object().is_some_and(|m| !m.is_empty()))
                    || !st.roost_turns.is_empty()
            });
            in_mem
                || doc_opt
                    .as_ref()
                    .is_some_and(|v| v.as_object().is_some_and(|m| !m.is_empty()))
                || (roost_non_empty && !latest_roost.is_empty())
        };
        if !has_local_data && let Some(err) = remote_sync_err {
            self.record_refresh_failure_with_sync(
                session_id,
                &err,
                Some(next_sync_state),
                false,
                false,
                immediate,
            );
            return Err(err);
        }

        let ephem = ns
            .ephemeral(session_presence_room(session_id), "presence")
            .read()
            .await
            .map(|e| crate::rooms::PresenceRows::from_wire_entries(&e))
            .unwrap_or_default();

        if encrypted {
            let latest_e2ee = self
                .e2ee_engine
                .state_v2(&self.workspace_id)
                .await
                .ok()
                .flatten();
            if let Some((term_reason, term_sync, purge)) =
                terminal_e2ee_sync_state(latest_e2ee.as_ref())
            {
                let err = PortError::new(PortErrorKind::Forbidden, term_reason);
                self.record_refresh_failure_with_sync(
                    session_id,
                    &err,
                    Some(term_sync),
                    true,
                    purge,
                    immediate,
                );
                return Err(err);
            }
        }

        let was_halted = {
            let mut store = self.store.lock();
            let Some(st) = store.sessions.get_mut(session_id) else {
                return Ok(());
            };
            if self.workspace_halt_gen.load(Ordering::Acquire) != start_ws_halt_gen
                || start_session_halt_gen.is_some_and(|g| st.halt_gen != g)
            {
                let reason = st
                    .reason
                    .clone()
                    .unwrap_or_else(|| "e2ee_workspace_locked".to_string());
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
                    }
                    RoostWindowMergeOutcome::Subsumed => {
                        if st.roost_oldest_cursor != oldest_in_head {
                            st.roost_window_gen = st.roost_window_gen.wrapping_add(1);
                        }
                        st.roost_has_more = Some(latest_has_more);
                        st.roost_oldest_cursor = oldest_in_head;
                    }
                    RoostWindowMergeOutcome::Extended => {
                        if st.roost_oldest_cursor.is_none() {
                            st.roost_has_more = Some(latest_has_more);
                            st.roost_oldest_cursor = oldest_in_head;
                        }
                    }
                }
            }
            let prev_halted = st.e2ee_halted;
            st.e2ee_halted = false;
            st.presence_entries = ephem;
            st.roost_sync_state = next_sync_state;
            st.synced = true;
            st.status = "live".to_string();
            st.reason = remote_sync_err.map(|e| e.message);
            prev_halted
        };

        if was_halted {
            self.spawn_session_observers(session_id);
        }
        self.schedule_session_emit(session_id, immediate);
        Ok(())
    }

    fn spawn_session_observers(self: &Arc<Self>, session_id: &SessionId) {
        let mut store = self.store.lock();
        let Some(st) = store.sessions.get_mut(session_id) else {
            return;
        };
        if !st.tasks.is_empty() {
            return;
        }
        let mut spawned = Vec::new();
        let ns = self.namespace();

        // 1. Session Doc observer (`session-{sid}`)
        let doc_coord = Arc::clone(self);
        let doc_sid = session_id.clone();
        let mut doc_obs = session_doc(&ns, session_id).observe_paths();
        spawned.push(tokio::spawn(async move {
            let mut last_tx = TxId::ZERO;
            while let Some(ev) = doc_obs.next().await {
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
                        s.sessions
                            .get(&doc_sid)
                            .filter(|st| !st.e2ee_halted)
                            .map(|st| {
                                (
                                    doc_coord.workspace_halt_gen.load(Ordering::Acquire),
                                    st.halt_gen,
                                )
                            })
                    };
                    let Some((obs_ws_gen, obs_st_gen)) = obs_gen else {
                        continue;
                    };
                    match doc_coord
                        .read_doc_snapshot(&doc_sid, ReadMode::LocalOnly)
                        .await
                    {
                        Ok(Some(doc_val)) => {
                            let roost_opts = doc_coord.roost_projection_options();
                            let applied = {
                                let mut s = doc_coord.store.lock();
                                if let Some(st) = s.sessions.get_mut(&doc_sid)
                                    && !st.e2ee_halted
                                    && doc_coord.workspace_halt_gen.load(Ordering::Acquire)
                                        == obs_ws_gen
                                    && st.halt_gen == obs_st_gen
                                {
                                    let prev_working = st.is_working;
                                    st.doc_value = Some(doc_val);
                                    let next_working = doc_is_working_quick(st, &roost_opts);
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

        // 2. Roost History observer (`{ws}:sh:{sid}`)
        let roost_coord = Arc::clone(self);
        let roost_sid = session_id.clone();
        let mut roost_obs = ns
            .roost(session_roost_id(&self.workspace_id, session_id))
            .observe(RoostQuery::Changes, true);
        spawned.push(tokio::spawn(async move {
            let mut saw_initial = false;
            while let Some(ev) = roost_obs.next().await {
                match ev {
                    Observed::Snapshot(_) => {
                        if !saw_initial {
                            saw_initial = true;
                            continue;
                        }
                    }
                    Observed::Delta(_) | Observed::Invalidated => {}
                }
                let obs_gen = {
                    let s = roost_coord.store.lock();
                    s.sessions
                        .get(&roost_sid)
                        .filter(|st| !st.e2ee_halted)
                        .map(|st| {
                            (
                                roost_coord.workspace_halt_gen.load(Ordering::Acquire),
                                st.halt_gen,
                            )
                        })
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
                        let roost_opts = roost_coord.roost_projection_options();
                        let applied = {
                            let mut s = roost_coord.store.lock();
                            if let Some(st) = s.sessions.get_mut(&roost_sid)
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
                                    }
                                    RoostWindowMergeOutcome::Subsumed => {
                                        if st.roost_oldest_cursor != page.oldest_cursor {
                                            st.roost_window_gen =
                                                st.roost_window_gen.wrapping_add(1);
                                        }
                                        st.roost_has_more = Some(page.has_more);
                                        st.roost_oldest_cursor = page.oldest_cursor;
                                    }
                                    RoostWindowMergeOutcome::Extended => {
                                        if st.roost_oldest_cursor.is_none() {
                                            st.roost_has_more = Some(page.has_more);
                                            st.roost_oldest_cursor = page.oldest_cursor;
                                        }
                                    }
                                }
                                let next_working = doc_or_roost_is_working_quick(st, &roost_opts);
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
        let mut ephem_obs = ns
            .ephemeral(session_presence_room(session_id), "presence")
            .observe();
        spawned.push(tokio::spawn(async move {
            let mut presence = crate::rooms::PresenceRows::default();
            while let Some(ev) = ephem_obs.next().await {
                if let Some(converted) = presence.apply(ev) {
                    let applied = {
                        let mut s = ephem_coord.store.lock();
                        if let Some(st) = s.sessions.get_mut(&ephem_sid)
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

        // 4. Meta & workspace presence watch from WorkspaceCatalogCoordinator
        if let Some(cat) = self.catalog_coord.read().clone() {
            let mut rx = cat.subscribe_changes();
            let cat_coord = Arc::clone(self);
            let cat_sid = session_id.clone();
            spawned.push(tokio::spawn(async move {
                while rx.changed().await.is_ok() {
                    let (tracked, active) = {
                        let s = cat_coord.store.lock();
                        match s.sessions.get(&cat_sid) {
                            Some(st) => (true, !st.e2ee_halted),
                            None => (false, false),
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

    pub(crate) async fn open_session(
        self: &Arc<Self>,
        params: OpenSessionParams,
        make_current: bool,
    ) -> PortResult<()> {
        let sid = SessionId(params.session_id.clone());
        {
            let mut store = self.store.lock();
            let order_seq = store.bump_order();
            if make_current {
                store.current = Some(sid.clone());
            }
            if let Some(existing) = store.sessions.get_mut(&sid) {
                existing.order_seq = order_seq;
                if params.history_start.is_some() {
                    existing.history_start = params.history_start;
                }
                if params.history_anchor_id.is_some() {
                    existing.history_anchor_id = params.history_anchor_id.clone();
                }
            } else {
                store.sessions.insert(
                    sid.clone(),
                    TrackedSession::new(
                        order_seq,
                        params.history_start,
                        params.history_anchor_id,
                        self.is_read_only_role(),
                    ),
                );
            }
            store.trim_background_retained();
        }

        self.spawn_session_observers(&sid);
        self.emit_subscriptions_if_changed(false);
        self.refresh_session(&sid, true, true).await?;
        self.emit_subscriptions_if_changed(false);
        Ok(())
    }

    pub(crate) fn close_session(self: &Arc<Self>, session_id: Option<&str>) {
        let mut changed = false;
        {
            let mut store = self.store.lock();
            if let Some(cur) = store.current.clone()
                && session_id.is_none_or(|s| s == cur.0)
            {
                let should_evict = store.sessions.get(&cur).is_some_and(|st| {
                    st.synced && !st.is_working && !store.reserved.contains(&cur)
                });
                store.current = None;
                if should_evict && let Some(mut removed) = store.sessions.remove(&cur) {
                    removed.abort_tasks();
                }
                changed = true;
            }
            if !store.trim_background_retained().is_empty() {
                changed = true;
            }
        }
        if changed {
            self.emit_subscriptions_if_changed(false);
        }
    }

    pub(crate) async fn ensure_session(self: &Arc<Self>, session_id: String) -> PortResult<()> {
        let sid = SessionId(session_id.clone());
        let already_synced = {
            let mut store = self.store.lock();
            store.reserved.insert(sid.clone());
            let order_seq = store.bump_order();
            let read_only = self.is_read_only_role();
            let entry = store
                .sessions
                .entry(sid.clone())
                .or_insert_with(|| TrackedSession::new(order_seq, None, None, read_only));
            entry.order_seq = order_seq;
            entry.synced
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
        let removed_reserve = {
            let mut store = self.store.lock();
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
                }
                store.trim_background_retained();
            }
            was_reserved
        };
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
        if encrypted {
            let e2ee_state = self
                .e2ee_engine
                .state_v2(&self.workspace_id)
                .await
                .ok()
                .flatten();
            if let Some((term_reason, term_sync, purge)) =
                terminal_e2ee_sync_state(e2ee_state.as_ref())
            {
                let err = PortError::new(PortErrorKind::Forbidden, term_reason);
                self.record_refresh_failure_with_sync(
                    &sid,
                    &err,
                    Some(term_sync),
                    true,
                    purge,
                    true,
                );
                return Err(err);
            }
        }
        enum Mode {
            NotReady,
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

        let roost_options = self.roost_projection_options();
        let mode = {
            let mut store = self.store.lock();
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
            if !st.synced {
                Mode::NotReady
            } else if params.history_start.is_some() || params.history_anchor_id.is_some() {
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
                let read_mode = if self.remote_configured.load(Ordering::Acquire) {
                    ReadMode::PullOnce
                } else {
                    ReadMode::LocalOnly
                };
                let res = match self
                    .read_roost_page(
                        &sid,
                        cursor.clone(),
                        DEFAULT_ROOST_WINDOW,
                        read_mode,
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
                    Err(RoostReadError::Port(err))
                        if read_mode == ReadMode::PullOnce
                            && !matches!(
                                err.kind,
                                PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                            ) =>
                    {
                        match self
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
                            Err(RoostReadError::Port(local_err)) => Err(local_err),
                        }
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
        let roost_options = self.roost_projection_options();
        let store = self.store.lock();
        let Some(st) = store.sessions.get(&sid) else {
            return Err(PortError::new(PortErrorKind::Conflict, "session_not_ready"));
        };
        if !st.synced {
            return Err(PortError::new(PortErrorKind::Conflict, "session_not_ready"));
        }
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

    pub(crate) fn set_steer_receipt(
        &self,
        session_id: &SessionId,
        turn_id: String,
        target_id: String,
        state: &str,
    ) {
        let mut store = self.store.lock();
        if let Some(st) = store.sessions.get_mut(session_id) {
            st.steer_receipts.insert(
                turn_id,
                SteerReceipt {
                    target_id,
                    state: state.to_string(),
                },
            );
        }
    }

    pub(crate) fn clear_steer_receipt(&self, session_id: &SessionId, turn_id: &str) {
        let mut store = self.store.lock();
        if let Some(st) = store.sessions.get_mut(session_id) {
            st.steer_receipts.remove(turn_id);
        }
    }

    pub(crate) fn mark_rpc_delivered(&self, session_id: &SessionId, turn_id: String) {
        let mut store = self.store.lock();
        if let Some(st) = store.sessions.get_mut(session_id) {
            st.rpc_delivered_turns.insert(turn_id.clone());
            st.uncertain_inputs.remove(&turn_id);
        }
    }

    pub(crate) fn clear_uncertain_input(&self, session_id: &SessionId, input_id: &str) {
        let mut store = self.store.lock();
        if let Some(st) = store.sessions.get_mut(session_id) {
            st.uncertain_inputs.remove(input_id);
        }
    }

    pub(crate) fn billable_turn_count(&self, session_id: &SessionId) -> Option<usize> {
        self.store
            .lock()
            .sessions
            .get(session_id)
            .filter(|st| st.synced || st.doc_value.is_some() || !st.roost_turns.is_empty())
            .map(|st| st.billable_turn_count)
    }

    pub(crate) fn session_doc_and_roost_snapshot(
        &self,
        session_id: &SessionId,
    ) -> Option<(bool, Option<Value>, Vec<RawRoostTurn>)> {
        self.store
            .lock()
            .sessions
            .get(session_id)
            .map(|st| (st.synced, st.doc_value.clone(), st.roost_turns.clone()))
    }

    pub(crate) fn set_doc_value_and_flush(
        self: &Arc<Self>,
        session_id: &SessionId,
        doc_value: Value,
    ) {
        let present = {
            let mut store = self.store.lock();
            if let Some(st) = store.sessions.get_mut(session_id) {
                st.doc_value = Some(doc_value);
                st.dirty = true;
                true
            } else {
                false
            }
        };
        if present {
            self.flush_session_now(session_id);
        }
    }

    pub(crate) fn abort_all(&self) {
        if let Some(task) = self.remote_status_task.lock().take() {
            task.abort();
        }
        *self.local_owner_hex.write() = None;
        let mut store = self.store.lock();
        store.current = None;
        store.reserved.clear();
        for (_sid, mut st) in std::mem::take(&mut store.sessions) {
            st.abort_tasks();
            st.roost_turns.clear();
        }
    }
}

/// Shared coordinator registry for S2 session sync, projection, and live streaming.
pub(crate) struct SessionSyncHub {
    clock: Arc<dyn ClockPort>,
    event_bus: Arc<ClientEventBus>,
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
    runtime_gen: Arc<Mutex<u64>>,
    workspaces: Mutex<BTreeMap<WorkspaceId, Arc<WorkspaceSessionCoordinator>>>,
}

impl SessionSyncHub {
    pub(crate) fn new(
        clock: Arc<dyn ClockPort>,
        event_bus: Arc<ClientEventBus>,
        e2ee_engine: Arc<dyn ClientE2eeEngine>,
        role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
    ) -> Self {
        Self {
            clock,
            event_bus,
            e2ee_engine,
            role_policy,
            runtime_gen: Arc::new(Mutex::new(1)),
            workspaces: Mutex::new(BTreeMap::new()),
        }
    }

    pub(crate) fn set_generation(&self, generation: u64) {
        *self.runtime_gen.lock() = generation.max(1);
    }

    pub(crate) fn ensure_workspace(
        &self,
        workspace_id: &WorkspaceId,
        ns: Namespace,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
        remote_configured: bool,
    ) -> Arc<WorkspaceSessionCoordinator> {
        let mut guard = self.workspaces.lock();
        if let Some(existing) = guard.get(workspace_id).cloned() {
            drop(guard);
            existing.replace_namespace(ns, catalog_coord, remote_configured);
            return existing;
        }
        let coord = WorkspaceSessionCoordinator::new(
            workspace_id.clone(),
            ns,
            Arc::clone(&self.clock),
            Arc::clone(&self.event_bus),
            Arc::clone(&self.e2ee_engine),
            Arc::clone(&self.role_policy),
            Arc::clone(&self.runtime_gen),
            catalog_coord,
            remote_configured,
        );
        guard.insert(workspace_id.clone(), Arc::clone(&coord));
        coord
    }

    pub(crate) fn get_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Option<Arc<WorkspaceSessionCoordinator>> {
        self.workspaces.lock().get(workspace_id).cloned()
    }

    pub(crate) fn halt_workspace_for_e2ee(
        &self,
        workspace_id: &WorkspaceId,
        reason: &str,
        sync_state: RoostHistorySyncState,
        purge_decrypted_cache: bool,
    ) {
        if let Some(coord) = self.get_workspace(workspace_id) {
            coord.halt_for_e2ee(reason, sync_state, purge_decrypted_cache);
        }
    }

    /// Pre-logout hook: halts all workspace session coordinators, aborting observers and
    /// purging decrypted caches + `local_owner_hex` strictly before `E2eeState::Locked` fires.
    pub(crate) fn halt_all_for_logout(&self) {
        let coords: Vec<Arc<WorkspaceSessionCoordinator>> =
            self.workspaces.lock().values().cloned().collect();
        for coord in coords {
            coord.halt_for_logout();
        }
    }

    pub(crate) fn set_read_only_all(&self, read_only: bool) {
        let coords: Vec<Arc<WorkspaceSessionCoordinator>> =
            self.workspaces.lock().values().cloned().collect();
        for coord in coords {
            coord.set_read_only(read_only);
        }
    }

    pub(crate) fn detach_workspace(&self, workspace_id: &WorkspaceId) {
        if let Some(coord) = self.workspaces.lock().remove(workspace_id) {
            coord.abort_all();
        }
    }

    pub(crate) fn stop_all(&self) {
        let removed = std::mem::take(&mut *self.workspaces.lock());
        for (_ws, coord) in removed {
            coord.abort_all();
        }
    }
}

fn doc_is_working_quick(st: &TrackedSession, roost_options: &RoostProjectionOptions) -> bool {
    doc_or_roost_is_working_quick(st, roost_options)
}

fn doc_or_roost_is_working_quick(
    st: &TrackedSession,
    roost_options: &RoostProjectionOptions,
) -> bool {
    let empty_doc = Value::Object(Map::new());
    let doc = st.doc_value.as_ref().unwrap_or(&empty_doc);
    let mq = doc
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let loro_history = doc
        .get("history")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if st.roost_turns.is_empty() {
        return lody_mobile_projection::session_is_working(&loro_history, mq);
    }
    let roost_entries = reconstruct_roost_entries_with_options(&st.roost_turns, roost_options);
    let merged = merge_loro_and_roost_entries(&loro_history, &roost_entries);
    lody_mobile_projection::session_is_working(&merged, mq)
}

fn extract_context_window_usage(raw: Option<&Value>) -> Option<(u64, u64)> {
    let map = raw?.as_object()?;
    let to_u64 = |v: &Value| {
        v.as_u64().or_else(|| {
            v.as_f64()
                .filter(|f| f.is_finite() && *f >= 0.0)
                .map(|f| f as u64)
        })
    };
    let used = to_u64(map.get("used")?)?;
    let size = to_u64(map.get("size")?)?;
    (size > 0).then_some((used, size))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RoostWindowMergeOutcome {
    /// Existing turns included older turns outside `latest_page`; `latest_page` merged onto the tail.
    Extended,
    /// `latest_page` completely covered `existing` (contiguous); `oldest_cursor` only shifted if moved.
    Subsumed,
    /// Existing turns were empty or disjoint from `latest_page`; replaced with contiguous tail window.
    DiscontinuousReset,
}

fn merge_latest_roost_turns_into(
    existing: &mut Vec<RawRoostTurn>,
    latest_page: Vec<RawRoostTurn>,
) -> RoostWindowMergeOutcome {
    if existing.is_empty() {
        *existing = latest_page;
        return RoostWindowMergeOutcome::DiscontinuousReset;
    }
    if latest_page.is_empty() {
        return RoostWindowMergeOutcome::Extended;
    }
    let existing_ids: HashSet<&str> = existing.iter().map(|t| t.turn_id.as_str()).collect();
    let latest_ids: HashSet<String> = latest_page.iter().map(|t| t.turn_id.clone()).collect();
    let has_overlap = existing
        .iter()
        .any(|t| latest_ids.contains(t.turn_id.as_str()));
    let directly_chains = latest_page.first().is_some_and(|first| {
        first
            .parents
            .iter()
            .any(|(pid, _)| existing_ids.contains(pid.as_str()))
    });
    if !has_overlap && !directly_chains {
        // Discontinuous gap (>40 turns): reset to contiguous tail window rather than
        // concatenating disjoint history segments.
        *existing = latest_page;
        return RoostWindowMergeOutcome::DiscontinuousReset;
    }
    existing.retain(|t| !latest_ids.contains(&t.turn_id));
    let subsumed = existing.is_empty();
    existing.extend(latest_page);
    if subsumed {
        RoostWindowMergeOutcome::Subsumed
    } else {
        RoostWindowMergeOutcome::Extended
    }
}

fn prepend_older_roost_turns_into(existing: &mut Vec<RawRoostTurn>, older_page: Vec<RawRoostTurn>) {
    if older_page.is_empty() {
        return;
    }
    let existing_ids: HashSet<String> = existing.iter().map(|t| t.turn_id.clone()).collect();
    let mut combined = Vec::with_capacity(older_page.len() + existing.len());
    for turn in older_page {
        if !existing_ids.contains(&turn.turn_id) {
            combined.push(turn);
        }
    }
    combined.append(existing);
    *existing = combined;
}

#[cfg(test)]
#[path = "session_sync_tests.rs"]
mod tests;
