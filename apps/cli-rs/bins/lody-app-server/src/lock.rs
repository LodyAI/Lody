use crate::transport::AppServerEndpointMetadata;
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cmp::Ordering;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};

pub const ERROR_CODE_LOCKED_SAME_OR_NEWER: &str = "APP_SERVER_DATA_DIR_LOCKED_SAME_OR_NEWER";
pub const ERROR_CODE_LOCKED_LEGACY_OR_OTHER: &str = "APP_SERVER_DATA_DIR_LOCKED_LEGACY_OR_OTHER";

/// Canonical exclusive data-directory lockfile path (`<data_dir>/app-server.lock`).
pub fn data_dir_lock_path(data_dir: &Path) -> PathBuf {
    data_dir.join("app-server.lock")
}

/// Canonical UDS socket lockfile path (`<socket_path>.lock`).
pub fn socket_lock_path(socket_path: &Path) -> PathBuf {
    let mut os = socket_path.as_os_str().to_os_string();
    os.push(".lock");
    PathBuf::from(os)
}

/// Ensures `dir` exists with `0700` permissions on Unix targets.
pub(crate) fn ensure_private_dir(dir: &Path) -> PortResult<()> {
    fs::create_dir_all(dir).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("failed to create dir {}: {e}", dir.display()),
            e,
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to chmod 0700 {}: {e}", dir.display()),
                e,
            )
        })?;
    }
    Ok(())
}

/// Non-blocking `fd-lock` exclusive write lock held on a dedicated thread so async runtimes
/// never lose OS descriptor ownership across `.await` points and kernel cleanup runs on crash.
pub struct ExclusiveFileLock {
    release_tx: Option<mpsc::Sender<()>>,
    holder: Option<JoinHandle<()>>,
}

impl ExclusiveFileLock {
    /// Attempts a non-blocking `fd_lock::RwLock::try_write()` on `lock_path`.
    /// Returns `Ok(None)` immediately on `WouldBlock` without PID-file heuristics.
    pub fn try_acquire(lock_path: &Path) -> PortResult<Option<Self>> {
        if let Some(parent) = lock_path.parent() {
            ensure_private_dir(parent)?;
        }

        let path_owned = lock_path.to_path_buf();
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<bool, String>>(1);
        let (release_tx, release_rx) = mpsc::channel::<()>();

        let holder = thread::spawn(move || {
            let mut opts = OpenOptions::new();
            opts.create(true).read(true).write(true).truncate(false);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let file = match opts.open(&path_owned) {
                Ok(f) => f,
                Err(e) => {
                    if let Err(send_err) = ready_tx.send(Err(e.to_string())) {
                        lody_telemetry::tracing::debug!(error = %send_err, "lock ready send failed");
                    }
                    return;
                }
            };
            let mut lock = fd_lock::RwLock::new(file);
            match lock.try_write() {
                Ok(_guard) => {
                    if ready_tx.send(Ok(true)).is_ok()
                        && let Err(recv_err) = release_rx.recv()
                    {
                        lody_telemetry::tracing::debug!(error = %recv_err, "file lock released");
                    }
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => {
                    if let Err(send_err) = ready_tx.send(Ok(false)) {
                        lody_telemetry::tracing::debug!(error = %send_err, "lock busy send failed");
                    }
                }
                Err(err) => {
                    if let Err(send_err) = ready_tx.send(Err(err.to_string())) {
                        lody_telemetry::tracing::debug!(error = %send_err, "lock err send failed");
                    }
                }
            }
        });

        match ready_rx.recv() {
            Ok(Ok(true)) => Ok(Some(Self {
                release_tx: Some(release_tx),
                holder: Some(holder),
            })),
            Ok(Ok(false)) => {
                if holder.join().is_err() {
                    lody_telemetry::tracing::warn!("lock holder thread panicked");
                }
                Ok(None)
            }
            Ok(Err(msg)) => {
                if holder.join().is_err() {
                    lody_telemetry::tracing::warn!("lock holder thread panicked");
                }
                Err(PortError::new(PortErrorKind::Internal, msg))
            }
            Err(err) => {
                if holder.join().is_err() {
                    lody_telemetry::tracing::warn!("lock holder thread panicked");
                }
                Err(PortError::new(PortErrorKind::Internal, err.to_string()))
            }
        }
    }

    /// Non-destructively probes whether an existing lockfile is currently held by another process.
    pub fn is_currently_locked(lock_path: &Path) -> bool {
        let Ok(file) = File::options().read(true).write(true).open(lock_path) else {
            return false;
        };
        let mut lock = fd_lock::RwLock::new(file);
        match lock.try_write() {
            Ok(guard) => {
                drop(guard);
                false
            }
            Err(err) => err.kind() == ErrorKind::WouldBlock,
        }
    }
}

impl Drop for ExclusiveFileLock {
    fn drop(&mut self) {
        drop(self.release_tx.take());
        if let Some(handle) = self.holder.take()
            && handle.join().is_err()
        {
            lody_telemetry::tracing::warn!("lock holder thread panicked during drop");
        }
    }
}

/// Classification of the active lock owner blocking `lody-app-server` startup.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LockConflictKind {
    /// Another `lody-app-server` instance of the same or newer version/protocol holds the lock.
    SameOrNewerAppServer,
    /// An older `lody-app-server` or another daemon implementation (e.g. Node SEA / CLI `lody daemon`) holds the data dir.
    LegacyOrOtherImplementation,
}

/// Diagnostic metadata describing the active lock holder (from `app-server.json` or `daemon.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockHolderMetadata {
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pipe_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
}

/// Structured conflict error returned when `data_dir` is already owned by another active instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataDirLockConflict {
    pub error_code: String,
    pub kind: LockConflictKind,
    pub lock_path: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holder: Option<LockHolderMetadata>,
    pub message: String,
}

impl DataDirLockConflict {
    /// Converts this lock conflict into a [`PortErrorKind::Conflict`] error.
    pub fn to_port_error(&self) -> PortError {
        PortError::new(PortErrorKind::Conflict, self.message.clone())
    }

    /// Serializes a single-line JSON diagnostic payload for host/CLI consumption.
    pub fn to_diagnostic_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| self.message.clone())
    }
}

impl fmt::Display for DataDirLockConflict {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.error_code, self.message)
    }
}

/// Error returned by [`DataDirLock::try_acquire`].
#[derive(Debug)]
pub enum DataDirLockError {
    Conflict(Box<DataDirLockConflict>),
    Io(PortError),
}

impl DataDirLockError {
    /// Returns the structured conflict details if the failure is due to an active lock holder.
    pub fn as_conflict(&self) -> Option<&DataDirLockConflict> {
        match self {
            Self::Conflict(c) => Some(c),
            Self::Io(_) => None,
        }
    }

    /// Converts into a [`PortError`].
    pub fn into_port_error(self) -> PortError {
        match self {
            Self::Conflict(c) => c.to_port_error(),
            Self::Io(e) => e,
        }
    }
}

impl fmt::Display for DataDirLockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Conflict(c) => write!(f, "{c}"),
            Self::Io(e) => write!(f, "{e}"),
        }
    }
}

/// Exclusive write lock protecting a `lody-app-server` data directory against concurrent
/// double-writes from another `lody-app-server` or `lody daemon` (Node SEA / Rust CLI).
pub struct DataDirLock {
    lock_path: PathBuf,
    _guard: ExclusiveFileLock,
}

impl DataDirLock {
    /// Attempts to acquire the exclusive data-directory lock at `<data_dir>/app-server.lock`.
    pub fn try_acquire(
        data_dir: &Path,
        current_version: &str,
        current_protocol_version: u32,
    ) -> Result<Self, DataDirLockError> {
        let locks_dir = data_dir.join("locks");
        Self::try_acquire_with_locks_dir(
            data_dir,
            &locks_dir,
            current_version,
            current_protocol_version,
        )
    }

    /// Attempts to acquire the exclusive data-directory lock while also checking `locks_dir`
    /// for active `lody daemon` storage/online-host leases (`online-host.lock` / `storage.lock`).
    pub fn try_acquire_with_locks_dir(
        data_dir: &Path,
        locks_dir: &Path,
        current_version: &str,
        current_protocol_version: u32,
    ) -> Result<Self, DataDirLockError> {
        let lock_path = data_dir_lock_path(data_dir);
        let Some(guard) =
            ExclusiveFileLock::try_acquire(&lock_path).map_err(DataDirLockError::Io)?
        else {
            return Err(DataDirLockError::Conflict(Box::new(
                classify_app_server_lock_conflict(
                    data_dir,
                    &lock_path,
                    current_version,
                    current_protocol_version,
                ),
            )));
        };

        if let Some(conflict) = detect_active_external_daemon(data_dir, locks_dir) {
            drop(guard);
            return Err(DataDirLockError::Conflict(Box::new(conflict)));
        }

        Ok(Self {
            lock_path,
            _guard: guard,
        })
    }

    /// Returns the path of the held lockfile.
    pub fn lock_path(&self) -> &Path {
        &self.lock_path
    }
}

fn classify_app_server_lock_conflict(
    data_dir: &Path,
    lock_path: &Path,
    current_version: &str,
    current_protocol_version: u32,
) -> DataDirLockConflict {
    if let Some(meta) = AppServerEndpointMetadata::read(data_dir) {
        let is_same_or_newer = meta.protocol_version > current_protocol_version
            || (meta.protocol_version == current_protocol_version
                && compare_semver(&meta.version, current_version) != Ordering::Less);
        let (kind, error_code, label) = if is_same_or_newer {
            (
                LockConflictKind::SameOrNewerAppServer,
                ERROR_CODE_LOCKED_SAME_OR_NEWER,
                "same or newer lody-app-server instance",
            )
        } else {
            (
                LockConflictKind::LegacyOrOtherImplementation,
                ERROR_CODE_LOCKED_LEGACY_OR_OTHER,
                "older lody-app-server instance",
            )
        };
        let holder = LockHolderMetadata {
            source: "app-server.json".to_string(),
            pid: Some(meta.pid),
            version: Some(meta.version.clone()),
            protocol_version: Some(meta.protocol_version),
            pipe_path: Some(meta.endpoint.clone()),
            transport: Some(meta.transport.clone()),
        };
        let message = format!(
            "data_dir lock {} is held by {label} (pid={}, version={}, protocol_version={}, pipe_path={})",
            lock_path.display(),
            meta.pid,
            meta.version,
            meta.protocol_version,
            meta.endpoint
        );
        return DataDirLockConflict {
            error_code: error_code.to_string(),
            kind,
            lock_path: lock_path.to_path_buf(),
            holder: Some(holder),
            message,
        };
    }

    let daemon_holder = read_daemon_json_metadata(data_dir);
    let message = match &daemon_holder {
        Some(h) => format!(
            "data_dir lock {} is held by another active instance (version={}, pipe_path={})",
            lock_path.display(),
            h.version.as_deref().unwrap_or("unknown"),
            h.pipe_path.as_deref().unwrap_or("unknown")
        ),
        None => format!(
            "data_dir lock {} is held by another active process (metadata unavailable)",
            lock_path.display()
        ),
    };
    DataDirLockConflict {
        error_code: ERROR_CODE_LOCKED_LEGACY_OR_OTHER.to_string(),
        kind: LockConflictKind::LegacyOrOtherImplementation,
        lock_path: lock_path.to_path_buf(),
        holder: daemon_holder,
        message,
    }
}

fn detect_active_external_daemon(data_dir: &Path, locks_dir: &Path) -> Option<DataDirLockConflict> {
    let online_host_lock = locks_dir.join("online-host.lock");
    if ExclusiveFileLock::is_currently_locked(&online_host_lock) {
        let holder = read_daemon_json_metadata(data_dir);
        return Some(build_external_daemon_conflict(
            &online_host_lock,
            "active lody daemon online-host lock",
            holder,
        ));
    }

    let storage_lock = locks_dir.join("storage.lock");
    if ExclusiveFileLock::is_currently_locked(&storage_lock) {
        let holder = read_daemon_json_metadata(data_dir);
        return Some(build_external_daemon_conflict(
            &storage_lock,
            "active lody storage lock",
            holder,
        ));
    }

    let daemon_run_lock = data_dir.join("run").join("daemon.lock");
    if ExclusiveFileLock::is_currently_locked(&daemon_run_lock) {
        let holder = read_daemon_json_metadata(data_dir);
        return Some(build_external_daemon_conflict(
            &daemon_run_lock,
            "active lody daemon run lock",
            holder,
        ));
    }

    if let Some(holder) = read_daemon_json_metadata(data_dir)
        && let Some(pipe_path) = holder.pipe_path.as_deref()
        && is_live_daemon_endpoint(pipe_path)
    {
        return Some(build_external_daemon_conflict(
            &data_dir.join("run").join("daemon.json"),
            "active Node SEA or CLI lody daemon IPC endpoint",
            Some(holder),
        ));
    }

    None
}

fn build_external_daemon_conflict(
    lock_path: &Path,
    reason: &str,
    holder: Option<LockHolderMetadata>,
) -> DataDirLockConflict {
    let details = match &holder {
        Some(h) => format!(
            " (pid={}, version={}, pipe_path={})",
            h.pid
                .map_or_else(|| "unknown".to_string(), |p| p.to_string()),
            h.version.as_deref().unwrap_or("unknown"),
            h.pipe_path.as_deref().unwrap_or("unknown")
        ),
        None => String::new(),
    };
    DataDirLockConflict {
        error_code: ERROR_CODE_LOCKED_LEGACY_OR_OTHER.to_string(),
        kind: LockConflictKind::LegacyOrOtherImplementation,
        lock_path: lock_path.to_path_buf(),
        holder,
        message: format!(
            "refusing to double-write data_dir: {reason} at {}{details}",
            lock_path.display()
        ),
    }
}

fn read_daemon_json_metadata(data_dir: &Path) -> Option<LockHolderMetadata> {
    let path = data_dir.join("run").join("daemon.json");
    let raw = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let pid = val
        .get("pid")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    let version = val
        .get("version")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let protocol_version = val
        .get("protocolVersion")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    let pipe_path = val
        .get("socketPath")
        .or_else(|| val.get("pipePath"))
        .or_else(|| val.get("endpoint"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    Some(LockHolderMetadata {
        source: "daemon.json".to_string(),
        pid,
        version,
        protocol_version,
        pipe_path,
        transport: Some("daemon-ipc".to_string()),
    })
}

#[cfg(unix)]
fn is_live_daemon_endpoint(endpoint: &str) -> bool {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return false;
    }
    let sock_path = trimmed.strip_prefix("unix://").unwrap_or(trimmed);
    std::os::unix::net::UnixStream::connect(sock_path).is_ok()
}

#[cfg(windows)]
fn is_live_daemon_endpoint(endpoint: &str) -> bool {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return false;
    }
    let pipe_path = trimmed.strip_prefix("pipe://").unwrap_or(trimmed);
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(pipe_path)
        .is_ok()
}

#[cfg(not(any(unix, windows)))]
fn is_live_daemon_endpoint(_endpoint: &str) -> bool {
    false
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Option<String>,
}

fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    let trimmed = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let no_build = trimmed.split('+').next().unwrap_or(trimmed);
    let (core, pre) = match no_build.split_once('-') {
        Some((c, p)) => (c, Some(p.to_string())),
        None => (no_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(ParsedSemver {
        major,
        minor,
        patch,
        pre,
    })
}

fn compare_semver(left: &str, right: &str) -> Ordering {
    match (parse_semver(left), parse_semver(right)) {
        (Some(a), Some(b)) => (a.major, a.minor, a.patch)
            .cmp(&(b.major, b.minor, b.patch))
            .then_with(|| match (&a.pre, &b.pre) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(pa), Some(pb)) => pa.cmp(pb),
            }),
        _ => left.cmp(right),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::AppServerEndpointMetadata;

    #[test]
    fn semver_ordering_distinguishes_older_same_and_newer() {
        assert_eq!(compare_semver("0.1.0", "0.1.0"), Ordering::Equal);
        assert_eq!(compare_semver("0.2.0", "0.1.0"), Ordering::Greater);
        assert_eq!(compare_semver("0.0.9", "0.1.0"), Ordering::Less);
        assert_eq!(compare_semver("1.0.0", "1.0.0-rc.1"), Ordering::Greater);
        assert_eq!(compare_semver("1.0.0-alpha", "1.0.0-beta"), Ordering::Less);
    }

    #[test]
    fn data_dir_lock_distinguishes_same_newer_older_and_external_daemon_holders() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lock_path = data_dir_lock_path(dir.path());
        let held = ExclusiveFileLock::try_acquire(&lock_path)
            .expect("try acquire")
            .expect("first lock succeeds");

        // 1. Same/newer app-server holder metadata.
        let same_meta = AppServerEndpointMetadata {
            pid: 4242,
            endpoint: "unix:///tmp/same.sock".to_string(),
            protocol_version: 1,
            version: "0.2.0".to_string(),
            transport: "raw-pipe-v1".to_string(),
        };
        AppServerEndpointMetadata::write_atomic(dir.path(), &same_meta).expect("write meta");
        let conflict = DataDirLock::try_acquire(dir.path(), "0.1.0", 1)
            .err()
            .expect("second lock must conflict");
        let c = conflict.as_conflict().expect("conflict details");
        assert_eq!(c.kind, LockConflictKind::SameOrNewerAppServer);
        assert_eq!(c.error_code, ERROR_CODE_LOCKED_SAME_OR_NEWER);
        let holder = c.holder.as_ref().expect("holder metadata");
        assert_eq!(holder.version.as_deref(), Some("0.2.0"));
        assert_eq!(holder.protocol_version, Some(1));
        assert_eq!(holder.pipe_path.as_deref(), Some("unix:///tmp/same.sock"));

        // 2. Older app-server holder metadata.
        let older_meta = AppServerEndpointMetadata {
            pid: 4243,
            endpoint: "unix:///tmp/old.sock".to_string(),
            protocol_version: 1,
            version: "0.0.9".to_string(),
            transport: "raw-pipe-v1".to_string(),
        };
        AppServerEndpointMetadata::write_atomic(dir.path(), &older_meta).expect("write older meta");
        let older_conflict = DataDirLock::try_acquire(dir.path(), "0.1.0", 1)
            .err()
            .expect("older lock must conflict");
        let oc = older_conflict.as_conflict().expect("older details");
        assert_eq!(oc.kind, LockConflictKind::LegacyOrOtherImplementation);
        assert_eq!(oc.error_code, ERROR_CODE_LOCKED_LEGACY_OR_OTHER);

        drop(held);
        AppServerEndpointMetadata::remove_if_pid(dir.path(), 4243);

        // 3. External daemon lock (online-host.lock) blocks startup with LegacyOrOtherImplementation.
        let locks_dir = dir.path().join("locks");
        let ext_lock = ExclusiveFileLock::try_acquire(&locks_dir.join("online-host.lock"))
            .expect("acquire external")
            .expect("external lock ok");
        fs::create_dir_all(dir.path().join("run")).expect("mkdir run");
        fs::write(
            dir.path().join("run").join("daemon.json"),
            r#"{"pid":7777,"version":"0.115.0","socketPath":"/tmp/node-daemon.sock"}"#,
        )
        .expect("write daemon.json");
        let ext_err = DataDirLock::try_acquire(dir.path(), "0.1.0", 1)
            .err()
            .expect("external daemon lock must fail closed");
        let ec = ext_err.as_conflict().expect("external conflict");
        assert_eq!(ec.kind, LockConflictKind::LegacyOrOtherImplementation);
        assert_eq!(ec.error_code, ERROR_CODE_LOCKED_LEGACY_OR_OTHER);
        assert_eq!(
            ec.holder.as_ref().and_then(|h| h.version.as_deref()),
            Some("0.115.0")
        );
        assert_eq!(
            ec.holder.as_ref().and_then(|h| h.pipe_path.as_deref()),
            Some("/tmp/node-daemon.sock")
        );

        drop(ext_lock);

        // 4. Stale daemon.json without an active lock or live socket must NOT block takeover.
        let acquired = DataDirLock::try_acquire(dir.path(), "0.1.0", 1)
            .expect("stale daemon.json must allow clean takeover");
        assert_eq!(acquired.lock_path(), lock_path);
    }
}
