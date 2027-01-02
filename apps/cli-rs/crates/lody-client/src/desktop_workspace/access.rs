//! What the signed-in account may read and write in one workspace.
//!
//! Every other module asks here. Facts come from the control plane (plaintext workspaces) or the
//! verified ledger (encrypted workspaces), never from the renderer. Missing facts deny.

use super::visibility::{
    MACHINE_DOC_PREFIX, ResolvedVisibility, SessionMachineRecord, SessionReadGrants,
    SessionVisibilityOptions, SessionVisibilityState, assert_native_write_allowed,
    is_imported_into_workspace, is_native_session_doc_id, is_private_session,
    is_session_editable_to_user, private_session_owner, resolve_session_visibility_state,
    target_session_doc_id,
};
use super::{DesktopChannel, DesktopEvent, DesktopEventSink, DesktopWindow, elapsed_ms};
use crate::catalog_sync::scan_flock_room_all;
use crate::e2ee::{DesktopEncryptedMachineSharing, E2eeStateV2};
use crate::e2ee_runtime::desktop_sharing_policy_epoch;
use crate::error::map_client_err;
use crate::port::{CatalogEvent, ClientEventKind, E2eeState};
use crate::rooms::{SESSION_DOC_PREFIX, flock_key, session_doc_id};
use crate::runtime::LodyClientRuntime;
use lody_mobile_projection::{FlockRow, doc_fields_from_meta, session_present};
use lody_ports::{
    PlatformCapability, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId,
    is_local_workspace_id,
};
use loro_repo_client::RepoClient;
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockPageCursor, FlockReadBudget, FlockScanQuery, RoomKey, RpcResult, WireValue,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

const VISIBILITY_CACHE_TTL_MS: u64 = 15_000;
const MAX_VISIBILITY_FETCH_ATTEMPTS: usize = 3;
const META_PREFIX_SCAN_MAX_ROWS: usize = 512;
const META_PREFIX_SCAN_MAX_BYTES: usize = 262_144;

static PERSIST_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SessionAccess {
    Read,
    Write,
}

impl SessionAccess {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub(super) struct AccessCheckOptions {
    /// Require `desktopWorkspace.available` (`runtime.is_workspace_connected(ws)`).
    pub(super) require_attached: bool,
    /// Permit non-private, non-imported sessions that have no `machineId` bound yet
    /// when `userId` is unset or matches the signed-in account.
    pub(super) allow_unbound_machine_session: bool,
}

pub(super) const DESKTOP_WINDOW_ACCESS: AccessCheckOptions = AccessCheckOptions {
    require_attached: true,
    allow_unbound_machine_session: false,
};

enum SessionAuthDecision {
    Allowed,
    SessionDenied,
}

/// A chat this window may use. Only [`DesktopWindow::authorize_roost_session`] makes one, so code
/// that takes it does not check the ids or the access again.
pub(super) struct AuthorizedSession {
    workspace_id: WorkspaceId,
    session_id: SessionId,
}

impl AuthorizedSession {
    pub(super) fn workspace_id(&self) -> &WorkspaceId {
        &self.workspace_id
    }

    pub(super) fn session_id(&self) -> &SessionId {
        &self.session_id
    }
}

#[derive(Debug, Clone)]
struct CachedCloudVisibility {
    account_id: String,
    visibility: ResolvedVisibility,
    expires_at_ms: u64,
}

#[derive(Debug, Clone)]
struct CachedEncryptedMachine {
    account_id: String,
    ledger_head_hex: Option<String>,
    policy_epoch: u64,
    view: DesktopEncryptedMachineSharing,
    expires_at_ms: u64,
}

#[derive(Clone)]
enum PendingVisibilityState {
    InFlight,
    Done(Arc<ResolvedVisibility>),
    TransientErr,
    PermanentErr,
    StaleInvalidated,
}

struct InflightVisibilityEntry {
    id: u64,
    tx: watch::Sender<PendingVisibilityState>,
}

#[derive(Default)]
struct AccessCacheInner {
    account_id: Option<String>,
    global_epoch: u64,
    ws_epochs: HashMap<String, u64>,
    cloud: HashMap<String, CachedCloudVisibility>,
    encrypted_machines: HashMap<(String, String), CachedEncryptedMachine>,
    next_inflight_id: u64,
    inflight_visibility: HashMap<(String, String), InflightVisibilityEntry>,
}

fn access_cache_registry() -> &'static Mutex<HashMap<usize, Weak<SharedDesktopAccessCache>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<usize, Weak<SharedDesktopAccessCache>>>> =
        OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Weakly ref-counted per-runtime access fact cache, single-flight visibility fetcher,
/// and shared event-bus invalidation watcher.
pub(super) struct SharedDesktopAccessCache {
    _runtime: Arc<LodyClientRuntime>,
    key: usize,
    cancel: CancellationToken,
    cache: Mutex<AccessCacheInner>,
    changes_tx: watch::Sender<u64>,
    #[cfg(test)]
    inflight_joins: std::sync::atomic::AtomicUsize,
}

impl Drop for SharedDesktopAccessCache {
    fn drop(&mut self) {
        self.cancel.cancel();
        let mut reg = access_cache_registry().lock();
        if reg
            .get(&self.key)
            .is_some_and(|weak| weak.strong_count() == 0)
        {
            reg.remove(&self.key);
        }
    }
}

fn acquire_shared_access_cache(runtime: &Arc<LodyClientRuntime>) -> Arc<SharedDesktopAccessCache> {
    let key = Arc::as_ptr(runtime) as usize;
    let mut reg = access_cache_registry().lock();
    if let Some(existing) = reg.get(&key).and_then(Weak::upgrade) {
        return existing;
    }
    let (changes_tx, _rx) = watch::channel(0u64);
    let cancel = CancellationToken::new();
    let shared = Arc::new(SharedDesktopAccessCache {
        _runtime: Arc::clone(runtime),
        key,
        cancel: cancel.clone(),
        cache: Mutex::new(AccessCacheInner::default()),
        changes_tx,
        #[cfg(test)]
        inflight_joins: std::sync::atomic::AtomicUsize::new(0),
    });
    reg.insert(key, Arc::downgrade(&shared));
    drop(reg);
    spawn_shared_invalidation_watcher(runtime, Arc::downgrade(&shared), cancel);
    shared
}

impl SharedDesktopAccessCache {
    fn subscribe(&self) -> watch::Receiver<u64> {
        self.changes_tx.subscribe()
    }

    fn notify_change(&self) {
        self.changes_tx.send_modify(|seq| {
            *seq = seq.saturating_add(1);
        });
    }

    /// Drops all cached facts when the signed-in account signs out or switches.
    fn reconcile_account(&self, current_account: Option<&str>) {
        let stale_senders = {
            let mut inner = self.cache.lock();
            if inner.account_id.as_deref() != current_account {
                inner.account_id = current_account.map(ToOwned::to_owned);
                inner.global_epoch = inner.global_epoch.saturating_add(1);
                inner.ws_epochs.clear();
                inner.cloud.clear();
                inner.encrypted_machines.clear();
                Some(
                    inner
                        .inflight_visibility
                        .drain()
                        .map(|(_, entry)| entry.tx)
                        .collect::<Vec<_>>(),
                )
            } else {
                None
            }
        };
        if let Some(senders) = stale_senders {
            for tx in senders {
                tx.send_replace(PendingVisibilityState::StaleInvalidated);
            }
            self.notify_change();
        }
    }

    pub(super) fn invalidate_workspace(&self, workspace_id: &WorkspaceId) {
        let stale_senders = {
            let mut inner = self.cache.lock();
            let epoch = inner.ws_epochs.entry(workspace_id.0.clone()).or_insert(0);
            *epoch = epoch.saturating_add(1);
            inner.cloud.remove(&workspace_id.0);
            inner
                .encrypted_machines
                .retain(|(ws, _), _| ws != &workspace_id.0);
            let mut removed = Vec::new();
            inner.inflight_visibility.retain(|(_, ws), entry| {
                if ws == &workspace_id.0 {
                    removed.push(entry.tx.clone());
                    false
                } else {
                    true
                }
            });
            removed
        };
        let inflight_cancelled = stale_senders.len();
        for tx in stale_senders {
            tx.send_replace(PendingVisibilityState::StaleInvalidated);
        }
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            inflight_cancelled,
            "desktop access cache invalidated"
        );
        self.notify_change();
    }

    pub(super) fn invalidate_all(&self) {
        let stale_senders = {
            let mut inner = self.cache.lock();
            inner.global_epoch = inner.global_epoch.saturating_add(1);
            inner.ws_epochs.clear();
            inner.cloud.clear();
            inner.encrypted_machines.clear();
            inner
                .inflight_visibility
                .drain()
                .map(|(_, entry)| entry.tx)
                .collect::<Vec<_>>()
        };
        let inflight_cancelled = stale_senders.len();
        for tx in stale_senders {
            tx.send_replace(PendingVisibilityState::StaleInvalidated);
        }
        lody_telemetry::tracing::debug!(
            scope = "all",
            inflight_cancelled,
            "desktop access cache invalidated"
        );
        self.notify_change();
    }
}

struct InflightVisibilityGuard {
    shared: Arc<SharedDesktopAccessCache>,
    key: (String, String),
    id: u64,
    tx: Option<watch::Sender<PendingVisibilityState>>,
}

impl InflightVisibilityGuard {
    fn finish(mut self, result: PendingVisibilityState) {
        {
            let mut inner = self.shared.cache.lock();
            if inner
                .inflight_visibility
                .get(&self.key)
                .is_some_and(|e| e.id == self.id)
            {
                inner.inflight_visibility.remove(&self.key);
            }
        }
        if let Some(tx) = self.tx.take() {
            tx.send_replace(result);
        }
    }
}

impl Drop for InflightVisibilityGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            {
                let mut inner = self.shared.cache.lock();
                if inner
                    .inflight_visibility
                    .get(&self.key)
                    .is_some_and(|e| e.id == self.id)
                {
                    inner.inflight_visibility.remove(&self.key);
                }
            }
            tx.send_replace(PendingVisibilityState::StaleInvalidated);
        }
    }
}

/// Per-window handle over the runtime's shared access cache plus per-window tracked
/// E2EE workspaces for `Lagged` event resync.
pub(super) struct DesktopAccessState {
    pub(super) shared: Arc<SharedDesktopAccessCache>,
    e2ee_workspaces: Mutex<BTreeSet<WorkspaceId>>,
}

impl DesktopAccessState {
    pub(super) fn new(runtime: &Arc<LodyClientRuntime>) -> Self {
        Self {
            shared: acquire_shared_access_cache(runtime),
            e2ee_workspaces: Mutex::new(BTreeSet::new()),
        }
    }

    pub(super) fn track_e2ee_workspace(&self, workspace_id: &WorkspaceId) {
        if workspace_id.0.trim().is_empty() {
            return;
        }
        self.e2ee_workspaces.lock().insert(workspace_id.clone());
    }

    pub(super) fn known_e2ee_workspaces(&self) -> Vec<WorkspaceId> {
        self.e2ee_workspaces.lock().iter().cloned().collect()
    }

    /// Returns a receiver whose counter increments whenever workspace access changes.
    pub(super) fn subscribe(&self) -> watch::Receiver<u64> {
        self.shared.subscribe()
    }

    pub(super) fn reconcile_account(&self, current_account: Option<&str>) {
        self.shared.reconcile_account(current_account);
    }

    #[cfg(test)]
    pub(super) fn invalidate_workspace(&self, workspace_id: &WorkspaceId) {
        self.shared.invalidate_workspace(workspace_id);
    }
}

// Refreshing a window samples and publishes the state again. Only a change in
// its write hold needs a new refresh. Normal opens start without a hold, and
// the shared access cache still sees every event independently.
fn emit_v1_e2ee_desktop_event(
    sink: &DesktopEventSink,
    held_workspaces: &mut HashSet<WorkspaceId>,
    state: &E2eeState,
) {
    let (workspace_id, held) = match state {
        E2eeState::Unlocked { workspace_id, .. } => (workspace_id, false),
        E2eeState::PinRejected {
            workspace_id,
            reason,
        } if reason.starts_with(crate::e2ee::E2EE_REASON_SEALING_HELD)
            || reason.starts_with(crate::e2ee::E2EE_REASON_AWAITING_KEYS) =>
        {
            (workspace_id, true)
        }
        E2eeState::PinRejected {
            workspace_id,
            reason,
        } => {
            held_workspaces.remove(workspace_id);
            if reason.starts_with(crate::e2ee::E2EE_REASON_REVOKED)
                || reason.starts_with(crate::e2ee::E2EE_REASON_PENDING_WIPE)
            {
                sink(DesktopEvent {
                    channel: DesktopChannel::E2ee,
                    payload: json!({
                        "kind": "accessLost",
                        "workspaceId": workspace_id.0,
                    }),
                });
            }
            return;
        }
        E2eeState::Locked { workspace_id } => {
            held_workspaces.remove(workspace_id);
            return;
        }
    };
    let changed = if held {
        held_workspaces.insert(workspace_id.clone())
    } else {
        held_workspaces.remove(workspace_id)
    };
    if changed {
        emit_sealing_hint(sink, workspace_id, held);
    }
}

fn emit_sealing_hint(sink: &DesktopEventSink, workspace_id: &WorkspaceId, held: bool) {
    sink(DesktopEvent {
        channel: DesktopChannel::E2ee,
        payload: json!({
            "kind": "sealingHeld",
            "workspaceId": workspace_id.0,
            "held": held,
        }),
    });
}

async fn resync_e2ee_states_on_lag(
    runtime: &Arc<LodyClientRuntime>,
    access: &Arc<DesktopAccessState>,
    sink: &DesktopEventSink,
    held_workspaces: &mut HashSet<WorkspaceId>,
) {
    // A dropped transition can leave the renderer out of sync. Replay the
    // authoritative state, then use it as the baseline for subsequent events.
    held_workspaces.clear();
    let mut candidates: BTreeSet<WorkspaceId> = runtime.attached_workspaces().into_iter().collect();
    candidates.extend(access.known_e2ee_workspaces());
    let e2ee = runtime.e2ee_engine();
    for ws in candidates {
        match e2ee.state_v2(&ws).await {
            Ok(Some(
                E2eeStateV2::PendingWipe { workspace_id, .. }
                | E2eeStateV2::Wiped { workspace_id, .. },
            )) => {
                sink(DesktopEvent {
                    channel: DesktopChannel::E2ee,
                    payload: json!({
                        "kind": "accessLost",
                        "workspaceId": workspace_id.0,
                    }),
                });
            }
            Ok(Some(
                E2eeStateV2::SealingHeld { workspace_id, .. }
                | E2eeStateV2::AwaitingKeys { workspace_id, .. },
            )) => {
                if held_workspaces.insert(workspace_id.clone()) {
                    emit_sealing_hint(sink, &workspace_id, true);
                }
            }
            Ok(Some(E2eeStateV2::Unlocked {
                workspace_id,
                can_seal_writes,
                ..
            })) => {
                if !can_seal_writes {
                    held_workspaces.insert(workspace_id.clone());
                }
                emit_sealing_hint(sink, &workspace_id, !can_seal_writes);
            }
            _ => {}
        }
    }
}

/// Watches runtime E2EE and workspace lifecycle events once per runtime to invalidate cached
/// access facts and wake open observations across all desktop windows.
fn spawn_shared_invalidation_watcher(
    runtime: &Arc<LodyClientRuntime>,
    weak_shared: Weak<SharedDesktopAccessCache>,
    cancel: CancellationToken,
) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let mut rx = runtime.event_bus().subscribe();
    drop(handle.spawn(async move {
        loop {
            tokio::select! {
                () = cancel.cancelled() => break,
                recv = rx.recv() => {
                    let Some(shared) = weak_shared.upgrade() else {
                        break;
                    };
                    match recv {
                        Ok(event) => match event.kind {
                            ClientEventKind::E2ee(state) => {
                                if let Some(ws) = e2ee_state_workspace(&state) {
                                    shared.invalidate_workspace(ws);
                                }
                            }
                            ClientEventKind::Catalog(
                                CatalogEvent::WorkspaceAttached { workspace_id, .. }
                                | CatalogEvent::WorkspaceDetached { workspace_id },
                            ) => {
                                shared.invalidate_workspace(&workspace_id);
                            }
                            _ => {}
                        },
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            shared.invalidate_all();
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    }));
}

/// Watches runtime E2EE and workspace lifecycle events to track workspaces for lag resync and
/// push E2EE state changes to this desktop window's sink.
pub(super) fn spawn_access_event_watcher(
    runtime: &Arc<LodyClientRuntime>,
    access: Arc<DesktopAccessState>,
    closed: CancellationToken,
    sink: DesktopEventSink,
) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let runtime = Arc::clone(runtime);
    let mut rx = runtime.event_bus().subscribe();
    drop(handle.spawn(async move {
        let mut held_workspaces = HashSet::new();
        loop {
            tokio::select! {
                () = closed.cancelled() => break,
                recv = rx.recv() => {
                    match recv {
                        Ok(event) => match event.kind {
                            ClientEventKind::E2ee(state) => {
                                if let Some(ws) = e2ee_state_workspace(&state) {
                                    access.track_e2ee_workspace(ws);
                                }
                                emit_v1_e2ee_desktop_event(&sink, &mut held_workspaces, &state);
                            }
                            ClientEventKind::Catalog(
                                CatalogEvent::WorkspaceAttached { workspace_id, .. }
                                | CatalogEvent::WorkspaceDetached { workspace_id },
                            ) => {
                                held_workspaces.remove(&workspace_id);
                                access.track_e2ee_workspace(&workspace_id);
                            }
                            _ => {}
                        },
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            resync_e2ee_states_on_lag(
                                &runtime,
                                &access,
                                &sink,
                                &mut held_workspaces,
                            )
                            .await;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    }));
}

fn e2ee_state_workspace(state: &crate::port::E2eeState) -> Option<&WorkspaceId> {
    match state {
        crate::port::E2eeState::Locked { workspace_id }
        | crate::port::E2eeState::Unlocked { workspace_id, .. }
        | crate::port::E2eeState::PinRejected { workspace_id, .. } => Some(workspace_id),
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedPlaintextAdmission {
    admitted_at: u64,
    #[serde(default)]
    visibility: Option<PersistedVisibility>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedVisibility {
    #[serde(default)]
    visible_machine_ids: Vec<String>,
    #[serde(default)]
    owned_machine_ids: Vec<String>,
    #[serde(default)]
    open_local_project_machine_ids: Vec<String>,
    #[serde(default)]
    visible_project_keys: Vec<String>,
    #[serde(default)]
    read_shared_sessions: Vec<(String, SessionReadGrants)>,
}

impl From<&ResolvedVisibility> for PersistedVisibility {
    fn from(vis: &ResolvedVisibility) -> Self {
        Self {
            visible_machine_ids: vis.visible_machine_ids.iter().cloned().collect(),
            owned_machine_ids: vis.owned_machine_ids.iter().cloned().collect(),
            open_local_project_machine_ids: vis
                .open_local_project_machine_ids
                .iter()
                .cloned()
                .collect(),
            visible_project_keys: vis.visible_project_keys.iter().cloned().collect(),
            read_shared_sessions: vis
                .read_shared_sessions
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
        }
    }
}

impl From<PersistedVisibility> for ResolvedVisibility {
    fn from(persisted: PersistedVisibility) -> Self {
        Self {
            visible_machine_ids: persisted.visible_machine_ids.into_iter().collect(),
            owned_machine_ids: persisted.owned_machine_ids.into_iter().collect(),
            open_local_project_machine_ids: persisted
                .open_local_project_machine_ids
                .into_iter()
                .collect(),
            visible_project_keys: persisted.visible_project_keys.into_iter().collect(),
            read_shared_sessions: persisted.read_shared_sessions.into_iter().collect(),
        }
    }
}

fn persisted_visibility_path(data_dir: &Path, account_id: &str, workspace_id: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(account_id.as_bytes());
    let digest_hex = hex::encode(hasher.finalize());
    let account_hash = digest_hex.get(..32).unwrap_or(&digest_hex);
    let ws_hex = hex::encode(workspace_id.as_bytes());
    data_dir
        .join("cloud-admitted")
        .join(account_hash)
        .join(format!("{ws_hex}.json"))
}

fn read_persisted_visibility(
    data_dir: &Path,
    account_id: &str,
    workspace_id: &str,
) -> Option<ResolvedVisibility> {
    let path = persisted_visibility_path(data_dir, account_id, workspace_id);
    let raw = fs::read(&path).ok()?;
    let parsed: PersistedPlaintextAdmission = serde_json::from_slice(&raw).ok()?;
    parsed.visibility.map(ResolvedVisibility::from)
}

fn write_persisted_visibility(
    data_dir: &Path,
    account_id: &str,
    workspace_id: &str,
    now_ms: u64,
    visibility: &ResolvedVisibility,
) {
    let path = persisted_visibility_path(data_dir, account_id, workspace_id);
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    let payload = PersistedPlaintextAdmission {
        admitted_at: now_ms,
        visibility: Some(PersistedVisibility::from(visibility)),
    };
    let Ok(bytes) = serde_json::to_vec(&payload) else {
        return;
    };
    let seq = PERSIST_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(
        ".{}.tmp.{}.{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("vis"),
        std::process::id(),
        seq
    ));
    let written = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, &path)?;
        Ok(())
    })();
    if written.is_err() {
        drop(fs::remove_file(&tmp));
    }
}

fn is_transient_offline_error(err: &PortError) -> bool {
    if matches!(
        err.kind,
        PortErrorKind::Unauthorized | PortErrorKind::Forbidden | PortErrorKind::InvalidInput
    ) {
        return false;
    }
    matches!(
        err.kind,
        PortErrorKind::Unavailable | PortErrorKind::Timeout
    ) || err.disposition.is_retryable()
}

pub(super) fn denied_error(access: SessionAccess) -> PortError {
    PortError::new(
        PortErrorKind::Forbidden,
        match access {
            SessionAccess::Read => "native_doc_read_denied",
            SessionAccess::Write => "native_doc_write_denied",
        },
    )
}

fn visibility_unavailable_error() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "cloud_visibility_unavailable")
}

enum VisibilityLoadError {
    TransientUnavailable,
    PermanentDenied,
}

pub(super) enum WorkspaceAccessMode {
    LocalOnly,
    PlaintextCloud {
        account_id: String,
        may_write: bool,
    },
    Encrypted {
        account_id: String,
        membership_id: Option<String>,
        may_write: bool,
        upgrade_required: bool,
        ledger_head_hex: Option<String>,
    },
}

impl WorkspaceAccessMode {
    fn membership_id(&self) -> Option<&str> {
        match self {
            Self::Encrypted { membership_id, .. } => membership_id.as_deref(),
            Self::LocalOnly | Self::PlaintextCloud { .. } => None,
        }
    }
}

async fn scan_meta_prefix(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    prefix: Vec<WireValue>,
) -> PortResult<Vec<FlockRow>> {
    let mut cursor: Option<FlockPageCursor> = None;
    let mut rows = Vec::new();
    loop {
        let res = repo_client
            .raw_call(ClientRequest::FlockScanPage {
                namespace: workspace_id.0.clone(),
                room: RoomKey::meta(),
                query: FlockScanQuery {
                    prefix: Some(prefix.clone()),
                    ..FlockScanQuery::default()
                },
                budget: FlockReadBudget {
                    max_rows: META_PREFIX_SCAN_MAX_ROWS,
                    max_bytes: META_PREFIX_SCAN_MAX_BYTES,
                },
                cursor: cursor.take(),
            })
            .await
            .map_err(map_client_err)?;
        match res {
            RpcResult::FlockPage { page, .. } => {
                for entry in &page.entries {
                    let key = entry
                        .key
                        .iter()
                        .map(serde_json::to_value)
                        .collect::<Result<Vec<Value>, _>>()
                        .map_err(|e| {
                            PortError::new(PortErrorKind::Internal, format!("decode key: {e}"))
                        })?;
                    let value = if entry.deleted {
                        None
                    } else {
                        Some(serde_json::to_value(&entry.value).map_err(|e| {
                            PortError::new(PortErrorKind::Internal, format!("decode value: {e}"))
                        })?)
                    };
                    rows.push(FlockRow { key, value });
                }
                if page.eof || page.cursor.is_none() {
                    return Ok(rows);
                }
                cursor = page.cursor;
            }
            other => {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    format!("expected flock_page from meta scan, got {other:?}"),
                ));
            }
        }
    }
}

async fn read_live_meta_doc(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    doc_id: &str,
) -> PortResult<Option<Map<String, Value>>> {
    let (e_rows, m_rows) = tokio::try_join!(
        scan_meta_prefix(repo_client, workspace_id, flock_key(&["e", doc_id])),
        scan_meta_prefix(repo_client, workspace_id, flock_key(&["m", doc_id])),
    )?;
    let mut combined = Vec::with_capacity(e_rows.len() + m_rows.len());
    combined.extend(e_rows);
    combined.extend(m_rows);
    if !session_present(&combined, doc_id) {
        return Ok(None);
    }
    Ok(Some(doc_fields_from_meta(&combined, doc_id)))
}

async fn read_live_meta_doc_or_missing(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    doc_id: &str,
) -> PortResult<Option<Map<String, Value>>> {
    match read_live_meta_doc(repo_client, workspace_id, doc_id).await {
        Ok(fields) => Ok(fields),
        Err(err) if err.kind == PortErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

struct MetaScanAccum {
    e_val: Option<Value>,
    has_m: bool,
    fields: Map<String, Value>,
}

impl Default for MetaScanAccum {
    fn default() -> Self {
        Self {
            e_val: None,
            has_m: false,
            fields: Map::new(),
        }
    }
}

impl MetaScanAccum {
    fn is_present(&self) -> bool {
        if self.e_val.as_ref() == Some(&Value::Bool(false)) {
            return false;
        }
        if self.e_val.as_ref() == Some(&Value::Bool(true)) {
            return true;
        }
        self.has_m
    }
}

struct MetaWorkspaceScan {
    sessions_by_id: HashMap<String, SessionMachineRecord>,
    machines_in_meta: HashSet<String>,
    roost_session_ids: HashSet<String>,
    roost_session_times: HashMap<String, u64>,
}

pub(super) struct SplitSearchSessions {
    pub(super) legacy: HashSet<String>,
    pub(super) roost: HashSet<String>,
    pub(super) roost_times: HashMap<String, u64>,
}

fn parse_meta_activity_ms(fields: &serde_json::Map<String, Value>) -> u64 {
    for key in ["lastMessageAt", "updatedAt", "createdAt"] {
        let Some(raw) = fields.get(key) else {
            continue;
        };
        if let Some(n) = raw.as_u64() {
            return n;
        }
        if let Some(f) = raw.as_f64()
            && f.is_finite()
            && f >= 0.0
        {
            return f as u64;
        }
        if let Some(s) = raw.as_str()
            && let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s.trim())
        {
            return dt.timestamp_millis().max(0) as u64;
        }
    }
    0
}

async fn scan_all_meta_sessions_and_machines(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
) -> PortResult<MetaWorkspaceScan> {
    let snap = scan_flock_room_all(repo_client, workspace_id, RoomKey::meta()).await?;

    let mut sessions_acc: HashMap<String, MetaScanAccum> = HashMap::new();
    let mut machines_acc: HashMap<String, (Option<bool>, bool)> = HashMap::new();

    for (key, value) in snap.rows.values() {
        let Some(tag) = key.first().and_then(Value::as_str) else {
            continue;
        };
        let Some(doc_id) = key.get(1).and_then(Value::as_str) else {
            continue;
        };
        if is_native_session_doc_id(doc_id) {
            let acc = sessions_acc.entry(doc_id.to_owned()).or_default();
            match (tag, key.len()) {
                ("e", 2) => acc.e_val = Some(value.clone()),
                ("m", 2) => {
                    acc.has_m = true;
                    if let Some(obj) = value.as_object() {
                        for (k, v) in obj {
                            acc.fields.insert(k.clone(), v.clone());
                        }
                    }
                }
                ("m", 3) => {
                    acc.has_m = true;
                    if let Some(field) = key.get(2).and_then(Value::as_str) {
                        acc.fields.insert(field.to_owned(), value.clone());
                    }
                }
                _ => {}
            }
        } else if doc_id.starts_with(MACHINE_DOC_PREFIX) && doc_id.len() > MACHINE_DOC_PREFIX.len()
        {
            let acc = machines_acc
                .entry(doc_id.to_owned())
                .or_insert((None, false));
            match (tag, key.len()) {
                ("e", 2) => acc.0 = value.as_bool(),
                ("m", 2 | 3) => acc.1 = true,
                _ => {}
            }
        }
    }

    let mut sessions_by_id = HashMap::with_capacity(sessions_acc.len());
    let mut roost_session_ids = HashSet::new();
    let mut roost_session_times = HashMap::new();
    for (doc_id, acc) in sessions_acc {
        if !acc.is_present() {
            continue;
        }
        let Some(session_id) = doc_id
            .strip_prefix(SESSION_DOC_PREFIX)
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        if acc.fields.get("historyBackend").and_then(Value::as_str) == Some("roost") {
            roost_session_times.insert(session_id.clone(), parse_meta_activity_ms(&acc.fields));
            roost_session_ids.insert(session_id.clone());
        }
        sessions_by_id.insert(
            session_id.clone(),
            SessionMachineRecord::from_meta_fields(session_id, &acc.fields),
        );
    }

    let mut machines_in_meta = HashSet::with_capacity(machines_acc.len());
    for (doc_id, (e_bool, has_m)) in machines_acc {
        let present = match e_bool {
            Some(false) => false,
            Some(true) => true,
            None => has_m,
        };
        if present {
            if let Some(machine_id) = doc_id.strip_prefix(MACHINE_DOC_PREFIX) {
                machines_in_meta.insert(machine_id.to_owned());
            }
        }
    }

    Ok(MetaWorkspaceScan {
        sessions_by_id,
        machines_in_meta,
        roost_session_ids,
        roost_session_times,
    })
}

impl DesktopWindow {
    /// Watch receiver whose counter increments whenever access facts, account identity, or
    /// E2EE ledger/policy state change. Open observations await `changed()` and re-check.
    pub(super) fn subscribe_access_changes(&self) -> watch::Receiver<u64> {
        self.access.subscribe()
    }

    fn is_local_only_workspace(&self, workspace_id: &WorkspaceId) -> bool {
        if self.runtime.is_workspace_e2ee(workspace_id) {
            return false;
        }
        is_local_workspace_id(&workspace_id.0)
            || !self
                .runtime
                .control_backend()
                .profile()
                .supports(PlatformCapability::CloudSync)
    }

    async fn resolve_signed_in_account(&self) -> Option<String> {
        let backend = self.runtime.control_backend();
        let auth = backend.auth_and_access();
        let account = match auth.current_user_id().await {
            Ok(Some(user)) if !user.0.trim().is_empty() => Some(user.0),
            Ok(_) => None,
            Err(err) if is_transient_offline_error(&err) => auth
                .cached_user_id()
                .map(|u| u.0)
                .filter(|s| !s.trim().is_empty()),
            Err(_) => None,
        };
        self.access.reconcile_account(account.as_deref());
        account
    }

    pub(super) async fn resolve_workspace_access_mode(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceAccessMode> {
        if self.is_local_only_workspace(workspace_id) {
            return Ok(WorkspaceAccessMode::LocalOnly);
        }
        let is_e2ee = self.runtime.is_workspace_e2ee(workspace_id);
        let is_plain = self.runtime.verified_plain_workspace(workspace_id);
        if !is_e2ee && !is_plain {
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id.0,
                reason = "unverified_workspace_mode",
                "desktop workspace access denied"
            );
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "native_doc_read_denied",
            ));
        }
        let Some(account_id) = self.resolve_signed_in_account().await else {
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id.0,
                reason = "missing_signed_in_account",
                "desktop workspace access denied"
            );
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "native_doc_read_denied",
            ));
        };
        if is_e2ee {
            let state = self
                .runtime
                .e2ee_engine()
                .desktop_encrypted_workspace_state(workspace_id)
                .await
                .map_err(|err| {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %workspace_id.0,
                        reason = "encrypted_state_unavailable",
                        error = %err.message,
                        "desktop workspace access denied"
                    );
                    PortError::new(PortErrorKind::Forbidden, "native_doc_read_denied")
                })?;
            let may_write = state.may_write && !self.runtime.workspace_read_only_for(workspace_id);
            return Ok(WorkspaceAccessMode::Encrypted {
                account_id,
                membership_id: state.membership_id,
                may_write,
                upgrade_required: state.upgrade_required,
                ledger_head_hex: state.ledger_head_hex,
            });
        }
        let may_write = !self.runtime.workspace_read_only_for(workspace_id);
        Ok(WorkspaceAccessMode::PlaintextCloud {
            account_id,
            may_write,
        })
    }

    async fn load_cloud_visibility(
        &self,
        workspace_id: &WorkspaceId,
        account_id: &str,
    ) -> Result<ResolvedVisibility, VisibilityLoadError> {
        let inflight_key = (account_id.to_owned(), workspace_id.0.clone());
        let shared = Arc::clone(&self.access.shared);

        enum VisibilityFetchRole {
            Cached(ResolvedVisibility),
            Follow {
                cached: Option<CachedCloudVisibility>,
                rx: watch::Receiver<PendingVisibilityState>,
            },
            Lead {
                cached: Option<CachedCloudVisibility>,
                id: u64,
                captured_global: u64,
                captured_ws: u64,
                tx: watch::Sender<PendingVisibilityState>,
            },
        }

        // Retry when a coalesced leader is dropped or invalidated while in flight; fail closed
        // after a bounded number of attempts.
        for _attempt in 0..MAX_VISIBILITY_FETCH_ATTEMPTS {
            let now_ms = self.runtime.clock().now_epoch_ms().as_u64();
            let role = {
                let mut inner = shared.cache.lock();
                let cached = inner.cloud.get(&workspace_id.0).cloned();
                if let Some(entry) = &cached
                    && entry.account_id == account_id
                    && now_ms < entry.expires_at_ms
                {
                    VisibilityFetchRole::Cached(entry.visibility.clone())
                } else if let Some(inflight) = inner.inflight_visibility.get(&inflight_key) {
                    #[cfg(test)]
                    shared.inflight_joins.fetch_add(1, Ordering::SeqCst);
                    VisibilityFetchRole::Follow {
                        cached,
                        rx: inflight.tx.subscribe(),
                    }
                } else {
                    inner.next_inflight_id = inner.next_inflight_id.wrapping_add(1);
                    let id = inner.next_inflight_id;
                    let captured_global = inner.global_epoch;
                    let captured_ws = inner.ws_epochs.get(&workspace_id.0).copied().unwrap_or(0);
                    let (tx, _rx) = watch::channel(PendingVisibilityState::InFlight);
                    inner.inflight_visibility.insert(
                        inflight_key.clone(),
                        InflightVisibilityEntry { id, tx: tx.clone() },
                    );
                    VisibilityFetchRole::Lead {
                        cached,
                        id,
                        captured_global,
                        captured_ws,
                        tx,
                    }
                }
            };

            let (cached, id, captured_global, captured_ws, tx) = match role {
                VisibilityFetchRole::Cached(vis) => return Ok(vis),
                VisibilityFetchRole::Follow { cached, mut rx } => {
                    match rx
                        .wait_for(|state| !matches!(state, PendingVisibilityState::InFlight))
                        .await
                    {
                        Ok(guard) => match &*guard {
                            PendingVisibilityState::Done(vis) => return Ok((**vis).clone()),
                            PendingVisibilityState::TransientErr => {
                                if let Some(entry) = cached
                                    && entry.account_id == account_id
                                {
                                    return Ok(entry.visibility);
                                }
                                return self
                                    .runtime
                                    .scoped_data_dir()
                                    .and_then(|dir| {
                                        read_persisted_visibility(&dir, account_id, &workspace_id.0)
                                    })
                                    .ok_or(VisibilityLoadError::TransientUnavailable);
                            }
                            PendingVisibilityState::PermanentErr => {
                                return Err(VisibilityLoadError::PermanentDenied);
                            }
                            PendingVisibilityState::StaleInvalidated
                            | PendingVisibilityState::InFlight => continue,
                        },
                        Err(_) => continue,
                    }
                }
                VisibilityFetchRole::Lead {
                    cached,
                    id,
                    captured_global,
                    captured_ws,
                    tx,
                } => (cached, id, captured_global, captured_ws, tx),
            };
            let guard = InflightVisibilityGuard {
                shared: Arc::clone(&shared),
                key: inflight_key.clone(),
                id,
                tx: Some(tx),
            };
            let backend = self.runtime.control_backend();
            let Some(port) = backend.workspace_visibility() else {
                guard.finish(PendingVisibilityState::PermanentErr);
                return Err(VisibilityLoadError::PermanentDenied);
            };
            let fetch_start_ms = self.runtime.clock().now_epoch_ms().as_i64();
            match port.fetch_workspace_visibility(workspace_id).await {
                Ok(facts) => {
                    let fetch_ms =
                        elapsed_ms(fetch_start_ms, self.runtime.clock().now_epoch_ms().as_i64());
                    let visibility =
                        ResolvedVisibility::from_cloud_facts(account_id, &workspace_id.0, &facts);
                    let (account_ok, fence_ok, changed) = {
                        let mut inner = shared.cache.lock();
                        if inner.account_id.as_deref() != Some(account_id) {
                            (false, false, false)
                        } else {
                            let current_ws =
                                inner.ws_epochs.get(&workspace_id.0).copied().unwrap_or(0);
                            if inner.global_epoch != captured_global || current_ws != captured_ws {
                                (true, false, false)
                            } else {
                                let prev = inner.cloud.insert(
                                    workspace_id.0.clone(),
                                    CachedCloudVisibility {
                                        account_id: account_id.to_owned(),
                                        visibility: visibility.clone(),
                                        expires_at_ms: now_ms
                                            .saturating_add(VISIBILITY_CACHE_TTL_MS),
                                    },
                                );
                                (
                                    true,
                                    true,
                                    prev.is_some_and(|old| old.visibility != visibility),
                                )
                            }
                        }
                    };
                    lody_telemetry::tracing::debug!(
                        workspace_id = %workspace_id.0,
                        duration_ms = fetch_ms,
                        account_ok,
                        fence_ok,
                        changed,
                        visible_machines = visibility.visible_machine_ids.len(),
                        owned_machines = visibility.owned_machine_ids.len(),
                        "desktop cloud visibility fetched"
                    );
                    if !account_ok {
                        guard.finish(PendingVisibilityState::PermanentErr);
                        return Err(VisibilityLoadError::PermanentDenied);
                    }
                    if !fence_ok {
                        guard.finish(PendingVisibilityState::StaleInvalidated);
                        continue;
                    }
                    guard.finish(PendingVisibilityState::Done(Arc::new(visibility.clone())));
                    if changed {
                        shared.notify_change();
                    }
                    if let Some(data_dir) = self.runtime.scoped_data_dir() {
                        write_persisted_visibility(
                            &data_dir,
                            account_id,
                            &workspace_id.0,
                            now_ms,
                            &visibility,
                        );
                    }
                    return Ok(visibility);
                }
                Err(err) if is_transient_offline_error(&err) => {
                    let fence_ok = {
                        let inner = shared.cache.lock();
                        let current_ws = inner.ws_epochs.get(&workspace_id.0).copied().unwrap_or(0);
                        inner.account_id.as_deref() == Some(account_id)
                            && inner.global_epoch == captured_global
                            && current_ws == captured_ws
                    };
                    if !fence_ok {
                        guard.finish(PendingVisibilityState::StaleInvalidated);
                        continue;
                    }
                    guard.finish(PendingVisibilityState::TransientErr);
                    if let Some(entry) = cached
                        && entry.account_id == account_id
                    {
                        return Ok(entry.visibility);
                    }
                    return self
                        .runtime
                        .scoped_data_dir()
                        .and_then(|dir| {
                            read_persisted_visibility(&dir, account_id, &workspace_id.0)
                        })
                        .ok_or(VisibilityLoadError::TransientUnavailable);
                }
                Err(_) => {
                    let fence_ok = {
                        let inner = shared.cache.lock();
                        let current_ws = inner.ws_epochs.get(&workspace_id.0).copied().unwrap_or(0);
                        inner.account_id.as_deref() == Some(account_id)
                            && inner.global_epoch == captured_global
                            && current_ws == captured_ws
                    };
                    if !fence_ok {
                        guard.finish(PendingVisibilityState::StaleInvalidated);
                        continue;
                    }
                    guard.finish(PendingVisibilityState::PermanentErr);
                    shared.invalidate_workspace(workspace_id);
                    return Err(VisibilityLoadError::PermanentDenied);
                }
            }
        }
        Err(VisibilityLoadError::TransientUnavailable)
    }

    async fn load_encrypted_machine_sharing(
        &self,
        workspace_id: &WorkspaceId,
        account_id: &str,
        ledger_head_hex: Option<&str>,
        machine_id: &str,
    ) -> DesktopEncryptedMachineSharing {
        let now_ms = self.runtime.clock().now_epoch_ms().as_u64();
        let policy_epoch = desktop_sharing_policy_epoch();
        let key = (workspace_id.0.clone(), machine_id.to_owned());
        let cached = {
            let inner = self.access.shared.cache.lock();
            inner.encrypted_machines.get(&key).cloned()
        };
        if let Some(entry) = &cached
            && entry.account_id == account_id
            && entry.ledger_head_hex.as_deref() == ledger_head_hex
            && entry.policy_epoch == policy_epoch
            && now_ms < entry.expires_at_ms
        {
            return entry.view.clone();
        }

        let fetch_start_ms = self.runtime.clock().now_epoch_ms().as_i64();
        match self
            .runtime
            .e2ee_engine()
            .desktop_read_machine_sharing_cached(workspace_id, machine_id)
            .await
        {
            Ok(view) => {
                let duration_ms =
                    elapsed_ms(fetch_start_ms, self.runtime.clock().now_epoch_ms().as_i64());
                let changed = {
                    let mut inner = self.access.shared.cache.lock();
                    if inner.account_id.as_deref() != Some(account_id) {
                        return unavailable_sharing_view(machine_id);
                    }
                    let prev = inner.encrypted_machines.insert(
                        key,
                        CachedEncryptedMachine {
                            account_id: account_id.to_owned(),
                            ledger_head_hex: ledger_head_hex.map(ToOwned::to_owned),
                            policy_epoch,
                            view: view.clone(),
                            expires_at_ms: now_ms.saturating_add(VISIBILITY_CACHE_TTL_MS),
                        },
                    );
                    prev.is_some_and(|old| old.view != view)
                };
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    machine_id = %machine_id,
                    duration_ms,
                    unavailable = view.unavailable,
                    shared_with_team = view.shared_with_team,
                    changed,
                    "desktop encrypted machine sharing loaded"
                );
                if changed {
                    self.access.shared.notify_change();
                }
                view
            }
            Err(err) if is_transient_offline_error(&err) => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    machine_id = %machine_id,
                    duration_ms = elapsed_ms(
                        fetch_start_ms,
                        self.runtime.clock().now_epoch_ms().as_i64(),
                    ),
                    has_cached_fallback = cached.is_some(),
                    error = %err.message,
                    "desktop encrypted machine sharing transient error"
                );
                if let Some(entry) = cached
                    && entry.account_id == account_id
                    && entry.ledger_head_hex.as_deref() == ledger_head_hex
                {
                    return entry.view;
                }
                unavailable_sharing_view(machine_id)
            }
            Err(err) => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    machine_id = %machine_id,
                    duration_ms = elapsed_ms(
                        fetch_start_ms,
                        self.runtime.clock().now_epoch_ms().as_i64(),
                    ),
                    error = %err.message,
                    "desktop encrypted machine sharing unavailable"
                );
                unavailable_sharing_view(machine_id)
            }
        }
    }

    async fn resolve_encrypted_visibility(
        &self,
        workspace_id: &WorkspaceId,
        account_id: &str,
        membership_id: Option<&str>,
        ledger_head_hex: Option<&str>,
        machine_ids: &HashSet<String>,
        machines_in_meta: &HashSet<String>,
    ) -> ResolvedVisibility {
        self.resolve_encrypted_visibility_checked(
            workspace_id,
            account_id,
            membership_id,
            ledger_head_hex,
            machine_ids,
            machines_in_meta,
        )
        .await
        .0
    }

    async fn resolve_encrypted_visibility_checked(
        &self,
        workspace_id: &WorkspaceId,
        account_id: &str,
        membership_id: Option<&str>,
        ledger_head_hex: Option<&str>,
        machine_ids: &HashSet<String>,
        machines_in_meta: &HashSet<String>,
    ) -> (ResolvedVisibility, bool) {
        let mut views = Vec::with_capacity(machine_ids.len());
        let mut any_unavailable = false;
        for machine_id in machine_ids {
            let view = self
                .load_encrypted_machine_sharing(
                    workspace_id,
                    account_id,
                    ledger_head_hex,
                    machine_id,
                )
                .await;
            any_unavailable |= view.unavailable;
            views.push(view);
        }
        (
            ResolvedVisibility::from_encrypted_views(membership_id, machines_in_meta, views.iter()),
            any_unavailable,
        )
    }

    /// [`Self::authorize_session`] for one Roost chat, with proof of it for the code that follows.
    pub(super) async fn authorize_roost_session(
        &self,
        workspace_id: WorkspaceId,
        session_id: SessionId,
        access: SessionAccess,
    ) -> PortResult<AuthorizedSession> {
        self.authorize_session(&workspace_id, &session_doc_id(&session_id), access)
            .await?;
        Ok(AuthorizedSession {
            workspace_id,
            session_id,
        })
    }

    /// Fails unless the account may use this `session-*` or `preview-comment-*` document.
    pub(super) async fn authorize_session(
        &self,
        workspace_id: &WorkspaceId,
        doc_id: &str,
        access: SessionAccess,
    ) -> PortResult<()> {
        self.authorize_session_with_options(workspace_id, doc_id, access, DESKTOP_WINDOW_ACCESS)
            .await
    }

    pub(super) async fn authorize_session_with_options(
        &self,
        workspace_id: &WorkspaceId,
        doc_id: &str,
        access: SessionAccess,
        opts: AccessCheckOptions,
    ) -> PortResult<()> {
        match self
            .evaluate_session_access_with_options(workspace_id, doc_id, access, opts)
            .await?
        {
            SessionAuthDecision::Allowed => Ok(()),
            SessionAuthDecision::SessionDenied => Err(denied_error(access)),
        }
    }

    async fn evaluate_session_access_with_options(
        &self,
        workspace_id: &WorkspaceId,
        doc_id: &str,
        access: SessionAccess,
        opts: AccessCheckOptions,
    ) -> PortResult<SessionAuthDecision> {
        #[cfg(test)]
        if let Some(hook) = &self.test_access {
            if opts.require_attached {
                self.require_attached(workspace_id)?;
            }
            return match hook.authorize_session(doc_id, access) {
                Ok(()) => Ok(SessionAuthDecision::Allowed),
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    Ok(SessionAuthDecision::SessionDenied)
                }
                Err(err) => Err(err),
            };
        }
        if opts.require_attached {
            self.require_attached(workspace_id)?;
        }
        let Some(session_doc_id) = target_session_doc_id(doc_id) else {
            return Ok(SessionAuthDecision::Allowed);
        };
        let mode = match self.resolve_workspace_access_mode(workspace_id).await {
            Ok(mode) => mode,
            Err(_) => return Err(denied_error(access)),
        };

        let visibility = match &mode {
            WorkspaceAccessMode::LocalOnly => return Ok(SessionAuthDecision::Allowed),
            WorkspaceAccessMode::PlaintextCloud {
                account_id,
                may_write,
            } => {
                if access == SessionAccess::Write {
                    assert_native_write_allowed(true, *may_write, false, false)?;
                }
                let vis = match self.load_cloud_visibility(workspace_id, account_id).await {
                    Ok(vis) => vis,
                    Err(VisibilityLoadError::TransientUnavailable) => {
                        return Err(visibility_unavailable_error());
                    }
                    Err(VisibilityLoadError::PermanentDenied) => {
                        return Err(denied_error(access));
                    }
                };
                Some(vis)
            }
            WorkspaceAccessMode::Encrypted {
                may_write,
                upgrade_required,
                ..
            } => {
                if access == SessionAccess::Write {
                    assert_native_write_allowed(false, *may_write, *upgrade_required, false)?;
                } else if *upgrade_required {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %workspace_id.0,
                        session_id = %session_doc_id,
                        access = access.as_str(),
                        reason = "upgrade_required",
                        "desktop session access denied"
                    );
                    return Err(denied_error(access));
                }
                None
            }
        };

        let repo = self.runtime.repo_client();
        let Some(fields) =
            read_live_meta_doc_or_missing(repo, workspace_id, &session_doc_id).await?
        else {
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id.0,
                session_id = %session_doc_id,
                access = access.as_str(),
                reason = "missing_meta_doc",
                "desktop session access denied"
            );
            return Ok(SessionAuthDecision::SessionDenied);
        };
        let Some(session_id) = session_doc_id
            .strip_prefix(SESSION_DOC_PREFIX)
            .map(ToOwned::to_owned)
        else {
            lody_telemetry::tracing::error!(
                workspace_id = %workspace_id.0,
                session_id = %session_doc_id,
                access = access.as_str(),
                reason = "invalid_session_doc_prefix",
                "desktop session access denied"
            );
            return Ok(SessionAuthDecision::SessionDenied);
        };
        if is_private_session(&session_id) {
            return match self
                .authorize_private_session(workspace_id, &mode, &session_id, access)
                .await
            {
                Ok(()) => Ok(SessionAuthDecision::Allowed),
                Err(_) => {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %workspace_id.0,
                        session_id = %session_id,
                        access = access.as_str(),
                        reason = "private_session_denied",
                        "desktop session access denied"
                    );
                    Ok(SessionAuthDecision::SessionDenied)
                }
            };
        }
        match self
            .authorize_non_private_session_fields(
                workspace_id,
                &mode,
                &session_id,
                &fields,
                access,
                opts,
                visibility,
            )
            .await
        {
            Ok(()) => Ok(SessionAuthDecision::Allowed),
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                Ok(SessionAuthDecision::SessionDenied)
            }
            Err(err) => Err(err),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn authorize_non_private_session_fields(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceAccessMode,
        session_id: &str,
        fields: &Map<String, Value>,
        access: SessionAccess,
        opts: AccessCheckOptions,
        preloaded_visibility: Option<ResolvedVisibility>,
    ) -> PortResult<()> {
        let account_id = match mode {
            WorkspaceAccessMode::LocalOnly => return Ok(()),
            WorkspaceAccessMode::PlaintextCloud { account_id, .. }
            | WorkspaceAccessMode::Encrypted { account_id, .. } => account_id.as_str(),
        };
        let session = SessionMachineRecord::from_meta_fields(session_id.to_owned(), fields);
        let has_machine = session
            .machine_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if opts.allow_unbound_machine_session && !has_machine {
            if is_imported_into_workspace(&session, Some(&workspace_id.0), Some(account_id)) {
                return match access {
                    SessionAccess::Read => Ok(()),
                    SessionAccess::Write => Err(denied_error(access)),
                };
            }
            let owner = session
                .user_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            return match owner {
                None => Ok(()),
                Some(uid) if uid == account_id => Ok(()),
                Some(_) => Err(denied_error(access)),
            };
        }

        let repo = self.runtime.repo_client();
        let mut sessions_by_id = HashMap::new();
        if let Some(parent_id) = session.parent_session_id.as_deref()
            && !parent_id.is_empty()
        {
            let parent_doc = format!("{SESSION_DOC_PREFIX}{parent_id}");
            if let Some(parent_fields) =
                read_live_meta_doc_or_missing(repo, workspace_id, &parent_doc).await?
            {
                sessions_by_id.insert(
                    parent_id.to_owned(),
                    SessionMachineRecord::from_meta_fields(parent_id.to_owned(), &parent_fields),
                );
            }
        }

        let vis = match preloaded_visibility {
            Some(vis) => vis,
            None => match mode {
                WorkspaceAccessMode::LocalOnly => return Ok(()),
                WorkspaceAccessMode::PlaintextCloud { .. } => {
                    match self.load_cloud_visibility(workspace_id, account_id).await {
                        Ok(vis) => vis,
                        Err(VisibilityLoadError::TransientUnavailable) => {
                            return Err(visibility_unavailable_error());
                        }
                        Err(VisibilityLoadError::PermanentDenied) => {
                            return Err(denied_error(access));
                        }
                    }
                }
                WorkspaceAccessMode::Encrypted {
                    membership_id,
                    ledger_head_hex,
                    ..
                } => {
                    let mut machine_ids = HashSet::new();
                    let mut machines_in_meta = HashSet::new();
                    if let Some(mid) = session.machine_id.as_deref()
                        && !mid.is_empty()
                    {
                        machine_ids.insert(mid.to_owned());
                        let machine_doc = format!("{MACHINE_DOC_PREFIX}{mid}");
                        if read_live_meta_doc_or_missing(repo, workspace_id, &machine_doc)
                            .await?
                            .is_some()
                        {
                            machines_in_meta.insert(mid.to_owned());
                        }
                    }
                    self.resolve_encrypted_visibility(
                        workspace_id,
                        account_id,
                        membership_id.as_deref(),
                        ledger_head_hex.as_deref(),
                        &machine_ids,
                        &machines_in_meta,
                    )
                    .await
                }
            },
        };

        match access {
            SessionAccess::Write => {
                if !is_session_editable_to_user(
                    &session,
                    &vis.visible_machine_ids,
                    &vis.visible_project_keys,
                    Some(account_id),
                    Some(&vis.owned_machine_ids),
                    Some(&vis.open_local_project_machine_ids),
                ) {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %workspace_id.0,
                        session_id = %session_id,
                        machine_id = session.machine_id.as_deref().unwrap_or(""),
                        access = "write",
                        reason = "not_editable",
                        "desktop session access denied"
                    );
                    return Err(denied_error(access));
                }
                Ok(())
            }
            SessionAccess::Read => {
                let state = resolve_session_visibility_state(
                    &session,
                    &vis.visible_machine_ids,
                    &vis.visible_project_keys,
                    &SessionVisibilityOptions {
                        current_user_id: Some(account_id),
                        owned_machine_ids: Some(&vis.owned_machine_ids),
                        open_local_project_machine_ids: Some(&vis.open_local_project_machine_ids),
                        read_shared_sessions: Some(&vis.read_shared_sessions),
                        sessions_by_id: Some(&sessions_by_id),
                        workspace_id: Some(&workspace_id.0),
                        ..SessionVisibilityOptions::default()
                    },
                );
                if state != SessionVisibilityState::Visible {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %workspace_id.0,
                        session_id = %session_id,
                        machine_id = session.machine_id.as_deref().unwrap_or(""),
                        access = "read",
                        reason = ?state,
                        "desktop session access denied"
                    );
                    return Err(denied_error(access));
                }
                Ok(())
            }
        }
    }

    /// Only its owner may write a private conversation, and only its audience may read it.
    async fn authorize_private_session(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceAccessMode,
        session_id: &str,
        access: SessionAccess,
    ) -> PortResult<()> {
        let member = mode.membership_id();
        if member.is_some() && private_session_owner(session_id) == member {
            return Ok(());
        }
        if access == SessionAccess::Read
            && self
                .runtime
                .e2ee_engine()
                .execute_e2ee_command(
                    workspace_id,
                    "desktop_private",
                    json!({"op": "role", "session": session_id}),
                )
                .await
                .is_ok()
        {
            return Ok(());
        }
        Err(denied_error(access))
    }

    /// Ids of the Sessions the account may read, for results that span Sessions.
    pub(super) async fn readable_session_ids(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<HashSet<String>> {
        self.readable_session_ids_with_options(workspace_id, DESKTOP_WINDOW_ACCESS)
            .await
    }

    /// Ids of readable legacy and Roost Sessions for `workspace_id`, computed from a single
    /// `:meta` scan without re-reading the room.
    pub(super) async fn readable_sessions_for_search(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<SplitSearchSessions>> {
        #[cfg(test)]
        if self.test_access.is_some() {
            return Ok(None);
        }
        let opts = DESKTOP_WINDOW_ACCESS;
        if opts.require_attached {
            self.require_attached(workspace_id)?;
        }
        let scan =
            match scan_all_meta_sessions_and_machines(self.runtime.repo_client(), workspace_id)
                .await
            {
                Ok(res) => res,
                Err(err) if err.kind == PortErrorKind::NotFound => {
                    return Ok(Some(SplitSearchSessions {
                        legacy: HashSet::new(),
                        roost: HashSet::new(),
                        roost_times: HashMap::new(),
                    }));
                }
                Err(err) => return Err(err),
            };
        let sessions: Vec<SessionMachineRecord> = scan.sessions_by_id.values().cloned().collect();
        let allowed = self
            .filter_readable_sessions_with_options(
                workspace_id,
                &sessions,
                &scan.sessions_by_id,
                &scan.machines_in_meta,
                opts,
            )
            .await?;
        let mut legacy = HashSet::new();
        let mut roost = HashSet::new();
        let mut roost_times = HashMap::new();
        for sid in allowed {
            if scan.roost_session_ids.contains(&sid) {
                if let Some(&t) = scan.roost_session_times.get(&sid) {
                    roost_times.insert(sid.clone(), t);
                }
                roost.insert(sid);
            } else {
                legacy.insert(sid);
            }
        }
        Ok(Some(SplitSearchSessions {
            legacy,
            roost,
            roost_times,
        }))
    }

    pub(super) async fn readable_session_ids_with_options(
        &self,
        workspace_id: &WorkspaceId,
        opts: AccessCheckOptions,
    ) -> PortResult<HashSet<String>> {
        #[cfg(test)]
        if let Some(hook) = &self.test_access {
            if opts.require_attached {
                self.require_attached(workspace_id)?;
            }
            return Ok(hook.readable_session_ids());
        }
        if opts.require_attached {
            self.require_attached(workspace_id)?;
        } else {
            drop(
                self.runtime
                    .open_namespace(workspace_id)
                    .await
                    .map_err(|_| denied_error(SessionAccess::Read))?,
            );
        }
        let scan =
            match scan_all_meta_sessions_and_machines(self.runtime.repo_client(), workspace_id)
                .await
            {
                Ok(res) => res,
                Err(err) if err.kind == PortErrorKind::NotFound => return Ok(HashSet::new()),
                Err(err) => return Err(err),
            };
        let sessions: Vec<SessionMachineRecord> = scan.sessions_by_id.values().cloned().collect();
        self.filter_readable_sessions_with_options(
            workspace_id,
            &sessions,
            &scan.sessions_by_id,
            &scan.machines_in_meta,
            opts,
        )
        .await
    }

    async fn filter_readable_sessions_with_options(
        &self,
        workspace_id: &WorkspaceId,
        sessions: &[SessionMachineRecord],
        sessions_by_id: &HashMap<String, SessionMachineRecord>,
        machines_in_meta: &HashSet<String>,
        opts: AccessCheckOptions,
    ) -> PortResult<HashSet<String>> {
        if sessions.is_empty() {
            return Ok(HashSet::new());
        }
        let Ok(mode) = self.resolve_workspace_access_mode(workspace_id).await else {
            return Ok(HashSet::new());
        };
        self.filter_readable_sessions_for_mode(
            workspace_id,
            mode,
            sessions,
            sessions_by_id,
            machines_in_meta,
            opts,
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn filter_readable_sessions_for_mode(
        &self,
        workspace_id: &WorkspaceId,
        mode: WorkspaceAccessMode,
        sessions: &[SessionMachineRecord],
        sessions_by_id: &HashMap<String, SessionMachineRecord>,
        machines_in_meta: &HashSet<String>,
        opts: AccessCheckOptions,
        fail_on_unavailable: bool,
    ) -> PortResult<HashSet<String>> {
        if sessions.is_empty() {
            return Ok(HashSet::new());
        }
        let member = mode.membership_id().map(ToOwned::to_owned);
        let (account_id, vis) = match mode {
            WorkspaceAccessMode::LocalOnly => {
                return Ok(sessions
                    .iter()
                    .filter_map(|s| {
                        s.id.as_deref()
                            .filter(|id| !id.is_empty())
                            .map(ToOwned::to_owned)
                    })
                    .collect());
            }
            WorkspaceAccessMode::PlaintextCloud { account_id, .. } => {
                let Ok(vis) = self.load_cloud_visibility(workspace_id, &account_id).await else {
                    if fail_on_unavailable {
                        return Err(visibility_unavailable_error());
                    }
                    return Ok(HashSet::new());
                };
                (account_id, vis)
            }
            WorkspaceAccessMode::Encrypted {
                account_id,
                membership_id,
                upgrade_required,
                ledger_head_hex,
                ..
            } => {
                if upgrade_required {
                    if fail_on_unavailable {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "e2ee_upgrade_required",
                        ));
                    }
                    return Ok(HashSet::new());
                }
                let mut machine_ids = HashSet::new();
                for session in sessions {
                    if let Some(mid) = session.machine_id.as_deref().filter(|s| !s.is_empty()) {
                        machine_ids.insert(mid.to_owned());
                    }
                    if let Some(pid) = session.parent_session_id.as_deref()
                        && let Some(parent) = sessions_by_id.get(pid)
                        && let Some(mid) = parent.machine_id.as_deref().filter(|s| !s.is_empty())
                    {
                        machine_ids.insert(mid.to_owned());
                    }
                }
                let (vis, any_unavailable) = self
                    .resolve_encrypted_visibility_checked(
                        workspace_id,
                        &account_id,
                        membership_id.as_deref(),
                        ledger_head_hex.as_deref(),
                        &machine_ids,
                        machines_in_meta,
                    )
                    .await;
                if fail_on_unavailable && any_unavailable {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "e2ee_sharing_unavailable",
                    ));
                }
                (account_id, vis)
            }
        };

        Ok(Self::readable_with_visibility(
            workspace_id,
            sessions,
            sessions_by_id,
            opts,
            member.as_deref(),
            &account_id,
            &vis,
        ))
    }

    /// Evaluate a complete visibility set against a single Meta revision.
    /// Connected Next supplies freshly fetched facts and does not fall back to disk.
    pub(super) fn readable_with_visibility(
        workspace_id: &WorkspaceId,
        sessions: &[SessionMachineRecord],
        sessions_by_id: &HashMap<String, SessionMachineRecord>,
        opts: AccessCheckOptions,
        member: Option<&str>,
        account_id: &str,
        vis: &ResolvedVisibility,
    ) -> HashSet<String> {
        let mut allowed = HashSet::new();
        for session in sessions {
            let Some(id) = session.id.as_deref().filter(|s| !s.is_empty()) else {
                continue;
            };
            if is_private_session(id) {
                if member.is_some() && private_session_owner(id) == member {
                    allowed.insert(id.to_owned());
                }
                continue;
            }
            let has_machine = session
                .machine_id
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty());
            if opts.allow_unbound_machine_session && !has_machine {
                let owner = session
                    .user_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if is_imported_into_workspace(session, Some(&workspace_id.0), Some(account_id))
                    || owner.is_none()
                    || owner == Some(account_id)
                {
                    allowed.insert(id.to_owned());
                }
                continue;
            }
            let state = resolve_session_visibility_state(
                session,
                &vis.visible_machine_ids,
                &vis.visible_project_keys,
                &SessionVisibilityOptions {
                    current_user_id: Some(account_id),
                    owned_machine_ids: Some(&vis.owned_machine_ids),
                    open_local_project_machine_ids: Some(&vis.open_local_project_machine_ids),
                    read_shared_sessions: Some(&vis.read_shared_sessions),
                    sessions_by_id: Some(sessions_by_id),
                    workspace_id: Some(&workspace_id.0),
                    ..SessionVisibilityOptions::default()
                },
            );
            if state == SessionVisibilityState::Visible {
                allowed.insert(id.to_owned());
            }
        }
        allowed
    }

    /// Fails unless the account's workspace role may write shared content.
    pub(super) async fn authorize_workspace_write(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        #[cfg(test)]
        if let Some(hook) = &self.test_access {
            self.require_attached(workspace_id)?;
            return hook.authorize_workspace_write();
        }
        self.require_attached(workspace_id)?;
        let mode = match self.resolve_workspace_access_mode(workspace_id).await {
            Ok(mode) => mode,
            Err(_) => return Err(denied_error(SessionAccess::Write)),
        };
        match mode {
            WorkspaceAccessMode::LocalOnly => Ok(()),
            WorkspaceAccessMode::PlaintextCloud { may_write, .. } => {
                assert_native_write_allowed(true, may_write, false, false)
            }
            WorkspaceAccessMode::Encrypted {
                may_write,
                upgrade_required,
                ..
            } => assert_native_write_allowed(false, may_write, upgrade_required, false),
        }
    }
}

fn unavailable_sharing_view(machine_id: &str) -> DesktopEncryptedMachineSharing {
    DesktopEncryptedMachineSharing {
        machine_id: machine_id.to_owned(),
        owner_membership_id: String::new(),
        shared_with_team: false,
        projects: Vec::new(),
        sessions: Vec::new(),
        denied_reason: Some("e2ee_sharing_unavailable".to_owned()),
        removed: false,
        unavailable: true,
    }
}

#[cfg(test)]
#[path = "access_tests.rs"]
mod tests;
