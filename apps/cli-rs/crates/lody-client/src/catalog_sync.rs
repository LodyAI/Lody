use crate::error::map_client_err;
use crate::event_bus::ClientEventBus;
use crate::port::ClientEventKind;
use crate::rooms::{
    DEFAULT_REMOTE_ID, json_from_wire_value, machine_flock_id, parse_session_id_from_doc_id,
    session_doc_id, workspace_flock_id,
};
use lody_mobile_projection::catalog::{
    StatusViewContext, merge_workspace_catalog_with_status_view,
};
use lody_mobile_projection::{
    Catalog, CatalogDeltaEmitter, CatalogLabels, FlockRow, MachinePresence, Project,
    SyncErrorReason, build_creation_options, creation_options_changed_envelope,
    doc_fields_from_meta, machine_presence_envelope, project_machine_presence, project_rows,
    sync_error_envelope,
};
use lody_ports::{
    ClockPort, MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId,
};
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockEntry, FlockPageCursor, FlockReadBudget, FlockScanQuery, FlockStateEntry,
    RemoteHealthState, RemoteStatus, RoomKey, RpcResult, TxId,
};
use loro_repo_client::{FlockStateDelta, Namespace, Observed, ReadMode, RepoClient};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::{Mutex as AsyncMutex, Notify, broadcast, watch};
use tokio::task::JoinHandle;

const FLOCK_SCAN_MAX_ROWS: usize = 1024;
const FLOCK_SCAN_MAX_BYTES: usize = 262_144;
const PUBLISH_INITIAL_MS: u64 = 16;
const PUBLISH_ISOLATED_MS: u64 = 50;
const PUBLISH_MIN_INTERVAL_MS: u64 = 500;
const PRESENCE_TTL_SWEEP_INTERVAL_SECS: u64 = 1;
const PRESENCE_PROBE_IDLE_MS: u64 = 1_500;
const PRESENCE_PROBE_TIMEOUT_MS: u64 = 1_000;

pub(crate) type FlockRowMap = BTreeMap<String, (Vec<Value>, Value)>;

pub(crate) fn canonical_flock_key(key: &[Value]) -> PortResult<String> {
    serde_json::to_string(key).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("encode flock key: {err}"),
            err,
        )
    })
}

/// Ordered canonical scan result from a Flock room.
pub(crate) struct FlockScanSnapshot {
    pub(crate) room_tx_id: TxId,
    pub(crate) rows: FlockRowMap,
}

/// Scans every live row in `room` using paginated `FlockScanPage` RPCs so
/// Meta keys outside `["e"]`/`["m"]` (such as `["p"]`, `["mc"]`, `["mi"]`)
/// and Machine/Workspace Flock keys are observed completely alongside `room_tx_id`.
pub(crate) async fn scan_flock_room_all(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    room: RoomKey,
) -> PortResult<FlockScanSnapshot> {
    let mut cursor: Option<FlockPageCursor> = None;
    let mut rows = BTreeMap::new();

    loop {
        let res = repo_client
            .raw_call(ClientRequest::FlockScanPage {
                namespace: workspace_id.0.clone(),
                room: room.clone(),
                query: FlockScanQuery::default(),
                budget: FlockReadBudget {
                    max_rows: FLOCK_SCAN_MAX_ROWS,
                    max_bytes: FLOCK_SCAN_MAX_BYTES,
                },
                cursor: cursor.take(),
            })
            .await
            .map_err(map_client_err)?;

        match res {
            RpcResult::FlockPage {
                room_tx_id: page_room_tx_id,
                page,
                ..
            } => {
                apply_flock_state_entries_into_map(&mut rows, page.entries)?;
                if page.eof {
                    return Ok(FlockScanSnapshot {
                        room_tx_id: page_room_tx_id,
                        rows,
                    });
                }
                cursor = page.cursor;
                if cursor.is_none() {
                    return Ok(FlockScanSnapshot {
                        room_tx_id: page_room_tx_id,
                        rows,
                    });
                }
            }
            other => {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    format!("expected flock_page from scan, got {other:?}"),
                ));
            }
        }
    }
}

pub(crate) fn map_to_flock_rows(rows: &FlockRowMap) -> Vec<FlockRow> {
    rows.values()
        .map(|(k, v)| FlockRow {
            key: k.clone(),
            value: Some(v.clone()),
        })
        .collect()
}

fn apply_flock_state_entries_into_map(
    rows: &mut FlockRowMap,
    entries: Vec<FlockStateEntry>,
) -> PortResult<()> {
    for entry in entries {
        let key = entry
            .key
            .into_iter()
            .map(json_from_wire_value)
            .collect::<PortResult<Vec<Value>>>()?;
        let canon = canonical_flock_key(&key)?;
        if entry.deleted {
            rows.remove(&canon);
        } else {
            let val = json_from_wire_value(entry.value)?;
            rows.insert(canon, (key, val));
        }
    }
    Ok(())
}

fn apply_flock_snapshot_entries_into_map(
    rows: &mut FlockRowMap,
    entries: Vec<FlockEntry>,
) -> PortResult<()> {
    for entry in entries {
        let key = entry
            .key
            .into_iter()
            .map(json_from_wire_value)
            .collect::<PortResult<Vec<Value>>>()?;
        let canon = canonical_flock_key(&key)?;
        let val = json_from_wire_value(entry.value)?;
        rows.insert(canon, (key, val));
    }
    Ok(())
}

/// Snapshot of synced raw Meta/Workspace/Machine Flocks and presence needed
/// to evaluate all S1 projections (`requestCatalog`, `creationOptions`, etc.).
#[derive(Clone)]
pub(crate) struct CatalogSyncSnapshot {
    pub(crate) meta_rows: Vec<FlockRow>,
    pub(crate) workspace_rows: Vec<FlockRow>,
    pub(crate) machine_rows: BTreeMap<String, Vec<FlockRow>>,
    pub(crate) presence: MachinePresence,
    pub(crate) workspace_synced: bool,
}

#[derive(Default)]
struct WorkspaceCatalogData {
    // Local observers can deliver an empty snapshot while the first remote pull is in
    // flight. Only a completed scan can establish the baseline advertised by synced.
    baseline_ready: bool,
    meta_rows: FlockRowMap,
    meta_room_tx_id: TxId,
    workspace_rows: FlockRowMap,
    workspace_synced: bool,
    machine_rows: BTreeMap<String, FlockRowMap>,
    machine_synced: BTreeSet<String>,
    presence_entries: Vec<(String, Value)>,
    presence_live: bool,
    last_presence_activity_ms: Option<u64>,
    presence: MachinePresence,
    current_user_id: Option<String>,
    read_only: bool,
    next_status_change_ms: Option<u64>,
    known_projects: Vec<Project>,
    emitter: CatalogDeltaEmitter,
    last_creation_options_sig: Option<Value>,
    last_publish_ms: Option<u64>,
    has_published: bool,
    pending_since_ms: Option<u64>,
    dirty: bool,
}

impl WorkspaceCatalogData {
    fn snapshot(&self) -> CatalogSyncSnapshot {
        let machine_rows = self
            .machine_rows
            .iter()
            .map(|(mid, map)| (mid.clone(), map_to_flock_rows(map)))
            .collect();
        CatalogSyncSnapshot {
            meta_rows: map_to_flock_rows(&self.meta_rows),
            workspace_rows: map_to_flock_rows(&self.workspace_rows),
            machine_rows,
            presence: self.presence.clone(),
            workspace_synced: self.workspace_synced,
        }
    }

    fn recompute_presence(&mut self, now_ms: u64) -> Option<MachinePresence> {
        let next = project_machine_presence(
            self.presence_entries
                .iter()
                .map(|(k, v)| (k.as_str(), Some(v))),
            now_ms,
            self.presence_live,
        );
        if next != self.presence {
            self.presence = next.clone();
            Some(next)
        } else {
            None
        }
    }

    fn build_catalog(&mut self, now_ms: u64) -> Catalog {
        let meta_flock = map_to_flock_rows(&self.meta_rows);
        let ws_flock = map_to_flock_rows(&self.workspace_rows);
        let machine_flock: BTreeMap<String, Vec<FlockRow>> = self
            .machine_rows
            .iter()
            .map(|(mid, rows)| (mid.clone(), map_to_flock_rows(rows)))
            .collect();
        let labels = CatalogLabels::default();
        let ctx = StatusViewContext {
            now_ms,
            current_user_id: self.current_user_id.as_deref(),
            sections_loaded: self.workspace_synced,
            can_manage_workspace: !self.read_only,
            can_prefer: !self.read_only,
            presence_entries: &self.presence_entries,
        };
        let cat = merge_workspace_catalog_with_status_view(
            &meta_flock,
            &machine_flock,
            &ws_flock,
            &self.known_projects,
            &labels,
            Some(&ctx),
        );
        self.next_status_change_ms = cat.status_view.as_ref().and_then(|sv| {
            let m = sv
                .pointer("/mine/nextChangeAt")
                .and_then(Value::as_f64)
                .filter(|t| t.is_finite() && *t > 0.0);
            let t = sv
                .pointer("/team/nextChangeAt")
                .and_then(Value::as_f64)
                .filter(|t| t.is_finite() && *t > 0.0);
            match (m, t) {
                (Some(a), Some(b)) => Some(a.min(b) as u64),
                (Some(a), None) => Some(a as u64),
                (None, Some(b)) => Some(b as u64),
                (None, None) => None,
            }
        });
        self.known_projects = cat.projects.clone();
        cat
    }

    fn tracked_machine_ids(&self) -> BTreeSet<String> {
        let meta = project_rows(
            &map_to_flock_rows(&self.meta_rows),
            "meta",
            &CatalogLabels::default(),
        );
        meta.machine_ids.into_iter().collect()
    }
}

/// Legacy catalog view projected from [`WorkspaceCatalogData`] for `ClientCommand` queries.
pub(crate) struct LegacyCatalogSnapshot {
    pub(crate) sessions: Vec<lody_mobile_projection::Session>,
    pub(crate) projects: BTreeMap<String, Value>,
    pub(crate) mcp_servers: BTreeMap<String, Value>,
    pub(crate) agent_roles: BTreeMap<String, Value>,
    pub(crate) pin_sections: BTreeMap<String, Value>,
    pub(crate) git_identities: BTreeMap<String, Value>,
    pub(crate) project_mcp_defaults: BTreeMap<String, Value>,
    pub(crate) stale: bool,
}

impl WorkspaceCatalogCoordinator {
    pub(crate) fn status_summary(&self) -> (bool, usize) {
        let data = self.data.lock();
        let meta = project_rows(
            &map_to_flock_rows(&data.meta_rows),
            "meta",
            &CatalogLabels::default(),
        );
        (!data.baseline_ready, meta.sessions.len())
    }

    pub(crate) fn legacy_catalog_snapshot(&self) -> LegacyCatalogSnapshot {
        let data = self.data.lock();
        let meta = project_rows(
            &map_to_flock_rows(&data.meta_rows),
            "meta",
            &CatalogLabels::default(),
        );
        let mut projects = BTreeMap::new();
        let mut mcp_servers = BTreeMap::new();
        let mut agent_roles = BTreeMap::new();
        let mut pin_sections = BTreeMap::new();
        let mut git_identities = BTreeMap::new();
        let mut project_mcp_defaults = BTreeMap::new();
        for (key, val) in data.workspace_rows.values() {
            let [family, id] = key.as_slice() else {
                continue;
            };
            let (Some(family), Some(id)) = (family.as_str(), id.as_str()) else {
                continue;
            };
            let target = match family {
                "project" => &mut projects,
                "mcpServer" => &mut mcp_servers,
                "agentRole" => &mut agent_roles,
                "pinSection" => &mut pin_sections,
                "gitId" => &mut git_identities,
                "projectMcpDefault" => &mut project_mcp_defaults,
                _ => continue,
            };
            target.insert(id.to_string(), val.clone());
        }
        LegacyCatalogSnapshot {
            sessions: meta.sessions,
            projects,
            mcp_servers,
            agent_roles,
            pin_sections,
            git_identities,
            project_mcp_defaults,
            stale: !data.baseline_ready,
        }
    }

    pub(crate) fn search_session_ids(&self, query: &str) -> Vec<String> {
        let needle = query.trim().to_ascii_lowercase();
        let data = self.data.lock();
        let meta = project_rows(
            &map_to_flock_rows(&data.meta_rows),
            "meta",
            &CatalogLabels::default(),
        );
        let mut matched = BTreeSet::new();
        for s in &meta.sessions {
            let raw_title = data.meta_rows.values().find_map(|(k, v)| {
                let [h, doc_id, field] = k.as_slice() else {
                    return None;
                };
                if h.as_str() == Some("m")
                    && field.as_str() == Some("title")
                    && doc_id.as_str().and_then(parse_session_id_from_doc_id) == Some(s.id.as_str())
                {
                    v.as_str()
                } else {
                    None
                }
            });
            if needle.is_empty()
                || s.id.to_ascii_lowercase().contains(&needle)
                || raw_title.is_some_and(|t| t.to_ascii_lowercase().contains(&needle))
            {
                matched.insert(s.id.clone());
            }
        }
        matched.into_iter().collect()
    }
}

pub(crate) struct WorkspaceCatalogCoordinator {
    workspace_id: WorkspaceId,
    ns: RwLock<Namespace>,
    repo_client: Arc<RepoClient>,
    clock: Arc<dyn ClockPort>,
    event_bus: Arc<ClientEventBus>,
    runtime_gen: Arc<Mutex<u64>>,
    remote_configured: AtomicBool,
    data: Mutex<WorkspaceCatalogData>,
    publish_gate: AsyncMutex<()>,
    dirty_notify: Arc<Notify>,
    change_tx: watch::Sender<u64>,
    meta_notify_tx: broadcast::Sender<WorkspaceId>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    machine_tasks: Mutex<BTreeMap<String, JoinHandle<()>>>,
}

impl WorkspaceCatalogCoordinator {
    fn new(
        workspace_id: WorkspaceId,
        ns: Namespace,
        repo_client: Arc<RepoClient>,
        clock: Arc<dyn ClockPort>,
        event_bus: Arc<ClientEventBus>,
        runtime_gen: Arc<Mutex<u64>>,
        meta_notify_tx: broadcast::Sender<WorkspaceId>,
    ) -> Arc<Self> {
        let (change_tx, _) = watch::channel(0u64);
        Arc::new(Self {
            workspace_id,
            ns: RwLock::new(ns),
            repo_client,
            clock,
            event_bus,
            runtime_gen,
            remote_configured: AtomicBool::new(false),
            data: Mutex::new(WorkspaceCatalogData::default()),
            publish_gate: AsyncMutex::new(()),
            dirty_notify: Arc::new(Notify::new()),
            change_tx,
            meta_notify_tx,
            tasks: Mutex::new(Vec::new()),
            machine_tasks: Mutex::new(BTreeMap::new()),
        })
    }

    fn namespace(&self) -> Namespace {
        self.ns.read().clone()
    }

    pub(crate) fn replace_namespace(self: &Arc<Self>, ns: Namespace, remote_configured: bool) {
        let prev_remote = self
            .remote_configured
            .swap(remote_configured, Ordering::AcqRel);
        *self.ns.write() = ns;
        if !prev_remote && remote_configured {
            self.abort_all();
            self.data.lock().baseline_ready = false;
        }
        self.start(remote_configured);
    }

    pub(crate) fn subscribe_changes(&self) -> watch::Receiver<u64> {
        self.change_tx.subscribe()
    }

    pub(crate) fn session_meta_fields(&self, session_id: &str) -> Option<BTreeMap<String, Value>> {
        let data = self.data.lock();
        let meta_flock = map_to_flock_rows(&data.meta_rows);
        let doc_id = session_doc_id(&SessionId(session_id.to_string()));
        let fields = doc_fields_from_meta(&meta_flock, &doc_id);
        if fields.is_empty() {
            None
        } else {
            Some(fields.into_iter().collect())
        }
    }

    pub(crate) fn presence_snapshot(&self) -> Vec<(String, Value)> {
        self.data.lock().presence_entries.clone()
    }

    pub(crate) fn machine_presence(&self) -> MachinePresence {
        self.data.lock().presence.clone()
    }

    pub(crate) fn set_scope_context(&self, user_id: Option<String>, read_only: bool) {
        let changed = {
            let mut data = self.data.lock();
            let c = data.current_user_id != user_id || data.read_only != read_only;
            data.current_user_id = user_id;
            data.read_only = read_only;
            c
        };
        if changed && self.data.lock().baseline_ready {
            self.mark_dirty();
        }
    }

    fn notify_session_observers(&self) {
        self.change_tx.send_modify(|v| {
            *v = v.wrapping_add(1);
        });
    }

    fn notify_meta_observers(&self) {
        drop(self.meta_notify_tx.send(self.workspace_id.clone()));
    }

    fn current_gen(&self) -> u64 {
        *self.runtime_gen.lock()
    }

    fn emit_envelope(&self, envelope: &lody_mobile_projection::RuntimeEventEnvelope) {
        if let Ok(event_json) = envelope.to_json_string() {
            drop(self.event_bus.emit(ClientEventKind::Runtime { event_json }));
        }
    }

    /// Emits a workspace-scoped RuntimeContract event (`agentRolesChanged`, ...).
    pub(crate) fn emit_workspace_event(&self, method: &str, payload: Value) {
        self.emit_envelope(&lody_mobile_projection::RuntimeEventEnvelope::new(
            self.current_gen(),
            method,
            Some(self.workspace_id.0.clone()),
            Some(self.clock.now_epoch_ms().as_u64()),
            payload,
        ));
    }

    fn emit_sync_error(&self, reason: SyncErrorReason, stream: &str) {
        let generation = self.current_gen();
        let now_ms = self.clock.now_epoch_ms().as_u64();
        if let Ok(env) = sync_error_envelope(
            generation,
            Some(self.workspace_id.0.clone()),
            Some(now_ms),
            reason,
            stream,
        ) {
            self.emit_envelope(&env);
        }
    }

    fn emit_presence_if_changed(&self, changed: Option<MachinePresence>, force: bool) {
        let presence = match changed {
            Some(p) => Some(p),
            None if force => Some(self.data.lock().presence.clone()),
            None => None,
        };
        if let Some(p) = presence
            && let Ok(env) = machine_presence_envelope(
                self.current_gen(),
                Some(self.workspace_id.0.clone()),
                Some(self.clock.now_epoch_ms().as_u64()),
                &p,
            )
        {
            self.emit_envelope(&env);
        }
    }

    fn creation_options_signature(snap: &CatalogSyncSnapshot) -> Option<Value> {
        let built = build_creation_options(
            None,
            "sig".to_string(),
            &snap.meta_rows,
            &snap.machine_rows,
            None,
            &snap.presence,
            true,
            false,
        )
        .ok()?;
        serde_json::to_value(built).ok()
    }

    fn publish_now(&self, force_reset: bool, emit_presence: bool) -> PortResult<()> {
        let generation = self.current_gen();
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let ws_name = self.workspace_id.0.clone();

        let (envelopes, presence_to_emit, creation_changed) = {
            let mut data = self.data.lock();
            data.dirty = false;
            data.pending_since_ms = None;
            if force_reset {
                data.emitter.reset();
            }
            let catalog = data.build_catalog(now_ms);
            let streams = 1 + data.machine_synced.len();
            let (_changed, envelopes) = data
                .emitter
                .emit_envelopes(
                    generation,
                    Some(ws_name.clone()),
                    Some(now_ms),
                    &catalog,
                    0,
                    streams,
                )
                .map_err(|err| {
                    PortError::new(PortErrorKind::Internal, format!("publish catalog: {err}"))
                })?;

            data.last_publish_ms = Some(now_ms);
            let prev_published = data.has_published;
            data.has_published = true;

            let snap = data.snapshot();
            let sig = Self::creation_options_signature(&snap);
            let creation_changed = prev_published && sig != data.last_creation_options_sig;
            data.last_creation_options_sig = sig;

            let presence_opt = if emit_presence || !prev_published {
                Some(data.presence.clone())
            } else {
                None
            };
            (envelopes, presence_opt, creation_changed)
        };

        for env in &envelopes {
            self.emit_envelope(env);
        }
        if let Some(presence) = presence_to_emit
            && let Ok(env) = machine_presence_envelope(
                generation,
                Some(ws_name.clone()),
                Some(now_ms),
                &presence,
            )
        {
            self.emit_envelope(&env);
        }
        if creation_changed {
            let env = creation_options_changed_envelope(generation, Some(ws_name), Some(now_ms));
            self.emit_envelope(&env);
        }
        Ok(())
    }

    fn mark_dirty(&self) {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let mut data = self.data.lock();
        data.dirty = true;
        if data.pending_since_ms.is_none() {
            data.pending_since_ms = Some(now_ms);
        }
        drop(data);
        self.notify_session_observers();
        self.dirty_notify.notify_one();
    }

    fn compute_debounce_delay_ms(&self) -> Option<u64> {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let data = self.data.lock();
        if !data.dirty || !data.baseline_ready {
            return None;
        }
        if !data.has_published {
            let elapsed = now_ms.saturating_sub(data.pending_since_ms.unwrap_or(now_ms));
            return Some(PUBLISH_INITIAL_MS.saturating_sub(elapsed));
        }
        let since_publish = data
            .last_publish_ms
            .map(|last| now_ms.saturating_sub(last))
            .unwrap_or(PUBLISH_MIN_INTERVAL_MS);
        let spacing_wait = PUBLISH_MIN_INTERVAL_MS.saturating_sub(since_publish);
        let isolated_elapsed = now_ms.saturating_sub(data.pending_since_ms.unwrap_or(now_ms));
        let isolated_wait = PUBLISH_ISOLATED_MS.saturating_sub(isolated_elapsed);
        Some(spacing_wait.max(isolated_wait))
    }

    pub(crate) async fn refresh_from_repo(&self, pull_once: bool) -> PortResult<()> {
        let ns = self.namespace();
        if pull_once && self.remote_configured.load(Ordering::Acquire) {
            match ns
                .sync_rooms(
                    vec![
                        RoomKey::meta(),
                        RoomKey::flock(workspace_flock_id(&self.workspace_id)),
                    ],
                    Some(DEFAULT_REMOTE_ID),
                    true,
                )
                .await
            {
                Ok(report) => {
                    if report.blocked_rooms > 0 {
                        self.emit_sync_error(SyncErrorReason::NetworkOrAuth, "meta");
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "meta room sync blocked by protector",
                        ));
                    }
                }
                Err(err) => {
                    self.emit_sync_error(SyncErrorReason::NetworkOrAuth, "meta");
                    return Err(map_client_err(err));
                }
            }
        }
        let read_mode = if pull_once {
            ReadMode::PullOnce
        } else {
            ReadMode::LocalOnly
        };
        if let Err(err) = ns.meta().read(read_mode).await {
            self.emit_sync_error(SyncErrorReason::NetworkOrAuth, "meta");
            return Err(map_client_err(err));
        }
        let meta_scan =
            match scan_flock_room_all(&self.repo_client, &self.workspace_id, RoomKey::meta()).await
            {
                Ok(scan) => scan,
                Err(err) => {
                    self.emit_sync_error(SyncErrorReason::NetworkOrAuth, "meta");
                    return Err(err);
                }
            };

        let ws_room = RoomKey::flock(workspace_flock_id(&self.workspace_id));
        if let Err(err) = ns
            .flock(workspace_flock_id(&self.workspace_id))
            .scan(FlockScanQuery::default(), read_mode)
            .await
        {
            self.emit_sync_error(SyncErrorReason::NetworkOrAuth, "workspace");
            return Err(map_client_err(err));
        }
        let ws_scan = scan_flock_room_all(&self.repo_client, &self.workspace_id, ws_room).await?;

        let meta_projected = project_rows(
            &map_to_flock_rows(&meta_scan.rows),
            "meta",
            &CatalogLabels::default(),
        );
        let mut machine_scans = BTreeMap::new();
        for mid in &meta_projected.machine_ids {
            let flock_id = machine_flock_id(&self.workspace_id, &MachineId(mid.clone()));
            if let Ok(_entries) = ns
                .flock(flock_id.clone())
                .scan(FlockScanQuery::default(), read_mode)
                .await
                && let Ok(scan) = scan_flock_room_all(
                    &self.repo_client,
                    &self.workspace_id,
                    RoomKey::flock(flock_id),
                )
                .await
            {
                machine_scans.insert(mid.clone(), scan.rows);
            }
        }

        let presence_entries = ns
            .ephemeral(RoomKey::meta(), "presence")
            .read()
            .await
            .map(|entries| crate::rooms::PresenceRows::from_wire_entries(&entries))
            .unwrap_or_default();

        let now_ms = self.clock.now_epoch_ms().as_u64();
        {
            let mut data = self.data.lock();
            data.baseline_ready = true;
            data.meta_rows = meta_scan.rows;
            data.meta_room_tx_id = meta_scan.room_tx_id;
            data.workspace_rows = ws_scan.rows;
            data.workspace_synced = true;
            for (mid, rows) in machine_scans {
                data.machine_rows.insert(mid.clone(), rows);
                data.machine_synced.insert(mid);
            }
            data.presence_entries = presence_entries;
            data.presence_live = true;
            data.last_presence_activity_ms = Some(now_ms);
            data.recompute_presence(now_ms);
        }
        self.notify_session_observers();
        self.notify_meta_observers();
        Ok(())
    }

    pub(crate) async fn request_catalog(self: &Arc<Self>, pull_once: bool) -> PortResult<()> {
        let _gate = self.publish_gate.lock().await;
        self.refresh_from_repo(pull_once).await?;
        self.reconcile_machine_observers();
        self.publish_now(true, true)
    }

    pub(crate) async fn flush_after_mutation(self: &Arc<Self>) -> PortResult<()> {
        let _gate = self.publish_gate.lock().await;
        let meta_scan =
            scan_flock_room_all(&self.repo_client, &self.workspace_id, RoomKey::meta()).await?;
        let ws_scan = scan_flock_room_all(
            &self.repo_client,
            &self.workspace_id,
            RoomKey::flock(workspace_flock_id(&self.workspace_id)),
        )
        .await;
        {
            let mut data = self.data.lock();
            data.meta_rows = meta_scan.rows;
            data.meta_room_tx_id = meta_scan.room_tx_id;
            if let Ok(ws) = ws_scan {
                data.workspace_rows = ws.rows;
                data.workspace_synced = true;
            }
            let now_ms = self.clock.now_epoch_ms().as_u64();
            data.recompute_presence(now_ms);
        }
        self.reconcile_machine_observers();
        self.publish_now(false, false)
    }

    pub(crate) fn snapshot(&self) -> CatalogSyncSnapshot {
        self.data.lock().snapshot()
    }

    pub(crate) async fn ensure_snapshot(&self, pull_once: bool) -> PortResult<CatalogSyncSnapshot> {
        let _gate = self.publish_gate.lock().await;
        if !self.data.lock().baseline_ready {
            self.refresh_from_repo(pull_once).await?;
        }
        Ok(self.snapshot())
    }

    pub(crate) fn start(self: &Arc<Self>, remote_configured: bool) {
        self.remote_configured
            .store(remote_configured, Ordering::Release);
        if !self.tasks.lock().is_empty() {
            return;
        }
        let mut spawned = Vec::new();

        // 1. Coalescing publisher loop
        let pub_coord = Arc::clone(self);
        spawned.push(tokio::spawn(async move {
            loop {
                pub_coord.dirty_notify.notified().await;
                while let Some(wait_ms) = pub_coord.compute_debounce_delay_ms() {
                    if wait_ms > 0 {
                        tokio::select! {
                            () = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
                            () = pub_coord.dirty_notify.notified() => continue,
                        }
                    }
                    let _gate = pub_coord.publish_gate.lock().await;
                    if pub_coord.data.lock().dirty {
                        drop(pub_coord.publish_now(false, false));
                    }
                    break;
                }
            }
        }));

        let ns = self.namespace();

        // 2. Meta Flock observer (`RoomKey::meta()`)
        let meta_coord = Arc::clone(self);
        let mut meta_obs = ns.meta().observe();
        spawned.push(tokio::spawn(async move {
            while let Some(ev) = meta_obs.next().await {
                match ev {
                    Observed::Snapshot(_) => {
                        match scan_flock_room_all(
                            &meta_coord.repo_client,
                            &meta_coord.workspace_id,
                            RoomKey::meta(),
                        )
                        .await
                        {
                            Ok(scan) => {
                                let now_ms = meta_coord.clock.now_epoch_ms().as_u64();
                                {
                                    let mut data = meta_coord.data.lock();
                                    data.meta_rows = scan.rows;
                                    data.meta_room_tx_id = scan.room_tx_id;
                                    data.recompute_presence(now_ms);
                                }
                                meta_coord.reconcile_machine_observers();
                                meta_coord.notify_meta_observers();
                                meta_coord.mark_dirty();
                            }
                            Err(_) => {
                                meta_coord.emit_sync_error(SyncErrorReason::NetworkOrAuth, "meta");
                            }
                        }
                    }
                    Observed::Delta(delta) => {
                        if meta_coord.apply_meta_delta(delta).is_err() {
                            meta_coord.emit_sync_error(SyncErrorReason::NetworkOrAuth, "meta");
                        } else {
                            meta_coord.reconcile_machine_observers();
                            meta_coord.notify_meta_observers();
                            meta_coord.mark_dirty();
                        }
                    }
                    Observed::Invalidated => {
                        meta_coord.mark_dirty();
                    }
                }
            }
        }));

        // 3. Workspace Flock observer (`{ws}:wf:workspace`)
        let ws_coord = Arc::clone(self);
        let mut ws_obs = ns
            .flock(workspace_flock_id(&self.workspace_id))
            .observe_state(vec![]);
        spawned.push(tokio::spawn(async move {
            while let Some(ev) = ws_obs.next().await {
                match ev {
                    Observed::Snapshot(snap) => {
                        let mut rows = BTreeMap::new();
                        if apply_flock_snapshot_entries_into_map(&mut rows, snap.entries).is_ok() {
                            let mut data = ws_coord.data.lock();
                            data.workspace_rows = rows;
                            data.workspace_synced = true;
                            drop(data);
                            ws_coord.mark_dirty();
                        }
                    }
                    Observed::Delta(delta) => {
                        let mut data = ws_coord.data.lock();
                        if apply_flock_state_entries_into_map(
                            &mut data.workspace_rows,
                            delta.entries,
                        )
                        .is_ok()
                        {
                            data.workspace_synced = true;
                            drop(data);
                            ws_coord.mark_dirty();
                        }
                    }
                    Observed::Invalidated => {
                        ws_coord.mark_dirty();
                    }
                }
            }
        }));

        // 4. Ephemeral machine presence observer (`RoomKey::meta()` / `"presence"`)
        let pres_coord = Arc::clone(self);
        let mut pres_obs = ns.ephemeral(RoomKey::meta(), "presence").observe();
        spawned.push(tokio::spawn(async move {
            let mut presence = crate::rooms::PresenceRows::default();
            while let Some(ev) = pres_obs.next().await {
                if matches!(ev, Observed::Invalidated) {
                    let now_ms = pres_coord.clock.now_epoch_ms().as_u64();
                    let changed = {
                        let mut data = pres_coord.data.lock();
                        data.presence_live = false;
                        data.recompute_presence(now_ms)
                    };
                    if let Some(p) = changed {
                        pres_coord.emit_presence_if_changed(Some(p), false);
                        pres_coord.mark_dirty();
                    }
                    continue;
                }
                let Some(entries) = presence.apply(ev) else {
                    continue;
                };
                let now_ms = pres_coord.clock.now_epoch_ms().as_u64();
                let changed = {
                    let mut data = pres_coord.data.lock();
                    data.presence_entries = entries;
                    data.presence_live = true;
                    data.last_presence_activity_ms = Some(now_ms);
                    data.recompute_presence(now_ms)
                };
                if let Some(p) = changed {
                    pres_coord.emit_presence_if_changed(Some(p), false);
                    pres_coord.mark_dirty();
                } else {
                    pres_coord.notify_session_observers();
                }
            }
        }));

        // 4c. Prompt suggestions the machines publish (`RoomKey::meta()` / `"prompt-suggestions"`)
        let sug_coord = Arc::clone(self);
        let mut sug_obs = ns
            .ephemeral(RoomKey::meta(), PROMPT_SUGGESTION_CHANNEL)
            .observe();
        spawned.push(tokio::spawn(async move {
            let mut rows = crate::rooms::PresenceRows::default();
            let mut last = prompt_suggestions_payload(&[]);
            while let Some(ev) = sug_obs.next().await {
                let entries = rows.apply(ev).unwrap_or_default();
                let next = prompt_suggestions_payload(&entries);
                if next != last {
                    sug_coord.emit_workspace_event("promptSuggestions", next.clone());
                    last = next;
                }
            }
        }));

        // 4b. Periodic presence TTL expiry, remote connectivity probe, + StatusView sweep
        let sweep_coord = Arc::clone(self);
        spawned.push(tokio::spawn(async move {
            let mut ticker =
                tokio::time::interval(Duration::from_secs(PRESENCE_TTL_SWEEP_INTERVAL_SECS));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let now_check_ms = sweep_coord.clock.now_epoch_ms().as_u64();
                let probe_due = sweep_coord.remote_configured.load(Ordering::Acquire) && {
                    let data = sweep_coord.data.lock();
                    data.last_presence_activity_ms
                        .is_none_or(|t| now_check_ms.saturating_sub(t) >= PRESENCE_PROBE_IDLE_MS)
                };
                if probe_due {
                    let ns = sweep_coord.namespace();
                    let probe = tokio::time::timeout(
                        Duration::from_millis(PRESENCE_PROBE_TIMEOUT_MS),
                        ns.sync_rooms(vec![RoomKey::meta()], Some(DEFAULT_REMOTE_ID), true),
                    )
                    .await;
                    let now_ms = sweep_coord.clock.now_epoch_ms().as_u64();
                    match probe {
                        Ok(Ok(_)) => {
                            let refreshed = ns
                                .ephemeral(RoomKey::meta(), "presence")
                                .read()
                                .await
                                .ok()
                                .map(|entries| {
                                    crate::rooms::PresenceRows::from_wire_entries(&entries)
                                });
                            let changed = {
                                let mut data = sweep_coord.data.lock();
                                data.last_presence_activity_ms = Some(now_ms);
                                if let Some(entries) = refreshed {
                                    data.presence_entries = entries;
                                }
                                data.presence_live = true;
                                data.recompute_presence(now_ms)
                            };
                            if let Some(p) = changed {
                                sweep_coord.emit_presence_if_changed(Some(p), false);
                                sweep_coord.mark_dirty();
                            }
                        }
                        Ok(Err(_)) | Err(_) => {
                            let changed = {
                                let mut data = sweep_coord.data.lock();
                                data.last_presence_activity_ms = Some(now_ms);
                                data.presence_live = false;
                                data.recompute_presence(now_ms)
                            };
                            if let Some(p) = changed {
                                sweep_coord.emit_presence_if_changed(Some(p), false);
                                sweep_coord.mark_dirty();
                            }
                        }
                    }
                }
                let now_ms = sweep_coord.clock.now_epoch_ms().as_u64();
                let (changed_presence, status_transition) = {
                    let mut data = sweep_coord.data.lock();
                    let p = if data.presence_live {
                        data.recompute_presence(now_ms)
                    } else {
                        None
                    };
                    let sv_due = data.next_status_change_ms.is_some_and(|due| now_ms >= due);
                    (p, sv_due)
                };
                if let Some(p) = changed_presence {
                    sweep_coord.emit_presence_if_changed(Some(p), false);
                    sweep_coord.mark_dirty();
                } else if status_transition {
                    sweep_coord.mark_dirty();
                }
            }
        }));

        // 5. Remote status observer (only when remote transport is configured)
        if remote_configured {
            let status_coord = Arc::clone(self);
            spawned.push(tokio::spawn(async move {
                let ns = status_coord.namespace();
                let Ok(mut obs) = ns.subscribe_remote_status(None).await else {
                    return;
                };
                while let Some(statuses) = obs.next().await {
                    status_coord.handle_remote_statuses(&statuses);
                }
            }));
        }

        // 6. Initial background bootstrap scan when attached so catalog observers emit first baseline quickly.
        let init_coord = Arc::clone(self);
        spawned.push(tokio::spawn(async move {
            let _gate = init_coord.publish_gate.lock().await;
            if init_coord.data.lock().has_published {
                return;
            }
            if init_coord
                .refresh_from_repo(remote_configured)
                .await
                .is_ok()
            {
                init_coord.reconcile_machine_observers();
                init_coord.mark_dirty();
            }
        }));

        *self.tasks.lock() = spawned;
    }

    fn handle_remote_statuses(&self, statuses: &[RemoteStatus]) {
        let relevant: Vec<&RemoteStatus> = statuses
            .iter()
            .filter(|s| s.namespace == self.workspace_id.0)
            .collect();
        if relevant.is_empty() {
            return;
        }
        let disconnected = relevant.iter().any(|status| {
            status.paused
                || matches!(
                    status.health,
                    RemoteHealthState::AuthRequired
                        | RemoteHealthState::WriteDenied
                        | RemoteHealthState::ProtectionBlocked
                        | RemoteHealthState::Retrying
                        | RemoteHealthState::Paused
                )
        });
        let now_ms = self.clock.now_epoch_ms().as_u64();
        if disconnected {
            let changed = {
                let mut data = self.data.lock();
                data.presence_live = false;
                data.recompute_presence(now_ms)
            };
            if let Some(p) = changed {
                self.emit_presence_if_changed(Some(p), false);
                self.mark_dirty();
            }
        } else if relevant.iter().all(|s| {
            matches!(
                s.health,
                RemoteHealthState::Current | RemoteHealthState::Idle
            )
        }) {
            let changed = {
                let mut data = self.data.lock();
                if data.has_published && !data.presence_live {
                    data.presence_live = true;
                    data.recompute_presence(now_ms)
                } else {
                    None
                }
            };
            if let Some(p) = changed {
                self.emit_presence_if_changed(Some(p), false);
                self.mark_dirty();
            }
        }

        for status in relevant {
            let has_error = matches!(
                status.health,
                RemoteHealthState::AuthRequired
                    | RemoteHealthState::WriteDenied
                    | RemoteHealthState::ProtectionBlocked
            ) || (status.health == RemoteHealthState::Retrying
                && status.last_error.is_some());
            if has_error {
                self.emit_sync_error(SyncErrorReason::NetworkOrAuth, "meta");
                break;
            }
        }
    }

    fn apply_meta_delta(&self, delta: FlockStateDelta) -> PortResult<()> {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let mut data = self.data.lock();
        apply_flock_state_entries_into_map(&mut data.meta_rows, delta.entries)?;
        data.meta_room_tx_id = delta.room_tx_id;
        let changed = data.recompute_presence(now_ms);
        drop(data);
        if let Some(p) = changed {
            self.emit_presence_if_changed(Some(p), false);
        }
        Ok(())
    }

    pub(crate) fn reconcile_machine_observers(self: &Arc<Self>) {
        let tracked = self.data.lock().tracked_machine_ids();
        let mut handles = self.machine_tasks.lock();

        let to_remove: Vec<String> = handles
            .keys()
            .filter(|mid| !tracked.contains(*mid))
            .cloned()
            .collect();
        for mid in to_remove {
            if let Some(task) = handles.remove(&mid) {
                task.abort();
            }
            let mut data = self.data.lock();
            data.machine_rows.remove(&mid);
            data.machine_synced.remove(&mid);
        }

        for mid in tracked {
            if handles.contains_key(&mid) {
                continue;
            }
            let coord = Arc::clone(self);
            let machine_id = mid.clone();
            let ns = self.namespace();
            let mut obs = ns
                .flock(machine_flock_id(
                    &self.workspace_id,
                    &MachineId(mid.clone()),
                ))
                .observe_state(vec![]);
            let task = tokio::spawn(async move {
                let mut providers: Option<String> = None;
                while let Some(ev) = obs.next().await {
                    let applied = match ev {
                        Observed::Snapshot(snap) => {
                            let mut rows = BTreeMap::new();
                            let ok = apply_flock_snapshot_entries_into_map(&mut rows, snap.entries)
                                .is_ok();
                            if ok {
                                let mut data = coord.data.lock();
                                data.machine_rows.insert(machine_id.clone(), rows);
                                data.machine_synced.insert(machine_id.clone());
                            }
                            ok
                        }
                        Observed::Delta(delta) => {
                            let mut data = coord.data.lock();
                            let entry = data.machine_rows.entry(machine_id.clone()).or_default();
                            let ok =
                                apply_flock_state_entries_into_map(entry, delta.entries).is_ok();
                            if ok {
                                data.machine_synced.insert(machine_id.clone());
                            }
                            ok
                        }
                        Observed::Invalidated => false,
                    };
                    if applied {
                        let signature = coord
                            .data
                            .lock()
                            .machine_rows
                            .get(&machine_id)
                            .map(provider_rows_signature)
                            .unwrap_or_default();
                        if providers.as_ref().is_some_and(|prev| *prev != signature) {
                            coord.emit_workspace_event(
                                "agentProvidersChanged",
                                serde_json::json!({ "machineId": machine_id }),
                            );
                        }
                        providers = Some(signature);
                    }
                    coord.mark_dirty();
                }
            });
            handles.insert(mid, task);
        }
    }

    pub(crate) fn abort_all(&self) {
        let mut tasks = self.tasks.lock();
        for task in tasks.drain(..) {
            task.abort();
        }
        let mut m_tasks = self.machine_tasks.lock();
        for (_mid, task) in std::mem::take(&mut *m_tasks) {
            task.abort();
        }
    }
}

/// Shared coordinator registry for S1 catalog projection and live delta emission.
pub(crate) struct CatalogSyncHub {
    repo_client: Arc<RepoClient>,
    clock: Arc<dyn ClockPort>,
    event_bus: Arc<ClientEventBus>,
    runtime_gen: Arc<Mutex<u64>>,
    workspaces: Mutex<BTreeMap<WorkspaceId, Arc<WorkspaceCatalogCoordinator>>>,
    meta_notify_tx: broadcast::Sender<WorkspaceId>,
}

impl CatalogSyncHub {
    pub(crate) fn new(
        repo_client: Arc<RepoClient>,
        clock: Arc<dyn ClockPort>,
        event_bus: Arc<ClientEventBus>,
    ) -> Self {
        let (meta_notify_tx, _) = broadcast::channel(64);
        Self {
            repo_client,
            clock,
            event_bus,
            runtime_gen: Arc::new(Mutex::new(1)),
            workspaces: Mutex::new(BTreeMap::new()),
            meta_notify_tx,
        }
    }

    pub(crate) fn subscribe_meta_updates(&self) -> broadcast::Receiver<WorkspaceId> {
        self.meta_notify_tx.subscribe()
    }

    pub(crate) fn set_generation(&self, generation: u64) {
        *self.runtime_gen.lock() = generation.max(1);
    }

    pub(crate) fn attach_workspace(
        &self,
        workspace_id: &WorkspaceId,
        ns: Namespace,
        remote_configured: bool,
    ) -> Arc<WorkspaceCatalogCoordinator> {
        let mut guard = self.workspaces.lock();
        if let Some(existing) = guard.get(workspace_id).cloned() {
            drop(guard);
            existing.replace_namespace(ns, remote_configured);
            return existing;
        }
        let coord = WorkspaceCatalogCoordinator::new(
            workspace_id.clone(),
            ns,
            Arc::clone(&self.repo_client),
            Arc::clone(&self.clock),
            Arc::clone(&self.event_bus),
            Arc::clone(&self.runtime_gen),
            self.meta_notify_tx.clone(),
        );
        guard.insert(workspace_id.clone(), Arc::clone(&coord));
        drop(guard);
        coord.start(remote_configured);
        coord
    }

    pub(crate) fn set_read_only_all(&self, read_only: bool) {
        let coords: Vec<Arc<WorkspaceCatalogCoordinator>> =
            self.workspaces.lock().values().cloned().collect();
        for coord in coords {
            let current_user = coord.data.lock().current_user_id.clone();
            coord.set_scope_context(current_user, read_only);
        }
    }

    pub(crate) fn get_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Option<Arc<WorkspaceCatalogCoordinator>> {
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

const PROMPT_SUGGESTION_CHANNEL: &str = "prompt-suggestions";
const PROMPT_SUGGESTION_MAX_ID: usize = 256;
const PROMPT_SUGGESTION_MAX_TEXT: usize = 16_384;
const PROMPT_SUGGESTION_MAX_ENTRIES: usize = 512;

/// The rows the Agents page shows for one machine; a change emits `agentProvidersChanged`.
fn provider_rows_signature(rows: &FlockRowMap) -> String {
    rows.iter()
        .filter(|(_, (key, _))| {
            matches!(
                key.first().and_then(Value::as_str),
                Some("agentConfig" | "providerSetup" | "providerSetupCancellation")
            )
        })
        .map(|(k, (_, v))| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// `encodeURIComponent`: everything but unreserved marks is percent-encoded.
fn uri_component(value: &str) -> String {
    const COMPONENT: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    percent_encoding::utf8_percent_encode(value, COMPONENT).to_string()
}

/// `activePromptSuggestions`: completed, non-empty suggestions keyed by machine and session.
fn prompt_suggestions_payload(entries: &[(String, Value)]) -> Value {
    let id_ok = |v: &Value| {
        v.as_str()
            .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= PROMPT_SUGGESTION_MAX_ID)
    };
    let mut out: Vec<(String, String, String)> = entries
        .iter()
        .filter_map(|(key, value)| {
            let machine = value.get("machineId")?;
            let session = value.get("sessionId")?;
            if !id_ok(machine) || !id_ok(session) {
                return None;
            }
            for optional in ["sourceTurnId", "suggestionId"] {
                if value.get(optional).is_some_and(|v| !id_ok(v)) {
                    return None;
                }
            }
            let (machine, session) = (machine.as_str()?, session.as_str()?);
            if *key != format!("{}:{}", uri_component(machine), uri_component(session)) {
                return None;
            }
            let result = value.get("result")?;
            let text = result.get("text").and_then(Value::as_str)?;
            (result.get("type").and_then(Value::as_str) == Some("completed")
                && !text.trim().is_empty()
                && text.encode_utf16().count() <= PROMPT_SUGGESTION_MAX_TEXT)
                .then(|| (machine.to_string(), session.to_string(), text.to_string()))
        })
        .collect();
    out.sort();
    out.truncate(PROMPT_SUGGESTION_MAX_ENTRIES);
    let suggestions: Vec<Value> = out
        .into_iter()
        .map(|(machine_id, session_id, text)| {
            serde_json::json!({ "machineId": machine_id, "sessionId": session_id, "text": text })
        })
        .collect();
    serde_json::json!({ "suggestions": suggestions })
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockReadPage, RpcResult, ServerMessage, TxId,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    #[tokio::test]
    async fn attach_workspace_rebinds_coordinator_to_promoted_namespace_on_online_upgrade() {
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
                    ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                        tx_id: TxId(0),
                        room_tx_id: TxId(0),
                        entries: Vec::new(),
                    },
                    ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                        tx_id: TxId(0),
                        room_tx_id: TxId(0),
                        page: FlockReadPage {
                            entries: Vec::new(),
                            cursor: None,
                            eof: true,
                            examined_rows: 0,
                            examined_bytes: 0,
                        },
                    },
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
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_000));
        let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 16));
        let hub = CatalogSyncHub::new(Arc::clone(&repo_client), clock, bus);
        let ws = WorkspaceId("ws-promote-cat".to_string());

        let offline_ns = repo_client.namespace(
            &ws.0,
            NamespaceConfig {
                remote_id: None,
                ..NamespaceConfig::default()
            },
        );
        let coord = hub.attach_workspace(&ws, offline_ns, false);
        coord.ensure_snapshot(true).await.expect("offline snapshot");
        assert!(!saw_remote_sync.load(Ordering::SeqCst));

        let promoted_ns = repo_client.namespace(
            &ws.0,
            NamespaceConfig {
                remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
                ..NamespaceConfig::default()
            },
        );
        let promoted_coord = hub.attach_workspace(&ws, promoted_ns, true);
        assert!(Arc::ptr_eq(&coord, &promoted_coord));
        promoted_coord
            .ensure_snapshot(true)
            .await
            .expect("promoted online snapshot");
        assert!(
            saw_remote_sync.load(Ordering::SeqCst),
            "promoted coordinator must switch to promoted_ns and sync remote"
        );

        hub.stop_all();
        srv_task.abort();
    }
}
