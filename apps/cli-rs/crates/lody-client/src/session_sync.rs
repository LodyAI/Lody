use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use lody_mobile_projection::roost_history::{
    RawRoostTurn, merge_loro_and_roost_entries, reconstruct_roost_entries,
};
use lody_mobile_projection::session::resolve_session_presence_banner;
use lody_mobile_projection::{
    DEFAULT_ROOST_WINDOW, ItemDetailParams, ItemDetailResult, LoadOlderSessionParams,
    MachinePresence, OpenSessionParams, RestoreSessionSubscriptionsParams, RoostHistorySyncState,
    SessionCacheEventPayload, SessionEventPayload, SessionLiveStatusBanner,
    SessionLiveStatusParams, SessionLiveStatusResult, SessionProjectionInput,
    SessionProjectionOutput, SessionProjectionTracker, SessionSubscriptionsEventPayload,
    SteerReceipt, build_item_detail, inspect_session_live_status, next_older_window_start,
    project_session_snapshot, resolve_session_presence_detail, session_cache_event_envelope,
    session_event_envelope, session_subscriptions_envelope,
};
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind, RoostQuery, TxId, WireValue};
use loro_repo_client::{Namespace, Observed, ReadMode};
use parking_lot::{Mutex, RwLock};
use serde_json::{Map, Value};
use tokio::sync::Mutex as AsyncMutex;
use tokio::task::JoinHandle;

use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::error::map_client_err;
use crate::event_bus::ClientEventBus;
use crate::port::ClientEventKind;
use crate::rooms::{
    DEFAULT_REMOTE_ID, json_from_wire_value, session_doc, session_doc_id, session_presence_room,
    session_roost_id, wire_path_from_segments,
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
}

struct TrackedSession {
    tracker: SessionProjectionTracker,
    doc_value: Option<Value>,
    roost_turns: Vec<RawRoostTurn>,
    roost_has_more: Option<bool>,
    roost_oldest_cursor: Option<String>,
    roost_loading: bool,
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
    fn new(order_seq: u64, history_start: Option<u64>, history_anchor_id: Option<String>) -> Self {
        Self {
            tracker: SessionProjectionTracker::new(),
            doc_value: None,
            roost_turns: Vec::new(),
            roost_has_more: None,
            roost_oldest_cursor: None,
            roost_loading: false,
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
    runtime_gen: Arc<Mutex<u64>>,
    catalog_coord: RwLock<Option<Arc<WorkspaceCatalogCoordinator>>>,
    remote_configured: AtomicBool,
    store: Mutex<WorkspaceSessionStore>,
    refresh_gate: AsyncMutex<()>,
}

impl WorkspaceSessionCoordinator {
    fn new(
        workspace_id: WorkspaceId,
        ns: Namespace,
        clock: Arc<dyn ClockPort>,
        event_bus: Arc<ClientEventBus>,
        runtime_gen: Arc<Mutex<u64>>,
        catalog_coord: Option<Arc<WorkspaceCatalogCoordinator>>,
        remote_configured: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            workspace_id,
            ns: RwLock::new(ns),
            clock,
            event_bus,
            runtime_gen,
            catalog_coord: RwLock::new(catalog_coord),
            remote_configured: AtomicBool::new(remote_configured),
            store: Mutex::new(WorkspaceSessionStore::default()),
            refresh_gate: AsyncMutex::new(()),
        })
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
        if !prev_remote && remote_configured {
            let session_ids: Vec<SessionId> = {
                let mut store = self.store.lock();
                let ids: Vec<SessionId> = store.sessions.keys().cloned().collect();
                for st in store.sessions.values_mut() {
                    st.abort_tasks();
                }
                ids
            };
            for sid in session_ids {
                self.spawn_session_observers(&sid);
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

        let history_sync = Some(RoostHistorySyncState {
            source: "streams".to_string(),
            phase: if st.synced {
                "live".to_string()
            } else {
                "syncing".to_string()
            },
            http_status: None,
            write_blocked: None,
        });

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
    ) -> PortResult<Option<Value>> {
        let root_path = wire_path_from_segments(&[])?.0;
        let ns = self.namespace();
        let handle = session_doc(&ns, session_id);
        match handle.read(root_path, read_mode).await {
            Ok(snap) => Ok(Some(json_from_wire_value(WireValue(snap.value))?)),
            Err(err) => {
                let mapped = map_client_err(err);
                if mapped.kind == PortErrorKind::NotFound {
                    Ok(None)
                } else {
                    Err(mapped)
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
    ) -> PortResult<(Vec<RawRoostTurn>, bool, Option<String>, bool)> {
        let ns = self.namespace();
        let roost = ns.roost(session_roost_id(&self.workspace_id, session_id));
        let headers_wire = match roost
            .read(
                RoostQuery::Headers {
                    before,
                    after: None,
                    limit,
                },
                read_mode,
            )
            .await
        {
            Ok(val) => val,
            Err(err) => {
                let mapped = map_client_err(err);
                if mapped.kind == PortErrorKind::NotFound {
                    return Ok((Vec::new(), false, None, false));
                }
                return Err(mapped);
            }
        };
        let headers_json = json_from_wire_value(WireValue(headers_wire))?;
        let root = headers_json.get("data").unwrap_or(&headers_json);
        let headers = root
            .get("headers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if headers.is_empty() {
            return Ok((Vec::new(), false, None, false));
        }

        let mut turn_ids = Vec::with_capacity(headers.len());
        let mut oldest_id: Option<String> = None;
        for h in &headers {
            if let Some(tid) = h
                .pointer("/header/turn_id")
                .or_else(|| h.get("turn_id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let owned = tid.to_string();
                oldest_id = Some(owned.clone());
                turn_ids.push(owned);
            }
        }

        let has_more = root
            .get("has_more")
            .and_then(Value::as_bool)
            .unwrap_or(headers.len() >= limit);

        if turn_ids.is_empty() {
            return Ok((Vec::new(), has_more, oldest_id, true));
        }

        let turns_wire = roost
            .read(RoostQuery::Turns { turn_ids }, read_mode)
            .await
            .map_err(map_client_err)?;
        let turns_json = json_from_wire_value(WireValue(turns_wire))?;
        let turns_root = turns_json.get("data").unwrap_or(&turns_json);
        let raw_items = turns_root
            .get("turns")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut page_turns: Vec<RawRoostTurn> = raw_items
            .iter()
            .filter_map(RawRoostTurn::from_roost_turns_item)
            .collect();
        // `Headers` yields newest-first; `reconstruct_roost_entries` requires oldest-to-newest.
        page_turns.reverse();
        Ok((page_turns, has_more, oldest_id, true))
    }

    fn record_refresh_failure(
        self: &Arc<Self>,
        session_id: &SessionId,
        err: &PortError,
        immediate: bool,
    ) {
        let has_local = {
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
            st.reason = Some(err.message.clone());
            if !has_local {
                st.synced = false;
                st.status = "error".to_string();
            }
            has_local
        };
        if !has_local {
            self.schedule_session_emit(session_id, immediate);
        }
    }

    pub(crate) async fn refresh_session(
        self: &Arc<Self>,
        session_id: &SessionId,
        pull_once: bool,
        immediate: bool,
    ) -> PortResult<()> {
        let _gate = self.refresh_gate.lock().await;
        let ns = self.namespace();
        let remote = self.remote_configured.load(Ordering::Acquire);
        let mut remote_sync_err: Option<PortError> = None;
        if pull_once && remote {
            match ns
                .sync_rooms(
                    vec![
                        RoomKey::doc(session_doc_id(session_id)),
                        RoomKey::new(
                            RoomKind::RoostStream,
                            session_roost_id(&self.workspace_id, session_id),
                        ),
                    ],
                    Some(DEFAULT_REMOTE_ID),
                    true,
                )
                .await
            {
                Ok(report) if report.blocked_rooms > 0 => {
                    let err = PortError::new(
                        PortErrorKind::Forbidden,
                        format!(
                            "session room sync blocked ({} blocked rooms)",
                            report.blocked_rooms
                        ),
                    );
                    self.record_refresh_failure(session_id, &err, immediate);
                    return Err(err);
                }
                Ok(_) => {}
                Err(raw_err) => {
                    let err = map_client_err(raw_err);
                    if matches!(
                        err.kind,
                        PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                    ) {
                        self.record_refresh_failure(session_id, &err, immediate);
                        return Err(err);
                    }
                    // Non-security transport failure: record reason and fall back to local reads.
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
            Err(err)
                if initial_read_mode == ReadMode::PullOnce
                    && !matches!(
                        err.kind,
                        PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                    ) =>
            {
                remote_sync_err.get_or_insert(err);
                match self
                    .read_doc_snapshot(session_id, ReadMode::LocalOnly)
                    .await
                {
                    Ok(doc) => doc,
                    Err(local_err) => {
                        self.record_refresh_failure(session_id, &local_err, immediate);
                        return Err(local_err);
                    }
                }
            }
            Err(err) => {
                self.record_refresh_failure(session_id, &err, immediate);
                return Err(err);
            }
        };

        let roost_read_mode = if remote_sync_err.is_some() {
            ReadMode::LocalOnly
        } else {
            initial_read_mode
        };
        let (latest_roost, latest_has_more, oldest_in_head, roost_non_empty) = match self
            .read_roost_page(session_id, None, DEFAULT_ROOST_WINDOW, roost_read_mode)
            .await
        {
            Ok(page) => page,
            Err(err)
                if roost_read_mode == ReadMode::PullOnce
                    && !matches!(
                        err.kind,
                        PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                    ) =>
            {
                remote_sync_err.get_or_insert(err);
                match self
                    .read_roost_page(session_id, None, DEFAULT_ROOST_WINDOW, ReadMode::LocalOnly)
                    .await
                {
                    Ok(page) => page,
                    Err(local_err) => {
                        self.record_refresh_failure(session_id, &local_err, immediate);
                        return Err(local_err);
                    }
                }
            }
            Err(err) => {
                self.record_refresh_failure(session_id, &err, immediate);
                return Err(err);
            }
        };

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
            self.record_refresh_failure(session_id, &err, immediate);
            return Err(err);
        }

        let ephem = ns
            .ephemeral(session_presence_room(session_id), "presence")
            .read()
            .await
            .map(|e| crate::rooms::PresenceRows::from_wire_entries(&e))
            .unwrap_or_default();

        {
            let mut store = self.store.lock();
            let Some(st) = store.sessions.get_mut(session_id) else {
                return Ok(());
            };
            if let Some(doc_val) = doc_opt {
                st.doc_value = Some(doc_val);
            } else if st.doc_value.is_none() {
                st.doc_value = Some(Value::Object(Map::new()));
            }
            if roost_non_empty {
                let reset = merge_latest_roost_turns_into(&mut st.roost_turns, latest_roost);
                if reset || st.roost_oldest_cursor.is_none() {
                    st.roost_has_more = Some(latest_has_more);
                    st.roost_oldest_cursor = oldest_in_head;
                }
            }
            st.presence_entries = ephem;
            st.synced = true;
            st.status = "live".to_string();
            st.reason = remote_sync_err.map(|e| e.message);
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
                if should_refresh
                    && let Ok(Some(doc_val)) = doc_coord
                        .read_doc_snapshot(&doc_sid, ReadMode::LocalOnly)
                        .await
                {
                    let edge_flip = {
                        let mut s = doc_coord.store.lock();
                        if let Some(st) = s.sessions.get_mut(&doc_sid) {
                            let prev_working = st.is_working;
                            st.doc_value = Some(doc_val);
                            let next_working = doc_is_working_quick(st);
                            prev_working && !next_working
                        } else {
                            false
                        }
                    };
                    doc_coord.schedule_session_emit(&doc_sid, edge_flip);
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
                if let Ok((page, has_more, oldest, non_empty)) = roost_coord
                    .read_roost_page(&roost_sid, None, DEFAULT_ROOST_WINDOW, ReadMode::LocalOnly)
                    .await
                    && non_empty
                {
                    let edge_flip = {
                        let mut s = roost_coord.store.lock();
                        if let Some(st) = s.sessions.get_mut(&roost_sid) {
                            let prev_working = st.is_working;
                            let reset = merge_latest_roost_turns_into(&mut st.roost_turns, page);
                            if reset || st.roost_oldest_cursor.is_none() {
                                st.roost_has_more = Some(has_more);
                                st.roost_oldest_cursor = oldest;
                            }
                            let next_working = doc_or_roost_is_working_quick(st);
                            prev_working && !next_working
                        } else {
                            false
                        }
                    };
                    roost_coord.schedule_session_emit(&roost_sid, edge_flip);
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
                    {
                        let mut s = ephem_coord.store.lock();
                        if let Some(st) = s.sessions.get_mut(&ephem_sid) {
                            st.presence_entries = converted;
                        }
                    }
                    ephem_coord.schedule_session_emit(&ephem_sid, true);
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
                    let tracked = cat_coord.store.lock().sessions.contains_key(&cat_sid);
                    if !tracked {
                        break;
                    }
                    cat_coord.schedule_session_emit(&cat_sid, false);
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
                    TrackedSession::new(order_seq, params.history_start, params.history_anchor_id),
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
            let entry = store
                .sessions
                .entry(sid.clone())
                .or_insert_with(|| TrackedSession::new(order_seq, None, None));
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
        enum Mode {
            NotReady,
            ExplicitPosition {
                start: Option<u64>,
                anchor: Option<String>,
            },
            RoostCursor(Option<String>),
            LoroStep {
                merged: Vec<Value>,
                current_start: Option<u64>,
                current_anchor: Option<String>,
            },
        }

        let mode = {
            let mut store = self.store.lock();
            let Some(st) = store.sessions.get_mut(&sid) else {
                return Err(PortError::new(PortErrorKind::Conflict, "session_not_ready"));
            };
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
                Mode::RoostCursor(st.roost_oldest_cursor.clone())
            } else {
                let empty_doc = Value::Object(Map::new());
                let doc = st.doc_value.as_ref().unwrap_or(&empty_doc);
                let loro_history = doc
                    .get("history")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let roost_entries = reconstruct_roost_entries(&st.roost_turns);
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
            Mode::RoostCursor(cursor) => {
                let read_mode = if self.remote_configured.load(Ordering::Acquire) {
                    ReadMode::PullOnce
                } else {
                    ReadMode::LocalOnly
                };
                let res = self
                    .read_roost_page(&sid, cursor, DEFAULT_ROOST_WINDOW, read_mode)
                    .await;
                let out = {
                    let mut store = self.store.lock();
                    match res {
                        Ok((older_turns, has_more, next_cursor, non_empty)) => {
                            if let Some(st) = store.sessions.get_mut(&sid) {
                                st.roost_loading = false;
                                if non_empty && !older_turns.is_empty() {
                                    prepend_older_roost_turns_into(
                                        &mut st.roost_turns,
                                        older_turns,
                                    );
                                    st.roost_oldest_cursor = next_cursor;
                                    st.roost_has_more = Some(has_more);
                                    st.history_anchor_id = None;
                                } else {
                                    st.roost_has_more = Some(false);
                                }
                            }
                            Ok(())
                        }
                        Err(err) => {
                            if let Some(st) = store.sessions.get_mut(&sid) {
                                st.roost_loading = false;
                            }
                            Err(err)
                        }
                    }
                };
                self.flush_session_now(&sid);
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
        build_item_detail(st.doc_value.as_ref(), &st.roost_turns, &st.tracker, params)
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
        let mut store = self.store.lock();
        store.current = None;
        store.reserved.clear();
        for (_sid, mut st) in std::mem::take(&mut store.sessions) {
            st.abort_tasks();
        }
    }
}

/// Shared coordinator registry for S2 session sync, projection, and live streaming.
pub(crate) struct SessionSyncHub {
    clock: Arc<dyn ClockPort>,
    event_bus: Arc<ClientEventBus>,
    runtime_gen: Arc<Mutex<u64>>,
    workspaces: Mutex<BTreeMap<WorkspaceId, Arc<WorkspaceSessionCoordinator>>>,
}

impl SessionSyncHub {
    pub(crate) fn new(clock: Arc<dyn ClockPort>, event_bus: Arc<ClientEventBus>) -> Self {
        Self {
            clock,
            event_bus,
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

fn doc_is_working_quick(st: &TrackedSession) -> bool {
    doc_or_roost_is_working_quick(st)
}

fn doc_or_roost_is_working_quick(st: &TrackedSession) -> bool {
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
    let roost_entries = reconstruct_roost_entries(&st.roost_turns);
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

fn merge_latest_roost_turns_into(
    existing: &mut Vec<RawRoostTurn>,
    latest_page: Vec<RawRoostTurn>,
) -> bool {
    if existing.is_empty() {
        *existing = latest_page;
        return true;
    }
    if latest_page.is_empty() {
        return false;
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
        return true;
    }
    existing.retain(|t| !latest_ids.contains(&t.turn_id));
    existing.extend(latest_page);
    false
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
mod tests {
    use super::*;

    #[test]
    fn store_bounds_retained_working_sessions_and_respects_reserved_set() {
        let mut store = WorkspaceSessionStore {
            current: Some(SessionId("cur".to_string())),
            reserved: BTreeSet::from([SessionId("res".to_string())]),
            ..Default::default()
        };

        for (idx, name, working) in [
            (1, "w1", true),
            (2, "w2", true),
            (3, "idle-old", false),
            (4, "w3", true),
            (5, "w4", true),
            (6, "res", false),
            (7, "cur", false),
        ] {
            let sid = SessionId(name.to_string());
            let mut st = TrackedSession::new(idx, None, None);
            st.synced = true;
            st.is_working = working;
            store.sessions.insert(sid, st);
        }

        let evicted = store.trim_background_retained();
        // `idle-old` (synced + idle, not reserved, not current) AND oldest working `w1` evicted
        assert!(evicted.contains(&SessionId("idle-old".to_string())));
        assert!(evicted.contains(&SessionId("w1".to_string())));
        assert!(!store.sessions.contains_key(&SessionId("w1".to_string())));
        assert!(store.sessions.contains_key(&SessionId("w2".to_string())));
        assert!(store.sessions.contains_key(&SessionId("w3".to_string())));
        assert!(store.sessions.contains_key(&SessionId("w4".to_string())));
        assert!(store.sessions.contains_key(&SessionId("res".to_string())));
        assert!(store.sessions.contains_key(&SessionId("cur".to_string())));

        let (ids, reserved) = store.subscription_lists();
        assert_eq!(ids.first().map(String::as_str), Some("cur"));
        assert_eq!(reserved, vec!["res".to_string()]);
    }

    #[tokio::test]
    async fn refresh_session_fails_closed_on_blocked_sync_without_clobbering_cache() {
        use lody_ports::VirtualClock;
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, decode_json_body,
            encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
        use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

        let (client_io, server_io) = duplex(256 * 1024);
        let (outbound_tx, mut outbound_rx) =
            tokio::sync::mpsc::unbounded_channel::<ServerMessage>();
        let srv_task = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let writer_task = tokio::spawn(async move {
                while let Some(msg) = outbound_rx.recv().await {
                    if let Ok(frame) = encode_length_prefixed(&msg)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                }
            });

            let mut tx_seq = 1u64;
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let req_id = env.req_id;
                let reply = match env.request {
                    ClientRequest::SyncRooms { .. } => {
                        tx_seq += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::SyncReport {
                                tx_id: TxId(tx_seq),
                                pushed_frames: 0,
                                pulled_frames: 0,
                                blocked_rooms: 1,
                            },
                        }
                    }
                    ClientRequest::DocRead { .. } => ServerMessage::Err {
                        req_id,
                        error: RepoError::RoomNotFound(RoomKey::doc("session-s-fail")),
                    },
                    ClientRequest::RoostRead { .. } => ServerMessage::Err {
                        req_id,
                        error: RepoError::RoomNotFound(RoomKey::new(
                            RoomKind::RoostStream,
                            "ws-r23:sh:s-fail",
                        )),
                    },
                    _ => {
                        tx_seq += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(tx_seq),
                                room_tx_id: TxId(tx_seq),
                            },
                        }
                    }
                };
                if outbound_tx.send(reply).is_err() {
                    break;
                }
            }
            writer_task.abort();
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let bus = Arc::new(ClientEventBus::new(
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            32,
        ));
        let mut rx = bus.subscribe();
        let ns = repo_client.namespace("ws-r23", NamespaceConfig::default());
        let coord = WorkspaceSessionCoordinator::new(
            WorkspaceId("ws-r23".to_string()),
            ns,
            clock,
            bus,
            Arc::new(Mutex::new(1)),
            None,
            true,
        );

        // 1. Local empty + blocked remote sync -> must error and never mark synced/live/sendReady=true.
        let err = coord
            .open_session(
                OpenSessionParams {
                    session_id: "s-fail".to_string(),
                    history_start: None,
                    history_anchor_id: None,
                },
                true,
            )
            .await
            .expect_err("blocked sync on empty session must fail");
        assert_eq!(err.kind, PortErrorKind::Forbidden);

        let (synced, doc_val, _) = coord
            .session_doc_and_roost_snapshot(&SessionId("s-fail".to_string()))
            .expect("tracked session exists");
        assert!(!synced, "failed sync must not mark synced=true");
        assert!(doc_val.is_none(), "failed sync must not populate empty doc");

        let mut saw_error_not_send_ready = false;
        while let Ok(ev) = rx.try_recv() {
            if let ClientEventKind::Runtime { event_json } = ev.kind
                && let Ok(val) = serde_json::from_str::<Value>(&event_json)
                && val["method"] == "session"
            {
                let sess: Value =
                    serde_json::from_str(val["payload"]["session"].as_str().expect("session json"))
                        .expect("parse inner session");
                assert_ne!(sess["status"], "live");
                assert_ne!(sess["sendReady"], Value::Bool(true));
                if sess["status"] == "error" && sess["sendReady"] == Value::Bool(false) {
                    saw_error_not_send_ready = true;
                }
            }
        }
        assert!(
            saw_error_not_send_ready,
            "expected error session event with sendReady=false"
        );

        // 2. When local cache already exists, subsequent blocked sync must fail WITHOUT overwriting cache.
        let cached_doc = serde_json::json!({
            "history": [{ "id": "u-cached", "role": "user", "status": "complete", "finished": true, "items": [] }]
        });
        coord.set_doc_value_and_flush(&SessionId("s-fail".to_string()), cached_doc.clone());
        let err2 = coord
            .refresh_session(&SessionId("s-fail".to_string()), true, true)
            .await
            .expect_err("blocked sync with existing cache still returns error");
        assert_eq!(err2.kind, PortErrorKind::Forbidden);
        let (_, doc_after, _) = coord
            .session_doc_and_roost_snapshot(&SessionId("s-fail".to_string()))
            .expect("tracked session exists");
        assert_eq!(
            doc_after,
            Some(cached_doc),
            "cached doc must not be overwritten on sync error"
        );

        coord.abort_all();
        srv_task.abort();
    }

    #[tokio::test]
    async fn refresh_session_reads_local_history_on_transport_error_and_restore_continues() {
        use lody_ports::VirtualClock;
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, decode_json_body,
            encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
        use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

        let (client_io, server_io) = duplex(256 * 1024);
        let (outbound_tx, mut outbound_rx) =
            tokio::sync::mpsc::unbounded_channel::<ServerMessage>();
        let srv_task = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let writer_task = tokio::spawn(async move {
                while let Some(msg) = outbound_rx.recv().await {
                    if let Ok(frame) = encode_length_prefixed(&msg)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                }
            });

            let mut tx_seq = 1u64;
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let req_id = env.req_id;
                let reply = match env.request {
                    ClientRequest::SyncRooms { .. } => ServerMessage::Err {
                        req_id,
                        error: RepoError::Storage("remote_transport_offline".into()),
                    },
                    ClientRequest::DocRead { room, .. } => {
                        if room.id == "session-s-local-ok" {
                            tx_seq += 1;
                            let doc = serde_json::json!({
                                "history": [{
                                    "id": "u-local-1",
                                    "role": "user",
                                    "status": "complete",
                                    "finished": true,
                                    "items": [{ "type": "text", "text": "Offline cached prompt" }]
                                }]
                            });
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(tx_seq),
                                    room_tx_id: TxId(tx_seq),
                                    value: serde_json::from_value(doc).expect("wire val"),
                                },
                            }
                        } else {
                            ServerMessage::Err {
                                req_id,
                                error: RepoError::RoomNotFound(room),
                            }
                        }
                    }
                    ClientRequest::RoostRead { room, .. } => ServerMessage::Err {
                        req_id,
                        error: RepoError::RoomNotFound(room),
                    },
                    _ => {
                        tx_seq += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(tx_seq),
                                room_tx_id: TxId(tx_seq),
                            },
                        }
                    }
                };
                if outbound_tx.send(reply).is_err() {
                    break;
                }
            }
            writer_task.abort();
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let bus = Arc::new(ClientEventBus::new(
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            64,
        ));
        let mut rx = bus.subscribe();
        let ns = repo_client.namespace("ws-r23-offline", NamespaceConfig::default());
        let coord = WorkspaceSessionCoordinator::new(
            WorkspaceId("ws-r23-offline".to_string()),
            ns,
            clock,
            bus,
            Arc::new(Mutex::new(1)),
            None,
            true,
        );

        // `s-empty-fail` has no local data + transport error -> fails closed (`error`, `sendReady=false`).
        // `s-local-ok` has local history -> `restore_sessions` must continue past `s-empty-fail`
        // and serve `s-local-ok` as `live` + `sendReady=true` with recorded transport `reason`.
        coord
            .restore_sessions(RestoreSessionSubscriptionsParams {
                ids: vec!["s-empty-fail".to_string(), "s-local-ok".to_string()],
                reserved: Vec::new(),
                current: Some("s-local-ok".to_string()),
                history_start: None,
                history_anchor_id: None,
            })
            .await
            .expect("restore_sessions must not abort on single session failure");

        let (empty_synced, _, _) = coord
            .session_doc_and_roost_snapshot(&SessionId("s-empty-fail".to_string()))
            .expect("empty failing session tracked");
        assert!(!empty_synced);

        let (ok_synced, ok_doc, _) = coord
            .session_doc_and_roost_snapshot(&SessionId("s-local-ok".to_string()))
            .expect("local session tracked");
        assert!(ok_synced, "local history session must become synced");
        assert!(
            ok_doc
                .as_ref()
                .and_then(|d| d["history"].as_array())
                .is_some_and(|a| !a.is_empty()),
            "local doc history must be loaded via ReadMode::LocalOnly"
        );

        let mut saw_local_live = false;
        while let Ok(ev) = rx.try_recv() {
            if let ClientEventKind::Runtime { event_json } = ev.kind
                && let Ok(val) = serde_json::from_str::<Value>(&event_json)
                && val["method"] == "session"
                && val["payload"]["sessionId"] == "s-local-ok"
            {
                let sess: Value =
                    serde_json::from_str(val["payload"]["session"].as_str().expect("session json"))
                        .expect("parse inner session");
                if sess["status"] == "live" && sess["sendReady"] == Value::Bool(true) {
                    assert!(
                        sess["reason"]
                            .as_str()
                            .is_some_and(|r| r.contains("remote_transport_offline")),
                        "expected transport error reason preserved, got {sess:?}"
                    );
                    saw_local_live = true;
                }
            }
        }
        assert!(
            saw_local_live,
            "expected s-local-ok to emit live + sendReady=true from local read"
        );

        coord.abort_all();
        srv_task.abort();
    }

    #[tokio::test]
    async fn ensure_workspace_rebinds_session_coordinator_to_promoted_namespace() {
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
            encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
        use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

        let (client_io, server_io) = duplex(256 * 1024);
        let saw_remote_sync = Arc::new(AtomicBool::new(false));
        let saw_remote_sync_srv = Arc::clone(&saw_remote_sync);
        let srv_task = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut payload = vec![0u8; len];
                if reader.read_exact(&mut payload).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&payload) else {
                    continue;
                };
                let data = match env.request {
                    ClientRequest::SyncRooms { remote_id, .. } => {
                        if remote_id.as_deref() == Some(DEFAULT_REMOTE_ID) {
                            saw_remote_sync_srv.store(true, Ordering::SeqCst);
                        }
                        RpcResult::SyncReport {
                            tx_id: TxId(0),
                            pushed_frames: 0,
                            pulled_frames: 0,
                            blocked_rooms: 0,
                        }
                    }
                    ClientRequest::DocRead { .. } | ClientRequest::RoostRead { .. } => {
                        RpcResult::DocSnapshot {
                            tx_id: TxId(0),
                            room_tx_id: TxId(0),
                            value: serde_json::from_value(serde_json::json!({ "history": [] }))
                                .expect("wv"),
                        }
                    }
                    _ => RpcResult::Ack {
                        tx_id: TxId(0),
                        room_tx_id: TxId(0),
                    },
                };
                let msg = ServerMessage::Ok {
                    req_id: env.req_id,
                    data,
                };
                if let Ok(frame) = encode_length_prefixed(&msg) {
                    drop(writer.write_all(&frame).await);
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let clock: Arc<dyn ClockPort> = Arc::new(lody_ports::VirtualClock::new(1_000));
        let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 16));
        let hub = SessionSyncHub::new(clock, bus);
        let ws = WorkspaceId("ws-promote-sess".to_string());
        let sid = SessionId("s-promote".to_string());

        let offline_ns = repo_client.namespace(
            &ws.0,
            NamespaceConfig {
                remote_id: None,
                ..NamespaceConfig::default()
            },
        );
        let coord = hub.ensure_workspace(&ws, offline_ns, None, false);
        coord
            .refresh_session(&sid, true, true)
            .await
            .expect("offline refresh");
        assert!(!saw_remote_sync.load(Ordering::SeqCst));

        let promoted_ns = repo_client.namespace(
            &ws.0,
            NamespaceConfig {
                remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
                ..NamespaceConfig::default()
            },
        );
        let promoted_coord = hub.ensure_workspace(&ws, promoted_ns, None, true);
        assert!(Arc::ptr_eq(&coord, &promoted_coord));
        promoted_coord
            .refresh_session(&sid, true, true)
            .await
            .expect("promoted refresh");
        assert!(
            saw_remote_sync.load(Ordering::SeqCst),
            "promoted session coordinator must switch to promoted_ns and sync remote"
        );

        hub.stop_all();
        srv_task.abort();
    }
}
