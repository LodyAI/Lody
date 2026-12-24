//! Background backfill of local session files and images to cloud storage so
//! other devices can open attachments when this machine is offline.
//!
//! Mirrors TS `apps/cli/src/lib/session-file-backfill.ts`,
//! `apps/cli/src/lib/machine-runtime.ts` (`scanAndBackfillLocalSessionFiles`,
//! `enableRemoteBackfillAndScan`), and `apps/cli/src/lib/message-handler.ts`
//! (`enqueueLocalImageBackfill`, `enqueueSessionFileBackfill`,
//! `backfillSessionFileOnce`).

use crate::DaemonDependencies;
use crate::remote_sync_runner::is_cloud_workspace_id;
use crate::session_history_sink::RoostMutatedCallback;
use lody_ports::{
    DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation, PortError,
    PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

pub(crate) const SESSION_FILE_BACKFILL_BASE_DELAY_MS: u64 = 2_000;
pub(crate) const SESSION_FILE_BACKFILL_MAX_DELAY_MS: u64 = 5 * 60_000;
pub(crate) const SESSION_FILE_BACKFILL_MAX_ATTEMPTS: u32 = 8;
const MAX_CONCURRENT_BACKFILL_UPLOADS: usize = 3;

/// Fails closed unless the workspace security mode is explicitly known to be
/// `Plaintext` (`Some(false)`) or `Encrypted` (`Some(true)`). `Unknown` or read
/// errors return `None` so an encrypted workspace can never be uploaded plaintext.
pub(crate) fn resolve_backfill_encryption_mode(
    mode: PortResult<WorkspaceSecurityMode>,
) -> Option<bool> {
    match mode {
        Ok(WorkspaceSecurityMode::Plaintext) => Some(false),
        Ok(WorkspaceSecurityMode::Encrypted { .. }) => Some(true),
        Ok(WorkspaceSecurityMode::Unknown) | Err(_) => None,
    }
}

/// Exponential backoff with cap matching TS `sessionFileBackfillDelayMs`.
pub(crate) fn session_file_backfill_delay_ms(attempt: u32) -> u64 {
    let shift = attempt.saturating_sub(1).min(20);
    let factor = 1u64.checked_shl(shift).unwrap_or(u64::MAX);
    SESSION_FILE_BACKFILL_BASE_DELAY_MS
        .saturating_mul(factor)
        .min(SESSION_FILE_BACKFILL_MAX_DELAY_MS)
}

#[derive(Clone)]
pub(crate) struct BackfillContext {
    pub deps: Arc<DaemonDependencies>,
    pub data_plane: Arc<dyn DataPlaneSyncPort>,
    pub local_e2ee_control: Arc<RwLock<Option<Arc<dyn crate::LocalE2eeControlPort>>>>,
    pub push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    pub roost_mutated: Arc<RwLock<Option<RoostMutatedCallback>>>,
    pub session_files_root: PathBuf,
    pub workspace_id: WorkspaceId,
    pub workspace_encrypted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileBackfillReceipt {
    relay_file_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    encryption: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImageBackfillReceipt {
    image_id: String,
    local_image_id: String,
    transport: String,
    size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
}

struct WorkspaceBackfillState {
    generation: u64,
    cancel: CancellationToken,
    ctx: BackfillContext,
    in_flight_files: BTreeSet<(String, String)>,
    in_flight_images: BTreeSet<(String, String)>,
    completed_images: BTreeSet<(String, String)>,
}

/// Manages non-blocking background attachment backfill across cloud workspaces.
pub(crate) struct AttachmentBackfillCoordinator {
    workspaces: Arc<Mutex<BTreeMap<String, WorkspaceBackfillState>>>,
    next_generation: Arc<Mutex<u64>>,
    upload_semaphore: Arc<Semaphore>,
}

impl AttachmentBackfillCoordinator {
    pub(crate) fn new() -> Self {
        Self {
            workspaces: Arc::new(Mutex::new(BTreeMap::new())),
            next_generation: Arc::new(Mutex::new(1)),
            upload_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_BACKFILL_UPLOADS)),
        }
    }

    /// Enables background backfill for a cloud workspace and spawns a non-blocking
    /// scan of pending local file/image blobs on disk. Local-only workspaces are ignored.
    pub(crate) fn enable_workspace(&self, ctx: BackfillContext) {
        if !is_cloud_workspace_id(&ctx.workspace_id) {
            return;
        }
        let ws_key = ctx.workspace_id.0.clone();
        let generation = {
            let mut g = self.next_generation.lock();
            let current = *g;
            *g = g.saturating_add(1);
            current
        };
        let cancel = CancellationToken::new();
        {
            let mut map = self.workspaces.lock();
            let prev_completed = map
                .get(&ws_key)
                .map(|st| st.completed_images.clone())
                .unwrap_or_default();
            if let Some(prev) = map.insert(
                ws_key.clone(),
                WorkspaceBackfillState {
                    generation,
                    cancel: cancel.clone(),
                    ctx: ctx.clone(),
                    in_flight_files: BTreeSet::new(),
                    in_flight_images: BTreeSet::new(),
                    completed_images: prev_completed,
                },
            ) {
                prev.cancel.cancel();
            }
        }
        let workspaces = Arc::clone(&self.workspaces);
        let semaphore = Arc::clone(&self.upload_semaphore);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            drop(handle.spawn(async move {
                scan_and_enqueue_workspace(
                    workspaces, semaphore, ws_key, generation, cancel, ctx, None,
                )
                .await;
            }));
        }
    }

    /// Triggers a non-blocking scan for a single session if its workspace is enabled.
    pub(crate) fn enqueue_session_scan(&self, workspace_id: &WorkspaceId, session_id: &str) {
        if !is_cloud_workspace_id(workspace_id) {
            return;
        }
        let snapshot = {
            let map = self.workspaces.lock();
            map.get(&workspace_id.0)
                .map(|st| (st.generation, st.cancel.clone(), st.ctx.clone()))
        };
        let Some((generation, cancel, ctx)) = snapshot else {
            return;
        };
        if cancel.is_cancelled() {
            return;
        }
        let workspaces = Arc::clone(&self.workspaces);
        let semaphore = Arc::clone(&self.upload_semaphore);
        let ws_key = workspace_id.0.clone();
        let sid = session_id.to_string();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            drop(handle.spawn(async move {
                scan_and_enqueue_workspace(
                    workspaces,
                    semaphore,
                    ws_key,
                    generation,
                    cancel,
                    ctx,
                    Some(sid),
                )
                .await;
            }));
        }
    }

    /// Disables backfill for a workspace, cancelling any in-flight tasks so they
    /// cannot commit receipts or flip history after detach/revocation.
    pub(crate) fn disable_workspace(&self, workspace_id: &WorkspaceId) {
        let removed = self.workspaces.lock().remove(&workspace_id.0);
        if let Some(st) = removed {
            st.cancel.cancel();
        }
    }

    /// Cancels all active workspace backfill tasks (used on logout / shutdown).
    pub(crate) fn disable_all(&self) {
        let mut map = self.workspaces.lock();
        for (_, st) in std::mem::take(&mut *map) {
            st.cancel.cancel();
        }
    }
}

fn is_generation_active(
    workspaces: &Arc<Mutex<BTreeMap<String, WorkspaceBackfillState>>>,
    ws_key: &str,
    generation: u64,
    cancel: &CancellationToken,
) -> bool {
    if cancel.is_cancelled() {
        return false;
    }
    workspaces
        .lock()
        .get(ws_key)
        .is_some_and(|st| st.generation == generation)
}

async fn scan_and_enqueue_workspace(
    workspaces: Arc<Mutex<BTreeMap<String, WorkspaceBackfillState>>>,
    semaphore: Arc<Semaphore>,
    ws_key: String,
    generation: u64,
    cancel: CancellationToken,
    ctx: BackfillContext,
    only_session_id: Option<String>,
) {
    if !is_generation_active(&workspaces, &ws_key, generation, &cancel) {
        return;
    }
    let root = ctx.session_files_root.clone();
    let scan_images = !ctx.workspace_encrypted && has_cloud_uploader(&ctx);
    let (pending_files, pending_images) = tokio::task::spawn_blocking(move || {
        scan_pending_blobs_on_disk(&root, only_session_id.as_deref(), scan_images)
    })
    .await
    .unwrap_or_default();

    if !is_generation_active(&workspaces, &ws_key, generation, &cancel) {
        return;
    }

    // Group pending blobs by session so each session's history + mq is read once per pass.
    type SessionPending = (Vec<(String, PathBuf)>, Vec<(String, PathBuf)>);
    let mut by_session: BTreeMap<String, SessionPending> = BTreeMap::new();
    for (sid, fid, path) in pending_files {
        by_session.entry(sid).or_default().0.push((fid, path));
    }
    if scan_images {
        for (sid, iid, path) in pending_images {
            let already_done = workspaces
                .lock()
                .get(&ws_key)
                .is_some_and(|st| st.completed_images.contains(&(sid.clone(), iid.clone())));
            if !already_done {
                by_session.entry(sid).or_default().1.push((iid, path));
            }
        }
    }

    for (session_id, (sess_files, sess_images)) in by_session {
        if !is_generation_active(&workspaces, &ws_key, generation, &cancel) {
            return;
        }
        let ctx_read = ctx.clone();
        let sid_read = session_id.clone();
        let snapshot = tokio::task::spawn_blocking(move || {
            let meta = ctx_read
                .data_plane
                .read_session_meta_entry(&ctx_read.workspace_id, &sid_read)
                .ok()
                .flatten()?;
            if meta.is_deleted || meta.is_archived {
                return None;
            }
            let is_roost = meta.history_backend.as_deref() == Some("roost");
            let entries = read_history_entries(&ctx_read, &sid_read, is_roost).ok()?;
            let mq_entries = ctx_read
                .data_plane
                .read_loro_session_mq_entries(&ctx_read.workspace_id, &sid_read)
                .unwrap_or_default();
            Some((entries, mq_entries))
        })
        .await
        .ok()
        .flatten();
        let Some((entries, mq_entries)) = snapshot else {
            continue;
        };

        for (file_id, blob_path) in sess_files {
            let referenced =
                find_referenced_local_file(&entries, &file_id, &ctx.deps.machine_id.0).is_some();
            if !referenced {
                let has_receipt = file_receipt_path(&blob_path).is_file();
                if !has_receipt
                    || has_queued_file_reference(&mq_entries, &file_id, &ctx.deps.machine_id.0)
                {
                    continue;
                }
            }
            let should_spawn = {
                let mut map = workspaces.lock();
                let Some(st) = map.get_mut(&ws_key) else {
                    return;
                };
                if st.generation != generation {
                    return;
                }
                st.in_flight_files
                    .insert((session_id.clone(), file_id.clone()))
            };
            if !should_spawn {
                continue;
            }
            let workspaces_c = Arc::clone(&workspaces);
            let sem_c = Arc::clone(&semaphore);
            let ws_key_c = ws_key.clone();
            let cancel_c = cancel.clone();
            let ctx_c = ctx.clone();
            let sid_c = session_id.clone();
            drop(tokio::spawn(async move {
                run_file_backfill_loop(
                    Arc::clone(&workspaces_c),
                    sem_c,
                    &ws_key_c,
                    generation,
                    &cancel_c,
                    &ctx_c,
                    &sid_c,
                    &file_id,
                    &blob_path,
                )
                .await;
                if let Some(st) = workspaces_c.lock().get_mut(&ws_key_c) {
                    st.in_flight_files.remove(&(sid_c, file_id));
                }
            }));
        }

        for (local_image_id, image_path) in sess_images {
            let referenced = find_referenced_local_image(
                &entries,
                &mq_entries,
                &local_image_id,
                &ctx.deps.machine_id.0,
            )
            .is_some();
            if !referenced {
                if image_receipt_path(&image_path).is_file()
                    && let Some(st) = workspaces.lock().get_mut(&ws_key)
                {
                    st.completed_images
                        .insert((session_id.clone(), local_image_id));
                }
                continue;
            }
            let should_spawn = {
                let mut map = workspaces.lock();
                let Some(st) = map.get_mut(&ws_key) else {
                    return;
                };
                if st.generation != generation {
                    return;
                }
                st.in_flight_images
                    .insert((session_id.clone(), local_image_id.clone()))
            };
            if !should_spawn {
                continue;
            }
            let workspaces_c = Arc::clone(&workspaces);
            let sem_c = Arc::clone(&semaphore);
            let ws_key_c = ws_key.clone();
            let cancel_c = cancel.clone();
            let ctx_c = ctx.clone();
            let sid_c = session_id.clone();
            drop(tokio::spawn(async move {
                let succeeded = run_image_backfill_loop(
                    Arc::clone(&workspaces_c),
                    sem_c,
                    &ws_key_c,
                    generation,
                    &cancel_c,
                    &ctx_c,
                    &sid_c,
                    &local_image_id,
                    &image_path,
                )
                .await;
                if let Some(st) = workspaces_c.lock().get_mut(&ws_key_c) {
                    st.in_flight_images
                        .remove(&(sid_c.clone(), local_image_id.clone()));
                    if succeeded {
                        st.completed_images.insert((sid_c, local_image_id));
                    }
                }
            }));
        }
    }
}

fn has_cloud_uploader(ctx: &BackfillContext) -> bool {
    ctx.deps
        .backend
        .as_ref()
        .and_then(|b| b.cloud_attachment_upload())
        .is_some()
}

type DiskScanResult = (
    Vec<(String, String, PathBuf)>,
    Vec<(String, String, PathBuf)>,
);

fn scan_pending_blobs_on_disk(
    session_files_root: &Path,
    only_session_id: Option<&str>,
    include_images: bool,
) -> DiskScanResult {
    let mut files = Vec::new();
    let mut images = Vec::new();
    let session_dirs: Vec<(String, PathBuf)> = match only_session_id {
        Some(sid) => vec![(sid.to_string(), session_files_root.join(sid))],
        None => match fs::read_dir(session_files_root) {
            Ok(rd) => rd
                .flatten()
                .filter_map(|ent| {
                    let ft = ent.file_type().ok()?;
                    if !ft.is_dir() {
                        return None;
                    }
                    let name = ent.file_name().to_str()?.to_string();
                    if name.is_empty() || name.starts_with('.') {
                        return None;
                    }
                    Some((name, ent.path()))
                })
                .collect(),
            Err(_) => return (files, images),
        },
    };

    for (sid, sdir) in session_dirs {
        let files_dir = sdir.join("files");
        if let Ok(rd) = fs::read_dir(&files_dir) {
            for ent in rd.flatten() {
                if !ent.file_type().is_ok_and(|ft| ft.is_file()) {
                    continue;
                }
                let Some(name) = ent.file_name().to_str().map(ToOwned::to_owned) else {
                    continue;
                };
                if name.starts_with('.')
                    || name.ends_with(".part")
                    || name.ends_with(".r2meta")
                    || name.ends_with(".tmp")
                {
                    continue;
                }
                files.push((sid.clone(), name, ent.path()));
            }
        }
        if include_images {
            let images_dir = sdir.join("images");
            if let Ok(rd) = fs::read_dir(&images_dir) {
                for ent in rd.flatten() {
                    if !ent.file_type().is_ok_and(|ft| ft.is_file()) {
                        continue;
                    }
                    let Some(name) = ent.file_name().to_str().map(ToOwned::to_owned) else {
                        continue;
                    };
                    if name.starts_with('.')
                        || name.ends_with(".part")
                        || name.ends_with(".imagereceipt")
                        || name.ends_with(".tmp")
                    {
                        continue;
                    }
                    let path = ent.path();
                    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                        continue;
                    };
                    if stem.is_empty() {
                        continue;
                    }
                    images.push((sid.clone(), stem.to_string(), path));
                }
            }
        }
    }
    (files, images)
}

#[allow(clippy::too_many_arguments)]
async fn run_file_backfill_loop(
    workspaces: Arc<Mutex<BTreeMap<String, WorkspaceBackfillState>>>,
    semaphore: Arc<Semaphore>,
    ws_key: &str,
    generation: u64,
    cancel: &CancellationToken,
    ctx: &BackfillContext,
    session_id: &str,
    file_id: &str,
    blob_path: &Path,
) {
    for attempt in 1..=SESSION_FILE_BACKFILL_MAX_ATTEMPTS {
        if !is_generation_active(&workspaces, ws_key, generation, cancel) {
            return;
        }
        if !blob_path.is_file() {
            return;
        }
        let _permit = tokio::select! {
            _ = cancel.cancelled() => return,
            p = Arc::clone(&semaphore).acquire_owned() => match p {
                Ok(p) => p,
                Err(_) => return,
            }
        };
        if !is_generation_active(&workspaces, ws_key, generation, cancel) {
            return;
        }
        let ctx_c = ctx.clone();
        let ws_c = Arc::clone(&workspaces);
        let ws_key_c = ws_key.to_string();
        let cancel_c = cancel.clone();
        let sid = session_id.to_string();
        let fid = file_id.to_string();
        let path = blob_path.to_path_buf();
        let res = tokio::task::spawn_blocking(move || {
            backfill_session_file_once(
                &ctx_c, &ws_c, &ws_key_c, generation, &cancel_c, &sid, &fid, &path,
            )
        })
        .await;
        drop(_permit);
        match res {
            Ok(Ok(())) => return,
            Ok(Err(err)) => {
                if !is_generation_active(&workspaces, ws_key, generation, cancel) {
                    return;
                }
                lody_telemetry::tracing::debug!(
                    workspace_id = %ctx.workspace_id.0,
                    session_id = %session_id,
                    file_id = %file_id,
                    attempt,
                    error = %err,
                    "attachment_backfill.file_attempt_failed"
                );
                if attempt >= SESSION_FILE_BACKFILL_MAX_ATTEMPTS {
                    return;
                }
                let delay = Duration::from_millis(session_file_backfill_delay_ms(attempt));
                tokio::select! {
                    _ = cancel.cancelled() => return,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
            Err(_) => return,
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_image_backfill_loop(
    workspaces: Arc<Mutex<BTreeMap<String, WorkspaceBackfillState>>>,
    semaphore: Arc<Semaphore>,
    ws_key: &str,
    generation: u64,
    cancel: &CancellationToken,
    ctx: &BackfillContext,
    session_id: &str,
    local_image_id: &str,
    image_path: &Path,
) -> bool {
    for attempt in 1..=SESSION_FILE_BACKFILL_MAX_ATTEMPTS {
        if !is_generation_active(&workspaces, ws_key, generation, cancel) {
            return false;
        }
        if !image_path.is_file() {
            return true;
        }
        let _permit = tokio::select! {
            _ = cancel.cancelled() => return false,
            p = Arc::clone(&semaphore).acquire_owned() => match p {
                Ok(p) => p,
                Err(_) => return false,
            }
        };
        if !is_generation_active(&workspaces, ws_key, generation, cancel) {
            return false;
        }
        let ctx_c = ctx.clone();
        let ws_c = Arc::clone(&workspaces);
        let ws_key_c = ws_key.to_string();
        let cancel_c = cancel.clone();
        let sid = session_id.to_string();
        let iid = local_image_id.to_string();
        let path = image_path.to_path_buf();
        let res = tokio::task::spawn_blocking(move || {
            backfill_session_image_once(
                &ctx_c, &ws_c, &ws_key_c, generation, &cancel_c, &sid, &iid, &path,
            )
        })
        .await;
        drop(_permit);
        match res {
            Ok(Ok(())) => return true,
            Ok(Err(err)) => {
                if !is_generation_active(&workspaces, ws_key, generation, cancel) {
                    return false;
                }
                lody_telemetry::tracing::debug!(
                    workspace_id = %ctx.workspace_id.0,
                    session_id = %session_id,
                    local_image_id = %local_image_id,
                    attempt,
                    error = %err,
                    "attachment_backfill.image_attempt_failed"
                );
                if attempt >= SESSION_FILE_BACKFILL_MAX_ATTEMPTS {
                    return false;
                }
                let delay = Duration::from_millis(session_file_backfill_delay_ms(attempt));
                tokio::select! {
                    _ = cancel.cancelled() => return false,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
            Err(_) => return false,
        }
    }
    false
}

fn file_receipt_path(blob_path: &Path) -> PathBuf {
    let mut os = blob_path.as_os_str().to_os_string();
    os.push(".r2meta");
    PathBuf::from(os)
}

fn image_receipt_path(image_path: &Path) -> PathBuf {
    let mut os = image_path.as_os_str().to_os_string();
    os.push(".imagereceipt");
    PathBuf::from(os)
}

fn read_file_receipt(blob_path: &Path) -> PortResult<Option<FileBackfillReceipt>> {
    let path = file_receipt_path(blob_path);
    let raw = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(PortError::new(PortErrorKind::Internal, err.to_string())),
    };
    let parsed: FileBackfillReceipt = serde_json::from_str(&raw).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid backfill receipt: {err}"),
        )
    })?;
    if parsed.relay_file_id.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid attachment backfill receipt: empty relayFileId",
        ));
    }
    Ok(Some(parsed))
}

fn write_json_atomic_0600<T: Serialize>(path: &Path, value: &T) -> PortResult<()> {
    let bytes = serde_json::to_vec(value)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    let mut tmp_os = path.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let tmp = PathBuf::from(tmp_os);
    fs::write(&tmp, &bytes)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    }
    fs::rename(&tmp, path)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    Ok(())
}

fn read_image_receipt(
    image_path: &Path,
    expected_local_image_id: &str,
) -> PortResult<Option<ImageBackfillReceipt>> {
    let path = image_receipt_path(image_path);
    let raw = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(PortError::new(PortErrorKind::Internal, err.to_string())),
    };
    let parsed: ImageBackfillReceipt = serde_json::from_str(&raw).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid image receipt: {err}"),
        )
    })?;
    if parsed.transport != "r2" || parsed.local_image_id != expected_local_image_id {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid image upload receipt",
        ));
    }
    Ok(Some(parsed))
}

struct ReferencedLocalFile {
    file_name: String,
    mime_type: String,
}

fn read_history_entries(
    ctx: &BackfillContext,
    session_id: &str,
    is_roost: bool,
) -> PortResult<Vec<Value>> {
    if is_roost {
        ctx.data_plane
            .roost_read_raw_entries(&ctx.workspace_id, session_id)
    } else {
        ctx.data_plane
            .read_loro_session_history_entries(&ctx.workspace_id, session_id)
    }
}

fn find_referenced_local_file(
    entries: &[Value],
    file_id: &str,
    machine_id: &str,
) -> Option<ReferencedLocalFile> {
    let check_block = |item: &Value| -> Option<ReferencedLocalFile> {
        let obj = item.as_object()?;
        if obj.get("type").and_then(Value::as_str) != Some("file")
            || obj.get("fileId").and_then(Value::as_str) != Some(file_id)
            || obj.get("transport").and_then(Value::as_str) != Some("local")
        {
            return None;
        }
        if let Some(mid) = obj.get("machineId").and_then(Value::as_str)
            && !mid.is_empty()
            && mid != machine_id
        {
            return None;
        }
        let file_name = obj
            .get("fileName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("file")
            .to_string();
        let mime_type = obj
            .get("mimeType")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("application/octet-stream")
            .to_string();
        Some(ReferencedLocalFile {
            file_name,
            mime_type,
        })
    };

    // Match TS `file-backfilled`: inspect `entry.items` ONLY (never `inputConfig`).
    for entry in entries {
        if let Some(items) = entry.get("items").and_then(Value::as_array) {
            for item in items {
                if let Some(found) = check_block(item) {
                    return Some(found);
                }
            }
        }
    }
    None
}

fn has_queued_file_reference(mq_entries: &[Value], file_id: &str, machine_id: &str) -> bool {
    for row in mq_entries {
        let Some(blocks) = row
            .pointer("/acpSessionConfig/inputBlocks")
            .and_then(Value::as_array)
        else {
            continue;
        };
        for item in blocks {
            let Some(obj) = item.as_object() else {
                continue;
            };
            if obj.get("type").and_then(Value::as_str) == Some("file")
                && obj.get("fileId").and_then(Value::as_str) == Some(file_id)
                && obj.get("transport").and_then(Value::as_str) == Some("local")
                && obj
                    .get("machineId")
                    .and_then(Value::as_str)
                    .is_none_or(|m| m.is_empty() || m == machine_id)
            {
                return true;
            }
        }
    }
    false
}

struct ReferencedLocalImage {
    mime_type: String,
}

fn find_referenced_local_image(
    entries: &[Value],
    mq_entries: &[Value],
    local_image_id: &str,
    machine_id: &str,
) -> Option<ReferencedLocalImage> {
    let check_img = |obj: &serde_json::Map<String, Value>| -> Option<ReferencedLocalImage> {
        if obj.get("transport").and_then(Value::as_str) != Some("local")
            || obj.get("localImageId").and_then(Value::as_str) != Some(local_image_id)
            || obj.get("machineId").and_then(Value::as_str) != Some(machine_id)
        {
            return None;
        }
        let mime_type = obj
            .get("mimeType")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("image/png")
            .to_string();
        Some(ReferencedLocalImage { mime_type })
    };
    let check_blocks = |blocks: &[Value]| -> Option<ReferencedLocalImage> {
        for item in blocks {
            let Some(obj) = item.as_object() else {
                continue;
            };
            match obj.get("type").and_then(Value::as_str) {
                Some("image") => {
                    if let Some(found) = check_img(obj) {
                        return Some(found);
                    }
                }
                Some("image_group") => {
                    if let Some(imgs) = obj.get("images").and_then(Value::as_array) {
                        for img in imgs {
                            if let Some(img_obj) = img.as_object()
                                && let Some(found) = check_img(img_obj)
                            {
                                return Some(found);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        None
    };

    for entry in entries {
        if let Some(items) = entry.get("items").and_then(Value::as_array)
            && let Some(found) = check_blocks(items)
        {
            return Some(found);
        }
        if let Some(blocks) = entry
            .pointer("/inputConfig/inputBlocks")
            .and_then(Value::as_array)
            && let Some(found) = check_blocks(blocks)
        {
            return Some(found);
        }
    }
    for row in mq_entries {
        if let Some(blocks) = row
            .pointer("/acpSessionConfig/inputBlocks")
            .and_then(Value::as_array)
            && let Some(found) = check_blocks(blocks)
        {
            return Some(found);
        }
    }
    None
}

fn check_not_superseded(
    workspaces: &Arc<Mutex<BTreeMap<String, WorkspaceBackfillState>>>,
    ws_key: &str,
    generation: u64,
    cancel: &CancellationToken,
) -> PortResult<()> {
    if !is_generation_active(workspaces, ws_key, generation, cancel) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "remote_backfill_superseded",
        ));
    }
    Ok(())
}

fn cleanup_backfilled_file_blob(blob_path: &Path) {
    for path in [blob_path.to_path_buf(), file_receipt_path(blob_path)] {
        if let Err(err) = fs::remove_file(&path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            lody_telemetry::tracing::debug!(
                path = %path.display(),
                error = %err,
                "attachment_backfill.cleanup_remove_failed"
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn backfill_session_file_once(
    ctx: &BackfillContext,
    workspaces: &Arc<Mutex<BTreeMap<String, WorkspaceBackfillState>>>,
    ws_key: &str,
    generation: u64,
    cancel: &CancellationToken,
    session_id: &str,
    file_id: &str,
    blob_path: &Path,
) -> PortResult<()> {
    check_not_superseded(workspaces, ws_key, generation, cancel)?;
    let Some(meta) = ctx
        .data_plane
        .read_session_meta_entry(&ctx.workspace_id, session_id)?
    else {
        return Ok(());
    };
    if meta.is_deleted || meta.is_archived {
        return Ok(());
    }
    let is_roost = meta.history_backend.as_deref() == Some("roost");
    let entries = read_history_entries(ctx, session_id, is_roost)?;
    let mq_entries = ctx
        .data_plane
        .read_loro_session_mq_entries(&ctx.workspace_id, session_id)
        .unwrap_or_default();
    let queued_ref = has_queued_file_reference(&mq_entries, file_id, &ctx.deps.machine_id.0);
    let receipt = match read_file_receipt(blob_path) {
        Ok(r) => r,
        Err(err) if ctx.workspace_encrypted => return Err(err),
        Err(_) => None,
    };

    let target = find_referenced_local_file(&entries, file_id, &ctx.deps.machine_id.0);
    let Some(target) = target else {
        if receipt.is_some() && !queued_ref {
            // Flip already committed before a prior crash and no queued turn still
            // references the blob; finalize blob cleanup.
            cleanup_backfilled_file_blob(blob_path);
        }
        return Ok(());
    };

    let (relay_file_id, encryption) = match receipt {
        Some(r) => {
            if ctx.workspace_encrypted && r.encryption.is_none() {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_attachment_receipt_unprotected",
                ));
            }
            (r.relay_file_id, r.encryption)
        }
        None => {
            let (relay_id, enc) = if ctx.workspace_encrypted {
                let handler = ctx.local_e2ee_control.read().clone().ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        "Encrypted file backfill unavailable without active E2EE control",
                    )
                })?;
                let uploaded = handler.upload_encrypted_file(
                    &ctx.workspace_id.0,
                    session_id,
                    "file",
                    blob_path,
                    &target.file_name,
                    &target.mime_type,
                )?;
                let relay_id = uploaded
                    .get("fileId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::Internal,
                            "Encrypted file upload missing fileId",
                        )
                    })?
                    .to_string();
                let enc = uploaded.get("encryption").cloned().ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_attachment_receipt_unprotected",
                    )
                })?;
                (relay_id, Some(enc))
            } else {
                let uploader = ctx
                    .deps
                    .backend
                    .as_ref()
                    .and_then(|b| b.cloud_attachment_upload())
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::Unavailable,
                            "Cloud file backfill unavailable without cloud uploader",
                        )
                    })?;
                let uploaded = uploader.upload_session_file(
                    &ctx.workspace_id,
                    &SessionId(session_id.to_string()),
                    blob_path,
                    Some(&target.mime_type),
                )?;
                (uploaded.file_id, None)
            };
            check_not_superseded(workspaces, ws_key, generation, cancel)?;
            write_json_atomic_0600(
                &file_receipt_path(blob_path),
                &FileBackfillReceipt {
                    relay_file_id: relay_id.clone(),
                    encryption: enc.clone(),
                },
            )?;
            (relay_id, enc)
        }
    };

    check_not_superseded(workspaces, ws_key, generation, cancel)?;
    let flipped = ctx.data_plane.mutate_loro_session_doc(
        &ctx.workspace_id,
        session_id,
        is_roost,
        &LoroSessionDocMutation::FlipLocalFileToR2 {
            file_id: file_id.to_string(),
            relay_file_id,
            machine_id: ctx.deps.machine_id.0.clone(),
            encryption,
        },
    )?;
    if flipped.as_deref() == Some("flipped") {
        if is_roost && let Some(cb) = ctx.roost_mutated.read().clone() {
            cb(&ctx.workspace_id, session_id);
        }
        if let Some(sink) = ctx.push_sink.read().clone() {
            sink.notify_room_updated(
                &ctx.workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{session_id}"),
                },
            );
        }
        let latest_mq = ctx
            .data_plane
            .read_loro_session_mq_entries(&ctx.workspace_id, session_id)
            .unwrap_or_default();
        if !has_queued_file_reference(&latest_mq, file_id, &ctx.deps.machine_id.0) {
            cleanup_backfilled_file_blob(blob_path);
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn backfill_session_image_once(
    ctx: &BackfillContext,
    workspaces: &Arc<Mutex<BTreeMap<String, WorkspaceBackfillState>>>,
    ws_key: &str,
    generation: u64,
    cancel: &CancellationToken,
    session_id: &str,
    local_image_id: &str,
    image_path: &Path,
) -> PortResult<()> {
    // TS skips local image backfill in encrypted workspaces.
    if ctx.workspace_encrypted {
        return Ok(());
    }
    check_not_superseded(workspaces, ws_key, generation, cancel)?;
    let Some(meta) = ctx
        .data_plane
        .read_session_meta_entry(&ctx.workspace_id, session_id)?
    else {
        return Ok(());
    };
    if meta.is_deleted || meta.is_archived {
        return Ok(());
    }
    let is_roost = meta.history_backend.as_deref() == Some("roost");
    let entries = read_history_entries(ctx, session_id, is_roost)?;
    let mq_entries = ctx
        .data_plane
        .read_loro_session_mq_entries(&ctx.workspace_id, session_id)
        .unwrap_or_default();

    let Some(target) = find_referenced_local_image(
        &entries,
        &mq_entries,
        local_image_id,
        &ctx.deps.machine_id.0,
    ) else {
        return Ok(());
    };

    let receipt = match read_image_receipt(image_path, local_image_id)? {
        Some(r) => r,
        None => {
            let uploader = ctx
                .deps
                .backend
                .as_ref()
                .and_then(|b| b.cloud_attachment_upload())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        "Cloud image backfill unavailable without cloud uploader",
                    )
                })?;
            let uploaded = uploader.upload_session_image(
                &ctx.workspace_id,
                &SessionId(session_id.to_string()),
                image_path,
                Some(&target.mime_type),
            )?;
            check_not_superseded(workspaces, ws_key, generation, cancel)?;
            let receipt = ImageBackfillReceipt {
                image_id: uploaded.image_id,
                local_image_id: local_image_id.to_string(),
                transport: "r2".to_string(),
                size_bytes: uploaded.size_bytes,
                width: uploaded.width,
                height: uploaded.height,
            };
            write_json_atomic_0600(&image_receipt_path(image_path), &receipt)?;
            receipt
        }
    };

    check_not_superseded(workspaces, ws_key, generation, cancel)?;
    let _updated = ctx.data_plane.mutate_loro_session_doc(
        &ctx.workspace_id,
        session_id,
        is_roost,
        &LoroSessionDocMutation::PromoteLocalImageToR2 {
            local_image_id: local_image_id.to_string(),
            machine_id: ctx.deps.machine_id.0.clone(),
            image_id: receipt.image_id,
            size_bytes: receipt.size_bytes,
            width: receipt.width,
            height: receipt.height,
        },
    )?;
    if is_roost && let Some(cb) = ctx.roost_mutated.read().clone() {
        cb(&ctx.workspace_id, session_id);
    }
    if let Some(sink) = ctx.push_sink.read().clone() {
        sink.notify_room_updated(
            &ctx.workspace_id.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{
        NoopAcp, NoopArtifacts, NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
    };
    use crate::{SystemClock, SystemIdGenerator};
    use lody_ports::{
        BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet, ClockPort,
        CloudAttachmentUploadPort, ControlPlanePort, DataPlaneDelta, DataPlaneSyncResult,
        EnginePort, EpochKeyMaterial, IdGeneratorPort, LoroMetaSessionInfo, MachineAccessCheck,
        MachineAccessDecision, MachineId, ManagedArtifactSource, ProfileId, QueuedDraftItem,
        SessionMetaSnapshot, StaticMachineIdentity, StorageLeaseMode, StreamsSyncToken,
        UnavailableAutomationSandbox, UnavailableAutomationStore, UnavailableGithubPollerClient,
        UnavailablePrPollerStore, UnavailablePtyPort, UnavailableScheduleLedger,
        UnavailableScheduleRepo, UploadedSessionFile, UploadedSessionImage,
        WellKnownDiscoveryDocument, WorkspaceSecurityMode,
    };
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct StubEngine;
    impl EnginePort for StubEngine {
        fn is_connected(&self) -> bool {
            false
        }
        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(WorkspaceSecurityMode::Plaintext)
        }
        fn read_session_meta(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            Ok(None)
        }
        fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }
        fn promote_next_queued_draft(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<QueuedDraftItem>> {
            Ok(None)
        }
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
            Ok(())
        }
        fn install_workspace_epoch_keys(
            &self,
            _: &WorkspaceId,
            _: &[EpochKeyMaterial],
        ) -> PortResult<()> {
            Ok(())
        }
    }

    struct StubControlPlane;
    impl ControlPlanePort for StubControlPlane {
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn verify_delegated_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("stub"))
        }
        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
    }

    struct RecordingCloudUploader {
        file_calls: AtomicUsize,
        image_calls: AtomicUsize,
    }
    impl CloudAttachmentUploadPort for RecordingCloudUploader {
        fn upload_session_image(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            file_path: &Path,
            mime_type: Option<&str>,
        ) -> PortResult<UploadedSessionImage> {
            let n = self.image_calls.fetch_add(1, Ordering::SeqCst) + 1;
            let bytes = fs::read(file_path).unwrap_or_default();
            Ok(UploadedSessionImage {
                image_id: format!("relay-img-{n}"),
                local_image_id: None,
                transport: Some("r2".to_string()),
                machine_id: None,
                storage_id: None,
                url: None,
                download_url: None,
                mime_type: mime_type.unwrap_or("image/png").to_string(),
                file_name: Some("pic.png".to_string()),
                size_bytes: bytes.len() as u64,
                width: Some(10),
                height: Some(20),
                storage_session_id: None,
                uploaded_at: None,
            })
        }
        fn upload_session_file(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            file_path: &Path,
            mime_type: Option<&str>,
        ) -> PortResult<UploadedSessionFile> {
            let n = self.file_calls.fetch_add(1, Ordering::SeqCst) + 1;
            let bytes = fs::read(file_path).unwrap_or_default();
            Ok(UploadedSessionFile {
                block_type: "file".to_string(),
                file_id: format!("relay-file-{n}"),
                file_name: "notes.txt".to_string(),
                mime_type: mime_type.unwrap_or("text/plain").to_string(),
                size_bytes: bytes.len() as u64,
                sha256: "abc".to_string(),
                text_preview: true,
                storage_id: None,
                download_url: None,
                transport: Some("r2".to_string()),
                storage_session_id: None,
                uploaded_at: 1,
            })
        }
    }

    struct StubBackend {
        profile: BackendProfile,
        control: StubControlPlane,
        uploader: RecordingCloudUploader,
    }
    impl BackendPort for StubBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.control
        }
        fn cloud_attachment_upload(&self) -> Option<&dyn CloudAttachmentUploadPort> {
            Some(&self.uploader)
        }
    }

    struct RecordingE2eeControl {
        calls: AtomicUsize,
    }
    impl crate::LocalE2eeControlPort for RecordingE2eeControl {
        fn handle_local_e2ee_pairing(&self, _: Value) -> PortResult<Value> {
            unreachable!()
        }
        fn handle_local_e2ee_reset_identity(&self, _: Value) -> PortResult<Value> {
            unreachable!()
        }
        fn pair_remote_machine_offer(&self, _: &str, _: bool) -> PortResult<Value> {
            unreachable!()
        }
        fn upload_encrypted_file(
            &self,
            _: &str,
            _: &str,
            kind: &str,
            _: &Path,
            file_name: &str,
            mime_type: &str,
        ) -> PortResult<Value> {
            assert_eq!(kind, "file");
            let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(json!({
                "fileId": format!("enc-file-{n}"),
                "fileName": file_name,
                "mimeType": mime_type,
                "encryption": { "v": 1, "parts": [format!("enc-file-{n}")] }
            }))
        }
    }

    struct MemoryDataPlane {
        entries: Mutex<Vec<Value>>,
        mq_entries: Mutex<Vec<Value>>,
        flip_returns_none: Mutex<bool>,
        mutations: Mutex<Vec<LoroSessionDocMutation>>,
    }
    impl MemoryDataPlane {
        fn new(entries: Vec<Value>) -> Self {
            Self {
                entries: Mutex::new(entries),
                mq_entries: Mutex::new(Vec::new()),
                flip_returns_none: Mutex::new(false),
                mutations: Mutex::new(Vec::new()),
            }
        }
    }
    impl DataPlaneSyncPort for MemoryDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn read_session_meta_entry(
            &self,
            _: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Option<LoroMetaSessionInfo>> {
            Ok(Some(LoroMetaSessionInfo {
                session_id: session_id.to_string(),
                machine_id: "m-local".to_string(),
                owner_user_id: Some("u-1".to_string()),
                agent_config_id: None,
                cli_type: "claude".to_string(),
                agent_type: "claude".to_string(),
                project_kind: None,
                local_project_id: None,
                local_project_path: None,
                use_worktree: false,
                is_worktree: false,
                project_branch: None,
                base_branch: None,
                branch_name: None,
                parent_session_id: None,
                repo_full_name: None,
                gitlab_base_url: None,
                gitlab_repo_path: None,
                acp_session_id: None,
                history_backend: Some("loro".to_string()),
                message_queue_updated_at: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                processing_user_msg_id: None,
                last_canceled_turn: None,
                is_archived: false,
                is_deleted: false,
            }))
        }
        fn read_loro_session_history_entries(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Vec<Value>> {
            Ok(self.entries.lock().clone())
        }
        fn read_loro_session_mq_entries(&self, _: &WorkspaceId, _: &str) -> PortResult<Vec<Value>> {
            Ok(self.mq_entries.lock().clone())
        }
        fn mutate_loro_session_doc(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: bool,
            mutation: &LoroSessionDocMutation,
        ) -> PortResult<Option<String>> {
            self.mutations.lock().push(mutation.clone());
            if matches!(mutation, LoroSessionDocMutation::FlipLocalFileToR2 { .. }) {
                if *self.flip_returns_none.lock() {
                    return Ok(None);
                }
                return Ok(Some("flipped".to_string()));
            }
            Ok(Some("promoted".to_string()))
        }
    }

    fn make_backend() -> Arc<StubBackend> {
        Arc::new(StubBackend {
            profile: BackendProfile {
                profile_id: ProfileId("prof-bf".to_string()),
                server_origin: "https://mock.lody.local".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst-bf".to_string(),
                    control_api_url: "https://mock.lody.local".to_string(),
                    auth_issuer_url: "https://mock.lody.local".to_string(),
                    site_origin: None,
                    auth_methods: Vec::new(),
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: CapabilitySet::local_only(),
                },
                network: BackendNetworkPolicy::default(),
            },
            control: StubControlPlane,
            uploader: RecordingCloudUploader {
                file_calls: AtomicUsize::new(0),
                image_calls: AtomicUsize::new(0),
            },
        })
    }

    fn make_deps(dir: &Path, backend: Option<Arc<dyn BackendPort>>) -> Arc<DaemonDependencies> {
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
        let mid = MachineId("m-local".to_string());
        Arc::new(DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: dir.to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(StubEngine),
            history: Arc::new(NoopHistory),
            inbox: Arc::new(NoopInbox),
            projects: Arc::new(NoopProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(NoopDiff),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(NoopAcp),
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(NoopWorktree),
            backend,
            clock,
            ids,
        })
    }

    #[test]
    fn backoff_delay_schedule_matches_ts() {
        assert_eq!(session_file_backfill_delay_ms(1), 2_000);
        assert_eq!(session_file_backfill_delay_ms(2), 4_000);
        assert_eq!(session_file_backfill_delay_ms(3), 8_000);
        assert_eq!(session_file_backfill_delay_ms(8), 256_000);
        assert_eq!(session_file_backfill_delay_ms(9), 300_000);
        assert_eq!(session_file_backfill_delay_ms(50), 300_000);
    }

    #[test]
    fn plaintext_cloud_backfills_referenced_file_and_image_and_skips_unreferenced_or_foreign() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("session-files");
        let files_dir = root.join("sess-1").join("files");
        let images_dir = root.join("sess-1").join("images");
        fs::create_dir_all(&files_dir).expect("mkdir files");
        fs::create_dir_all(&images_dir).expect("mkdir images");

        let file_blob = files_dir.join("file-ours");
        fs::write(&file_blob, b"hello offline world").expect("write file");
        let foreign_blob = files_dir.join("file-other-machine");
        fs::write(&foreign_blob, b"foreign").expect("write foreign");
        let unref_blob = files_dir.join("file-unreferenced");
        fs::write(&unref_blob, b"draft").expect("write unref");
        let img_blob = images_dir.join("img-ours.png");
        fs::write(&img_blob, b"\x89PNG\r\n\x1a\n1234").expect("write img");

        let backend = make_backend();
        let deps = make_deps(
            dir.path(),
            Some(Arc::clone(&backend) as Arc<dyn BackendPort>),
        );
        let dp = Arc::new(MemoryDataPlane::new(vec![json!({
            "id": "u-1",
            "role": "user",
            "items": [
                {
                    "type": "file",
                    "fileId": "file-ours",
                    "fileName": "notes.txt",
                    "mimeType": "text/plain",
                    "transport": "local",
                    "machineId": "m-local"
                },
                {
                    "type": "file",
                    "fileId": "file-other-machine",
                    "fileName": "other.txt",
                    "mimeType": "text/plain",
                    "transport": "local",
                    "machineId": "m-other"
                },
                {
                    "type": "image",
                    "imageId": "img-ours",
                    "localImageId": "img-ours",
                    "mimeType": "image/png",
                    "transport": "local",
                    "machineId": "m-local"
                }
            ]
        })]));

        let ctx = BackfillContext {
            deps,
            data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            local_e2ee_control: Arc::new(RwLock::new(None)),
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            session_files_root: root,
            workspace_id: WorkspaceId("ws-cloud".to_string()),
            workspace_encrypted: false,
        };
        let cancel = CancellationToken::new();
        let workspaces = Arc::new(Mutex::new(BTreeMap::from([(
            "ws-cloud".to_string(),
            WorkspaceBackfillState {
                generation: 1,
                cancel: cancel.clone(),
                ctx: ctx.clone(),
                in_flight_files: BTreeSet::new(),
                in_flight_images: BTreeSet::new(),
                completed_images: BTreeSet::new(),
            },
        )])));

        backfill_session_file_once(
            &ctx,
            &workspaces,
            "ws-cloud",
            1,
            &cancel,
            "sess-1",
            "file-ours",
            &file_blob,
        )
        .expect("backfill ours");
        backfill_session_file_once(
            &ctx,
            &workspaces,
            "ws-cloud",
            1,
            &cancel,
            "sess-1",
            "file-other-machine",
            &foreign_blob,
        )
        .expect("foreign is skipped");
        backfill_session_file_once(
            &ctx,
            &workspaces,
            "ws-cloud",
            1,
            &cancel,
            "sess-1",
            "file-unreferenced",
            &unref_blob,
        )
        .expect("unreferenced is skipped");
        backfill_session_image_once(
            &ctx,
            &workspaces,
            "ws-cloud",
            1,
            &cancel,
            "sess-1",
            "img-ours",
            &img_blob,
        )
        .expect("backfill image");

        assert_eq!(backend.uploader.file_calls.load(Ordering::SeqCst), 1);
        assert_eq!(backend.uploader.image_calls.load(Ordering::SeqCst), 1);
        assert!(
            !file_blob.exists(),
            "backfilled file blob must be cleaned up"
        );
        assert!(!file_receipt_path(&file_blob).exists());
        assert!(
            foreign_blob.exists(),
            "foreign machine blob must stay untouched"
        );
        assert!(
            unref_blob.exists(),
            "unreferenced draft blob must not be uploaded"
        );
        assert!(
            image_receipt_path(&img_blob).exists(),
            "image receipt must be persisted"
        );

        let muts = dp.mutations.lock();
        assert_eq!(muts.len(), 2);
        assert!(matches!(
            &muts[0],
            LoroSessionDocMutation::FlipLocalFileToR2 {
                file_id,
                relay_file_id,
                encryption: None,
                ..
            } if file_id == "file-ours" && relay_file_id == "relay-file-1"
        ));
        assert!(matches!(
            &muts[1],
            LoroSessionDocMutation::PromoteLocalImageToR2 {
                local_image_id,
                image_id,
                ..
            } if local_image_id == "img-ours" && image_id == "relay-img-1"
        ));
    }

    #[test]
    fn encrypted_workspace_skips_images_uses_e2ee_for_files_and_rejects_unprotected_receipt() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("session-files");
        let files_dir = root.join("sess-e").join("files");
        let images_dir = root.join("sess-e").join("images");
        fs::create_dir_all(&files_dir).expect("mkdir files");
        fs::create_dir_all(&images_dir).expect("mkdir images");

        let file_blob = files_dir.join("file-secret");
        fs::write(&file_blob, b"top secret").expect("write secret file");
        let img_blob = images_dir.join("img-secret.png");
        fs::write(&img_blob, b"\x89PNG\r\n\x1a\nsecret").expect("write secret img");

        let backend = make_backend();
        let deps = make_deps(
            dir.path(),
            Some(Arc::clone(&backend) as Arc<dyn BackendPort>),
        );
        let e2ee = Arc::new(RecordingE2eeControl {
            calls: AtomicUsize::new(0),
        });
        let dp = Arc::new(MemoryDataPlane::new(vec![json!({
            "id": "u-e",
            "role": "user",
            "items": [
                {
                    "type": "file",
                    "fileId": "file-secret",
                    "fileName": "secret.txt",
                    "mimeType": "text/plain",
                    "transport": "local",
                    "machineId": "m-local"
                },
                {
                    "type": "image",
                    "imageId": "img-secret",
                    "localImageId": "img-secret",
                    "mimeType": "image/png",
                    "transport": "local",
                    "machineId": "m-local"
                }
            ]
        })]));

        let ctx = BackfillContext {
            deps,
            data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            local_e2ee_control: Arc::new(RwLock::new(Some(
                Arc::clone(&e2ee) as Arc<dyn crate::LocalE2eeControlPort>
            ))),
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            session_files_root: root,
            workspace_id: WorkspaceId("ws-enc".to_string()),
            workspace_encrypted: true,
        };
        let cancel = CancellationToken::new();
        let workspaces = Arc::new(Mutex::new(BTreeMap::from([(
            "ws-enc".to_string(),
            WorkspaceBackfillState {
                generation: 1,
                cancel: cancel.clone(),
                ctx: ctx.clone(),
                in_flight_files: BTreeSet::new(),
                in_flight_images: BTreeSet::new(),
                completed_images: BTreeSet::new(),
            },
        )])));

        // Image backfill must be skipped in encrypted workspaces.
        backfill_session_image_once(
            &ctx,
            &workspaces,
            "ws-enc",
            1,
            &cancel,
            "sess-e",
            "img-secret",
            &img_blob,
        )
        .expect("image skipped");
        assert_eq!(backend.uploader.image_calls.load(Ordering::SeqCst), 0);

        // Unprotected receipt in encrypted workspace must fail closed.
        write_json_atomic_0600(
            &file_receipt_path(&file_blob),
            &FileBackfillReceipt {
                relay_file_id: "unprotected-id".to_string(),
                encryption: None,
            },
        )
        .expect("write unprotected receipt");
        let err = backfill_session_file_once(
            &ctx,
            &workspaces,
            "ws-enc",
            1,
            &cancel,
            "sess-e",
            "file-secret",
            &file_blob,
        )
        .expect_err("unprotected receipt must fail");
        assert!(
            err.to_string()
                .contains("e2ee_attachment_receipt_unprotected")
        );
        fs::remove_file(file_receipt_path(&file_blob)).expect("rm bad receipt");

        // Real encrypted file backfill uses E2EE upload and attaches encryption metadata.
        backfill_session_file_once(
            &ctx,
            &workspaces,
            "ws-enc",
            1,
            &cancel,
            "sess-e",
            "file-secret",
            &file_blob,
        )
        .expect("encrypted file backfill");
        assert_eq!(e2ee.calls.load(Ordering::SeqCst), 1);
        assert_eq!(backend.uploader.file_calls.load(Ordering::SeqCst), 0);
        let muts = dp.mutations.lock();
        assert_eq!(muts.len(), 1);
        assert!(matches!(
            &muts[0],
            LoroSessionDocMutation::FlipLocalFileToR2 {
                file_id,
                relay_file_id,
                encryption: Some(_),
                ..
            } if file_id == "file-secret" && relay_file_id == "enc-file-1"
        ));
    }

    #[test]
    fn superseded_generation_aborts_before_upload_or_flip() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("session-files");
        let files_dir = root.join("sess-s").join("files");
        fs::create_dir_all(&files_dir).expect("mkdir");
        let file_blob = files_dir.join("file-1");
        fs::write(&file_blob, b"data").expect("write");

        let backend = make_backend();
        let deps = make_deps(
            dir.path(),
            Some(Arc::clone(&backend) as Arc<dyn BackendPort>),
        );
        let dp = Arc::new(MemoryDataPlane::new(vec![json!({
            "id": "u-1",
            "role": "user",
            "items": [{ "type": "file", "fileId": "file-1", "transport": "local", "machineId": "m-local" }]
        })]));
        let ctx = BackfillContext {
            deps,
            data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            local_e2ee_control: Arc::new(RwLock::new(None)),
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            session_files_root: root,
            workspace_id: WorkspaceId("ws-cloud".to_string()),
            workspace_encrypted: false,
        };
        let cancel = CancellationToken::new();
        cancel.cancel();
        let workspaces = Arc::new(Mutex::new(BTreeMap::new()));
        let err = backfill_session_file_once(
            &ctx,
            &workspaces,
            "ws-cloud",
            1,
            &cancel,
            "sess-s",
            "file-1",
            &file_blob,
        )
        .expect_err("cancelled must abort");
        assert!(err.to_string().contains("remote_backfill_superseded"));
        assert_eq!(backend.uploader.file_calls.load(Ordering::SeqCst), 0);
        assert!(dp.mutations.lock().is_empty());
    }

    #[test]
    fn unknown_or_error_security_mode_fails_closed_with_no_upload() {
        assert_eq!(
            resolve_backfill_encryption_mode(Ok(WorkspaceSecurityMode::Plaintext)),
            Some(false)
        );
        assert_eq!(
            resolve_backfill_encryption_mode(Ok(WorkspaceSecurityMode::Encrypted {
                genesis_hash: "g".to_string(),
            })),
            Some(true)
        );
        assert_eq!(
            resolve_backfill_encryption_mode(Ok(WorkspaceSecurityMode::Unknown)),
            None
        );
        assert_eq!(
            resolve_backfill_encryption_mode(Err(PortError::new(
                PortErrorKind::Unavailable,
                "mode read failed"
            ))),
            None
        );
    }

    #[test]
    fn never_deletes_file_blob_when_flip_not_confirmed_or_queued_message_references_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("session-files");
        let files_dir = root.join("sess-q").join("files");
        fs::create_dir_all(&files_dir).expect("mkdir");
        let blob_unconfirmed = files_dir.join("file-unconfirmed");
        fs::write(&blob_unconfirmed, b"keep-me").expect("write");
        let blob_queued = files_dir.join("file-queued");
        fs::write(&blob_queued, b"keep-queued").expect("write");

        let backend = make_backend();
        let deps = make_deps(
            dir.path(),
            Some(Arc::clone(&backend) as Arc<dyn BackendPort>),
        );
        let dp = Arc::new(MemoryDataPlane::new(vec![json!({
            "id": "u-1",
            "role": "user",
            "items": [
                { "type": "file", "fileId": "file-unconfirmed", "transport": "local", "machineId": "m-local" },
                { "type": "file", "fileId": "file-queued", "transport": "local", "machineId": "m-local" }
            ]
        })]));
        let ctx = BackfillContext {
            deps,
            data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            local_e2ee_control: Arc::new(RwLock::new(None)),
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            session_files_root: root,
            workspace_id: WorkspaceId("ws-cloud".to_string()),
            workspace_encrypted: false,
        };
        let cancel = CancellationToken::new();
        let workspaces = Arc::new(Mutex::new(BTreeMap::from([(
            "ws-cloud".to_string(),
            WorkspaceBackfillState {
                generation: 1,
                cancel: cancel.clone(),
                ctx: ctx.clone(),
                in_flight_files: BTreeSet::new(),
                in_flight_images: BTreeSet::new(),
                completed_images: BTreeSet::new(),
            },
        )])));

        // Case 1: FlipLocalFileToR2 returns None (not flipped) -> blob MUST stay on disk.
        *dp.flip_returns_none.lock() = true;
        backfill_session_file_once(
            &ctx,
            &workspaces,
            "ws-cloud",
            1,
            &cancel,
            "sess-q",
            "file-unconfirmed",
            &blob_unconfirmed,
        )
        .expect("ok");
        assert!(
            blob_unconfirmed.exists(),
            "blob must not be deleted when flip returned None"
        );

        // Case 2: FlipLocalFileToR2 returns Some("flipped"), but mq still references it -> blob MUST stay.
        *dp.flip_returns_none.lock() = false;
        *dp.mq_entries.lock() = vec![json!({
            "task": "queued",
            "acpSessionConfig": {
                "inputBlocks": [{
                    "type": "file",
                    "fileId": "file-queued",
                    "transport": "local",
                    "machineId": "m-local"
                }]
            }
        })];
        backfill_session_file_once(
            &ctx,
            &workspaces,
            "ws-cloud",
            1,
            &cancel,
            "sess-q",
            "file-queued",
            &blob_queued,
        )
        .expect("ok");
        assert!(
            blob_queued.exists(),
            "blob must not be deleted while queued message still references it"
        );
    }

    #[test]
    fn file_backfill_ignores_input_config_and_only_flips_items() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("session-files");
        let files_dir = root.join("sess-ic").join("files");
        fs::create_dir_all(&files_dir).expect("mkdir");
        let blob = files_dir.join("file-in-input-config-only");
        fs::write(&blob, b"signed-input").expect("write");

        let backend = make_backend();
        let deps = make_deps(
            dir.path(),
            Some(Arc::clone(&backend) as Arc<dyn BackendPort>),
        );
        let dp = Arc::new(MemoryDataPlane::new(vec![json!({
            "id": "u-1",
            "role": "user",
            "items": [],
            "inputConfig": {
                "inputBlocks": [{
                    "type": "file",
                    "fileId": "file-in-input-config-only",
                    "transport": "local",
                    "machineId": "m-local"
                }]
            }
        })]));
        let ctx = BackfillContext {
            deps,
            data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            local_e2ee_control: Arc::new(RwLock::new(None)),
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            session_files_root: root,
            workspace_id: WorkspaceId("ws-cloud".to_string()),
            workspace_encrypted: false,
        };
        let cancel = CancellationToken::new();
        let workspaces = Arc::new(Mutex::new(BTreeMap::from([(
            "ws-cloud".to_string(),
            WorkspaceBackfillState {
                generation: 1,
                cancel: cancel.clone(),
                ctx: ctx.clone(),
                in_flight_files: BTreeSet::new(),
                in_flight_images: BTreeSet::new(),
                completed_images: BTreeSet::new(),
            },
        )])));

        backfill_session_file_once(
            &ctx,
            &workspaces,
            "ws-cloud",
            1,
            &cancel,
            "sess-ic",
            "file-in-input-config-only",
            &blob,
        )
        .expect("ok");
        assert_eq!(backend.uploader.file_calls.load(Ordering::SeqCst), 0);
        assert!(dp.mutations.lock().is_empty());
        assert!(blob.exists());
    }
}
