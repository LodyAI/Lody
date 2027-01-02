#![forbid(unsafe_code)]

use crate::sha256_hex;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use lody_telemetry::ResultObserveExt as _;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{ErrorKind, Read as _, Write as _};
use std::path::{Path, PathBuf};
use uuid::Uuid;

const E2EE_DIR_NAME: &str = "e2ee";
const PENDING_WIPE_FILE: &str = "pending_wipe.json";
const REMOVED_FILE: &str = "removed.json";
const MAX_FENCE_FILE_BYTES: u64 = 64 * 1024;

/// Unreadable, corrupt, mismatched, or symlinked `pending_wipe.json` marker found during scan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BadPendingWipeMarker {
    pub account_hash: Option<String>,
    pub workspace_id: Option<String>,
    pub path: PathBuf,
    pub error: String,
}

/// Durable marker persisted before draining/erasing a revoked or removed workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingWipeRecord {
    pub account_hash: String,
    pub workspace_id: WorkspaceId,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genesis_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signing_public_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership_id: Option<String>,
    pub marked_at_ms: u64,
}

/// Durable tombstone persisted once workspace custody and roost data have been erased.
///
/// Field names match TS `RemovedDiskSchema` (`genesisHash`, `signingPublicKey`, `membershipId`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovedTombstone {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genesis_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signing_public_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_at_ms: Option<u64>,
}

impl RemovedTombstone {
    pub fn new(
        genesis_hash: impl Into<String>,
        signing_public_key: impl Into<String>,
        membership_id: Option<String>,
    ) -> Self {
        Self {
            genesis_hash: Some(genesis_hash.into()),
            signing_public_key: Some(signing_public_key.into()),
            membership_id,
            reason: None,
            removed_at_ms: None,
        }
    }
}

fn map_io_err(err: std::io::Error) -> PortError {
    PortError::new(PortErrorKind::Unavailable, err.to_string())
}

fn validate_account_id(account_id: &str) -> PortResult<String> {
    if account_id.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid_input: account_id must not be empty",
        ));
    }
    Ok(sha256_hex(account_id))
}

/// Matches TS `cliE2eeIdentityDirectory`: `/^[A-Za-z0-9_-]{1,128}$/`.
fn validate_workspace_id(workspace_id: &WorkspaceId) -> PortResult<&str> {
    let raw = workspace_id.0.as_str();
    if raw.is_empty()
        || raw.len() > 128
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid_input: workspace_id must be 1..=128 characters of [A-Za-z0-9_-]",
        ));
    }
    Ok(raw)
}

fn is_sha256_hex_dir_name(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn ensure_dir_no_symlink(dir: &Path, create_if_missing: bool) -> PortResult<bool> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "e2ee_wipe_fence_symlink_rejected: refusing symlink directory {}",
                        dir.display()
                    ),
                ));
            }
            if !meta.is_dir() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "e2ee_wipe_fence_not_dir: expected directory at {}",
                        dir.display()
                    ),
                ));
            }
            if create_if_missing {
                set_dir_mode_0700(dir)?;
            }
            Ok(true)
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {
            if !create_if_missing {
                return Ok(false);
            }
            match fs::create_dir(dir) {
                Ok(()) => {}
                Err(create_err) if create_err.kind() == ErrorKind::AlreadyExists => {
                    let meta = fs::symlink_metadata(dir).map_err(map_io_err)?;
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            format!(
                                "e2ee_wipe_fence_symlink_rejected: invalid directory at {}",
                                dir.display()
                            ),
                        ));
                    }
                }
                Err(create_err) => return Err(map_io_err(create_err)),
            }
            set_dir_mode_0700(dir)?;
            Ok(true)
        }
        Err(err) => Err(map_io_err(err)),
    }
}

#[cfg_attr(not(unix), allow(unused_variables))]
fn set_dir_mode_0700(dir: &Path) -> PortResult<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(map_io_err)?;
    }
    Ok(())
}

#[cfg_attr(not(unix), allow(unused_variables))]
fn sync_dir(dir: &Path) -> PortResult<()> {
    #[cfg(unix)]
    {
        let dir_handle = File::open(dir).map_err(map_io_err)?;
        dir_handle.sync_all().map_err(map_io_err)?;
    }
    Ok(())
}

fn ensure_workspace_dir(
    data_dir: &Path,
    account_hash: &str,
    workspace_id: &str,
    create_if_missing: bool,
) -> PortResult<Option<PathBuf>> {
    if create_if_missing {
        fs::create_dir_all(data_dir).map_err(map_io_err)?;
    } else if !data_dir.exists() {
        return Ok(None);
    }

    let e2ee_dir = data_dir.join(E2EE_DIR_NAME);
    if !ensure_dir_no_symlink(&e2ee_dir, create_if_missing)? {
        return Ok(None);
    }

    let account_dir = e2ee_dir.join(account_hash);
    if !ensure_dir_no_symlink(&account_dir, create_if_missing)? {
        return Ok(None);
    }

    let ws_dir = account_dir.join(workspace_id);
    if !ensure_dir_no_symlink(&ws_dir, create_if_missing)? {
        return Ok(None);
    }

    Ok(Some(ws_dir))
}

fn ensure_target_not_symlink(path: &Path) -> PortResult<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "e2ee_wipe_fence_symlink_rejected: refusing symlink file {}",
                        path.display()
                    ),
                ));
            }
            if !meta.is_file() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "e2ee_wipe_fence_not_file: expected regular file at {}",
                        path.display()
                    ),
                ));
            }
            Ok(true)
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
        Err(err) => Err(map_io_err(err)),
    }
}

fn write_fence_file_atomic(dir: &Path, filename: &str, content: &[u8]) -> PortResult<()> {
    let target = dir.join(filename);
    ensure_target_not_symlink(&target)?;

    let temp_name = format!(".{filename}.{}.tmp", Uuid::new_v4().simple());
    let temp_path = dir.join(temp_name);

    let write_res = (|| -> std::io::Result<()> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp_path)?
        };
        #[cfg(not(unix))]
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;

        file.write_all(content)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        fs::remove_file(&temp_path).log_trace_if_err("e2ee_wipe_fence.remove_temp_write_err");
        return Err(map_io_err(err));
    }

    if let Err(err) = ensure_target_not_symlink(&target) {
        fs::remove_file(&temp_path).log_trace_if_err("e2ee_wipe_fence.remove_temp_symlink_err");
        return Err(err);
    }

    if let Err(err) = fs::rename(&temp_path, &target) {
        fs::remove_file(&temp_path).log_trace_if_err("e2ee_wipe_fence.remove_temp_rename_err");
        return Err(map_io_err(err));
    }

    sync_dir(dir)?;
    Ok(())
}

fn read_fence_file_checked(path: &Path) -> PortResult<Option<Vec<u8>>> {
    let lmeta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(map_io_err(err)),
    };
    if lmeta.file_type().is_symlink() {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!(
                "e2ee_wipe_fence_symlink_rejected: refusing symlink file {}",
                path.display()
            ),
        ));
    }
    if !lmeta.is_file() {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!(
                "e2ee_wipe_fence_not_file: expected regular file at {}",
                path.display()
            ),
        ));
    }
    if lmeta.len() > MAX_FENCE_FILE_BYTES {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!(
                "e2ee_wipe_fence_oversized: {} exceeds {} bytes",
                path.display(),
                MAX_FENCE_FILE_BYTES
            ),
        ));
    }

    let mut file = File::open(path).map_err(map_io_err)?;
    let fmeta = file.metadata().map_err(map_io_err)?;
    if !fmeta.is_file() || fmeta.len() > MAX_FENCE_FILE_BYTES {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!(
                "e2ee_wipe_fence_invalid_file: invalid metadata for {}",
                path.display()
            ),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if fmeta.dev() != lmeta.dev() || fmeta.ino() != lmeta.ino() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "e2ee_wipe_fence_symlink_rejected: file identity changed during open at {}",
                    path.display()
                ),
            ));
        }
    }

    let mut bytes = Vec::with_capacity(usize::try_from(fmeta.len()).unwrap_or(0));
    file.read_to_end(&mut bytes).map_err(map_io_err)?;
    Ok(Some(bytes))
}

fn parse_pending_wipe_file(
    path: &Path,
    expected_account_hash: &str,
    expected_workspace_id: &str,
) -> PortResult<Option<PendingWipeRecord>> {
    let Some(bytes) = read_fence_file_checked(path)? else {
        return Ok(None);
    };
    let record: PendingWipeRecord = serde_json::from_slice(&bytes).map_err(|err| {
        PortError::new(
            PortErrorKind::Conflict,
            format!("e2ee_wipe_fence_corrupt: invalid pending_wipe.json: {err}"),
        )
    })?;
    if record.account_hash != expected_account_hash
        || record.workspace_id.0 != expected_workspace_id
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_wipe_fence_mismatch: pending_wipe.json does not match directory identity",
        ));
    }
    Ok(Some(record))
}

fn pending_wipe_sort_key(entry: &Result<PendingWipeRecord, BadPendingWipeMarker>) -> (&str, &str) {
    match entry {
        Ok(rec) => (rec.account_hash.as_str(), rec.workspace_id.0.as_str()),
        Err(bad) => (
            bad.account_hash.as_deref().unwrap_or(""),
            bad.workspace_id.as_deref().unwrap_or(""),
        ),
    }
}

fn parse_removed_file(path: &Path) -> PortResult<Option<RemovedTombstone>> {
    let Some(bytes) = read_fence_file_checked(path)? else {
        return Ok(None);
    };
    let tombstone: RemovedTombstone = serde_json::from_slice(&bytes).map_err(|err| {
        PortError::new(
            PortErrorKind::Conflict,
            format!("e2ee_wipe_fence_corrupt: invalid removed.json: {err}"),
        )
    })?;
    Ok(Some(tombstone))
}

/// Filesystem-backed durable Red Line 5 wipe fence and removal tombstone store.
///
/// Path layout: `<data_dir>/e2ee/<sha256(account_id)>/<workspace_id>/{pending_wipe.json, removed.json}`.
#[derive(Debug, Clone)]
pub struct E2eeWipeFenceStore {
    data_dir: PathBuf,
}

impl E2eeWipeFenceStore {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Computes and validates `<data_dir>/e2ee/<sha256(account_id)>/<workspace_id>` without creating it.
    pub fn workspace_dir(
        &self,
        account_id: &str,
        workspace_id: &WorkspaceId,
    ) -> PortResult<PathBuf> {
        let account_hash = validate_account_id(account_id)?;
        let ws_raw = validate_workspace_id(workspace_id)?;
        Ok(self
            .data_dir
            .join(E2EE_DIR_NAME)
            .join(account_hash)
            .join(ws_raw))
    }

    /// Atomically persists `pending_wipe.json` with `0o600` file permissions and `0o700` dirs.
    pub fn mark_pending_wipe(
        &self,
        account_id: &str,
        workspace_id: &WorkspaceId,
        reason: impl Into<String>,
        marked_at_ms: u64,
    ) -> PortResult<PendingWipeRecord> {
        self.mark_pending_wipe_with_identity(
            account_id,
            workspace_id,
            reason,
            None,
            None,
            None,
            marked_at_ms,
        )
    }

    /// Atomically persists `pending_wipe.json` with optional E2EE identity metadata.
    #[allow(clippy::too_many_arguments)]
    pub fn mark_pending_wipe_with_identity(
        &self,
        account_id: &str,
        workspace_id: &WorkspaceId,
        reason: impl Into<String>,
        genesis_hash: Option<String>,
        signing_public_key: Option<String>,
        membership_id: Option<String>,
        marked_at_ms: u64,
    ) -> PortResult<PendingWipeRecord> {
        let account_hash = validate_account_id(account_id)?;
        let ws_raw = validate_workspace_id(workspace_id)?;
        let reason = reason.into();
        if reason.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_invalid_input: pending wipe reason must not be empty",
            ));
        }

        let ws_dir = ensure_workspace_dir(&self.data_dir, &account_hash, ws_raw, true)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "e2ee_wipe_fence_dir_missing: failed to create wipe directory",
                )
            })?;

        let record = PendingWipeRecord {
            account_hash,
            workspace_id: workspace_id.clone(),
            reason,
            genesis_hash,
            signing_public_key,
            membership_id,
            marked_at_ms,
        };
        let encoded = serde_json::to_vec_pretty(&record).map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("e2ee_wipe_fence_serialize: {err}"),
            )
        })?;
        write_fence_file_atomic(&ws_dir, PENDING_WIPE_FILE, &encoded)?;
        Ok(record)
    }

    /// Returns `true` if `pending_wipe.json` exists and passes symlink and schema validation.
    pub fn is_pending_wipe(
        &self,
        account_id: &str,
        workspace_id: &WorkspaceId,
    ) -> PortResult<bool> {
        Ok(self.read_pending_wipe(account_id, workspace_id)?.is_some())
    }

    /// Reads `pending_wipe.json` if present, rejecting symlinks and corrupt records.
    pub fn read_pending_wipe(
        &self,
        account_id: &str,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<PendingWipeRecord>> {
        let account_hash = validate_account_id(account_id)?;
        let ws_raw = validate_workspace_id(workspace_id)?;
        let Some(ws_dir) = ensure_workspace_dir(&self.data_dir, &account_hash, ws_raw, false)?
        else {
            return Ok(None);
        };
        parse_pending_wipe_file(&ws_dir.join(PENDING_WIPE_FILE), &account_hash, ws_raw)
    }

    /// Scans `<data_dir>/e2ee/*/*/pending_wipe.json` for unfinished wipes on daemon startup.
    ///
    /// A symlink at `<data_dir>/e2ee` fails the scan. Any per-account or per-workspace symlink,
    /// unreadable file, or corrupt/mismatched `pending_wipe.json` is returned as
    /// `Err(BadPendingWipeMarker)` so callers isolate only the affected scope.
    pub fn list_pending_wipes(
        &self,
    ) -> PortResult<Vec<Result<PendingWipeRecord, BadPendingWipeMarker>>> {
        let e2ee_dir = self.data_dir.join(E2EE_DIR_NAME);
        if !ensure_dir_no_symlink(&e2ee_dir, false)? {
            return Ok(Vec::new());
        }

        let mut results = Vec::new();
        for account_entry in fs::read_dir(&e2ee_dir).map_err(map_io_err)? {
            let account_entry = match account_entry {
                Ok(entry) => entry,
                Err(err) => {
                    results.push(Err(BadPendingWipeMarker {
                        account_hash: None,
                        workspace_id: None,
                        path: e2ee_dir.clone(),
                        error: format!("read e2ee directory entry failed: {err}"),
                    }));
                    continue;
                }
            };
            let account_path = account_entry.path();
            let account_hash = account_entry.file_name().to_string_lossy().into_owned();
            let account_meta = match fs::symlink_metadata(&account_path) {
                Ok(meta) => meta,
                Err(err) => {
                    if is_sha256_hex_dir_name(&account_hash) {
                        results.push(Err(BadPendingWipeMarker {
                            account_hash: Some(account_hash),
                            workspace_id: None,
                            path: account_path,
                            error: format!("stat account directory failed: {err}"),
                        }));
                    }
                    continue;
                }
            };
            if account_meta.file_type().is_symlink() {
                let maybe_hash = is_sha256_hex_dir_name(&account_hash).then_some(account_hash);
                results.push(Err(BadPendingWipeMarker {
                    account_hash: maybe_hash,
                    workspace_id: None,
                    path: account_path.clone(),
                    error: format!(
                        "e2ee_wipe_fence_symlink_rejected: refusing symlink {}",
                        account_path.display()
                    ),
                }));
                continue;
            }
            if !account_meta.is_dir() || !is_sha256_hex_dir_name(&account_hash) {
                continue;
            }
            self.collect_account_pending_wipes(&account_path, &account_hash, &mut results);
        }

        results.sort_by(|a, b| pending_wipe_sort_key(a).cmp(&pending_wipe_sort_key(b)));
        Ok(results)
    }

    /// Scans `<data_dir>/e2ee/<sha256(account_id)>/*/pending_wipe.json` for one account.
    pub fn list_pending_wipes_for_account(
        &self,
        account_id: &str,
    ) -> PortResult<Vec<Result<PendingWipeRecord, BadPendingWipeMarker>>> {
        let account_hash = validate_account_id(account_id)?;
        let e2ee_dir = self.data_dir.join(E2EE_DIR_NAME);
        if !ensure_dir_no_symlink(&e2ee_dir, false)? {
            return Ok(Vec::new());
        }
        let account_path = e2ee_dir.join(&account_hash);
        if !ensure_dir_no_symlink(&account_path, false)? {
            return Ok(Vec::new());
        }

        let mut results = Vec::new();
        self.collect_account_pending_wipes(&account_path, &account_hash, &mut results);
        results.sort_by(|a, b| pending_wipe_sort_key(a).cmp(&pending_wipe_sort_key(b)));
        Ok(results)
    }

    fn collect_account_pending_wipes(
        &self,
        account_path: &Path,
        account_hash: &str,
        results: &mut Vec<Result<PendingWipeRecord, BadPendingWipeMarker>>,
    ) {
        let entries = match fs::read_dir(account_path) {
            Ok(iter) => iter,
            Err(err) => {
                results.push(Err(BadPendingWipeMarker {
                    account_hash: Some(account_hash.to_string()),
                    workspace_id: None,
                    path: account_path.to_path_buf(),
                    error: format!("read account e2ee directory failed: {err}"),
                }));
                return;
            }
        };
        for ws_entry in entries {
            let ws_entry = match ws_entry {
                Ok(entry) => entry,
                Err(err) => {
                    results.push(Err(BadPendingWipeMarker {
                        account_hash: Some(account_hash.to_string()),
                        workspace_id: None,
                        path: account_path.to_path_buf(),
                        error: format!("read workspace e2ee directory entry failed: {err}"),
                    }));
                    continue;
                }
            };
            let ws_path = ws_entry.path();
            let ws_raw = ws_entry.file_name().to_string_lossy().into_owned();
            let valid_ws = validate_workspace_id(&WorkspaceId(ws_raw.clone())).is_ok();
            let ws_meta = match fs::symlink_metadata(&ws_path) {
                Ok(meta) => meta,
                Err(err) => {
                    if valid_ws {
                        results.push(Err(BadPendingWipeMarker {
                            account_hash: Some(account_hash.to_string()),
                            workspace_id: Some(ws_raw),
                            path: ws_path,
                            error: format!("stat workspace directory failed: {err}"),
                        }));
                    }
                    continue;
                }
            };
            if ws_meta.file_type().is_symlink() {
                results.push(Err(BadPendingWipeMarker {
                    account_hash: Some(account_hash.to_string()),
                    workspace_id: valid_ws.then_some(ws_raw),
                    path: ws_path.clone(),
                    error: format!(
                        "e2ee_wipe_fence_symlink_rejected: refusing symlink {}",
                        ws_path.display()
                    ),
                }));
                continue;
            }
            if !ws_meta.is_dir() || !valid_ws {
                continue;
            }
            let marker_path = ws_path.join(PENDING_WIPE_FILE);
            match parse_pending_wipe_file(&marker_path, account_hash, &ws_raw) {
                Ok(Some(record)) => results.push(Ok(record)),
                Ok(None) => {}
                Err(err) => results.push(Err(BadPendingWipeMarker {
                    account_hash: Some(account_hash.to_string()),
                    workspace_id: Some(ws_raw),
                    path: marker_path,
                    error: err.message,
                })),
            }
        }
    }

    /// Atomically writes `removed.json` and then removes `pending_wipe.json`.
    ///
    /// Writing `removed.json` first ensures that if `SIGKILL` arrives before `pending_wipe.json`
    /// is unlinked, startup recovery still finds `pending_wipe.json` and idempotently finishes.
    pub fn finalize_removed_tombstone(
        &self,
        account_id: &str,
        workspace_id: &WorkspaceId,
        tombstone: &RemovedTombstone,
    ) -> PortResult<()> {
        let account_hash = validate_account_id(account_id)?;
        let ws_raw = validate_workspace_id(workspace_id)?;
        let ws_dir = ensure_workspace_dir(&self.data_dir, &account_hash, ws_raw, true)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "e2ee_wipe_fence_dir_missing: failed to create wipe directory",
                )
            })?;

        let encoded = serde_json::to_vec_pretty(tombstone).map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("e2ee_wipe_fence_serialize: {err}"),
            )
        })?;
        write_fence_file_atomic(&ws_dir, REMOVED_FILE, &encoded)?;

        let pending_path = ws_dir.join(PENDING_WIPE_FILE);
        if ensure_target_not_symlink(&pending_path)? {
            match fs::remove_file(&pending_path) {
                Ok(()) => {}
                Err(err) if err.kind() == ErrorKind::NotFound => {}
                Err(err) => return Err(map_io_err(err)),
            }
            sync_dir(&ws_dir)?;
        }
        Ok(())
    }

    /// Returns `true` if `removed.json` exists and passes symlink and schema validation.
    pub fn is_removed(&self, account_id: &str, workspace_id: &WorkspaceId) -> PortResult<bool> {
        Ok(self.read_removed(account_id, workspace_id)?.is_some())
    }

    /// Reads `removed.json` if present, rejecting symlinks and corrupt tombstones.
    pub fn read_removed(
        &self,
        account_id: &str,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<RemovedTombstone>> {
        let account_hash = validate_account_id(account_id)?;
        let ws_raw = validate_workspace_id(workspace_id)?;
        let Some(ws_dir) = ensure_workspace_dir(&self.data_dir, &account_hash, ws_raw, false)?
        else {
            return Ok(None);
        };
        parse_removed_file(&ws_dir.join(REMOVED_FILE))
    }

    /// Clears `removed.json` during explicit re-pairing or identity reset.
    ///
    /// Fails closed if `pending_wipe.json` is still present so an unfinished wipe is never bypassed.
    pub fn clear_removed_for_repair(
        &self,
        account_id: &str,
        workspace_id: &WorkspaceId,
    ) -> PortResult<bool> {
        let account_hash = validate_account_id(account_id)?;
        let ws_raw = validate_workspace_id(workspace_id)?;
        let Some(ws_dir) = ensure_workspace_dir(&self.data_dir, &account_hash, ws_raw, false)?
        else {
            return Ok(false);
        };

        let pending_path = ws_dir.join(PENDING_WIPE_FILE);
        if ensure_target_not_symlink(&pending_path)? {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_pending_wipe_active: complete pending wipe before clearing removed tombstone",
            ));
        }

        let removed_path = ws_dir.join(REMOVED_FILE);
        if !ensure_target_not_symlink(&removed_path)? {
            return Ok(false);
        }
        match fs::remove_file(&removed_path) {
            Ok(()) => {
                sync_dir(&ws_dir)?;
                Ok(true)
            }
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
            Err(err) => Err(map_io_err(err)),
        }
    }
}
