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
pub fn ensure_private_dir(dir: &Path) -> PortResult<()> {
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

/// Classification of the active lock owner blocking startup on a locked `data_dir`.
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

/// Error returned by [`DataDirLock::acquire`] / [`DataDirLock::try_acquire`].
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

/// Exclusive write lock guard protecting a `data_dir` against concurrent double-writes
/// across `lody-app-server` and `lody daemon` (Node SEA / Rust CLI).
pub struct DataDirLock {
    lock_path: PathBuf,
    _guard: ExclusiveFileLock,
}

/// Type-level proof that the exclusive data-directory lock has been acquired.
pub type DataDirGuard = DataDirLock;

impl DataDirLock {
    /// Acquires the exclusive data-directory lock at `<data_dir>/app-server.lock`, returning a
    /// [`DataDirGuard`] on success or [`DataDirLockError::Conflict`] on contention.
    pub fn acquire(
        data_dir: &Path,
        current_version: &str,
        current_protocol_version: u32,
    ) -> Result<DataDirGuard, DataDirLockError> {
        Self::try_acquire(data_dir, current_version, current_protocol_version)
    }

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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppServerJsonSnapshot {
    pid: u32,
    endpoint: String,
    protocol_version: u32,
    version: String,
    #[serde(default = "default_transport_name")]
    transport: String,
}

fn default_transport_name() -> String {
    "raw-pipe-v1".to_string()
}

fn read_app_server_json(data_dir: &Path) -> Option<AppServerJsonSnapshot> {
    let raw = fs::read_to_string(data_dir.join("run").join("app-server.json")).ok()?;
    serde_json::from_str::<AppServerJsonSnapshot>(&raw).ok()
}

fn classify_app_server_lock_conflict(
    data_dir: &Path,
    lock_path: &Path,
    current_version: &str,
    current_protocol_version: u32,
) -> DataDirLockConflict {
    if let Some(meta) = read_app_server_json(data_dir) {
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

    if let Some(worker_lease) = find_active_legacy_node_worker_lease(data_dir) {
        let holder = read_daemon_json_metadata(data_dir);
        return Some(build_external_daemon_conflict(
            &worker_lease,
            "active Node CLI worker lease",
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

#[cfg(unix)]
fn find_active_legacy_node_worker_lease(data_dir: &Path) -> Option<PathBuf> {
    use sha2::{Digest as _, Sha256};
    use std::os::unix::fs::{FileTypeExt as _, MetadataExt as _, PermissionsExt as _};

    let run_dir = data_dir.join("run");
    let mut candidates = vec![
        run_dir.join("lody-worker.sock"),
        run_dir.join("lody-local-worker.sock"),
        run_dir.join("w.sock"),
    ];

    // Match `packages/shared/src/node/local-socket-paths.ts` short-dir fallback for deep data dirs.
    let normalized: PathBuf = data_dir.components().collect();
    let digest = Sha256::digest(normalized.as_os_str().as_encoded_bytes());
    let leaf = format!("ld-{}", hex::encode(&digest[..6]));
    let uid = rustix::process::geteuid().as_raw();
    let is_owned_dir = |dir: &Path, strict_private: bool| -> bool {
        if !dir.is_absolute()
            || dir
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return false;
        }
        let normalized_dir: PathBuf = dir.components().collect();
        let Ok(meta) = fs::symlink_metadata(&normalized_dir) else {
            return false;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() || meta.uid() != uid {
            return false;
        }
        let mode = meta.permissions().mode() & 0o777;
        if strict_private {
            mode & 0o077 == 0
        } else {
            mode & 0o022 == 0
        }
    };

    for root in [lody_env::xdg_runtime_dir(), Some(std::env::temp_dir())]
        .into_iter()
        .flatten()
    {
        if is_owned_dir(&root, true) {
            let short_dir = root.join(&leaf);
            if is_owned_dir(&short_dir, true) {
                candidates.push(short_dir.join("w.sock"));
            }
        }
    }
    if let Some(home) = lody_env::home_dir()
        && is_owned_dir(&home, false)
    {
        let base = home.join(".lody-run");
        if is_owned_dir(&base, true) {
            let short_dir = base.join(&leaf);
            if is_owned_dir(&short_dir, true) {
                candidates.push(short_dir.join("w.sock"));
            }
        }
    }

    for candidate in candidates {
        let Ok(meta) = fs::symlink_metadata(&candidate) else {
            continue;
        };
        if !meta.file_type().is_socket() {
            continue;
        }
        match std::os::unix::net::UnixStream::connect(&candidate) {
            Ok(_) => return Some(candidate),
            Err(err)
                if matches!(
                    err.kind(),
                    ErrorKind::NotFound | ErrorKind::ConnectionRefused
                ) =>
            {
                continue;
            }
            // Fail closed on permission denied or transient socket backpressure.
            Err(_) => return Some(candidate),
        }
    }

    None
}

#[cfg(windows)]
fn find_active_legacy_node_worker_lease(data_dir: &Path) -> Option<PathBuf> {
    use sha2::{Digest as _, Sha256};

    let host_env = lody_env::HostEnv::from_process().ok()?;
    let user_suffix = hex::encode(Sha256::digest(
        host_env.windows_host_pipe_identity().as_bytes(),
    ));
    let user_suffix_short = &user_suffix[..16];
    let resolved_dir = fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let dir_str = resolved_dir.to_string_lossy();
    let dir_str = dir_str.strip_prefix(r"\\?\").unwrap_or(&dir_str);
    let pipe_suffix = hex::encode(Sha256::digest(
        format!("{user_suffix_short}:{dir_str}").as_bytes(),
    ));
    let pipe_suffix_short = &pipe_suffix[..16];
    for namespace in ["lody", "lody-local"] {
        let pipe_path = format!(r"\\.\pipe\{namespace}-worker-{pipe_suffix_short}");
        if is_live_daemon_endpoint(&pipe_path) {
            return Some(PathBuf::from(pipe_path));
        }
    }
    None
}

#[cfg(not(any(unix, windows)))]
fn find_active_legacy_node_worker_lease(_data_dir: &Path) -> Option<PathBuf> {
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

/// Compares semantic version strings using numeric core precedence and ASCII pre-release rules.
pub fn compare_semver(left: &str, right: &str) -> Ordering {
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
    use std::cmp::Ordering;

    #[test]
    fn semver_ordering_distinguishes_older_same_and_newer() {
        assert_eq!(compare_semver("0.1.0", "0.1.0"), Ordering::Equal);
        assert_eq!(compare_semver("0.2.0", "0.1.0"), Ordering::Greater);
        assert_eq!(compare_semver("0.0.9", "0.1.0"), Ordering::Less);
        assert_eq!(compare_semver("1.0.0", "1.0.0-rc.1"), Ordering::Greater);
        assert_eq!(compare_semver("1.0.0-alpha", "1.0.0-beta"), Ordering::Less);
    }

    #[cfg(unix)]
    #[test]
    #[expect(
        clippy::disallowed_methods,
        reason = "bounds a real wait for another process to release the socket"
    )]
    fn data_dir_lock_refuses_live_legacy_node_worker_lease_and_allows_stale_socket() {
        use std::os::unix::net::UnixListener;

        for sock_name in ["lody-worker.sock", "lody-local-worker.sock", "w.sock"] {
            let dir = tempfile::tempdir().expect("tempdir");
            let run_dir = dir.path().join("run");
            fs::create_dir_all(&run_dir).expect("mkdir run");
            let sock_path = run_dir.join(sock_name);

            let listener = UnixListener::bind(&sock_path).expect("bind worker lease sock");
            let conflict = match DataDirLock::try_acquire(dir.path(), "0.1.0", 1) {
                Err(err) => err,
                Ok(_) => panic!("must refuse startup while Node worker lease {sock_name} is live"),
            };
            let details = conflict
                .as_conflict()
                .expect("worker lease contention must produce structured Conflict");
            assert_eq!(details.error_code, ERROR_CODE_LOCKED_LEGACY_OR_OTHER);
            assert_eq!(details.kind, LockConflictKind::LegacyOrOtherImplementation);
            assert_eq!(details.lock_path, sock_path);

            // Dropping the listener leaves a dead socket file on disk (crash aftermath).
            // In a parallel test process, a sibling thread's pre-exec fork can briefly hold
            // a duplicate of the listener fd after close(); wait for the kernel to refuse
            // connections before testing dead-socket startup once.
            drop(listener);
            assert!(sock_path.exists());
            let closed_deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            loop {
                match std::os::unix::net::UnixStream::connect(&sock_path) {
                    Err(err) if err.kind() == ErrorKind::ConnectionRefused => break,
                    Ok(_) => {
                        assert!(
                            std::time::Instant::now() < closed_deadline,
                            "dropped worker lease socket {} still accepted connections after 2s",
                            sock_path.display()
                        );
                        std::thread::yield_now();
                    }
                    Err(err) => panic!(
                        "unexpected probe error for dropped socket {}: {err}",
                        sock_path.display()
                    ),
                }
            }
            let acquired = DataDirLock::try_acquire(dir.path(), "0.1.0", 1)
                .expect("dead worker lease socket must not block startup");
            drop(acquired);
        }
    }
}
