use crate::commands::is_precondition_failed;
use crate::error::map_client_err;
use crate::event_bus::ClientEventBus;
use crate::port::ClientEventKind;
use crate::rooms::{
    DEFAULT_REMOTE_ID, machine_flock_id, parse_session_id_from_doc_id, session_doc_id,
    workspace_flock_id,
};
use lody_mobile_projection::catalog::{
    StatusViewContext, merge_workspace_catalog_with_status_view,
};
use lody_mobile_projection::{
    Catalog, CatalogDeltaEmitter, CatalogLabels, FlockRow, MachinePresence, Project,
    SyncErrorReason, build_creation_options, creation_options_changed_envelope,
    doc_fields_from_meta, machine_presence_envelope, project_machine_presence, project_rows,
    session_present, sync_error_envelope,
};
use lody_ports::{
    ClockPort, MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId,
};
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockOp, FlockPageCursor, FlockReadBudget, FlockScanQuery, RemoteHealthState,
    RemoteStatus, RoomKey, RpcResult, TxId, WireValue, WritePrecondition,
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
const META_CAS_RETRIES: usize = 8;
const META_RECOVERY_INITIAL_BACKOFF_MS: u64 = 250;
const META_RECOVERY_MAX_BACKOFF_MS: u64 = 10_000;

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
                for entry in &page.entries {
                    apply_wire_row(
                        &mut rows,
                        &entry.key,
                        (!entry.deleted).then_some(&entry.value),
                    )?;
                }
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

fn json_from_wire_ref(value: &WireValue) -> PortResult<Value> {
    serde_json::to_value(value)
        .map_err(|err| PortError::new(PortErrorKind::Internal, format!("encode json value: {err}")))
}

fn apply_wire_row(
    rows: &mut FlockRowMap,
    key_wire: &[WireValue],
    value_wire: Option<&WireValue>,
) -> PortResult<()> {
    let key = key_wire
        .iter()
        .map(json_from_wire_ref)
        .collect::<PortResult<Vec<Value>>>()?;
    let canon = canonical_flock_key(&key)?;
    match value_wire {
        Some(value) => {
            rows.insert(canon, (key, json_from_wire_ref(value)?));
        }
        None => {
            rows.remove(&canon);
        }
    }
    Ok(())
}

fn flock_op_touches_prefix(op: &FlockOp, doc_prefix: &str) -> bool {
    let key = match op {
        FlockOp::Put { key, .. } | FlockOp::Delete { key } => key,
    };
    matches!(
        (
            key.first().and_then(|v| v.0.as_str()),
            key.get(1).and_then(|v| v.0.as_str()),
        ),
        (Some("e" | "m"), Some(doc_id)) if doc_id.starts_with(doc_prefix)
    )
}

/// Monotonic baseline and row cache for `RoomKey::meta()`.
enum MetaBaseline {
    // Local observers can deliver deltas/snapshots while the first baseline scan is in
    // flight. Only a completed `refresh_from_repo` scan promotes `Unready` to `Ready`.
    Unready { tx_id: Option<TxId> },
    Ready { tx_id: TxId },
}

impl Default for MetaBaseline {
    fn default() -> Self {
        Self::Unready { tx_id: None }
    }
}

#[derive(Default)]
struct MetaRoomCache {
    baseline: MetaBaseline,
    rows: FlockRowMap,
}

impl MetaRoomCache {
    fn is_ready(&self) -> bool {
        matches!(self.baseline, MetaBaseline::Ready { .. })
    }

    fn tx_id(&self) -> Option<TxId> {
        match self.baseline {
            MetaBaseline::Unready { tx_id } => tx_id,
            MetaBaseline::Ready { tx_id } => Some(tx_id),
        }
    }

    fn cas_seed(&self) -> Option<(TxId, Vec<FlockRow>)> {
        match self.baseline {
            MetaBaseline::Ready { tx_id } => Some((tx_id, map_to_flock_rows(&self.rows))),
            MetaBaseline::Unready { .. } => None,
        }
    }

    fn reset_baseline(&mut self) {
        self.baseline = MetaBaseline::Unready { tx_id: None };
    }

    fn apply_baseline_scan(&mut self, scan: FlockScanSnapshot) -> bool {
        let should_apply = match self.baseline {
            MetaBaseline::Unready { tx_id: None } => true,
            MetaBaseline::Unready { tx_id: Some(cur) } => scan.room_tx_id >= cur,
            MetaBaseline::Ready { tx_id: cur } => scan.room_tx_id > cur,
        };
        if should_apply {
            self.rows = scan.rows;
            self.baseline = MetaBaseline::Ready {
                tx_id: scan.room_tx_id,
            };
            true
        } else {
            false
        }
    }

    fn apply_delta(&mut self, delta: FlockStateDelta) -> PortResult<bool> {
        if self.tx_id().is_some_and(|cur| delta.room_tx_id <= cur) {
            return Ok(false);
        }
        for entry in &delta.entries {
            apply_wire_row(
                &mut self.rows,
                &entry.key,
                (!entry.deleted).then_some(&entry.value),
            )?;
        }
        self.baseline = match self.baseline {
            MetaBaseline::Unready { .. } => MetaBaseline::Unready {
                tx_id: Some(delta.room_tx_id),
            },
            MetaBaseline::Ready { .. } => MetaBaseline::Ready {
                tx_id: delta.room_tx_id,
            },
        };
        Ok(true)
    }

    fn apply_local_commit(&mut self, ops: &[FlockOp], new_tx_id: TxId) -> PortResult<bool> {
        if ops.is_empty() || self.tx_id().is_some_and(|cur| new_tx_id <= cur) {
            return Ok(false);
        }
        for op in ops {
            match op {
                FlockOp::Put { key, value } => apply_wire_row(&mut self.rows, key, Some(value))?,
                FlockOp::Delete { key } => apply_wire_row(&mut self.rows, key, None)?,
            }
        }
        self.baseline = match self.baseline {
            MetaBaseline::Unready { .. } => MetaBaseline::Unready {
                tx_id: Some(new_tx_id),
            },
            MetaBaseline::Ready { .. } => MetaBaseline::Ready { tx_id: new_tx_id },
        };
        Ok(true)
    }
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

/// Dual-room Flock mutations built by [`WorkspaceCatalogCoordinator::mutate_catalog_cas`].
pub(crate) struct CatalogMutationOps {
    pub(crate) meta_ops: Vec<FlockOp>,
    pub(crate) ws_ops: Vec<FlockOp>,
}

struct CommittedMeta {
    ops: Vec<FlockOp>,
    tx_id: TxId,
}

struct PreparedPublish {
    generation: u64,
    now_ms: u64,
    ws_name: String,
    envelopes: Vec<lody_mobile_projection::RuntimeEventEnvelope>,
    presence_to_emit: Option<MachinePresence>,
    creation_changed: bool,
}

struct LockedPublishPlan {
    prepared: PreparedPublish,
    meta_changed: bool,
    notify_meta: bool,
    tracked_machines: Option<BTreeSet<String>>,
}

#[derive(Default)]
struct WorkspaceCatalogData {
    meta: MetaRoomCache,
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
            meta_rows: map_to_flock_rows(&self.meta.rows),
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
        let meta_flock = map_to_flock_rows(&self.meta.rows);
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
            &map_to_flock_rows(&self.meta.rows),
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
    pub(crate) fn repo_client(&self) -> &RepoClient {
        &self.repo_client
    }

    pub(crate) fn status_summary(&self) -> (bool, usize) {
        let data = self.data.lock();
        let meta = project_rows(
            &map_to_flock_rows(&data.meta.rows),
            "meta",
            &CatalogLabels::default(),
        );
        (!data.meta.is_ready(), meta.sessions.len())
    }

    pub(crate) fn legacy_catalog_snapshot(&self) -> LegacyCatalogSnapshot {
        let data = self.data.lock();
        let meta = project_rows(
            &map_to_flock_rows(&data.meta.rows),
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
            stale: !data.meta.is_ready(),
        }
    }

    pub(crate) fn search_session_ids(&self, query: &str) -> Vec<String> {
        let needle = query.trim().to_ascii_lowercase();
        let data = self.data.lock();
        let meta = project_rows(
            &map_to_flock_rows(&data.meta.rows),
            "meta",
            &CatalogLabels::default(),
        );
        let mut matched = BTreeSet::new();
        for s in &meta.sessions {
            let raw_title = data.meta.rows.values().find_map(|(k, v)| {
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
    remote_pulled: AtomicBool,
    data: Mutex<WorkspaceCatalogData>,
    publish_gate: AsyncMutex<()>,
    dirty_notify: Arc<Notify>,
    recovery_wake: Arc<Notify>,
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
            remote_pulled: AtomicBool::new(false),
            data: Mutex::new(WorkspaceCatalogData::default()),
            publish_gate: AsyncMutex::new(()),
            dirty_notify: Arc::new(Notify::new()),
            recovery_wake: Arc::new(Notify::new()),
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
            self.remote_pulled.store(false, Ordering::Release);
            self.abort_all();
            self.data.lock().meta.reset_baseline();
        }
        self.start(remote_configured);
    }

    pub(crate) fn subscribe_changes(&self) -> watch::Receiver<u64> {
        self.change_tx.subscribe()
    }

    pub(crate) fn session_meta_fields(&self, session_id: &str) -> Option<BTreeMap<String, Value>> {
        let data = self.data.lock();
        let meta_flock = map_to_flock_rows(&data.meta.rows);
        let doc_id = session_doc_id(&SessionId(session_id.to_string()));
        if !session_present(&meta_flock, &doc_id) {
            return None;
        }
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
        if changed && self.data.lock().meta.is_ready() {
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

    fn prepare_publish(
        &self,
        data: &mut WorkspaceCatalogData,
        force_reset: bool,
        emit_presence: bool,
    ) -> PortResult<PreparedPublish> {
        let generation = self.current_gen();
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let ws_name = self.workspace_id.0.clone();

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

        let presence_to_emit = if emit_presence || !prev_published {
            Some(data.presence.clone())
        } else {
            None
        };
        Ok(PreparedPublish {
            generation,
            now_ms,
            ws_name,
            envelopes,
            presence_to_emit,
            creation_changed,
        })
    }

    fn emit_prepared_publish(&self, prepared: PreparedPublish) {
        for env in &prepared.envelopes {
            self.emit_envelope(env);
        }
        if let Some(presence) = prepared.presence_to_emit
            && let Ok(env) = machine_presence_envelope(
                prepared.generation,
                Some(prepared.ws_name.clone()),
                Some(prepared.now_ms),
                &presence,
            )
        {
            self.emit_envelope(&env);
        }
        if prepared.creation_changed {
            let env = creation_options_changed_envelope(
                prepared.generation,
                Some(prepared.ws_name),
                Some(prepared.now_ms),
            );
            self.emit_envelope(&env);
        }
    }

    fn apply_publish_locked(
        &self,
        data: &mut WorkspaceCatalogData,
        now_ms: u64,
        meta_changed: bool,
        notify_meta: bool,
        reconcile_machines: bool,
    ) -> PortResult<LockedPublishPlan> {
        let presence_changed = data.recompute_presence(now_ms);
        let tracked_machines = reconcile_machines.then(|| data.tracked_machine_ids());
        let prepared = self.prepare_publish(data, false, presence_changed.is_some())?;
        Ok(LockedPublishPlan {
            prepared,
            meta_changed,
            notify_meta,
            tracked_machines,
        })
    }

    fn finish_publish_unlocked(self: &Arc<Self>, plan: LockedPublishPlan) {
        self.emit_prepared_publish(plan.prepared);
        if plan.meta_changed {
            self.notify_session_observers();
        }
        if plan.notify_meta {
            self.notify_meta_observers();
        }
        if let Some(tracked) = plan.tracked_machines {
            self.reconcile_machine_observers_with(tracked);
        }
    }

    fn publish_now(&self, force_reset: bool, emit_presence: bool) -> PortResult<()> {
        let prepared = {
            let mut data = self.data.lock();
            self.prepare_publish(&mut data, force_reset, emit_presence)?
        };
        self.emit_prepared_publish(prepared);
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

    fn install_meta_baseline_scan(self: &Arc<Self>, scan: FlockScanSnapshot) {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let (applied, presence_changed) = {
            let mut data = self.data.lock();
            if data.meta.apply_baseline_scan(scan) {
                (true, data.recompute_presence(now_ms))
            } else {
                (false, None)
            }
        };
        if applied {
            self.emit_presence_if_changed(presence_changed, false);
            self.reconcile_machine_observers();
            self.notify_meta_observers();
            self.mark_dirty();
        }
    }

    fn compute_debounce_delay_ms(&self) -> Option<u64> {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let data = self.data.lock();
        if !data.dirty || !data.meta.is_ready() {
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
        let ws_flock_id = workspace_flock_id(&self.workspace_id);
        let online_pull = pull_once && self.remote_configured.load(Ordering::Acquire);
        if online_pull {
            let read_only_role = self.data.lock().read_only;
            if let Err(err) = crate::rpc::roost_ops::pull_catalog_rooms_strict(
                &ns,
                &self.workspace_id,
                &ws_flock_id,
                read_only_role,
            )
            .await
            {
                self.emit_sync_error(SyncErrorReason::NetworkOrAuth, "meta");
                return Err(err);
            }
        }
        if let Err(err) = ns.meta().read(ReadMode::LocalOnly).await {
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

        let ws_room = RoomKey::flock(ws_flock_id.clone());
        if let Err(err) = ns
            .flock(ws_flock_id)
            .scan(FlockScanQuery::default(), ReadMode::LocalOnly)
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
        if online_pull {
            crate::rpc::roost_ops::pull_machine_flocks_best_effort(
                &ns,
                &self.workspace_id,
                &meta_projected.machine_ids,
            )
            .await;
        }
        let mut machine_scans = BTreeMap::new();
        for mid in &meta_projected.machine_ids {
            let flock_id = machine_flock_id(&self.workspace_id, &MachineId(mid.clone()));
            if let Ok(_entries) = ns
                .flock(flock_id.clone())
                .scan(FlockScanQuery::default(), ReadMode::LocalOnly)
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
            data.meta.apply_baseline_scan(meta_scan);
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
        if online_pull {
            self.remote_pulled.store(true, Ordering::Release);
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

    /// Meta-only CAS mutation (convenience wrapper over [`Self::mutate_catalog_cas`]).
    pub(crate) async fn mutate_meta_cas<T, F>(
        self: &Arc<Self>,
        op_name: &str,
        mut build_ops: F,
    ) -> PortResult<T>
    where
        F: FnMut(&[FlockRow]) -> PortResult<(Vec<FlockOp>, T)>,
    {
        self.mutate_catalog_cas(op_name, |meta_rows| {
            let (meta_ops, value) = build_ops(meta_rows)?;
            Ok((
                CatalogMutationOps {
                    meta_ops,
                    ws_ops: Vec::new(),
                },
                value,
            ))
        })
        .await
    }

    /// Unified Meta CAS + optional Workspace Flock mutation + atomic local cache commit & publish.
    ///
    /// # Invariants
    /// 1. **Lock order (`publish_gate -> data`, `machine_tasks -> data`)**: Async `publish_gate`
    ///    is always acquired before synchronous `self.data.lock()`, `data` is never held across
    ///    `.await`, and `machine_tasks` is never locked while holding `data`.
    /// 2. **Optimistic-cache verification**: Attempt 0 reads `MetaRoomCache::cas_seed()` when
    ///    `Ready` (0 Meta scans) and re-reads `self.namespace()` on every attempt to survive
    ///    concurrent `replace_namespace`. If `build_ops` returns `NotFound` or `Conflict` on an
    ///    unscanned warm cache, `RoomKey::meta()` is scanned once to verify against engine truth
    ///    before rejecting.
    /// 3. **Monotonic fencing & fallback-scan propagation**: Every mutation to Meta rows and
    ///    `TxId` goes through `MetaRoomCache` so stale/echoed `TxId`s never clobber newer
    ///    remote edits. When a CAS-retry or verification scan advances the cache (`scan_applied`),
    ///    both `notify_meta_observers()` and `reconcile_machine_observers` run so unseen remote
    ///    `today-` or `machine-` edits are never swallowed.
    /// 4. **Today-watcher scan avoidance**: `notify_meta_observers()` wakes `today/manager.rs`
    ///    to scan `RoomKey::meta()` for `today-` rows. Warm-cache local edits fire it only when
    ///    `scan_applied || touches_today`, skipping Today scans on ordinary session edits.
    /// 5. **Dual-room ordering**: Non-empty `meta_ops` always commit first with
    ///    `WritePrecondition::Cas`; `ws_ops` commit unconditionally to `RoomKey::workspace()`
    ///    afterward. If `ws_ops` fails after Meta already committed on the engine, the committed
    ///    Meta state is still applied locally and published before returning `Err`.
    pub(crate) async fn mutate_catalog_cas<T, F>(
        self: &Arc<Self>,
        op_name: &str,
        mut build_ops: F,
    ) -> PortResult<T>
    where
        F: FnMut(&[FlockRow]) -> PortResult<(CatalogMutationOps, T)>,
    {
        for attempt in 0..META_CAS_RETRIES {
            let ns = self.namespace();
            let (mut base_tx_id, mut meta_rows, mut fallback_scan) = if attempt == 0
                && let Some((tx_id, rows)) = self.data.lock().meta.cas_seed()
            {
                (tx_id, rows, None)
            } else {
                let scan =
                    scan_flock_room_all(&self.repo_client, &self.workspace_id, RoomKey::meta())
                        .await?;
                let rows = map_to_flock_rows(&scan.rows);
                (scan.room_tx_id, rows, Some(scan))
            };

            let (ops, value) = match build_ops(&meta_rows) {
                Ok(built) => built,
                Err(err)
                    if fallback_scan.is_none()
                        && matches!(
                            err.kind,
                            PortErrorKind::NotFound | PortErrorKind::Conflict
                        ) =>
                {
                    let scan =
                        scan_flock_room_all(&self.repo_client, &self.workspace_id, RoomKey::meta())
                            .await?;
                    base_tx_id = scan.room_tx_id;
                    meta_rows = map_to_flock_rows(&scan.rows);
                    fallback_scan = Some(scan);
                    build_ops(&meta_rows)?
                }
                Err(err) => return Err(err),
            };

            if ops.meta_ops.is_empty() && ops.ws_ops.is_empty() {
                if let Some(scan) = fallback_scan {
                    self.install_meta_baseline_scan(scan);
                }
                return Ok(value);
            }

            let committed_meta = if ops.meta_ops.is_empty() {
                None
            } else {
                let pre = WritePrecondition::Cas {
                    expected_room_tx_id: base_tx_id,
                };
                match ns.meta().batch(ops.meta_ops.clone(), Some(pre)).await {
                    Ok(ack) => Some(CommittedMeta {
                        ops: ops.meta_ops,
                        tx_id: ack.room_tx_id,
                    }),
                    Err(err) if is_precondition_failed(&err) => continue,
                    Err(err) => return Err(map_client_err(err)),
                }
            };

            let ws_result = if ops.ws_ops.is_empty() {
                Ok(())
            } else {
                let ws_ns = self.namespace();
                match ws_ns
                    .flock(workspace_flock_id(&self.workspace_id))
                    .batch(ops.ws_ops.clone(), None)
                    .await
                {
                    Ok(_) => Ok(()),
                    Err(err) => Err(map_client_err(err)),
                }
            };

            return match ws_result {
                Ok(()) => {
                    self.commit_and_publish_local(fallback_scan, committed_meta, &ops.ws_ops)
                        .await?;
                    Ok(value)
                }
                Err(err) => {
                    if committed_meta.is_some() {
                        drop(
                            self.commit_and_publish_local(fallback_scan, committed_meta, &[])
                                .await,
                        );
                    }
                    Err(err)
                }
            };
        }

        Err(PortError::new(
            PortErrorKind::Conflict,
            format!("{op_name} exceeded CAS retry budget"),
        ))
    }

    async fn commit_and_publish_local(
        self: &Arc<Self>,
        fallback_scan: Option<FlockScanSnapshot>,
        committed_meta: Option<CommittedMeta>,
        ws_ops: &[FlockOp],
    ) -> PortResult<()> {
        let _gate = self.publish_gate.lock().await;
        let now_ms = self.clock.now_epoch_ms().as_u64();

        enum LocalPublishStep {
            Ready(LockedPublishPlan),
            NeedBaseline {
                meta_changed: bool,
                notify_meta: bool,
                emit_presence: bool,
            },
        }

        let step = {
            let mut data = self.data.lock();
            let scan_applied = fallback_scan
                .map(|scan| data.meta.apply_baseline_scan(scan))
                .unwrap_or(false);
            let (ops_applied, touches_today, touches_machine) = match committed_meta {
                Some(committed) => {
                    let applied = data
                        .meta
                        .apply_local_commit(&committed.ops, committed.tx_id)?;
                    let today = applied
                        && committed
                            .ops
                            .iter()
                            .any(|op| flock_op_touches_prefix(op, "today-"));
                    let machine = applied
                        && committed
                            .ops
                            .iter()
                            .any(|op| flock_op_touches_prefix(op, "machine-"));
                    (applied, today, machine)
                }
                None => (false, false, false),
            };
            for op in ws_ops {
                match op {
                    FlockOp::Put { key, value } => {
                        apply_wire_row(&mut data.workspace_rows, key, Some(value))?;
                    }
                    FlockOp::Delete { key } => {
                        apply_wire_row(&mut data.workspace_rows, key, None)?;
                    }
                }
            }

            let meta_changed = scan_applied || ops_applied;
            let notify_meta = scan_applied || touches_today;
            let reconcile_machines = scan_applied || touches_machine;
            if data.meta.is_ready() {
                LocalPublishStep::Ready(self.apply_publish_locked(
                    &mut data,
                    now_ms,
                    meta_changed,
                    notify_meta,
                    reconcile_machines,
                )?)
            } else {
                let emit_presence = data.recompute_presence(now_ms).is_some();
                LocalPublishStep::NeedBaseline {
                    meta_changed,
                    notify_meta,
                    emit_presence,
                }
            }
        };

        match step {
            LocalPublishStep::Ready(plan) => {
                self.finish_publish_unlocked(plan);
                Ok(())
            }
            LocalPublishStep::NeedBaseline {
                meta_changed,
                notify_meta,
                emit_presence,
            } => {
                self.refresh_from_repo(false).await?;
                if meta_changed {
                    self.notify_session_observers();
                }
                if notify_meta {
                    self.notify_meta_observers();
                }
                self.reconcile_machine_observers();
                self.publish_now(false, emit_presence)
            }
        }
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
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let plan = {
            let mut data = self.data.lock();
            let meta_applied = data.meta.apply_baseline_scan(meta_scan);
            if let Ok(ws) = ws_scan {
                data.workspace_rows = ws.rows;
                data.workspace_synced = true;
            }
            self.apply_publish_locked(&mut data, now_ms, meta_applied, meta_applied, true)?
        };
        self.finish_publish_unlocked(plan);
        Ok(())
    }

    pub(crate) fn snapshot(&self) -> CatalogSyncSnapshot {
        self.data.lock().snapshot()
    }

    pub(crate) async fn ensure_snapshot(&self, pull_once: bool) -> PortResult<CatalogSyncSnapshot> {
        let _gate = self.publish_gate.lock().await;
        let needs_remote_pull = pull_once
            && self.remote_configured.load(Ordering::Acquire)
            && !self.remote_pulled.load(Ordering::Acquire);
        if needs_remote_pull || !self.data.lock().meta.is_ready() {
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
            let mut recovery_deadline_ms: Option<u64> = None;
            let mut recovery_backoff_ms = META_RECOVERY_INITIAL_BACKOFF_MS;
            let arm_recovery = |clock: &dyn ClockPort, deadline_ms: &mut Option<u64>, backoff_ms: &mut u64| {
                if deadline_ms.is_none() {
                    *backoff_ms = META_RECOVERY_INITIAL_BACKOFF_MS;
                    *deadline_ms = Some(clock.now_monotonic_ms().as_u64().saturating_add(*backoff_ms));
                }
            };
            let bump_recovery =
                |clock: &dyn ClockPort, deadline_ms: &mut Option<u64>, backoff_ms: &mut u64| {
                    *backoff_ms = backoff_ms
                        .saturating_mul(2)
                        .min(META_RECOVERY_MAX_BACKOFF_MS);
                    *deadline_ms =
                        Some(clock.now_monotonic_ms().as_u64().saturating_add(*backoff_ms));
                };
            let clear_recovery = |deadline_ms: &mut Option<u64>, backoff_ms: &mut u64| {
                *deadline_ms = None;
                *backoff_ms = META_RECOVERY_INITIAL_BACKOFF_MS;
            };

            loop {
                tokio::select! {
                    maybe_ev = meta_obs.next() => {
                        let Some(ev) = maybe_ev else {
                            break;
                        };
                        match ev {
                            Observed::Snapshot(_) => {
                                // A resubscribe/gap snapshot supersedes any previous ready baseline until
                                // the full room rescan installs a complete view of `RoomKey::meta()`.
                                meta_coord.data.lock().meta.reset_baseline();
                                match scan_flock_room_all(
                                    &meta_coord.repo_client,
                                    &meta_coord.workspace_id,
                                    RoomKey::meta(),
                                )
                                .await
                                {
                                    Ok(scan) => {
                                        meta_coord.install_meta_baseline_scan(scan);
                                        if meta_coord.data.lock().meta.is_ready() {
                                            clear_recovery(&mut recovery_deadline_ms, &mut recovery_backoff_ms);
                                        } else {
                                            arm_recovery(meta_coord.clock.as_ref(), &mut recovery_deadline_ms, &mut recovery_backoff_ms);
                                        }
                                    }
                                    Err(_) => {
                                        meta_coord.data.lock().meta.reset_baseline();
                                        meta_coord.emit_sync_error(SyncErrorReason::NetworkOrAuth, "meta");
                                        arm_recovery(meta_coord.clock.as_ref(), &mut recovery_deadline_ms, &mut recovery_backoff_ms);
                                    }
                                }
                            }
                            Observed::Delta(delta) => match meta_coord.apply_meta_delta(delta) {
                                Ok(true) => {
                                    meta_coord.reconcile_machine_observers();
                                    meta_coord.notify_meta_observers();
                                    meta_coord.mark_dirty();
                                    if meta_coord.data.lock().meta.is_ready() {
                                        clear_recovery(&mut recovery_deadline_ms, &mut recovery_backoff_ms);
                                    }
                                }
                                Ok(false) => {}
                                Err(_) => {
                                    meta_coord.data.lock().meta.reset_baseline();
                                    meta_coord.emit_sync_error(SyncErrorReason::NetworkOrAuth, "meta");
                                    arm_recovery(meta_coord.clock.as_ref(), &mut recovery_deadline_ms, &mut recovery_backoff_ms);
                                }
                            },
                            Observed::Invalidated => {
                                meta_coord.data.lock().meta.reset_baseline();
                                meta_coord.mark_dirty();
                                arm_recovery(meta_coord.clock.as_ref(), &mut recovery_deadline_ms, &mut recovery_backoff_ms);
                            }
                        }
                    }
                    () = async {
                        match recovery_deadline_ms {
                            Some(deadline_ms) => {
                                let wait_ms = deadline_ms.saturating_sub(
                                    meta_coord.clock.now_monotonic_ms().as_u64(),
                                );
                                tokio::select! {
                                    () = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
                                    () = meta_coord.recovery_wake.notified() => {}
                                }
                            }
                            None => std::future::pending::<()>().await,
                        }
                    } => {
                        if meta_coord.data.lock().meta.is_ready() {
                            clear_recovery(&mut recovery_deadline_ms, &mut recovery_backoff_ms);
                            continue;
                        }
                        match scan_flock_room_all(
                            &meta_coord.repo_client,
                            &meta_coord.workspace_id,
                            RoomKey::meta(),
                        )
                        .await
                        {
                            Ok(scan) => {
                                meta_coord.install_meta_baseline_scan(scan);
                                if meta_coord.data.lock().meta.is_ready() {
                                    clear_recovery(&mut recovery_deadline_ms, &mut recovery_backoff_ms);
                                } else {
                                    bump_recovery(meta_coord.clock.as_ref(), &mut recovery_deadline_ms, &mut recovery_backoff_ms);
                                }
                            }
                            Err(_) => {
                                meta_coord.emit_sync_error(SyncErrorReason::NetworkOrAuth, "meta");
                                bump_recovery(meta_coord.clock.as_ref(), &mut recovery_deadline_ms, &mut recovery_backoff_ms);
                            }
                        }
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
                        if snap
                            .entries
                            .iter()
                            .try_for_each(|e| apply_wire_row(&mut rows, &e.key, Some(&e.value)))
                            .is_ok()
                        {
                            let mut data = ws_coord.data.lock();
                            data.workspace_rows = rows;
                            data.workspace_synced = true;
                            drop(data);
                            ws_coord.mark_dirty();
                        }
                    }
                    Observed::Delta(delta) => {
                        let mut data = ws_coord.data.lock();
                        if delta
                            .entries
                            .iter()
                            .try_for_each(|e| {
                                apply_wire_row(
                                    &mut data.workspace_rows,
                                    &e.key,
                                    (!e.deleted).then_some(&e.value),
                                )
                            })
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
                        async {
                            ns.meta().read(ReadMode::LocalOnly).await?;
                            ns.sync_rooms(vec![RoomKey::meta()], Some(DEFAULT_REMOTE_ID), true)
                                .await
                        },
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

    fn apply_meta_delta(&self, delta: FlockStateDelta) -> PortResult<bool> {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let (applied, changed) = {
            let mut data = self.data.lock();
            let applied = data.meta.apply_delta(delta)?;
            let changed = if applied {
                data.recompute_presence(now_ms)
            } else {
                None
            };
            (applied, changed)
        };
        if let Some(p) = changed {
            self.emit_presence_if_changed(Some(p), false);
        }
        Ok(applied)
    }

    pub(crate) fn reconcile_machine_observers(self: &Arc<Self>) {
        let tracked = self.data.lock().tracked_machine_ids();
        self.reconcile_machine_observers_with(tracked);
    }

    fn reconcile_machine_observers_with(self: &Arc<Self>, tracked: BTreeSet<String>) {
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
                            let ok = snap
                                .entries
                                .iter()
                                .try_for_each(|e| apply_wire_row(&mut rows, &e.key, Some(&e.value)))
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
                            let ok = delta
                                .entries
                                .iter()
                                .try_for_each(|e| {
                                    apply_wire_row(entry, &e.key, (!e.deleted).then_some(&e.value))
                                })
                                .is_ok();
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

    pub(crate) fn set_read_only_for(&self, workspace_id: &WorkspaceId, read_only: bool) {
        if let Some(coord) = self.get_workspace(workspace_id) {
            let current_user = coord.data.lock().current_user_id.clone();
            coord.set_scope_context(current_user, read_only);
        }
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
    use std::sync::atomic::AtomicUsize;

    use super::*;
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockEntry, FlockReadPage, FlockStateEntry, RpcResult,
        ServerMessage, TxId, decode_json_body, encode_length_prefixed,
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
                            receiving_held: false,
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
                    ClientRequest::GetRemoteStatus { .. } => RpcResult::RemoteStatusSnapshot {
                        statuses: Vec::new(),
                    },
                    _ => RpcResult::Ack {
                        tx_id: TxId(0),
                        room_tx_id: TxId(0),
                        receiving_held: false,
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

    #[test]
    fn meta_room_cache_enforces_monotonic_tx_id_and_reset_baseline() {
        use crate::rooms::{flock_delete, flock_key, wire_value_from_json};
        use lody_mobile_projection::doc_fields_from_meta;
        use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
        use serde_json::json;

        let w = |v: Value| wire_value_from_json(&v).expect("wire");
        let delta = |tx: u64, val: Value| FlockStateDelta {
            tx_id: TxId(tx),
            room_tx_id: TxId(tx),
            entries: vec![FlockStateEntry {
                key: flock_key(&["m", "session-s1", "title"]),
                value: w(val),
                deleted: false,
            }],
            origin: None,
        };
        let mut rows = BTreeMap::new();
        for (k, v) in [
            (vec![json!("e"), json!("session-s1")], json!(true)),
            (
                vec![json!("m"), json!("session-s1"), json!("title")],
                json!("Initial"),
            ),
        ] {
            rows.insert(canonical_flock_key(&k).expect("canon"), (k, v));
        }

        let mut cache = MetaRoomCache::default();
        assert!(!cache.is_ready() && cache.cas_seed().is_none());
        assert!(cache.apply_baseline_scan(FlockScanSnapshot {
            room_tx_id: TxId(5),
            rows
        }));
        assert_eq!(cache.cas_seed().expect("ready").0, TxId(5));

        assert!(!cache.apply_delta(delta(5, json!("Dup"))).expect("dup"));
        assert!(!cache.apply_delta(delta(4, json!("Old"))).expect("old"));
        assert!(
            cache
                .apply_delta(delta(7, json!("Remote Newer")))
                .expect("new")
        );

        let stale_put = set_doc_meta_field("session-s1", "title", w(json!("Stale Local")));
        assert!(
            !cache
                .apply_local_commit(&[stale_put], TxId(6))
                .expect("stale")
        );
        let (tx, seed_rows) = cache.cas_seed().expect("seed");
        assert_eq!(tx, TxId(7));
        assert_eq!(
            doc_fields_from_meta(&seed_rows, "session-s1").get("title"),
            Some(&json!("Remote Newer"))
        );

        assert!(
            cache
                .apply_local_commit(&[flock_delete(&["m", "session-s1", "title"])], TxId(8))
                .expect("del")
        );
        let (tx_del, rows_del) = cache.cas_seed().expect("after del");
        assert_eq!(tx_del, TxId(8));
        assert_eq!(
            doc_fields_from_meta(&rows_del, "session-s1").get("title"),
            None
        );

        cache.reset_baseline();
        assert!(
            !cache.is_ready() && cache.cas_seed().is_none() && !cache.rows.is_empty(),
            "reset_baseline must drop TxId while retaining cached rows"
        );
        // Deltas after a gap/reset update visible rows for browsing without promoting
        // an unready cache to CAS-ready, even if a stale baseline scan arrives afterward.
        assert!(
            cache
                .apply_delta(delta(9, json!("After Gap")))
                .expect("delta after reset")
        );
        assert!(cache.cas_seed().is_none());
        let stale_pk = vec![json!("e"), json!("session-stale-scan")];
        assert!(!cache.apply_baseline_scan(FlockScanSnapshot {
            room_tx_id: TxId(8),
            rows: BTreeMap::from([(
                canonical_flock_key(&stale_pk).expect("canon"),
                (stale_pk, json!(true)),
            )]),
        }));
        assert!(cache.cas_seed().is_none());

        let pk = vec![json!("e"), json!("session-promoted")];
        let promoted_rows =
            BTreeMap::from([(canonical_flock_key(&pk).expect("canon"), (pk, json!(true)))]);
        assert!(cache.apply_baseline_scan(FlockScanSnapshot {
            room_tx_id: TxId(10),
            rows: promoted_rows,
        }));
        assert_eq!(cache.cas_seed().expect("promoted").0, TxId(10));
    }

    struct MockRooms {
        meta_tx: TxId,
        meta: BTreeMap<String, FlockStateEntry>,
        ws: BTreeMap<String, FlockStateEntry>,
        meta_sub_id: Option<u64>,
    }

    impl MockRooms {
        fn put(map: &mut BTreeMap<String, FlockStateEntry>, parts: &[&str], v: Value) {
            let entry = Self::entry(parts, &v);
            map.insert(
                serde_json::to_string(&crate::rooms::flock_key(parts)).expect("k"),
                entry,
            );
        }

        fn entry(parts: &[&str], v: &Value) -> FlockStateEntry {
            FlockStateEntry {
                key: crate::rooms::flock_key(parts),
                value: crate::rooms::wire_value_from_json(v).expect("wire"),
                deleted: false,
            }
        }
    }

    struct MockMetaHarness {
        srv_state: Arc<Mutex<MockRooms>>,
        allow_next_load_baseline: Arc<AtomicBool>,
        fail_meta_scans: Arc<AtomicBool>,
        meta_scans: Arc<AtomicUsize>,
        push_tx: tokio::sync::mpsc::UnboundedSender<ServerMessage>,
        vclock: Arc<VirtualClock>,
        bus: Arc<ClientEventBus>,
        coord: Arc<WorkspaceCatalogCoordinator>,
        meta_rx: broadcast::Receiver<WorkspaceId>,
        srv_task: JoinHandle<()>,
    }

    impl MockMetaHarness {
        async fn start(ws_id: &str, init_fn: impl FnOnce(&mut MockRooms)) -> Self {
            use loro_repo_client::loro_repo_types::{RepoError, UpdateOrigin};
            use serde_json::json;

            let mut init = MockRooms {
                meta_tx: TxId(5),
                meta: BTreeMap::new(),
                ws: BTreeMap::new(),
                meta_sub_id: None,
            };
            init_fn(&mut init);
            let srv_state = Arc::new(Mutex::new(init));
            let allow_next_load_baseline = Arc::new(AtomicBool::new(false));
            let fail_meta_scans = Arc::new(AtomicBool::new(false));
            let meta_scans = Arc::new(AtomicUsize::new(0));
            let (push_tx, mut push_rx) = tokio::sync::mpsc::unbounded_channel::<ServerMessage>();
            let (client_io, server_io) = duplex(256 * 1024);
            let (st_srv, allow_srv, fail_srv, scans_srv) = (
                Arc::clone(&srv_state),
                Arc::clone(&allow_next_load_baseline),
                Arc::clone(&fail_meta_scans),
                Arc::clone(&meta_scans),
            );
            let apply_ops = |map: &mut BTreeMap<String, FlockStateEntry>, ops: &[FlockOp]| {
                for op in ops {
                    match op {
                        FlockOp::Put { key, value } => {
                            map.insert(
                                serde_json::to_string(key).expect("k"),
                                FlockStateEntry {
                                    key: key.clone(),
                                    value: value.clone(),
                                    deleted: false,
                                },
                            );
                        }
                        FlockOp::Delete { key } => {
                            map.remove(&serde_json::to_string(key).expect("k"));
                        }
                    }
                }
            };
            let w = |v: &Value| crate::rooms::wire_value_from_json(v).expect("wire");
            let srv_task = tokio::spawn(async move {
                let (mut reader, mut writer) = tokio::io::split(server_io);
                let mut next_sub = 1u64;
                let mut len_buf = [0u8; 4];
                loop {
                    tokio::select! {
                        biased;
                        Some(extra) = push_rx.recv() => {
                            if let Ok(f) = encode_length_prefixed(&extra) { drop(writer.write_all(&f).await); }
                        }
                        read = reader.read_exact(&mut len_buf) => {
                            if read.is_err() { break; }
                            let mut payload = vec![0u8; u32::from_be_bytes(len_buf) as usize];
                            if reader.read_exact(&mut payload).await.is_err() { break; }
                            let Ok(env) = decode_json_body::<ClientEnvelope>(&payload) else { continue; };
                            let mut extras = Vec::new();
                            let msg = match env.request {
                                ClientRequest::FlockSubscribeChanges { room, .. } => {
                                    let sub_id = next_sub;
                                    next_sub += 1;
                                    let mut st = st_srv.lock();
                                    let head = if room == RoomKey::meta() {
                                        let is_initial = st.meta_sub_id.is_none();
                                        st.meta_sub_id = Some(sub_id);
                                        let from = st.meta_tx;
                                        if is_initial {
                                            st.meta_tx = TxId(from.0 + 1);
                                            extras.push(ServerMessage::FlockChanges {
                                                sub_id, from_room_tx_id: from, tx_id: st.meta_tx,
                                                room_tx_id: st.meta_tx, changes: w(&json!([])),
                                                gap: false, origin: UpdateOrigin::Local,
                                            });
                                        }
                                        from
                                    } else { TxId(1) };
                                    ServerMessage::Ok { req_id: env.req_id, data: RpcResult::Subscribed {
                                        sub_id, tx_id: head, room_tx_id: head, snapshot: w(&json!(null)),
                                    }}
                                }
                                ClientRequest::EphemeralSubscribe { .. } => {
                                    let sub_id = next_sub;
                                    next_sub += 1;
                                    ServerMessage::Ok { req_id: env.req_id, data: RpcResult::EphemeralSubscribed { sub_id, entries: Vec::new() } }
                                }
                                ClientRequest::EphemeralRead { .. } => ServerMessage::Ok {
                                    req_id: env.req_id, data: RpcResult::EphemeralSnapshot { entries: Vec::new() },
                                },
                                ClientRequest::FlockScan { room, .. } => {
                                    let st = st_srv.lock();
                                    let (tx, map) = if room == RoomKey::meta() { (st.meta_tx, &st.meta) } else { (TxId(2), &st.ws) };
                                    let entries = map.values().map(|e| FlockEntry { key: e.key.clone(), value: e.value.clone() }).collect();
                                    ServerMessage::Ok { req_id: env.req_id, data: RpcResult::FlockEntries { tx_id: tx, room_tx_id: tx, entries } }
                                }
                                ClientRequest::FlockScanPage { room, .. } => {
                                    let should_fail = room == RoomKey::meta()
                                        && !allow_srv.swap(false, Ordering::SeqCst)
                                        && fail_srv.load(Ordering::SeqCst);
                                    if should_fail {
                                        ServerMessage::Err { req_id: env.req_id, error: RepoError::Storage("injected scan failure".into()) }
                                    } else {
                                        let st = st_srv.lock();
                                        let (tx, entries) = if room == RoomKey::meta() {
                                            scans_srv.fetch_add(1, Ordering::SeqCst);
                                            (st.meta_tx, st.meta.values().cloned().collect::<Vec<_>>())
                                        } else {
                                            (TxId(2), st.ws.values().cloned().collect::<Vec<_>>())
                                        };
                                        ServerMessage::Ok { req_id: env.req_id, data: RpcResult::FlockPage {
                                            tx_id: tx, room_tx_id: tx,
                                            page: FlockReadPage { examined_rows: entries.len(), examined_bytes: 0, entries, cursor: None, eof: true },
                                        }}
                                    }
                                }
                                ClientRequest::FlockBatch { room, ops, precondition, .. } => {
                                    let mut st = st_srv.lock();
                                    if room == RoomKey::meta() {
                                        if let Some(WritePrecondition::Cas { expected_room_tx_id }) = precondition
                                            && expected_room_tx_id != st.meta_tx
                                        {
                                            ServerMessage::Err { req_id: env.req_id, error: RepoError::PreconditionFailed { expected: expected_room_tx_id, actual: st.meta_tx } }
                                        } else {
                                            apply_ops(&mut st.meta, &ops);
                                            st.meta_tx = TxId(st.meta_tx.0 + 1);
                                            ServerMessage::Ok { req_id: env.req_id, data: RpcResult::Ack { tx_id: st.meta_tx, room_tx_id: st.meta_tx, receiving_held: false } }
                                        }
                                    } else {
                                        apply_ops(&mut st.ws, &ops);
                                        ServerMessage::Ok { req_id: env.req_id, data: RpcResult::Ack { tx_id: TxId(3), room_tx_id: TxId(3), receiving_held: false } }
                                    }
                                }
                                _ => ServerMessage::Ok { req_id: env.req_id, data: RpcResult::Ack { tx_id: TxId(1), room_tx_id: TxId(1), receiving_held: false } },
                            };
                            for m in std::iter::once(msg).chain(extras) {
                                if let Ok(f) = encode_length_prefixed(&m) { drop(writer.write_all(&f).await); }
                            }
                        }
                    }
                }
            });

            let repo_client = RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io)),
                ClientOptions::default(),
            );
            let vclock = Arc::new(VirtualClock::new(2_000));
            let clock: Arc<dyn ClockPort> = Arc::clone(&vclock) as Arc<dyn ClockPort>;
            let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
            let ws = WorkspaceId(ws_id.to_string());
            let ns = repo_client.namespace(
                &ws.0,
                NamespaceConfig {
                    remote_id: None,
                    ..NamespaceConfig::default()
                },
            );
            let (meta_notify_tx, mut meta_rx) = broadcast::channel(16);
            let coord = WorkspaceCatalogCoordinator::new(
                ws,
                ns,
                repo_client,
                clock,
                Arc::clone(&bus),
                Arc::new(Mutex::new(1)),
                meta_notify_tx,
            );
            coord.request_catalog(false).await.expect("initial catalog");
            coord.start(false);
            tokio::time::timeout(Duration::from_secs(5), async {
                while coord
                    .data
                    .lock()
                    .meta
                    .cas_seed()
                    .is_none_or(|(tx, _)| tx < TxId(6))
                {
                    drop(meta_rx.recv().await);
                }
            })
            .await
            .expect("meta_obs settle");

            Self {
                srv_state,
                allow_next_load_baseline,
                fail_meta_scans,
                meta_scans,
                push_tx,
                vclock,
                bus,
                coord,
                meta_rx,
                srv_task,
            }
        }

        async fn await_runtime_event(
            bus_rx: &mut broadcast::Receiver<crate::port::ClientEvent>,
            mut pred: impl FnMut(&str) -> bool,
            msg: &str,
        ) {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if let Ok(ev) = bus_rx.recv().await
                        && let ClientEventKind::Runtime { event_json } = ev.kind
                        && pred(&event_json)
                    {
                        break;
                    }
                }
            })
            .await
            .expect(msg);
        }

        fn push_delta(
            &self,
            sub_id: u64,
            from: u64,
            to: u64,
            parts: &[&str],
            val: Value,
            origin: loro_repo_client::loro_repo_types::UpdateOrigin,
        ) {
            let changes = crate::rooms::wire_value_from_json(
                &serde_json::to_value(vec![MockRooms::entry(parts, &val)]).expect("json"),
            )
            .expect("wire");
            self.push_tx
                .send(ServerMessage::FlockChanges {
                    sub_id,
                    from_room_tx_id: TxId(from),
                    tx_id: TxId(to),
                    room_tx_id: TxId(to),
                    changes,
                    gap: false,
                    origin,
                })
                .expect("push delta");
        }

        fn shutdown(self) {
            self.coord.abort_all();
            self.srv_task.abort();
        }
    }

    #[tokio::test]
    async fn mutate_catalog_cas_verifies_retries_and_avoids_spurious_scans() {
        use crate::rooms::{flock_delete, flock_put, wire_value_from_json};
        use lody_mobile_projection::{doc_fields_from_meta, session_present};
        use loro_repo_client::loro_repo_types::UpdateOrigin;
        use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
        use serde_json::json;

        let w = |v: &Value| wire_value_from_json(v).expect("wire");
        let mut h = MockMetaHarness::start("ws-cas-unit", |st| {
            MockRooms::put(&mut st.meta, &["e", "session-s1"], json!(true));
            MockRooms::put(&mut st.meta, &["m", "session-s1", "title"], json!("Init"));
            MockRooms::put(
                &mut st.ws,
                &["pinSection", "sec-1"],
                json!({ "id": "sec-1", "name": "Old", "orderKey": "a0" }),
            );
        })
        .await;

        let mut event_rx = h.bus.subscribe();
        while h.meta_rx.try_recv().is_ok() {}
        h.meta_scans.store(0, Ordering::SeqCst);

        // (a) Warm-cache meta_only, ws_only, and meta+ws: 0 Meta scans, immediate delta, no meta_notify_tx.
        h.coord
            .mutate_meta_cas("metaOnly", |_| {
                Ok((
                    vec![set_doc_meta_field(
                        "session-s1",
                        "title",
                        w(&json!("Warm Title")),
                    )],
                    (),
                ))
            })
            .await
            .expect("meta_only");
        h.coord
            .mutate_catalog_cas("wsOnly", |_| {
                Ok((
                    CatalogMutationOps {
                        meta_ops: Vec::new(),
                        ws_ops: vec![
                            flock_put(
                                &["pinSection", "sec-2"],
                                &json!({ "id": "sec-2", "name": "Sec2", "orderKey": "a1" }),
                            )
                            .expect("put"),
                        ],
                    },
                    (),
                ))
            })
            .await
            .expect("ws_only");
        h.coord
            .mutate_catalog_cas("metaAndWs", |_| {
                Ok((
                    CatalogMutationOps {
                        meta_ops: vec![set_doc_meta_field(
                            "session-s1",
                            "pinSectionId",
                            w(&json!("sec-2")),
                        )],
                        ws_ops: vec![flock_delete(&["pinSection", "sec-1"])],
                    },
                    (),
                ))
            })
            .await
            .expect("meta+ws");
        assert_eq!(h.meta_scans.load(Ordering::SeqCst), 0);
        assert!(
            h.meta_rx.try_recv().is_err(),
            "non-today edits must not notify meta_notify_tx"
        );
        let mut deltas = Vec::new();
        while let Ok(ev) = event_rx.try_recv() {
            if let ClientEventKind::Runtime { event_json } = ev.kind {
                deltas.push(event_json);
            }
        }
        assert!(
            deltas.iter().any(|j| j.contains("Warm Title"))
                && deltas.iter().any(|j| j.contains("Sec2"))
        );

        // (b) Lagging-cache NotFound triggers 1 verification scan.
        {
            let mut st = h.srv_state.lock();
            MockRooms::put(&mut st.meta, &["e", "session-s2"], json!(true));
            MockRooms::put(
                &mut st.meta,
                &["m", "session-s2", "title"],
                json!("Unseen S2"),
            );
            st.meta_tx = TxId(st.meta_tx.0 + 1);
        }
        h.coord
            .mutate_meta_cas("verify", |rows| {
                if !session_present(rows, "session-s2") {
                    return Err(PortError::new(PortErrorKind::NotFound, "missing"));
                }
                Ok((
                    vec![set_doc_meta_field(
                        "session-s2",
                        "title",
                        w(&json!("Verified S2")),
                    )],
                    (),
                ))
            })
            .await
            .expect("verify scan");
        assert_eq!(h.meta_scans.load(Ordering::SeqCst), 1);
        assert!(h.meta_rx.try_recv().is_ok());
        while h.meta_rx.try_recv().is_ok() {}
        h.meta_scans.store(0, Ordering::SeqCst);

        // (c) CAS PreconditionFailed -> 1 fallback scan, absorbs remote row, fires meta_notify_tx, deduplicates echo.
        let sub_id = {
            let mut st = h.srv_state.lock();
            MockRooms::put(&mut st.meta, &["e", "session-s3"], json!(true));
            MockRooms::put(
                &mut st.meta,
                &["m", "session-s3", "title"],
                json!("Remote S3"),
            );
            st.meta_tx = TxId(st.meta_tx.0 + 1);
            st.meta_sub_id.expect("sub id")
        };
        h.coord
            .mutate_meta_cas("retry", |_| {
                Ok((
                    vec![set_doc_meta_field(
                        "session-s1",
                        "title",
                        w(&json!("After Retry")),
                    )],
                    (),
                ))
            })
            .await
            .expect("cas retry");
        assert_eq!(h.meta_scans.load(Ordering::SeqCst), 1);
        assert!(h.meta_rx.try_recv().is_ok());
        assert_eq!(
            h.coord.data.lock().meta.cas_seed().expect("seed").0,
            TxId(12)
        );

        h.push_delta(
            sub_id,
            6,
            12,
            &["m", "session-s1", "title"],
            json!("Echoed Clobber"),
            UpdateOrigin::Local,
        );
        h.push_delta(
            sub_id,
            12,
            13,
            &["m", "session-s4", "title"],
            json!("Sentinel S4"),
            UpdateOrigin::Remote,
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while h
                .coord
                .data
                .lock()
                .meta
                .cas_seed()
                .is_none_or(|(tx, _)| tx < TxId(13))
            {
                drop(h.meta_rx.recv().await);
            }
        })
        .await
        .expect("sentinel settle");
        let final_snap = h.coord.snapshot();
        assert_eq!(
            doc_fields_from_meta(&final_snap.meta_rows, "session-s1").get("title"),
            Some(&json!("After Retry"))
        );
        assert_eq!(
            doc_fields_from_meta(&final_snap.meta_rows, "session-s3").get("title"),
            Some(&json!("Remote S3"))
        );

        h.shutdown();
    }

    #[tokio::test]
    async fn meta_obs_gap_and_snapshot_error_invalidate_cas_seed_so_mutations_rescan() {
        use crate::rooms::wire_value_from_json;
        use lody_mobile_projection::{doc_fields_from_meta, lifecycle_session_ids};
        use loro_repo_client::loro_repo_types::UpdateOrigin;
        use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
        use serde_json::json;

        let w = |v: &Value| wire_value_from_json(v).expect("wire");
        let mut h = MockMetaHarness::start("ws-gap-unit", |st| {
            MockRooms::put(&mut st.meta, &["e", "session-s1"], json!(true));
            MockRooms::put(&mut st.meta, &["m", "session-s1", "lastReadAt"], json!(100));
        })
        .await;

        let sub_id = {
            let mut st = h.srv_state.lock();
            MockRooms::put(&mut st.meta, &["m", "session-s1", "lastReadAt"], json!(300));
            MockRooms::put(&mut st.meta, &["e", "session-tab"], json!(true));
            MockRooms::put(&mut st.meta, &["m", "session-tab", "id"], json!("tab"));
            MockRooms::put(
                &mut st.meta,
                &["m", "session-tab", "parentSessionId"],
                json!("s1"),
            );
            st.meta_tx = TxId(10);
            st.meta_sub_id.expect("sub id")
        };
        let mut bus_rx = h.bus.subscribe();
        h.allow_next_load_baseline.store(true, Ordering::SeqCst);
        h.fail_meta_scans.store(true, Ordering::SeqCst);
        h.push_tx
            .send(ServerMessage::FlockChanges {
                sub_id,
                from_room_tx_id: TxId(7),
                tx_id: TxId(10),
                room_tx_id: TxId(10),
                changes: w(&json!([])),
                gap: true,
                origin: UpdateOrigin::Remote,
            })
            .expect("push gap");
        MockMetaHarness::await_runtime_event(
            &mut bus_rx,
            |j| j.contains("\"syncError\"") && j.contains("\"meta\""),
            "meta sync error emitted",
        )
        .await;
        assert!(
            h.coord.data.lock().meta.cas_seed().is_none(),
            "scan failure must keep cache unready for CAS"
        );
        assert!(!h.coord.snapshot().meta_rows.is_empty());

        let (resub_id, prev_tx) = {
            let mut st = h.srv_state.lock();
            let prev = st.meta_tx;
            st.meta_tx = TxId(prev.0 + 1);
            (st.meta_sub_id.expect("resub id"), prev)
        };
        h.push_delta(
            resub_id,
            prev_tx.0,
            prev_tx.0 + 1,
            &["m", "session-s1", "title"],
            json!("Browsing Update"),
            UpdateOrigin::Remote,
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while h.coord.data.lock().meta.tx_id() != Some(TxId(prev_tx.0 + 1)) {
                drop(h.meta_rx.recv().await);
            }
        })
        .await
        .expect("delta observed");
        assert!(
            h.coord.data.lock().meta.cas_seed().is_none(),
            "delta after failed scan must not promote CAS readiness"
        );

        h.fail_meta_scans.store(false, Ordering::SeqCst);
        h.meta_scans.store(0, Ordering::SeqCst);
        let regressed = h
            .coord
            .mutate_meta_cas("markReadNoRegress", |rows| {
                let cur = doc_fields_from_meta(rows, "session-s1")
                    .get("lastReadAt")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                if cur >= 200 {
                    Ok((Vec::new(), false))
                } else {
                    Ok((
                        vec![set_doc_meta_field(
                            "session-s1",
                            "lastReadAt",
                            w(&json!(200)),
                        )],
                        true,
                    ))
                }
            })
            .await
            .expect("mark read");
        assert!(
            !regressed,
            "rescan saw authoritative lastReadAt=300 and refused regression to 200"
        );
        assert!(h.meta_scans.load(Ordering::SeqCst) >= 1);
        assert!(
            h.coord.data.lock().meta.cas_seed().is_some(),
            "no-op CAS rescan must restore Meta baseline readiness"
        );

        let archived_ids = h
            .coord
            .mutate_meta_cas("archiveWithRescannedChild", |rows| {
                let ids = lifecycle_session_ids(rows, "s1");
                let ops = ids
                    .iter()
                    .map(|id| {
                        set_doc_meta_field(
                            crate::rooms::session_doc_id(&SessionId(id.clone())),
                            "isArchived",
                            w(&json!(true)),
                        )
                    })
                    .collect();
                Ok((ops, ids))
            })
            .await
            .expect("archive");
        assert_eq!(archived_ids, vec!["s1".to_string(), "tab".to_string()]);

        h.shutdown();
    }

    #[tokio::test]
    async fn meta_obs_recovers_baseline_and_publishes_after_rescan_failure() {
        use crate::rooms::wire_value_from_json;
        use lody_mobile_projection::doc_fields_from_meta;
        use loro_repo_client::loro_repo_types::UpdateOrigin;
        use serde_json::json;

        let w = |v: &Value| wire_value_from_json(v).expect("wire");
        let mut h = MockMetaHarness::start("ws-auto-recover", |st| {
            MockRooms::put(&mut st.meta, &["e", "session-s1"], json!(true));
            MockRooms::put(&mut st.meta, &["m", "session-s1", "id"], json!("s1"));
            MockRooms::put(&mut st.meta, &["m", "session-s1", "title"], json!("Init"));
        })
        .await;
        let mut bus_rx = h.bus.subscribe();
        assert_eq!(
            doc_fields_from_meta(&h.coord.snapshot().meta_rows, "session-s1").get("title"),
            Some(&json!("Init"))
        );

        let sub_id = {
            let mut st = h.srv_state.lock();
            st.meta_tx = TxId(10);
            st.meta_sub_id.expect("sub id")
        };
        h.allow_next_load_baseline.store(true, Ordering::SeqCst);
        h.fail_meta_scans.store(true, Ordering::SeqCst);
        h.push_tx
            .send(ServerMessage::FlockChanges {
                sub_id,
                from_room_tx_id: TxId(7),
                tx_id: TxId(10),
                room_tx_id: TxId(10),
                changes: w(&json!([])),
                gap: true,
                origin: UpdateOrigin::Remote,
            })
            .expect("push gap");
        MockMetaHarness::await_runtime_event(
            &mut bus_rx,
            |j| j.contains("\"syncError\"") && j.contains("\"meta\""),
            "initial scan error emitted",
        )
        .await;
        assert!(h.coord.data.lock().meta.cas_seed().is_none());

        let (resub_id, prev_tx) = {
            let mut st = h.srv_state.lock();
            MockRooms::put(
                &mut st.meta,
                &["m", "session-s1", "title"],
                json!("Browsing Update"),
            );
            let prev = st.meta_tx;
            st.meta_tx = TxId(prev.0 + 1);
            (st.meta_sub_id.expect("resub id"), prev)
        };
        h.push_delta(
            resub_id,
            prev_tx.0,
            prev_tx.0 + 1,
            &["m", "session-s1", "title"],
            json!("Browsing Update"),
            UpdateOrigin::Remote,
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while h.coord.data.lock().meta.tx_id() != Some(TxId(prev_tx.0 + 1)) {
                drop(h.meta_rx.recv().await);
            }
        })
        .await
        .expect("browsing delta applied");
        assert_eq!(
            doc_fields_from_meta(&h.coord.snapshot().meta_rows, "session-s1").get("title"),
            Some(&json!("Browsing Update"))
        );
        assert!(h.coord.data.lock().meta.cas_seed().is_none());
        while let Ok(ev) = bus_rx.try_recv() {
            if let ClientEventKind::Runtime { event_json } = ev.kind {
                assert!(
                    !event_json.contains("Browsing Update"),
                    "Unready cache must not publish incremental updates before baseline recovery"
                );
            }
        }

        h.coord.recovery_wake.notify_one();
        MockMetaHarness::await_runtime_event(
            &mut bus_rx,
            |j| j.contains("\"syncError\"") && j.contains("\"meta\""),
            "first backoff retry failed as injected",
        )
        .await;
        assert!(h.coord.data.lock().meta.cas_seed().is_none());

        h.vclock.advance_ms(600);
        h.fail_meta_scans.store(false, Ordering::SeqCst);
        h.coord.recovery_wake.notify_one();
        tokio::time::timeout(Duration::from_secs(5), async {
            while h.coord.data.lock().meta.cas_seed().is_none() {
                drop(h.meta_rx.recv().await);
            }
        })
        .await
        .expect("background recovery restored Ready");

        MockMetaHarness::await_runtime_event(
            &mut bus_rx,
            |j| j.contains("\"catalogDelta\"") && j.contains("Browsing Update"),
            "recovered catalog automatically published remote title update",
        )
        .await;
        MockMetaHarness::await_runtime_event(
            &mut bus_rx,
            |j| j.contains("\"synced\""),
            "recovered catalog emitted synced",
        )
        .await;

        h.shutdown();
    }
}
