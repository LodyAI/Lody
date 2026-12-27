//! What the signed-in account may read and write in one workspace.
//!
//! Every other module asks here. Facts come from the control plane (plaintext workspaces) or the
//! verified ledger (encrypted workspaces), never from the renderer. Missing facts deny.

use super::DesktopWindow;
use super::visibility::{
    MACHINE_DOC_PREFIX, ResolvedVisibility, SessionMachineRecord, SessionReadGrants,
    SessionVisibilityOptions, SessionVisibilityState, assert_native_write_allowed,
    is_imported_into_workspace, is_native_session_doc_id, is_private_session,
    is_session_editable_to_user, private_session_owner, resolve_session_visibility_state,
    target_session_doc_id,
};
use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::e2ee::{DesktopEncryptedMachineSharing, E2eeStateV2};
use crate::e2ee_runtime::desktop_sharing_policy_epoch;
use crate::error::map_client_err;
use crate::port::{CatalogEvent, ClientEventKind};
use crate::rooms::{SESSION_DOC_PREFIX, flock_key, session_doc_id, workspace_flock_id};
use crate::runtime::LodyClientRuntime;
use lody_mobile_projection::s1::project_group_launch_meta;
use lody_mobile_projection::s5::ops::plan_status_view_writes_with_scope;
use lody_mobile_projection::{
    ArchiveSessionParams, CatalogLabels, CreateSessionParams, CreateTabParams, FlockRow,
    PlannedStatusViewWrite, StatusViewCommand, StatusViewCommandParams, doc_fields_from_meta,
    lifecycle_session_ids, merge_workspace_catalog, session_present,
};
use lody_ports::{
    PlatformCapability, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId,
    is_local_workspace_id,
};
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockPageCursor, FlockReadBudget, FlockScanQuery, RemoteHealthState, RepoError,
    RoomKey, RpcResult, WireValue,
};
use loro_repo_client::{ClientError, Namespace, NamespaceConfig, RepoClient};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

const VISIBILITY_CACHE_TTL_MS: u64 = 15_000;
const META_PREFIX_SCAN_MAX_ROWS: usize = 512;
const META_PREFIX_SCAN_MAX_BYTES: usize = 262_144;

static PERSIST_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SessionAccess {
    Read,
    Write,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct AccessCheckOptions {
    /// Require `desktopWorkspace.available` (`runtime.is_workspace_connected(ws)`).
    pub(super) require_attached: bool,
    /// Permit non-private, non-imported sessions that have no `machineId` bound yet
    /// when `userId` is unset or matches the signed-in account.
    pub(super) allow_unbound_machine_session: bool,
    /// On a local Meta miss before the workspace's initial remote Meta pull completes,
    /// perform one bounded Meta sync before re-checking and failing closed.
    pub(super) sync_meta_on_cold_miss: bool,
}

pub(super) const DESKTOP_WINDOW_ACCESS: AccessCheckOptions = AccessCheckOptions {
    require_attached: true,
    allow_unbound_machine_session: false,
    sync_meta_on_cold_miss: false,
};

pub(super) const CLIENT_EXECUTE_ACCESS: AccessCheckOptions = AccessCheckOptions {
    require_attached: false,
    allow_unbound_machine_session: true,
    sync_meta_on_cold_miss: true,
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

#[derive(Default)]
struct AccessCacheInner {
    account_id: Option<String>,
    cloud: HashMap<String, CachedCloudVisibility>,
    encrypted_machines: HashMap<(String, String), CachedEncryptedMachine>,
    cold_meta_synced: HashSet<String>,
}

/// Per-window access fact cache and invalidation signal.
pub(super) struct DesktopAccessState {
    cache: Mutex<AccessCacheInner>,
    changes_tx: watch::Sender<u64>,
    #[cfg(test)]
    meta_sync_timeout_override: Mutex<Option<std::time::Duration>>,
}

impl DesktopAccessState {
    pub(super) fn new() -> Self {
        let (changes_tx, _rx) = watch::channel(0u64);
        Self {
            cache: Mutex::new(AccessCacheInner::default()),
            changes_tx,
            #[cfg(test)]
            meta_sync_timeout_override: Mutex::new(None),
        }
    }

    /// Returns a receiver whose counter increments whenever workspace access changes.
    pub(super) fn subscribe(&self) -> watch::Receiver<u64> {
        self.changes_tx.subscribe()
    }

    fn notify_change(&self) {
        self.changes_tx.send_modify(|seq| {
            *seq = seq.saturating_add(1);
        });
    }

    /// Drops all cached facts when the signed-in account signs out or switches.
    fn reconcile_account(&self, current_account: Option<&str>) {
        let changed = {
            let mut inner = self.cache.lock();
            if inner.account_id.as_deref() != current_account {
                inner.account_id = current_account.map(ToOwned::to_owned);
                inner.cloud.clear();
                inner.encrypted_machines.clear();
                inner.cold_meta_synced.clear();
                true
            } else {
                false
            }
        };
        if changed {
            self.notify_change();
        }
    }

    pub(super) fn invalidate_workspace(&self, workspace_id: &WorkspaceId) {
        {
            let mut inner = self.cache.lock();
            inner.cloud.remove(&workspace_id.0);
            inner
                .encrypted_machines
                .retain(|(ws, _), _| ws != &workspace_id.0);
            inner.cold_meta_synced.remove(&workspace_id.0);
        }
        self.notify_change();
    }

    pub(super) fn invalidate_all(&self) {
        {
            let mut inner = self.cache.lock();
            inner.cloud.clear();
            inner.encrypted_machines.clear();
            inner.cold_meta_synced.clear();
        }
        self.notify_change();
    }
}

/// Watches runtime E2EE and workspace lifecycle events to invalidate cached access facts
/// and wake open observations.
pub(super) fn spawn_access_event_watcher(
    runtime: &Arc<LodyClientRuntime>,
    access: Arc<DesktopAccessState>,
    closed: CancellationToken,
) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let mut rx = runtime.event_bus().subscribe();
    drop(handle.spawn(async move {
        loop {
            tokio::select! {
                () = closed.cancelled() => break,
                recv = rx.recv() => {
                    match recv {
                        Ok(event) => match event.kind {
                            ClientEventKind::E2ee(state) => {
                                if let Some(ws) = e2ee_state_workspace(&state) {
                                    access.invalidate_workspace(ws);
                                }
                            }
                            ClientEventKind::Catalog(
                                CatalogEvent::WorkspaceAttached { workspace_id, .. }
                                | CatalogEvent::WorkspaceDetached { workspace_id },
                            ) => {
                                access.invalidate_workspace(&workspace_id);
                            }
                            _ => {}
                        },
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            access.invalidate_all();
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
    let account_hash = &digest_hex[..32];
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

async fn scan_all_meta_sessions_and_machines(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
) -> PortResult<(HashMap<String, SessionMachineRecord>, HashSet<String>)> {
    let snap = scan_flock_room_all(repo_client, workspace_id, RoomKey::meta()).await?;
    let rows = map_to_flock_rows(&snap.rows);

    let mut candidate_sessions = HashSet::new();
    let mut candidate_machines = HashSet::new();
    for row in &rows {
        let Some(room) = row.key.get(1).and_then(Value::as_str) else {
            continue;
        };
        if is_native_session_doc_id(room) {
            candidate_sessions.insert(room.to_owned());
        } else if room.starts_with(MACHINE_DOC_PREFIX) && room.len() > MACHINE_DOC_PREFIX.len() {
            candidate_machines.insert(room.to_owned());
        }
    }

    let mut sessions_by_id = HashMap::new();
    for doc_id in candidate_sessions {
        if !session_present(&rows, &doc_id) {
            continue;
        }
        let session_id = doc_id[SESSION_DOC_PREFIX.len()..].to_owned();
        let fields = doc_fields_from_meta(&rows, &doc_id);
        sessions_by_id.insert(
            session_id.clone(),
            SessionMachineRecord::from_meta_fields(session_id, &fields),
        );
    }

    let mut machines_in_meta = HashSet::new();
    for doc_id in candidate_machines {
        if session_present(&rows, &doc_id) {
            machines_in_meta.insert(doc_id[MACHINE_DOC_PREFIX.len()..].to_owned());
        }
    }

    Ok((sessions_by_id, machines_in_meta))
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
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "native_doc_read_denied",
            ));
        }
        let Some(account_id) = self.resolve_signed_in_account().await else {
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
                .map_err(|_| PortError::new(PortErrorKind::Forbidden, "native_doc_read_denied"))?;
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

    /// Resolves workspace access for `CLIENT_EXECUTE_ACCESS` while preserving canonical E2EE
    /// custody errors (`e2ee_upgrade_required`, `e2ee_device_revoked`, `e2ee_workspace_locked`,
    /// `ReceiveHalted`) instead of downgrading them to `native_doc_*_denied`.
    async fn resolve_client_workspace_access_mode(
        &self,
        workspace_id: &WorkspaceId,
        access: SessionAccess,
    ) -> PortResult<WorkspaceAccessMode> {
        if self.is_local_only_workspace(workspace_id) {
            return Ok(WorkspaceAccessMode::LocalOnly);
        }
        if self.runtime.is_workspace_receive_halted(workspace_id) {
            let reason = crate::rpc::roost_access::resolve_terminal_receive_halted_reason(
                &self.runtime,
                workspace_id,
            )
            .await;
            return Err(PortError::new(PortErrorKind::Forbidden, reason));
        }
        let is_e2ee = self.runtime.is_workspace_e2ee(workspace_id);
        let is_plain = self.runtime.verified_plain_workspace(workspace_id);
        if !is_e2ee && !is_plain {
            return Err(denied_error(access));
        }
        let Some(account_id) = self.resolve_signed_in_account().await else {
            return Err(denied_error(access));
        };
        if is_e2ee {
            let e2ee = self.runtime.e2ee_engine();
            let write_sealing_blocked = match e2ee.state_v2(workspace_id).await {
                Ok(Some(E2eeStateV2::UpgradeRequired { .. })) => {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_upgrade_required",
                    ));
                }
                Ok(Some(E2eeStateV2::PendingWipe { .. } | E2eeStateV2::Wiped { .. })) => {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_device_revoked",
                    ));
                }
                Ok(Some(
                    E2eeStateV2::Locked { .. }
                    | E2eeStateV2::AwaitingApproval { .. }
                    | E2eeStateV2::LocalDataIncompatible { .. },
                )) => {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_workspace_locked",
                    ));
                }
                Ok(Some(state)) => matches!(
                    state,
                    E2eeStateV2::SealingHeld { .. }
                        | E2eeStateV2::AwaitingKeys { .. }
                        | E2eeStateV2::Unlocked {
                            can_seal_writes: false,
                            ..
                        }
                ),
                Ok(None) => false,
                Err(err) => {
                    let (reason, _, _) =
                        crate::rpc::roost_access::classify_e2ee_error_details(&err);
                    return Err(PortError::new(PortErrorKind::Forbidden, reason));
                }
            };
            let state = e2ee
                .desktop_encrypted_workspace_state(workspace_id)
                .await
                .map_err(|err| {
                    let (reason, _, _) =
                        crate::rpc::roost_access::classify_e2ee_error_details(&err);
                    PortError::new(PortErrorKind::Forbidden, reason)
                })?;
            if state.upgrade_required {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_upgrade_required",
                ));
            }
            let may_write = state.may_write && !self.runtime.workspace_read_only_for(workspace_id);
            if access == SessionAccess::Write {
                if !may_write {
                    return Err(denied_error(SessionAccess::Write));
                }
                if write_sealing_blocked {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_workspace_locked",
                    ));
                }
            }
            return Ok(WorkspaceAccessMode::Encrypted {
                account_id,
                membership_id: state.membership_id,
                may_write,
                upgrade_required: false,
                ledger_head_hex: state.ledger_head_hex,
            });
        }
        let may_write = !self.runtime.workspace_read_only_for(workspace_id);
        if access == SessionAccess::Write && !may_write {
            return Err(denied_error(SessionAccess::Write));
        }
        Ok(WorkspaceAccessMode::PlaintextCloud {
            account_id,
            may_write,
        })
    }

    fn initial_remote_meta_sync_completed(&self, workspace_id: &WorkspaceId) -> bool {
        if self
            .runtime
            .catalog_sync()
            .get_workspace(workspace_id)
            .is_some_and(|coord| coord.has_remote_pulled())
        {
            return true;
        }
        self.access
            .cache
            .lock()
            .cold_meta_synced
            .contains(&workspace_id.0)
    }

    fn mark_cold_meta_synced(&self, workspace_id: &WorkspaceId) {
        self.access
            .cache
            .lock()
            .cold_meta_synced
            .insert(workspace_id.0.clone());
    }

    async fn load_cloud_visibility(
        &self,
        workspace_id: &WorkspaceId,
        account_id: &str,
    ) -> Option<ResolvedVisibility> {
        let now_ms = self.runtime.clock().now_epoch_ms().as_u64();
        let cached = {
            let inner = self.access.cache.lock();
            inner.cloud.get(&workspace_id.0).cloned()
        };
        if let Some(entry) = &cached
            && entry.account_id == account_id
            && now_ms < entry.expires_at_ms
        {
            return Some(entry.visibility.clone());
        }

        let backend = self.runtime.control_backend();
        let port = backend.workspace_visibility()?;
        match port.fetch_workspace_visibility(workspace_id).await {
            Ok(facts) => {
                let visibility =
                    ResolvedVisibility::from_cloud_facts(account_id, &workspace_id.0, &facts);
                let changed = {
                    let mut inner = self.access.cache.lock();
                    if inner.account_id.as_deref() != Some(account_id) {
                        return None;
                    }
                    let prev = inner.cloud.insert(
                        workspace_id.0.clone(),
                        CachedCloudVisibility {
                            account_id: account_id.to_owned(),
                            visibility: visibility.clone(),
                            expires_at_ms: now_ms.saturating_add(VISIBILITY_CACHE_TTL_MS),
                        },
                    );
                    prev.is_some_and(|old| old.visibility != visibility)
                };
                if changed {
                    self.access.notify_change();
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
                Some(visibility)
            }
            Err(err) if is_transient_offline_error(&err) => {
                if let Some(entry) = cached
                    && entry.account_id == account_id
                {
                    return Some(entry.visibility);
                }
                self.runtime
                    .scoped_data_dir()
                    .and_then(|dir| read_persisted_visibility(&dir, account_id, &workspace_id.0))
            }
            Err(_) => {
                self.access.invalidate_workspace(workspace_id);
                None
            }
        }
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
            let inner = self.access.cache.lock();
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

        match self
            .runtime
            .e2ee_engine()
            .desktop_read_machine_sharing_cached(workspace_id, machine_id)
            .await
        {
            Ok(view) => {
                let changed = {
                    let mut inner = self.access.cache.lock();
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
                if changed {
                    self.access.notify_change();
                }
                view
            }
            Err(err) if is_transient_offline_error(&err) => {
                if let Some(entry) = cached
                    && entry.account_id == account_id
                    && entry.ledger_head_hex.as_deref() == ledger_head_hex
                {
                    return entry.view;
                }
                unavailable_sharing_view(machine_id)
            }
            Err(_) => unavailable_sharing_view(machine_id),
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

    pub(super) async fn is_client_session_readable(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<bool> {
        let doc_id = session_doc_id(&SessionId(session_id.to_owned()));
        if !is_native_session_doc_id(&doc_id) {
            return Ok(false);
        }
        match self
            .evaluate_session_access_with_options(
                workspace_id,
                &doc_id,
                SessionAccess::Read,
                CLIENT_EXECUTE_ACCESS,
            )
            .await?
        {
            SessionAuthDecision::Allowed => Ok(true),
            SessionAuthDecision::SessionDenied => Ok(false),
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
        let mode = if opts.require_attached {
            match self.resolve_workspace_access_mode(workspace_id).await {
                Ok(mode) => mode,
                Err(_) => return Err(denied_error(access)),
            }
        } else {
            self.resolve_client_workspace_access_mode(workspace_id, access)
                .await?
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
                let Some(vis) = self.load_cloud_visibility(workspace_id, account_id).await else {
                    return Err(denied_error(access));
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
                    return Err(denied_error(access));
                }
                None
            }
        };

        let ns = if opts.require_attached {
            None
        } else {
            Some(self.runtime.open_namespace(workspace_id).await?)
        };
        let repo = self.runtime.repo_client();
        let mut fields = read_live_meta_doc_or_missing(repo, workspace_id, &session_doc_id).await?;
        if fields.is_none()
            && opts.sync_meta_on_cold_miss
            && !self.runtime.read_only_offline()
            && self.runtime.namespace_has_remote(workspace_id)
            && !self.initial_remote_meta_sync_completed(workspace_id)
            && let Some(ref ns) = ns
        {
            self.sync_meta_room_if_remote(workspace_id, ns).await?;
            self.mark_cold_meta_synced(workspace_id);
            fields = read_live_meta_doc_or_missing(repo, workspace_id, &session_doc_id).await?;
        }
        let Some(fields) = fields else {
            return Ok(SessionAuthDecision::SessionDenied);
        };
        let session_id = session_doc_id[SESSION_DOC_PREFIX.len()..].to_owned();
        if is_private_session(&session_id) {
            return match self
                .authorize_private_session(workspace_id, &mode, &session_id, access)
                .await
            {
                Ok(()) => Ok(SessionAuthDecision::Allowed),
                Err(_) => Ok(SessionAuthDecision::SessionDenied),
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
                    let Some(vis) = self.load_cloud_visibility(workspace_id, account_id).await
                    else {
                        return Err(denied_error(access));
                    };
                    vis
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
                    return Err(denied_error(access));
                }
                Ok(())
            }
        }
    }

    #[cfg(test)]
    pub(super) fn set_meta_sync_timeout_for_test(&self, timeout: Option<std::time::Duration>) {
        *self.access.meta_sync_timeout_override.lock() = timeout;
    }

    async fn sync_meta_room_if_remote(
        &self,
        workspace_id: &WorkspaceId,
        ns: &Namespace,
    ) -> PortResult<()> {
        if !self.runtime.read_only_offline() && self.runtime.namespace_has_remote(workspace_id) {
            crate::commands::session_queue::ensure_local_meta_room(&self.runtime, workspace_id, ns)
                .await?;
            #[cfg(test)]
            let timeout = self
                .access
                .meta_sync_timeout_override
                .lock()
                .unwrap_or_else(|| NamespaceConfig::default().cold_pull_timeout);
            #[cfg(not(test))]
            let timeout = NamespaceConfig::default().cold_pull_timeout;
            let sync_res =
                tokio::time::timeout(timeout, ns.sync_rooms(vec![RoomKey::meta()], None, true))
                    .await
                    .map_err(|_elapsed| {
                        PortError::new(
                            PortErrorKind::Unavailable,
                            "timed out cold-pulling workspace meta room",
                        )
                    })?;
            let report = match sync_res {
                Ok(report) => report,
                Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                    ns.set_receive_halted(true);
                    let reason = crate::rpc::roost_access::resolve_terminal_receive_halted_reason(
                        &self.runtime,
                        workspace_id,
                    )
                    .await;
                    return Err(PortError::new(PortErrorKind::Forbidden, reason));
                }
                Err(err) => {
                    if ns.is_receive_halted()
                        || self.runtime.is_workspace_receive_halted(workspace_id)
                    {
                        let reason =
                            crate::rpc::roost_access::resolve_terminal_receive_halted_reason(
                                &self.runtime,
                                workspace_id,
                            )
                            .await;
                        return Err(PortError::new(PortErrorKind::Forbidden, reason));
                    }
                    return Err(map_client_err(err));
                }
            };
            if ns.is_receive_halted() || self.runtime.is_workspace_receive_halted(workspace_id) {
                let reason = crate::rpc::roost_access::resolve_terminal_receive_halted_reason(
                    &self.runtime,
                    workspace_id,
                )
                .await;
                return Err(PortError::new(PortErrorKind::Forbidden, reason));
            }
            if report.blocked_rooms > 0 {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "workspace meta room sync is blocked; refusing unverified metadata operation",
                ));
            }
            let statuses = ns.remote_status(None).await.map_err(map_client_err)?;
            if let Some(status) =
                crate::session_sync_recovery::find_workspace_remote_status(workspace_id, &statuses)
            {
                if status.paused || status.health == RemoteHealthState::Paused {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        status
                            .last_error
                            .clone()
                            .unwrap_or_else(|| "sync_paused".to_owned()),
                    ));
                }
                if status.health == RemoteHealthState::AuthRequired {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        status
                            .last_error
                            .clone()
                            .unwrap_or_else(|| "sync_auth_required".to_owned()),
                    ));
                }
                if status.health == RemoteHealthState::ProtectionBlocked
                    && status.blocked_rooms.is_empty()
                {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        status
                            .last_error
                            .clone()
                            .unwrap_or_else(|| "e2ee_key_pending".to_owned()),
                    ));
                }
            }
        }
        Ok(())
    }

    async fn read_live_meta_and_workspace_rows(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(Vec<FlockRow>, Vec<FlockRow>)> {
        let ns = self.runtime.open_namespace(workspace_id).await?;
        self.sync_meta_room_if_remote(workspace_id, &ns).await?;
        let repo = self.runtime.repo_client();
        let meta_rows = match scan_flock_room_all(repo, workspace_id, RoomKey::meta()).await {
            Ok(snap) => map_to_flock_rows(&snap.rows),
            Err(err) if err.kind == PortErrorKind::NotFound => Vec::new(),
            Err(err) => return Err(err),
        };
        let ws_room = RoomKey::flock(workspace_flock_id(workspace_id));
        let workspace_rows = match scan_flock_room_all(repo, workspace_id, ws_room).await {
            Ok(snap) => map_to_flock_rows(&snap.rows),
            Err(err) if err.kind == PortErrorKind::NotFound => Vec::new(),
            Err(err) => return Err(err),
        };
        Ok((meta_rows, workspace_rows))
    }

    pub(super) async fn precheck_client_session_create(
        &self,
        workspace_id: &WorkspaceId,
        session_id: Option<&SessionId>,
    ) -> PortResult<WorkspaceAccessMode> {
        #[cfg(test)]
        if let Some(hook) = &self.test_access {
            hook.authorize_workspace_write()?;
            return Ok(WorkspaceAccessMode::LocalOnly);
        }
        let mode = self
            .resolve_client_workspace_access_mode(workspace_id, SessionAccess::Write)
            .await?;
        if matches!(mode, WorkspaceAccessMode::LocalOnly) {
            return Ok(mode);
        }
        if let Some(sid) = session_id {
            if sid.0.trim().is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "session_id must not be empty",
                ));
            }
            let doc_id = session_doc_id(sid);
            if !is_native_session_doc_id(&doc_id) {
                return Err(denied_error(SessionAccess::Write));
            }
            if is_private_session(&sid.0) {
                self.authorize_private_session(workspace_id, &mode, &sid.0, SessionAccess::Write)
                    .await?;
            }
        }
        Ok(mode)
    }

    pub(super) async fn authorize_client_session_create_against_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: Option<&SessionId>,
        payload: &Value,
        existing_fields: Option<&Map<String, Value>>,
    ) -> PortResult<()> {
        let mode = self
            .precheck_client_session_create(workspace_id, session_id)
            .await?;
        if matches!(mode, WorkspaceAccessMode::LocalOnly) {
            return Ok(());
        }
        let sid_str = session_id.map(|s| s.0.clone()).unwrap_or_default();
        if let Some(existing) = existing_fields {
            if !is_private_session(&sid_str) {
                self.authorize_non_private_session_fields(
                    workspace_id,
                    &mode,
                    &sid_str,
                    existing,
                    SessionAccess::Write,
                    CLIENT_EXECUTE_ACCESS,
                    None,
                )
                .await?;
            }
            let mut merged = existing.clone();
            if let Some(obj) = payload.as_object() {
                for (k, v) in obj {
                    if k != "sessionId" && !merged.contains_key(k) {
                        merged.insert(k.clone(), v.clone());
                    }
                }
            }
            return self
                .authorize_non_private_session_fields(
                    workspace_id,
                    &mode,
                    &sid_str,
                    &merged,
                    SessionAccess::Write,
                    CLIENT_EXECUTE_ACCESS,
                    None,
                )
                .await;
        }
        let mut candidate_fields = Map::new();
        if let Some(obj) = payload.as_object() {
            for (k, v) in obj {
                if k != "sessionId" {
                    candidate_fields.insert(k.clone(), v.clone());
                }
            }
        }
        self.authorize_non_private_session_fields(
            workspace_id,
            &mode,
            &sid_str,
            &candidate_fields,
            SessionAccess::Write,
            CLIENT_EXECUTE_ACCESS,
            None,
        )
        .await
    }

    pub(super) async fn authorize_client_session_create(
        &self,
        workspace_id: &WorkspaceId,
        session_id: Option<&SessionId>,
        payload: &Value,
    ) -> PortResult<()> {
        let mode = self
            .precheck_client_session_create(workspace_id, session_id)
            .await?;
        if matches!(mode, WorkspaceAccessMode::LocalOnly) {
            return Ok(());
        }
        let ns = self.runtime.open_namespace(workspace_id).await?;
        self.sync_meta_room_if_remote(workspace_id, &ns).await?;
        let existing = match session_id {
            Some(sid) => {
                let doc_id = session_doc_id(sid);
                read_live_meta_doc_or_missing(self.runtime.repo_client(), workspace_id, &doc_id)
                    .await?
            }
            None => None,
        };
        self.authorize_client_session_create_against_meta(
            workspace_id,
            session_id,
            payload,
            existing.as_ref(),
        )
        .await
    }

    pub(super) async fn authorize_runtime_create_session(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<()> {
        let parsed: CreateSessionParams =
            crate::util::decode_params("createSession", payload.clone())?;
        let sid = parsed
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| SessionId(s.to_owned()));
        let mode = self
            .precheck_client_session_create(workspace_id, sid.as_ref())
            .await?;
        if matches!(mode, WorkspaceAccessMode::LocalOnly) {
            return Ok(());
        }
        let parent_id = parsed
            .parent_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(pid) = parent_id {
            self.authorize_session_with_options(
                workspace_id,
                &session_doc_id(&SessionId(pid.to_owned())),
                SessionAccess::Write,
                CLIENT_EXECUTE_ACCESS,
            )
            .await?;
        }
        if let Some(pcid) = parsed
            .parent_conversation_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            self.authorize_session_with_options(
                workspace_id,
                &session_doc_id(&SessionId(pcid.to_owned())),
                SessionAccess::Read,
                CLIENT_EXECUTE_ACCESS,
            )
            .await?;
        }
        let (meta_rows, workspace_rows) =
            self.read_live_meta_and_workspace_rows(workspace_id).await?;
        if let Some(ref sid) = sid {
            let doc_id = session_doc_id(sid);
            if session_present(&meta_rows, &doc_id) && !is_private_session(&sid.0) {
                let existing = doc_fields_from_meta(&meta_rows, &doc_id);
                self.authorize_non_private_session_fields(
                    workspace_id,
                    &mode,
                    &sid.0,
                    &existing,
                    SessionAccess::Write,
                    CLIENT_EXECUTE_ACCESS,
                    None,
                )
                .await?;
            }
        }
        let tab_owner = parent_id
            .and_then(|pid| lody_mobile_projection::resolve_tab_owner_meta(&meta_rows, pid));
        if let (Some(pid), Some((owner_sid, _))) = (parent_id, tab_owner.as_ref())
            && owner_sid != pid
        {
            self.authorize_session_with_options(
                workspace_id,
                &session_doc_id(&SessionId(owner_sid.clone())),
                SessionAccess::Write,
                CLIENT_EXECUTE_ACCESS,
            )
            .await?;
        }
        let machine_id = parsed.machine_id.trim();
        if machine_id.is_empty() {
            return Ok(());
        }
        let project_obj = if let Some(group_id) = parsed
            .project_id
            .as_deref()
            .map(str::trim)
            .and_then(|id| id.strip_prefix("group:"))
        {
            project_group_launch_meta(&meta_rows, group_id)
                .filter(|m| m.get("machineId").and_then(Value::as_str) == Some(machine_id))
                .and_then(|launch| launch.get("project").filter(|p| p.is_object()).cloned())
        } else if tab_owner.is_none()
            && let Some((owner, local_id)) = parsed
                .project_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.starts_with("github:"))
                .and_then(|id| id.split_once(":local:"))
        {
            if owner == machine_id && !local_id.trim().is_empty() {
                Some(json!({ "kind": "local", "localProjectId": local_id.trim() }))
            } else {
                None
            }
        } else {
            crate::rpc::turns_helpers::resolve_project_object(
                &workspace_rows,
                &meta_rows,
                parsed.project_id.as_deref(),
                parsed.branch.as_deref(),
                parsed.use_worktree,
                tab_owner.as_ref(),
            )
        };
        let mut fields = Map::new();
        fields.insert("machineId".to_owned(), Value::String(machine_id.to_owned()));
        if let Some(proj) = project_obj {
            fields.insert("project".to_owned(), proj);
        }
        let sid_str = sid.as_ref().map_or("", |s| s.0.as_str());
        self.authorize_non_private_session_fields(
            workspace_id,
            &mode,
            sid_str,
            &fields,
            SessionAccess::Write,
            CLIENT_EXECUTE_ACCESS,
            None,
        )
        .await
    }

    pub(super) async fn authorize_runtime_create_tab(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<()> {
        let parsed: CreateTabParams = crate::util::decode_params("createTab", payload.clone())?;
        let sid = parsed
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| SessionId(s.to_owned()));
        let mode = self
            .precheck_client_session_create(workspace_id, sid.as_ref())
            .await?;
        if matches!(mode, WorkspaceAccessMode::LocalOnly) {
            return Ok(());
        }
        let parent_id = parsed.parent_session_id.trim();
        if parent_id.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "parentSessionId must not be empty",
            ));
        }
        self.authorize_session_with_options(
            workspace_id,
            &session_doc_id(&SessionId(parent_id.to_owned())),
            SessionAccess::Write,
            CLIENT_EXECUTE_ACCESS,
        )
        .await?;
        let (meta_rows, _) = self.read_live_meta_and_workspace_rows(workspace_id).await?;
        if let Some((owner_sid, _)) =
            lody_mobile_projection::resolve_tab_owner_meta(&meta_rows, parent_id)
            && owner_sid != parent_id
        {
            self.authorize_session_with_options(
                workspace_id,
                &session_doc_id(&SessionId(owner_sid)),
                SessionAccess::Write,
                CLIENT_EXECUTE_ACCESS,
            )
            .await?;
        }
        if let Some(ref sid) = sid {
            let doc_id = session_doc_id(sid);
            if session_present(&meta_rows, &doc_id) && !is_private_session(&sid.0) {
                let existing = doc_fields_from_meta(&meta_rows, &doc_id);
                self.authorize_non_private_session_fields(
                    workspace_id,
                    &mode,
                    &sid.0,
                    &existing,
                    SessionAccess::Write,
                    CLIENT_EXECUTE_ACCESS,
                    None,
                )
                .await?;
            }
        }
        Ok(())
    }

    pub(super) async fn authorize_machine_and_optional_local_project_read(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        local_project_id: Option<&str>,
    ) -> PortResult<()> {
        #[cfg(test)]
        if self.test_access.is_some() {
            return Ok(());
        }
        let mode = self
            .resolve_client_workspace_access_mode(workspace_id, SessionAccess::Read)
            .await?;
        if matches!(mode, WorkspaceAccessMode::LocalOnly) {
            return Ok(());
        }
        let mut fields = Map::new();
        fields.insert("machineId".to_owned(), Value::String(machine_id.to_owned()));
        if let Some(lp) = local_project_id.filter(|s| !s.trim().is_empty()) {
            fields.insert(
                "project".to_owned(),
                json!({ "kind": "local", "localProjectId": lp.trim() }),
            );
        }
        self.authorize_non_private_session_fields(
            workspace_id,
            &mode,
            "",
            &fields,
            SessionAccess::Read,
            CLIENT_EXECUTE_ACCESS,
            None,
        )
        .await
    }

    pub(super) async fn authorize_status_view_command(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<()> {
        let parsed: StatusViewCommandParams =
            crate::util::decode_params("statusViewCommand", payload.clone())?;
        self.authorize_client_workspace_write(workspace_id).await?;
        let primary_session_id = match &parsed.command {
            StatusViewCommand::CreateSection { .. }
            | StatusViewCommand::RenameSection { .. }
            | StatusViewCommand::DeleteSection { .. }
            | StatusViewCommand::MoveSection { .. } => return Ok(()),
            StatusViewCommand::Snooze { session_id, .. }
            | StatusViewCommand::Settle { session_id, .. }
            | StatusViewCommand::MoveToFocus { session_id, .. }
            | StatusViewCommand::SetPinned { session_id, .. }
            | StatusViewCommand::Move { session_id, .. } => session_id.trim(),
        };
        if primary_session_id.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "sessionId must not be empty",
            ));
        }
        self.authorize_session_with_options(
            workspace_id,
            &session_doc_id(&SessionId(primary_session_id.to_owned())),
            SessionAccess::Write,
            CLIENT_EXECUTE_ACCESS,
        )
        .await?;
        let (meta_rows, workspace_rows) =
            self.read_live_meta_and_workspace_rows(workspace_id).await?;
        let catalog = merge_workspace_catalog(
            &meta_rows,
            &BTreeMap::new(),
            &workspace_rows,
            &[],
            &CatalogLabels::default(),
        );
        let now_ms =
            i64::try_from(self.runtime.clock().now_epoch_ms().as_u64()).unwrap_or(i64::MAX);
        let current_user_id = self.runtime.resolved_user_id().await;
        let planned = plan_status_view_writes_with_scope(
            &catalog.sessions,
            catalog.pin_sections.as_deref().unwrap_or(&[]),
            &parsed.command,
            now_ms,
            parsed.scope,
            current_user_id.as_deref(),
        );
        let mut checked = HashSet::from([primary_session_id.to_owned()]);
        for write in planned {
            if let PlannedStatusViewWrite::MetaField { session_id, .. } = write
                && checked.insert(session_id.clone())
            {
                self.authorize_session_with_options(
                    workspace_id,
                    &session_doc_id(&SessionId(session_id)),
                    SessionAccess::Write,
                    CLIENT_EXECUTE_ACCESS,
                )
                .await?;
            }
        }
        Ok(())
    }

    pub(super) async fn authorize_archive_session(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<()> {
        let parsed: ArchiveSessionParams =
            crate::util::decode_params("archiveSession", payload.clone())?;
        let sid = parsed.session_id.trim();
        if sid.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "sessionId must not be empty",
            ));
        }
        self.authorize_session_with_options(
            workspace_id,
            &session_doc_id(&SessionId(sid.to_owned())),
            SessionAccess::Write,
            CLIENT_EXECUTE_ACCESS,
        )
        .await?;
        if !parsed.archived {
            return Ok(());
        }
        let (meta_rows, _) = self.read_live_meta_and_workspace_rows(workspace_id).await?;
        for target_id in lifecycle_session_ids(&meta_rows, sid) {
            if target_id != sid {
                self.authorize_session_with_options(
                    workspace_id,
                    &session_doc_id(&SessionId(target_id)),
                    SessionAccess::Write,
                    CLIENT_EXECUTE_ACCESS,
                )
                .await?;
            }
        }
        Ok(())
    }

    pub(super) async fn readable_session_pr_urls(
        &self,
        workspace_id: &WorkspaceId,
        opts: AccessCheckOptions,
    ) -> PortResult<HashSet<String>> {
        let readable = self
            .readable_session_ids_with_options(workspace_id, opts)
            .await?;
        if readable.is_empty() {
            return Ok(HashSet::new());
        }
        let meta_rows =
            match scan_flock_room_all(self.runtime.repo_client(), workspace_id, RoomKey::meta())
                .await
            {
                Ok(snap) => map_to_flock_rows(&snap.rows),
                Err(err) if err.kind == PortErrorKind::NotFound => return Ok(HashSet::new()),
                Err(err) => return Err(err),
            };
        let catalog = merge_workspace_catalog(
            &meta_rows,
            &BTreeMap::new(),
            &[],
            &[],
            &CatalogLabels::default(),
        );
        let mut urls = HashSet::new();
        for session in &catalog.sessions {
            if readable.contains(&session.id) {
                for pr in &session.pull_requests {
                    urls.insert(pr.url.clone());
                }
            }
        }
        Ok(urls)
    }

    async fn readable_session_ids_strict_for_client(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<HashSet<String>> {
        #[cfg(test)]
        if let Some(hook) = &self.test_access {
            return Ok(hook.readable_session_ids());
        }
        let mode = self
            .resolve_client_workspace_access_mode(workspace_id, SessionAccess::Read)
            .await?;
        drop(self.runtime.open_namespace(workspace_id).await?);
        let (sessions_by_id, machines_in_meta) =
            match scan_all_meta_sessions_and_machines(self.runtime.repo_client(), workspace_id)
                .await
            {
                Ok(res) => res,
                Err(err) if err.kind == PortErrorKind::NotFound => return Ok(HashSet::new()),
                Err(err) => return Err(err),
            };
        let sessions: Vec<SessionMachineRecord> = sessions_by_id.values().cloned().collect();
        if sessions.is_empty() {
            return Ok(HashSet::new());
        }
        self.filter_readable_sessions_for_mode(
            workspace_id,
            mode,
            &sessions,
            &sessions_by_id,
            &machines_in_meta,
            CLIENT_EXECUTE_ACCESS,
            true,
        )
        .await
    }

    pub(super) async fn filter_workspace_status_session_count(
        &self,
        workspace_id: &WorkspaceId,
        current_count: u64,
    ) -> Option<u64> {
        if current_count == 0 {
            return Some(0);
        }
        let Ok(readable) = self
            .readable_session_ids_strict_for_client(workspace_id)
            .await
        else {
            return None;
        };
        Some(
            match self.runtime.catalog_sync().get_workspace(workspace_id) {
                Some(coord) => coord
                    .legacy_catalog_snapshot()
                    .sessions
                    .iter()
                    .filter(|s| readable.contains(&s.id))
                    .count() as u64,
                None => readable.len() as u64,
            },
        )
    }

    pub(super) async fn authorize_existing_session_if_present(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        access: SessionAccess,
    ) -> PortResult<()> {
        let trimmed = session_id.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let doc_id = session_doc_id(&SessionId(trimmed.to_owned()));
        if !is_native_session_doc_id(&doc_id) {
            return Err(denied_error(access));
        }
        #[cfg(test)]
        if let Some(hook) = &self.test_access {
            return hook.authorize_session(&doc_id, access);
        }
        let mode = self
            .resolve_client_workspace_access_mode(workspace_id, access)
            .await?;
        if matches!(mode, WorkspaceAccessMode::LocalOnly) {
            return Ok(());
        }
        if is_private_session(trimmed) {
            return self
                .authorize_private_session(workspace_id, &mode, trimmed, access)
                .await;
        }
        let ns = self.runtime.open_namespace(workspace_id).await?;
        self.sync_meta_room_if_remote(workspace_id, &ns).await?;
        if let Some(existing) =
            read_live_meta_doc_or_missing(self.runtime.repo_client(), workspace_id, &doc_id).await?
        {
            return self
                .authorize_non_private_session_fields(
                    workspace_id,
                    &mode,
                    trimmed,
                    &existing,
                    access,
                    CLIENT_EXECUTE_ACCESS,
                    None,
                )
                .await;
        }
        Ok(())
    }

    pub(super) async fn authorize_private_session_if_private(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        access: SessionAccess,
    ) -> PortResult<()> {
        if !is_private_session(session_id) {
            return Ok(());
        }
        #[cfg(test)]
        if let Some(hook) = &self.test_access {
            return hook.authorize_session(&format!("{SESSION_DOC_PREFIX}{session_id}"), access);
        }
        let mode = self
            .resolve_client_workspace_access_mode(workspace_id, access)
            .await?;
        if matches!(mode, WorkspaceAccessMode::LocalOnly) {
            return Ok(());
        }
        self.authorize_private_session(workspace_id, &mode, session_id, access)
            .await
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
        let (sessions_by_id, machines_in_meta) =
            match scan_all_meta_sessions_and_machines(self.runtime.repo_client(), workspace_id)
                .await
            {
                Ok(res) => res,
                Err(err) if err.kind == PortErrorKind::NotFound => return Ok(HashSet::new()),
                Err(err) => return Err(err),
            };
        let sessions: Vec<SessionMachineRecord> = sessions_by_id.values().cloned().collect();
        self.filter_readable_sessions_with_options(
            workspace_id,
            &sessions,
            &sessions_by_id,
            &machines_in_meta,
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
                let Some(vis) = self.load_cloud_visibility(workspace_id, &account_id).await else {
                    if fail_on_unavailable {
                        return Err(PortError::new(
                            PortErrorKind::Unavailable,
                            "cloud_visibility_unavailable",
                        ));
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

        let mut allowed = HashSet::new();
        for session in sessions {
            let Some(id) = session.id.as_deref().filter(|s| !s.is_empty()) else {
                continue;
            };
            if is_private_session(id) {
                if member.is_some() && private_session_owner(id) == member.as_deref() {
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
                if is_imported_into_workspace(session, Some(&workspace_id.0), Some(&account_id))
                    || owner.is_none()
                    || owner == Some(account_id.as_str())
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
                    current_user_id: Some(&account_id),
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
        Ok(allowed)
    }

    /// Fails unless the account may read workspace-level content without requiring
    /// `desktopWorkspace.available` on this window.
    pub async fn authorize_client_workspace_read(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        #[cfg(test)]
        if self.test_access.is_some() {
            return Ok(());
        }
        drop(
            self.resolve_client_workspace_access_mode(workspace_id, SessionAccess::Read)
                .await?,
        );
        Ok(())
    }

    /// Fails unless the account's workspace role may write shared content without requiring
    /// `desktopWorkspace.available` on this window.
    pub async fn authorize_client_workspace_write(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        self.authorize_workspace_write_with_options(workspace_id, false)
            .await
    }

    /// Fails unless the account's workspace role may write shared content.
    pub(super) async fn authorize_workspace_write(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        self.authorize_workspace_write_with_options(workspace_id, true)
            .await
    }

    async fn authorize_workspace_write_with_options(
        &self,
        workspace_id: &WorkspaceId,
        require_attached: bool,
    ) -> PortResult<()> {
        #[cfg(test)]
        if let Some(hook) = &self.test_access {
            if require_attached {
                self.require_attached(workspace_id)?;
            }
            return hook.authorize_workspace_write();
        }
        if require_attached {
            self.require_attached(workspace_id)?;
        }
        if !require_attached {
            drop(
                self.resolve_client_workspace_access_mode(workspace_id, SessionAccess::Write)
                    .await?,
            );
            return Ok(());
        }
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
