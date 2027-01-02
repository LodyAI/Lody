use crate::commands::is_precondition_failed;
use crate::deleted_session_purge::{
    DeletedSessionPurger, extract_meta_delta_session_existence, extract_meta_ops_session_existence,
    is_session_explicitly_deleted_in_rows,
};
use crate::error::map_client_err;
use crate::event_bus::ClientEventBus;
use crate::port::ClientEventKind;
use crate::rooms::{
    DEFAULT_REMOTE_ID, machine_flock_id, parse_session_id_from_doc_id, session_doc_id,
    workspace_flock_id,
};
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_recovery::{
    OBS_RETRY_BASE_MS, ObsReadyOutcome, is_conn_closed, wait_obs_ready, wait_obs_retry_backoff,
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
    ClientRequest, FlockKey, FlockOp, FlockPageCursor, FlockReadBudget, FlockScanQuery,
    RemoteHealthState, RemoteStatus, RoomKey, RpcResult, TxId, WireValue, WritePrecondition,
};
use loro_repo_client::{ClientError, FlockStateDelta, Namespace, Observed, ReadMode, RepoClient};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::{Mutex as AsyncMutex, Notify, broadcast, watch};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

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

/// Doc rows patched after a scan: `(doc id, tx, [(row, (key, value))])`.
type PreservedDoc = (String, TxId, Vec<(String, (Vec<Value>, Value))>);

/// Ordered canonical scan result from a Flock room.
pub(crate) struct FlockScanSnapshot {
    pub(crate) room_tx_id: TxId,
    pub(crate) rows: FlockRowMap,
}

const MAX_FLOCK_SCAN_RETRIES: usize = 8;

/// Scans live rows in `room` (optionally scoped to `prefix`) using paginated
/// `FlockScanPage` RPCs. Restarts from scratch on `PreconditionFailed` so a
/// concurrent write advancing `room_tx_id` mid-scan does not abort the read.
pub(crate) async fn scan_flock_room_prefix(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    room: RoomKey,
    prefix: Option<FlockKey>,
) -> PortResult<FlockScanSnapshot> {
    'retry: for attempt in 0..MAX_FLOCK_SCAN_RETRIES {
        let mut cursor: Option<FlockPageCursor> = None;
        let mut rows = BTreeMap::new();

        loop {
            let res = repo_client
                .raw_call(ClientRequest::FlockScanPage {
                    namespace: workspace_id.0.clone(),
                    room: room.clone(),
                    query: FlockScanQuery {
                        prefix: prefix.clone(),
                        ..FlockScanQuery::default()
                    },
                    budget: FlockReadBudget {
                        max_rows: FLOCK_SCAN_MAX_ROWS,
                        max_bytes: FLOCK_SCAN_MAX_BYTES,
                    },
                    cursor: cursor.take(),
                })
                .await;

            match res {
                Ok(RpcResult::FlockPage {
                    room_tx_id: page_room_tx_id,
                    page,
                    ..
                }) => {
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
                Ok(other) => {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        format!("expected flock_page from scan, got {other:?}"),
                    ));
                }
                Err(err)
                    if is_precondition_failed(&err) && attempt + 1 < MAX_FLOCK_SCAN_RETRIES =>
                {
                    continue 'retry;
                }
                Err(err) => return Err(map_client_err(err)),
            }
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "flock_scan_cas_retry_exhausted",
    ))
}

/// Scans every live row in `room` using paginated `FlockScanPage` RPCs so
/// Meta keys outside `["e"]`/`["m"]` (such as `["p"]`, `["mc"]`, `["mi"]`)
/// and Machine/Workspace Flock keys are observed completely alongside `room_tx_id`.
pub(crate) async fn scan_flock_room_all(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    room: RoomKey,
) -> PortResult<FlockScanSnapshot> {
    scan_flock_room_prefix(repo_client, workspace_id, room, None).await
}

/// Checks whether `room` contains at least one live row using bounded
/// `FlockScanPage` RPCs without scanning the entire room. Restarts from
/// scratch on `PreconditionFailed` so concurrent writes between pages do not
/// fail the check.
pub(crate) async fn flock_room_non_empty(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    room: RoomKey,
) -> PortResult<bool> {
    'retry: for _attempt in 0..MAX_FLOCK_SCAN_RETRIES {
        let mut cursor = None;
        let mut page_size = 1usize;
        loop {
            match repo_client
                .raw_call(ClientRequest::FlockScanPage {
                    namespace: workspace_id.0.clone(),
                    room: room.clone(),
                    query: FlockScanQuery {
                        limit: Some(page_size),
                        ..FlockScanQuery::default()
                    },
                    budget: FlockReadBudget {
                        max_rows: page_size,
                        max_bytes: FLOCK_SCAN_MAX_BYTES,
                    },
                    cursor: cursor.clone(),
                })
                .await
            {
                Ok(RpcResult::FlockPage { page, .. }) => {
                    if page.entries.iter().any(|e| !e.deleted) {
                        return Ok(true);
                    }
                    if page.eof {
                        return Ok(false);
                    }
                    let next_cursor = page.cursor;
                    if next_cursor.is_none() || next_cursor == cursor {
                        return Err(PortError::new(
                            PortErrorKind::Internal,
                            "flock non-empty scan stopped advancing before eof",
                        ));
                    }
                    // `FlockReadBudget::max_rows` counts tombstones, so advance past
                    // leading deleted rows instead of treating a tombstone as an empty room.
                    cursor = next_cursor;
                    page_size = 64;
                }
                Ok(other) => {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        format!("expected flock_page from non-empty check, got {other:?}"),
                    ));
                }
                Err(err) if is_precondition_failed(&err) => {
                    continue 'retry;
                }
                Err(err) => return Err(map_client_err(err)),
            }
        }
    }
    Err(PortError::retryable(
        "flock_non_empty_cas_retry_exhausted",
        None,
    ))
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
    /// Per-doc transaction floor for single-doc snapshots patched ahead of `baseline`.
    /// Prevents intermediate room deltas or older baseline scans from reverting those docs.
    patched_doc_tx: BTreeMap<String, TxId>,
}

fn meta_doc_id_from_wire_key(key: &[WireValue]) -> Option<&str> {
    match (
        key.first().and_then(|v| v.0.as_str()),
        key.get(1).and_then(|v| v.0.as_str()),
    ) {
        (Some("e" | "m"), Some(doc_id)) => Some(doc_id),
        _ => None,
    }
}

fn meta_doc_id_from_json_key(key: &[Value]) -> Option<&str> {
    match (
        key.first().and_then(Value::as_str),
        key.get(1).and_then(Value::as_str),
    ) {
        (Some("e" | "m"), Some(doc_id)) => Some(doc_id),
        _ => None,
    }
}

fn remove_meta_doc_rows(rows: &mut FlockRowMap, doc_id: &str) {
    rows.retain(|_, (k, _)| meta_doc_id_from_json_key(k) != Some(doc_id));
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
        self.patched_doc_tx.clear();
    }

    fn apply_baseline_scan(&mut self, scan: FlockScanSnapshot) -> bool {
        let should_apply = match self.baseline {
            MetaBaseline::Unready { tx_id: None } => true,
            MetaBaseline::Unready { tx_id: Some(cur) } => scan.room_tx_id >= cur,
            MetaBaseline::Ready { tx_id: cur } => scan.room_tx_id > cur,
        };
        if should_apply {
            let preserved_docs: Vec<PreservedDoc> = self
                .patched_doc_tx
                .iter()
                .filter(|&(_, &ptx)| ptx > scan.room_tx_id)
                .map(|(doc_id, &ptx)| {
                    let entries = self
                        .rows
                        .iter()
                        .filter(|(_, (k, _))| meta_doc_id_from_json_key(k) == Some(doc_id.as_str()))
                        .map(|(ck, pair)| (ck.clone(), pair.clone()))
                        .collect();
                    (doc_id.clone(), ptx, entries)
                })
                .collect();
            self.rows = scan.rows;
            self.patched_doc_tx.clear();
            for (doc_id, ptx, entries) in preserved_docs {
                remove_meta_doc_rows(&mut self.rows, &doc_id);
                for (ck, pair) in entries {
                    self.rows.insert(ck, pair);
                }
                self.patched_doc_tx.insert(doc_id, ptx);
            }
            self.baseline = MetaBaseline::Ready {
                tx_id: scan.room_tx_id,
            };
            true
        } else {
            false
        }
    }

    fn apply_session_doc_snapshot(
        &mut self,
        doc_id: &str,
        read_tx: TxId,
        rows: Vec<FlockRow>,
    ) -> PortResult<bool> {
        let Some(cur_tx) = self.tx_id() else {
            return Ok(false);
        };
        if !self.is_ready() || read_tx <= cur_tx {
            return Ok(false);
        }
        if self
            .patched_doc_tx
            .get(doc_id)
            .is_some_and(|&prev| read_tx <= prev)
        {
            return Ok(false);
        }
        remove_meta_doc_rows(&mut self.rows, doc_id);
        for row in rows {
            if let Some(value) = row.value {
                let canon = canonical_flock_key(&row.key)?;
                self.rows.insert(canon, (row.key, value));
            }
        }
        // Do NOT advance `self.baseline`: sibling docs have not been scanned at `read_tx`.
        // `patched_doc_tx` protects `doc_id` from intermediate deltas <= `read_tx`.
        self.patched_doc_tx.insert(doc_id.to_owned(), read_tx);
        Ok(true)
    }

    fn doc_protected_at(&self, key: &[WireValue], tx_id: TxId) -> bool {
        meta_doc_id_from_wire_key(key)
            .and_then(|doc_id| self.patched_doc_tx.get(doc_id))
            .is_some_and(|&ptx| tx_id <= ptx)
    }

    fn apply_delta(&mut self, delta: FlockStateDelta) -> PortResult<bool> {
        if self.tx_id().is_some_and(|cur| delta.room_tx_id <= cur) {
            return Ok(false);
        }
        for entry in &delta.entries {
            if self.doc_protected_at(&entry.key, delta.room_tx_id) {
                continue;
            }
            apply_wire_row(
                &mut self.rows,
                &entry.key,
                (!entry.deleted).then_some(&entry.value),
            )?;
        }
        self.patched_doc_tx
            .retain(|_, &mut ptx| ptx > delta.room_tx_id);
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
                FlockOp::Put { key, value } => {
                    if !self.doc_protected_at(key, new_tx_id) {
                        apply_wire_row(&mut self.rows, key, Some(value))?;
                    }
                }
                FlockOp::Delete { key } => {
                    if !self.doc_protected_at(key, new_tx_id) {
                        apply_wire_row(&mut self.rows, key, None)?;
                    }
                }
            }
        }
        self.patched_doc_tx.retain(|_, &mut ptx| ptx > new_tx_id);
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
    deleted_purger: Arc<DeletedSessionPurger>,
    session_coord: RwLock<Option<Weak<WorkspaceSessionCoordinator>>>,
    cancel: Mutex<CancellationToken>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    init_task: Mutex<Option<JoinHandle<()>>>,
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
            deleted_purger: DeletedSessionPurger::new(),
            session_coord: RwLock::new(None),
            cancel: Mutex::new(CancellationToken::new()),
            tasks: Mutex::new(Vec::new()),
            init_task: Mutex::new(None),
            machine_tasks: Mutex::new(BTreeMap::new()),
        })
    }

    fn current_cancel(&self) -> CancellationToken {
        self.cancel.lock().clone()
    }

    fn rotate_cancel(&self) -> CancellationToken {
        let mut guard = self.cancel.lock();
        guard.cancel();
        let next = CancellationToken::new();
        *guard = next.clone();
        next
    }

    pub(crate) fn set_session_coordinator(&self, coord: Weak<WorkspaceSessionCoordinator>) {
        *self.session_coord.write() = Some(coord);
    }

    pub(crate) fn is_session_explicitly_deleted(&self, session_id: &str) -> bool {
        let data = self.data.lock();
        data.meta.is_ready() && is_session_explicitly_deleted_in_rows(&data.meta.rows, session_id)
    }

    fn reconcile_deleted_sessions_from_ready_meta(&self) {
        let data = self.data.lock();
        if data.meta.is_ready() {
            self.deleted_purger.reconcile_baseline(&data.meta.rows);
        }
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
            self.reconcile_deleted_sessions_from_ready_meta();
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
        self.reconcile_deleted_sessions_from_ready_meta();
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

    /// Publishes already-committed Meta operations (e.g. from `FlockBatchConditional`) into the
    /// local `MetaRoomCache` and notifies catalog subscribers.
    pub(crate) async fn publish_committed_meta_ops(
        self: &Arc<Self>,
        ops: Vec<FlockOp>,
        room_tx_id: TxId,
    ) -> PortResult<()> {
        self.commit_and_publish_local(
            None,
            Some(CommittedMeta {
                ops,
                tx_id: room_tx_id,
            }),
            &[],
        )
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

        let (step, scan_applied, deleted_ops, active_ops) = {
            let mut data = self.data.lock();
            let scan_applied = fallback_scan
                .map(|scan| data.meta.apply_baseline_scan(scan))
                .unwrap_or(false);
            let (ops_applied, touches_today, touches_machine, deleted_ops, active_ops) =
                match committed_meta {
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
                        let (deleted, active) = if applied {
                            extract_meta_ops_session_existence(&committed.ops)
                        } else {
                            (Vec::new(), Vec::new())
                        };
                        (applied, today, machine, deleted, active)
                    }
                    None => (false, false, false, Vec::new(), Vec::new()),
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
            let step = if data.meta.is_ready() {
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
            };
            (step, scan_applied, deleted_ops, active_ops)
        };

        if !active_ops.is_empty() {
            self.deleted_purger.cancel_resurrected(active_ops);
        }
        if scan_applied {
            self.reconcile_deleted_sessions_from_ready_meta();
        }
        if !deleted_ops.is_empty() {
            self.deleted_purger.enqueue_deleted(deleted_ops);
        }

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

    /// Refreshes a single session's `:meta` rows after a session-scoped write
    /// without rescanning all sessions or `{ws}:wf:workspace`.
    /// When the baseline cache is not ready yet and `start()`'s observer loop is active,
    /// returns immediately so the observer installs the baseline without stalling sends;
    /// otherwise falls back to `flush_after_mutation`.
    pub(crate) async fn flush_session_after_mutation(
        self: &Arc<Self>,
        session_id: &SessionId,
    ) -> PortResult<()> {
        self.flush_session_after_mutation_inner(
            session_id,
            #[cfg(test)]
            None,
        )
        .await
    }

    fn has_active_observers(&self) -> bool {
        let tasks = self.tasks.lock();
        !tasks.is_empty() && tasks.iter().any(|task| !task.is_finished())
    }

    async fn flush_session_after_mutation_inner(
        self: &Arc<Self>,
        session_id: &SessionId,
        #[cfg(test)] after_read: Option<Box<dyn FnOnce() + Send>>,
    ) -> PortResult<()> {
        let gate = self.publish_gate.lock().await;
        if !self.data.lock().meta.is_ready() {
            drop(gate);
            if self.has_active_observers() {
                return Ok(());
            }
            return self.flush_after_mutation().await;
        }
        let doc_id = session_doc_id(session_id);
        let (read_tx, rows) = crate::rpc::load_meta_docs_cas_with_client(
            &self.repo_client,
            &self.workspace_id,
            &[&doc_id],
        )
        .await?;
        #[cfg(test)]
        if let Some(hook) = after_read {
            hook();
        }
        let now_ms = self.clock.now_epoch_ms().as_u64();
        enum SessionFlushStep {
            Published(LockedPublishPlan),
            Skipped,
            NeedBaseline,
        }
        let step = {
            let mut data = self.data.lock();
            if !data.meta.is_ready() {
                SessionFlushStep::NeedBaseline
            } else if data
                .meta
                .apply_session_doc_snapshot(&doc_id, read_tx, rows)?
            {
                SessionFlushStep::Published(
                    self.apply_publish_locked(&mut data, now_ms, true, true, false)?,
                )
            } else {
                SessionFlushStep::Skipped
            }
        };
        match step {
            SessionFlushStep::Published(plan) => {
                self.finish_publish_unlocked(plan);
                Ok(())
            }
            SessionFlushStep::Skipped => Ok(()),
            SessionFlushStep::NeedBaseline => {
                drop(gate);
                if self.has_active_observers() {
                    return Ok(());
                }
                self.flush_after_mutation().await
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
        let (plan, meta_applied) = {
            let mut data = self.data.lock();
            let meta_applied = data.meta.apply_baseline_scan(meta_scan);
            if let Ok(ws) = ws_scan {
                data.workspace_rows = ws.rows;
                data.workspace_synced = true;
            }
            let plan =
                self.apply_publish_locked(&mut data, now_ms, meta_applied, meta_applied, true)?;
            (plan, meta_applied)
        };
        if meta_applied {
            self.reconcile_deleted_sessions_from_ready_meta();
        }
        self.finish_publish_unlocked(plan);
        Ok(())
    }

    pub(crate) async fn refresh_workspace_rows_local(&self) -> PortResult<(Vec<FlockRow>, bool)> {
        let _gate = self.publish_gate.lock().await;
        let wf_id = workspace_flock_id(&self.workspace_id);
        let ws_room = RoomKey::flock(&wf_id);
        let ns = self.namespace();
        if let Err(err) = ns
            .flock(wf_id)
            .scan(
                FlockScanQuery {
                    limit: Some(1),
                    ..FlockScanQuery::default()
                },
                ReadMode::LocalOnly,
            )
            .await
        {
            let mapped = map_client_err(err);
            if mapped.kind != PortErrorKind::NotFound {
                return Err(mapped);
            }
            let data = self.data.lock();
            return Ok((
                map_to_flock_rows(&data.workspace_rows),
                data.workspace_synced,
            ));
        }
        let ws_scan = scan_flock_room_all(&self.repo_client, &self.workspace_id, ws_room).await?;
        let rows = map_to_flock_rows(&ws_scan.rows);
        let mut data = self.data.lock();
        data.workspace_rows = ws_scan.rows;
        data.workspace_synced = true;
        Ok((rows, true))
    }

    pub(crate) fn has_remote_pulled(&self) -> bool {
        self.remote_pulled.load(Ordering::Acquire)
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
        let mut tasks_guard = self.tasks.lock();
        if !tasks_guard.is_empty() && tasks_guard.iter().all(|task| !task.is_finished()) {
            return;
        }
        for stale in tasks_guard.drain(..) {
            stale.abort();
        }
        if let Some(prev_init) = self.init_task.lock().take() {
            prev_init.abort();
        }
        let cancel = self.rotate_cancel();
        let mut spawned = Vec::new();

        // 1. Coalescing publisher loop
        let pub_coord = Arc::clone(self);
        let pub_cancel = cancel.clone();
        spawned.push(lody_task_scope::spawn_tracked_named(
            "catalog_sync.loop_1",
            async move {
                loop {
                    tokio::select! {
                        biased;
                        () = pub_cancel.cancelled() => return,
                        () = pub_coord.dirty_notify.notified() => {}
                    }
                    while let Some(wait_ms) = pub_coord.compute_debounce_delay_ms() {
                        if wait_ms > 0 {
                            tokio::select! {
                                biased;
                                () = pub_cancel.cancelled() => return,
                                () = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
                                () = pub_coord.dirty_notify.notified() => continue,
                            }
                        }
                        let _gate = pub_coord.publish_gate.lock().await;
                        if pub_cancel.is_cancelled() {
                            return;
                        }
                        if pub_coord.data.lock().dirty {
                            drop(pub_coord.publish_now(false, false));
                        }
                        break;
                    }
                }
            },
        ));

        // 2. Meta Flock observer (`RoomKey::meta()`)
        let meta_coord = Arc::clone(self);
        let meta_cancel = cancel.clone();
        spawned.push(lody_task_scope::spawn_tracked_named(
            "catalog_sync.recovery",
            async move {
                let mut recovery_deadline_ms: Option<u64> = None;
                let mut recovery_backoff_ms = META_RECOVERY_INITIAL_BACKOFF_MS;
                let mut obs_backoff_ms = OBS_RETRY_BASE_MS;
                let mut conn_rx = meta_coord.repo_client.connection_state();
                let arm_recovery =
                    |clock: &dyn ClockPort, deadline_ms: &mut Option<u64>, backoff_ms: &mut u64| {
                        if deadline_ms.is_none() {
                            *backoff_ms = META_RECOVERY_INITIAL_BACKOFF_MS;
                            *deadline_ms = Some(
                                clock.now_monotonic_ms().as_u64().saturating_add(*backoff_ms),
                            );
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
                    if meta_cancel.is_cancelled() || is_conn_closed(Some(&conn_rx)) {
                        return;
                    }
                    let ns = meta_coord.namespace();
                    let mut meta_obs = ns.meta().observe();
                    match wait_obs_ready(&meta_obs, &meta_cancel, Some(&mut conn_rx)).await {
                        ObsReadyOutcome::Ready => {}
                        ObsReadyOutcome::Stop => return,
                        ObsReadyOutcome::Retry => {
                            meta_coord.data.lock().meta.reset_baseline();
                            arm_recovery(
                                meta_coord.clock.as_ref(),
                                &mut recovery_deadline_ms,
                                &mut recovery_backoff_ms,
                            );
                            if !wait_obs_retry_backoff(
                                &meta_cancel,
                                Some(&mut conn_rx),
                                &mut obs_backoff_ms,
                            )
                            .await
                            {
                                return;
                            }
                            continue;
                        }
                    }

                    loop {
                        tokio::select! {
                            biased;
                            () = meta_cancel.cancelled() => return,
                            maybe_ev = meta_obs.next() => {
                                let Some(ev) = maybe_ev else {
                                    break;
                                };
                                obs_backoff_ms = OBS_RETRY_BASE_MS;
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
                                        let woke_early = tokio::select! {
                                            () = tokio::time::sleep(Duration::from_millis(wait_ms)) => false,
                                            () = meta_coord.recovery_wake.notified() => true,
                                        };
                                        if woke_early {
                                            recovery_backoff_ms = META_RECOVERY_INITIAL_BACKOFF_MS;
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

                    meta_coord.data.lock().meta.reset_baseline();
                    arm_recovery(
                        meta_coord.clock.as_ref(),
                        &mut recovery_deadline_ms,
                        &mut recovery_backoff_ms,
                    );
                    if !wait_obs_retry_backoff(&meta_cancel, Some(&mut conn_rx), &mut obs_backoff_ms)
                        .await
                    {
                        return;
                    }
                }
            },
        ));

        // 3. Workspace Flock observer (`{ws}:wf:workspace`)
        let ws_coord = Arc::clone(self);
        let ws_cancel = cancel.clone();
        spawned.push(lody_task_scope::spawn_tracked_named(
            "catalog_sync.ws_obs",
            async move {
                let mut backoff_ms = OBS_RETRY_BASE_MS;
                let mut conn_rx = ws_coord.repo_client.connection_state();
                loop {
                    if ws_cancel.is_cancelled() || is_conn_closed(Some(&conn_rx)) {
                        return;
                    }
                    let ns = ws_coord.namespace();
                    let mut ws_obs = ns
                        .flock(workspace_flock_id(&ws_coord.workspace_id))
                        .observe_state(vec![]);
                    match wait_obs_ready(&ws_obs, &ws_cancel, Some(&mut conn_rx)).await {
                        ObsReadyOutcome::Ready => {}
                        ObsReadyOutcome::Stop => return,
                        ObsReadyOutcome::Retry => {
                            if !wait_obs_retry_backoff(
                                &ws_cancel,
                                Some(&mut conn_rx),
                                &mut backoff_ms,
                            )
                            .await
                            {
                                return;
                            }
                            continue;
                        }
                    }
                    loop {
                        let next_ev = tokio::select! {
                            biased;
                            () = ws_cancel.cancelled() => return,
                            ev = ws_obs.next() => ev,
                        };
                        let Some(ev) = next_ev else {
                            break;
                        };
                        backoff_ms = OBS_RETRY_BASE_MS;
                        match ev {
                            Observed::Snapshot(snap) => {
                                let mut rows = BTreeMap::new();
                                if snap
                                    .entries
                                    .iter()
                                    .try_for_each(|e| {
                                        apply_wire_row(&mut rows, &e.key, Some(&e.value))
                                    })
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
                    ws_coord.mark_dirty();
                    if !wait_obs_retry_backoff(&ws_cancel, Some(&mut conn_rx), &mut backoff_ms)
                        .await
                    {
                        return;
                    }
                }
            },
        ));

        // 4. Ephemeral machine presence observer (`RoomKey::meta()` / `"presence"`)
        let pres_coord = Arc::clone(self);
        let pres_cancel = cancel.clone();
        spawned.push(lody_task_scope::spawn_tracked_named(
            "catalog_sync.presence",
            async move {
                let mut backoff_ms = OBS_RETRY_BASE_MS;
                let mut conn_rx = pres_coord.repo_client.connection_state();
                loop {
                    if pres_cancel.is_cancelled() || is_conn_closed(Some(&conn_rx)) {
                        return;
                    }
                    let ns = pres_coord.namespace();
                    let mut pres_obs = ns.ephemeral(RoomKey::meta(), "presence").observe();
                    match wait_obs_ready(&pres_obs, &pres_cancel, Some(&mut conn_rx)).await {
                        ObsReadyOutcome::Ready => {}
                        ObsReadyOutcome::Stop => return,
                        ObsReadyOutcome::Retry => {
                            if !wait_obs_retry_backoff(
                                &pres_cancel,
                                Some(&mut conn_rx),
                                &mut backoff_ms,
                            )
                            .await
                            {
                                return;
                            }
                            continue;
                        }
                    }
                    let mut presence = crate::rooms::PresenceRows::default();
                    loop {
                        let next_ev = tokio::select! {
                            biased;
                            () = pres_cancel.cancelled() => return,
                            ev = pres_obs.next() => ev,
                        };
                        let Some(ev) = next_ev else {
                            break;
                        };
                        backoff_ms = OBS_RETRY_BASE_MS;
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
                    if !wait_obs_retry_backoff(&pres_cancel, Some(&mut conn_rx), &mut backoff_ms)
                        .await
                    {
                        return;
                    }
                }
            },
        ));

        // 4c. Prompt suggestions the machines publish (`RoomKey::meta()` / `"prompt-suggestions"`)
        let sug_coord = Arc::clone(self);
        let sug_cancel = cancel.clone();
        spawned.push(lody_task_scope::spawn_tracked_named(
            "catalog_sync.presence_rows",
            async move {
                let mut backoff_ms = OBS_RETRY_BASE_MS;
                let mut conn_rx = sug_coord.repo_client.connection_state();
                let mut last = prompt_suggestions_payload(&[]);
                loop {
                    if sug_cancel.is_cancelled() || is_conn_closed(Some(&conn_rx)) {
                        return;
                    }
                    let ns = sug_coord.namespace();
                    let mut sug_obs = ns
                        .ephemeral(RoomKey::meta(), PROMPT_SUGGESTION_CHANNEL)
                        .observe();
                    match wait_obs_ready(&sug_obs, &sug_cancel, Some(&mut conn_rx)).await {
                        ObsReadyOutcome::Ready => {}
                        ObsReadyOutcome::Stop => return,
                        ObsReadyOutcome::Retry => {
                            if !wait_obs_retry_backoff(
                                &sug_cancel,
                                Some(&mut conn_rx),
                                &mut backoff_ms,
                            )
                            .await
                            {
                                return;
                            }
                            continue;
                        }
                    }
                    let mut rows = crate::rooms::PresenceRows::default();
                    loop {
                        let next_ev = tokio::select! {
                            biased;
                            () = sug_cancel.cancelled() => return,
                            ev = sug_obs.next() => ev,
                        };
                        let Some(ev) = next_ev else {
                            break;
                        };
                        backoff_ms = OBS_RETRY_BASE_MS;
                        let entries = rows.apply(ev).unwrap_or_default();
                        let next = prompt_suggestions_payload(&entries);
                        if next != last {
                            sug_coord.emit_workspace_event("promptSuggestions", next.clone());
                            last = next;
                        }
                    }
                    if !wait_obs_retry_backoff(&sug_cancel, Some(&mut conn_rx), &mut backoff_ms)
                        .await
                    {
                        return;
                    }
                }
            },
        ));

        // 4b. Periodic presence TTL expiry, remote connectivity probe, + StatusView sweep
        let sweep_coord = Arc::clone(self);
        let sweep_cancel = cancel.clone();
        spawned.push(lody_task_scope::spawn_tracked_named(
            "catalog_sync.ticker",
            async move {
                let mut ticker =
                    tokio::time::interval(Duration::from_secs(PRESENCE_TTL_SWEEP_INTERVAL_SECS));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                tokio::select! {
                    biased;
                    () = sweep_cancel.cancelled() => return,
                    _ = ticker.tick() => {}
                }
                loop {
                    tokio::select! {
                        biased;
                        () = sweep_cancel.cancelled() => return,
                        _ = ticker.tick() => {}
                    }
                    let now_check_ms = sweep_coord.clock.now_epoch_ms().as_u64();
                    let probe_due = sweep_coord.remote_configured.load(Ordering::Acquire) && {
                        let data = sweep_coord.data.lock();
                        data.last_presence_activity_ms.is_none_or(|t| {
                            now_check_ms.saturating_sub(t) >= PRESENCE_PROBE_IDLE_MS
                        })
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
            },
        ));

        // 5. Remote status observer (only when remote transport is configured): loops with capped
        // backoff on error or stream end, exiting only on cancel or `ClientError::Closed`.
        if remote_configured {
            let status_coord = Arc::clone(self);
            let status_cancel = cancel.clone();
            spawned.push(lody_task_scope::spawn_tracked_named(
                "catalog_sync.status",
                async move {
                    let mut backoff_ms = OBS_RETRY_BASE_MS;
                    let mut conn_rx = status_coord.repo_client.connection_state();
                    loop {
                        if status_cancel.is_cancelled() || is_conn_closed(Some(&conn_rx)) {
                            return;
                        }
                        let ns = status_coord.namespace();
                        let sub_res = tokio::select! {
                            biased;
                            () = status_cancel.cancelled() => return,
                            res = ns.subscribe_remote_status(None) => res,
                        };
                        let mut obs = match sub_res {
                            Ok(obs) => {
                                backoff_ms = OBS_RETRY_BASE_MS;
                                obs
                            }
                            Err(ClientError::Closed) => return,
                            Err(_) => {
                                if !wait_obs_retry_backoff(
                                    &status_cancel,
                                    Some(&mut conn_rx),
                                    &mut backoff_ms,
                                )
                                .await
                                {
                                    return;
                                }
                                continue;
                            }
                        };
                        loop {
                            let next = tokio::select! {
                                biased;
                                () = status_cancel.cancelled() => return,
                                item = obs.next() => item,
                            };
                            let Some(statuses) = next else {
                                break;
                            };
                            backoff_ms = OBS_RETRY_BASE_MS;
                            status_coord.handle_remote_statuses(&statuses);
                        }
                        if !wait_obs_retry_backoff(
                            &status_cancel,
                            Some(&mut conn_rx),
                            &mut backoff_ms,
                        )
                        .await
                        {
                            return;
                        }
                    }
                },
            ));
        }

        // 6. Initial background bootstrap scan when attached so catalog observers emit first
        // baseline quickly. Stored separately from long-lived observers so its completion never
        // marks the observer set finished.
        let init_coord = Arc::clone(self);
        let init_cancel = cancel.clone();
        *self.init_task.lock() = Some(lody_task_scope::spawn_tracked_named(
            "catalog_sync.init_publish",
            async move {
                if init_cancel.is_cancelled() {
                    return;
                }
                let _gate = init_coord.publish_gate.lock().await;
                if init_cancel.is_cancelled() || init_coord.data.lock().has_published {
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
            },
        ));

        // 7. Bounded background purger for permanently deleted session rooms.
        let purge_ns_coord = Arc::clone(self);
        let purge_sess_coord = Arc::clone(self);
        let purger = Arc::clone(&self.deleted_purger);
        let purge_ws = self.workspace_id.clone();
        let purge_repo = Arc::clone(&self.repo_client);
        let purge_cancel = cancel;
        spawned.push(lody_task_scope::spawn_tracked_named(
            "catalog_sync.purger",
            async move {
                tokio::select! {
                    biased;
                    () = purge_cancel.cancelled() => {}
                    () = purger.run_worker(
                        purge_ws,
                        purge_repo,
                        move || purge_ns_coord.namespace(),
                        move || {
                            purge_sess_coord
                                .session_coord
                                .read()
                                .as_ref()
                                .and_then(Weak::upgrade)
                        },
                    ) => {}
                }
            },
        ));

        *tasks_guard = spawned;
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
        let (deleted_sessions, active_sessions) = extract_meta_delta_session_existence(&delta);
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let (applied, is_ready, changed) = {
            let mut data = self.data.lock();
            let applied = data.meta.apply_delta(delta)?;
            let is_ready = data.meta.is_ready();
            let changed = if applied {
                data.recompute_presence(now_ms)
            } else {
                None
            };
            (applied, is_ready, changed)
        };
        if applied {
            if !active_sessions.is_empty() {
                self.deleted_purger.cancel_resurrected(active_sessions);
            }
            if is_ready && !deleted_sessions.is_empty() {
                self.deleted_purger.enqueue_deleted(deleted_sessions);
            }
        }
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
            if handles.get(&mid).is_some_and(|task| !task.is_finished()) {
                continue;
            }
            let coord = Arc::clone(self);
            let machine_id = mid.clone();
            let cancel = self.current_cancel();
            let task = lody_task_scope::spawn_tracked_named("catalog_sync.providers", async move {
                let mut providers: Option<String> = None;
                let mut backoff_ms = OBS_RETRY_BASE_MS;
                let mut conn_rx = coord.repo_client.connection_state();
                loop {
                    if cancel.is_cancelled() || is_conn_closed(Some(&conn_rx)) {
                        return;
                    }
                    let ns = coord.namespace();
                    let mut obs = ns
                        .flock(machine_flock_id(
                            &coord.workspace_id,
                            &MachineId(machine_id.clone()),
                        ))
                        .observe_state(vec![]);
                    match wait_obs_ready(&obs, &cancel, Some(&mut conn_rx)).await {
                        ObsReadyOutcome::Ready => {}
                        ObsReadyOutcome::Stop => return,
                        ObsReadyOutcome::Retry => {
                            if !wait_obs_retry_backoff(&cancel, Some(&mut conn_rx), &mut backoff_ms)
                                .await
                            {
                                return;
                            }
                            continue;
                        }
                    }
                    loop {
                        let next_ev = tokio::select! {
                            biased;
                            () = cancel.cancelled() => return,
                            ev = obs.next() => ev,
                        };
                        let Some(ev) = next_ev else {
                            break;
                        };
                        backoff_ms = OBS_RETRY_BASE_MS;
                        let applied = match ev {
                            Observed::Snapshot(snap) => {
                                let mut rows = BTreeMap::new();
                                let ok = snap
                                    .entries
                                    .iter()
                                    .try_for_each(|e| {
                                        apply_wire_row(&mut rows, &e.key, Some(&e.value))
                                    })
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
                                let entry =
                                    data.machine_rows.entry(machine_id.clone()).or_default();
                                let ok = delta
                                    .entries
                                    .iter()
                                    .try_for_each(|e| {
                                        apply_wire_row(
                                            entry,
                                            &e.key,
                                            (!e.deleted).then_some(&e.value),
                                        )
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
                    if !wait_obs_retry_backoff(&cancel, Some(&mut conn_rx), &mut backoff_ms).await {
                        return;
                    }
                }
            });
            handles.insert(mid, task);
        }
    }

    pub(crate) fn abort_all(&self) {
        drop(self.rotate_cancel());
        let mut tasks = self.tasks.lock();
        for task in tasks.drain(..) {
            task.abort();
        }
        if let Some(init) = self.init_task.lock().take() {
            init.abort();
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

    pub(crate) fn reconnect_all(&self) {
        let coords: Vec<Arc<WorkspaceCatalogCoordinator>> =
            self.workspaces.lock().values().cloned().collect();
        for coord in coords {
            if coord.remote_configured.load(Ordering::Acquire) {
                coord.recovery_wake.notify_one();
            }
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
#[path = "catalog_sync_tests.rs"]
mod tests;
