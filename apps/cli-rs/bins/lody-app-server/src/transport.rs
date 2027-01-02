use crate::queue::{OutboundQueue, QueuedOutboundAction};
use crate::router::{AppServerState, ConnectionDirective, ConnectionSession, ServerPhase};
use lody_app_protocol::{
    HybridFrameHeader, JsonRpcNotification, MAX_WIRE_FRAME_HEADER_BYTES,
    MAX_WIRE_FRAME_PAYLOAD_BYTES, METHOD_HOST_PREEMPTED, WIRE_FRAME_HEADER_BYTES, WireFrame,
    WireFrameKind, WireFrameReassembler,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use lody_runtime::lock::{ExclusiveFileLock, ensure_private_dir, socket_lock_path};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::oneshot;

/// Canonical Windows Named Pipe owner-only SDDL policy (`<USER_SID>` + `SYSTEM` full access).
pub const WINDOWS_PIPE_OWNER_SDDL_POLICY: &str = lody_win_pipe_acl::OWNER_SDDL_POLICY_TEMPLATE;

const MAX_RAW_READ_BUFFER_BYTES: usize = WIRE_FRAME_HEADER_BYTES
    + MAX_WIRE_FRAME_HEADER_BYTES
    + MAX_WIRE_FRAME_PAYLOAD_BYTES
    + 64 * 1024;
const RAW_READ_COMPACT_THRESHOLD_BYTES: usize = 64 * 1024;

/// Cursor-backed read buffer avoiding O(N²) `Vec::drain(..consumed)` on multi-frame bursts.
struct RawReadBuffer {
    buf: Vec<u8>,
    read_pos: usize,
    max_bytes: usize,
}

impl RawReadBuffer {
    fn with_capacity(capacity: usize, max_bytes: usize) -> Self {
        Self {
            buf: Vec::with_capacity(capacity),
            read_pos: 0,
            max_bytes,
        }
    }

    fn push(&mut self, chunk: &[u8]) -> Result<(), ()> {
        let unread = self.buf.len().saturating_sub(self.read_pos);
        if unread.saturating_add(chunk.len()) > self.max_bytes {
            return Err(());
        }
        if self.buf.len().saturating_add(chunk.len()) > self.max_bytes {
            self.buf.drain(..self.read_pos);
            self.read_pos = 0;
        }
        self.buf.extend_from_slice(chunk);
        Ok(())
    }

    fn unread(&self) -> &[u8] {
        self.buf.get(self.read_pos..).unwrap_or(&[])
    }

    fn consume(&mut self, consumed: usize) {
        self.read_pos = (self.read_pos.saturating_add(consumed)).min(self.buf.len());
    }

    fn compact(&mut self) {
        if self.read_pos == self.buf.len() {
            self.buf.clear();
            self.read_pos = 0;
        } else if self.read_pos >= RAW_READ_COMPACT_THRESHOLD_BYTES {
            self.buf.drain(..self.read_pos);
            self.read_pos = 0;
        }
    }
}

/// Supported transport endpoints for `lody-app-server`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ListenTarget {
    /// Raw 18-byte hybrid frames over a `0600` Unix Domain Socket.
    UnixSocket(PathBuf),
    /// Raw 18-byte hybrid frames over a Windows Named Pipe.
    NamedPipe(String),
    /// Line-delimited JSON-RPC 2.0 over stdin/stdout (deterministic tests & harness).
    Stdio,
}

impl ListenTarget {
    /// Parses `--listen` endpoint strings (`unix://...`, `pipe://...`, `stdio://`, or a bare socket path).
    pub fn parse(raw: &str) -> PortResult<Self> {
        let trimmed = raw.trim();
        if trimmed == "stdio://" || trimmed == "stdio" {
            return Ok(Self::Stdio);
        }
        if let Some(rest) = trimmed.strip_prefix("unix://") {
            if rest.trim().is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "unix:// listen endpoint requires a non-empty socket path",
                ));
            }
            return Ok(Self::UnixSocket(PathBuf::from(rest)));
        }
        if let Some(rest) = trimmed.strip_prefix("pipe://") {
            if rest.trim().is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "pipe:// listen endpoint requires a non-empty pipe name",
                ));
            }
            return Ok(Self::NamedPipe(rest.to_string()));
        }
        if trimmed.contains("://") {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported listen endpoint scheme '{trimmed}'"),
            ));
        }
        if trimmed.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "listen endpoint must not be empty",
            ));
        }
        Ok(Self::UnixSocket(PathBuf::from(trimmed)))
    }

    /// Canonical `--listen` URI representation for `app-server.json`.
    pub fn to_endpoint_uri(&self) -> String {
        match self {
            Self::UnixSocket(p) => format!("unix://{}", p.display()),
            Self::NamedPipe(name) => format!("pipe://{name}"),
            Self::Stdio => "stdio://".to_string(),
        }
    }
}

fn default_transport_name() -> String {
    "raw-pipe-v1".to_string()
}

/// Public non-secret runtime metadata written to `<data_dir>/run/app-server.json` (`0600`).
///
/// Intentionally excludes `host_secret`, `runner_token`, `ui_token`, and all credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppServerEndpointMetadata {
    pub pid: u32,
    pub endpoint: String,
    pub protocol_version: u32,
    pub version: String,
    #[serde(default = "default_transport_name")]
    pub transport: String,
}

impl AppServerEndpointMetadata {
    /// Returns `<data_dir>/run/app-server.json`.
    pub fn file_path(data_dir: &Path) -> PathBuf {
        data_dir.join("run").join("app-server.json")
    }

    /// Reads and parses `<data_dir>/run/app-server.json` if present and valid.
    pub fn read(data_dir: &Path) -> Option<Self> {
        let raw = fs::read_to_string(Self::file_path(data_dir)).ok()?;
        serde_json::from_str::<Self>(&raw).ok()
    }

    /// Atomically writes `app-server.json` with `0700` `run/` directory and `0600` file permissions.
    pub fn write_atomic(data_dir: &Path, meta: &Self) -> PortResult<PathBuf> {
        let dest = Self::file_path(data_dir);
        let run_dir = dest.parent().ok_or_else(|| {
            PortError::new(PortErrorKind::Internal, "app-server.json missing parent")
        })?;
        ensure_private_dir(run_dir)?;

        let json_bytes = serde_json::to_vec_pretty(meta)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

        let tmp_path = run_dir.join(format!(".tmp-app-server-{}.json", meta.pid));
        let mut opts = OpenOptions::new();
        opts.create(true).write(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp_path).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to create {}: {e}", tmp_path.display()),
                e,
            )
        })?;
        file.write_all(&json_bytes).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("write tmp descriptor: {e}"),
                e,
            )
        })?;
        file.write_all(b"\n").map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("write tmp newline: {e}"),
                e,
            )
        })?;
        file.sync_all().map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("sync tmp descriptor: {e}"),
                e,
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)).map_err(|e| {
                PortError::from_source(
                    PortErrorKind::Internal,
                    format!("failed to chmod 0600 {}: {e}", tmp_path.display()),
                    e,
                )
            })?;
        }
        fs::rename(&tmp_path, &dest).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to rename {}: {e}", dest.display()),
                e,
            )
        })?;
        Ok(dest)
    }

    /// Removes `app-server.json` only if it currently belongs to `pid`.
    pub fn remove_if_pid(data_dir: &Path, pid: u32) {
        let path = Self::file_path(data_dir);
        let Ok(raw) = fs::read_to_string(&path) else {
            return;
        };
        let Ok(parsed) = serde_json::from_str::<Self>(&raw) else {
            return;
        };
        if parsed.pid == pid
            && let Err(err) = fs::remove_file(&path)
        {
            lody_telemetry::tracing::debug!(
                path = %path.display(),
                error = %err,
                "failed to remove app-server.json on shutdown"
            );
        }
    }
}

/// Handle to a running `lody-app-server` listener allowing graceful shutdown in tests and hosts.
pub struct RunningAppServer {
    pub endpoint: ListenTarget,
    shutdown_tx: Option<oneshot::Sender<()>>,
    fatal_rx: Option<oneshot::Receiver<String>>,
    join_handle: tokio::task::JoinHandle<()>,
}

impl RunningAppServer {
    /// Signals the server listener to stop and waits for it to exit.
    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take()
            && tx.send(()).is_err()
        {
            lody_telemetry::tracing::debug!("app-server listener already stopped");
        }
        drop(self.fatal_rx.take());
        if let Err(err) = self.join_handle.await {
            lody_telemetry::tracing::debug!(error = %err, "app-server listener task join failed");
        }
    }

    /// Waits until the listener exits fatally (returns `Some(reason)` on fatal accept error,
    /// `None` if the listener task panicked/stopped unexpectedly without fatal reason).
    pub async fn wait_fatal(&mut self) -> Option<String> {
        let rx = self.fatal_rx.take()?;
        rx.await.ok()
    }

    /// Waits for the server listener to exit naturally (e.g. after `server/shutdown` RPC).
    pub async fn wait_for_exit(self) {
        let keep_tx = self.shutdown_tx;
        let keep_fatal = self.fatal_rx;
        if let Err(err) = self.join_handle.await {
            lody_telemetry::tracing::debug!(error = %err, "app-server listener task join failed");
        }
        drop(keep_fatal);
        drop(keep_tx);
    }
}

/// Classifies whether a listener accept error is transient (retryable with backoff)
/// or fatal (requiring clean server exit and lock release).
pub fn is_transient_accept_error(err: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    if matches!(
        err.kind(),
        ErrorKind::ConnectionAborted
            | ErrorKind::ConnectionReset
            | ErrorKind::BrokenPipe
            | ErrorKind::Interrupted
            | ErrorKind::WouldBlock
            | ErrorKind::TimedOut
    ) {
        return true;
    }
    match err.raw_os_error() {
        #[cfg(unix)]
        // ENOMEM (12), ENFILE (23), EMFILE (24), ECONNABORTED (macOS 53 / Linux 103), ENOBUFS (macOS 55 / Linux 105), EPROTO (71 / 100)
        Some(12 | 23 | 24 | 53 | 55 | 71 | 100 | 103 | 105) => true,
        #[cfg(windows)]
        // ERROR_NO_DATA (232), ERROR_PIPE_NOT_CONNECTED (233), WSAEMFILE (10024), WSAECONNABORTED (10053), WSAECONNRESET (10054)
        Some(232 | 233 | 10024 | 10053 | 10054) => true,
        _ => false,
    }
}

#[cfg(unix)]
const INITIAL_ACCEPT_BACKOFF_MS: u64 = 5;
#[cfg(unix)]
const MAX_ACCEPT_BACKOFF_MS: u64 = 250;

/// Returns the maximum `sockaddr_un.sun_path` buffer size on the current Unix target.
#[cfg(unix)]
pub const fn max_sun_path_bytes() -> usize {
    if cfg!(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    )) {
        104
    } else {
        108
    }
}

/// Spawns a hardened raw-pipe UDS `lody-app-server` listener (`0700` dir, `flock` lockfile
/// takeover, `sun_path` limit validation, `0600` socket, `peer_cred` UID enforcement).
#[cfg(unix)]
pub fn start_uds_server(
    socket_path: &Path,
    state: Arc<AppServerState>,
) -> PortResult<RunningAppServer> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let sun_path_limit = max_sun_path_bytes();
    let path_bytes = socket_path.as_os_str().as_encoded_bytes().len();
    if path_bytes >= sun_path_limit {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "UDS path length ({path_bytes} bytes) must be < {sun_path_limit} bytes for sun_path: {}",
                socket_path.display()
            ),
        ));
    }

    if let Some(parent) = socket_path.parent() {
        ensure_private_dir(parent)?;
    }

    // Lockfile-first takeover: never unlink an active instance's socket.
    let lock_path = socket_lock_path(socket_path);
    let Some(socket_lock) = ExclusiveFileLock::try_acquire(&lock_path)? else {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!(
                "another active lody-app-server instance holds lock {}",
                lock_path.display()
            ),
        ));
    };

    if fs::symlink_metadata(socket_path).is_ok() {
        fs::remove_file(socket_path).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Conflict,
                format!(
                    "failed to remove stale socket {}: {e}",
                    socket_path.display()
                ),
                e,
            )
        })?;
    }

    let listener = tokio::net::UnixListener::bind(socket_path).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("failed to bind UDS {}: {e}", socket_path.display()),
            e,
        )
    })?;
    fs::set_permissions(socket_path, fs::Permissions::from_mode(0o600)).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!(
                "failed to enforce 0600 permissions on {}: {e}",
                socket_path.display()
            ),
            e,
        )
    })?;
    let owner_uid = fs::metadata(socket_path)
        .map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to stat bound UDS {}: {e}", socket_path.display()),
                e,
            )
        })?
        .uid();

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let (fatal_tx, fatal_rx) = oneshot::channel::<String>();
    let owned_path = socket_path.to_path_buf();
    let accept_state = Arc::clone(&state);
    let join_handle = lody_task_scope::spawn_tracked_named(
        "app_server.transport_listener",
        async move {
            let _held_lock = socket_lock;
            let _fatal_guard = fatal_tx;
            let mut listener = Some(listener);
            let mut manual_shutdown = false;
            let mut fatal_reason: Option<String> = None;
            let mut backoff_ms = INITIAL_ACCEPT_BACKOFF_MS;
            while let Some(active_listener) = listener.as_ref() {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        manual_shutdown = true;
                        break;
                    }
                    _ = accept_state.shutdown.wait_draining_or_stopped() => {
                        listener = None;
                        break;
                    }
                    accepted = active_listener.accept() => {
                        match accepted {
                            Ok((stream, _addr)) => {
                                backoff_ms = INITIAL_ACCEPT_BACKOFF_MS;
                                match stream.peer_cred() {
                                    Ok(cred) => {
                                        if cred.uid() != owner_uid {
                                            lody_telemetry::tracing::warn!(
                                                peer_uid = cred.uid(),
                                                owner_uid,
                                                "rejected UDS connection from foreign UID"
                                            );
                                            continue;
                                        }
                                    }
                                    Err(err) => {
                                        // ENOTCONN / early disconnect must not terminate the accept loop.
                                        lody_telemetry::tracing::debug!(
                                            error = %err,
                                            "peer_cred failed on UDS accept; closing connection"
                                        );
                                        continue;
                                    }
                                }
                                let st = Arc::clone(&state);
                                let conn_id = st.ports.ids.next_prefixed("pipe");
                                accept_state.shutdown.spawner().spawn(async move {
                                    if let Err(err) = Box::pin(serve_raw_pipe_stream(stream, st, conn_id)).await {
                                        lody_telemetry::tracing::debug!(error = %err, "UDS pipe connection ended");
                                    }
                                });
                            }
                            Err(err) if is_transient_accept_error(&err) => {
                                lody_telemetry::tracing::warn!(
                                    error = %err,
                                    backoff_ms,
                                    "transient UDS listener accept error; backing off and retrying"
                                );
                                tokio::select! {
                                    _ = &mut shutdown_rx => {
                                        manual_shutdown = true;
                                        break;
                                    }
                                    _ = accept_state.shutdown.wait_draining_or_stopped() => {
                                        listener = None;
                                        break;
                                    }
                                    _ = tokio::time::sleep(std::time::Duration::from_millis(backoff_ms)) => {
                                        backoff_ms = (backoff_ms * 2).min(MAX_ACCEPT_BACKOFF_MS);
                                    }
                                }
                            }
                            Err(err) => {
                                let reason = format!("fatal UDS listener accept error: {err}");
                                lody_telemetry::tracing::error!(error = %err, "fatal UDS listener accept error; exiting listener");
                                fatal_reason = Some(reason);
                                break;
                            }
                        }
                    }
                }
            }
            drop(listener);
            if let Some(reason) = fatal_reason {
                if fs::symlink_metadata(&owned_path).is_ok()
                    && let Err(err) = std::fs::remove_file(&owned_path)
                {
                    lody_telemetry::tracing::debug!(
                        path = %owned_path.display(),
                        error = %err,
                        "failed to remove UDS socket after fatal accept error"
                    );
                }
                if _fatal_guard.send(reason).is_err() {
                    lody_telemetry::tracing::debug!("fatal listener receiver already dropped");
                }
                return;
            }
            if !manual_shutdown {
                tokio::select! {
                    _ = &mut shutdown_rx => {}
                    _ = accept_state.shutdown.drive_drain_to_stopped(
                        &accept_state.diagnostics,
                        accept_state.ports.clock.as_ref(),
                    ) => {}
                }
            }
            if fs::symlink_metadata(&owned_path).is_ok()
                && let Err(err) = std::fs::remove_file(&owned_path)
            {
                lody_telemetry::tracing::debug!(
                    path = %owned_path.display(),
                    error = %err,
                    "failed to remove UDS socket on shutdown"
                );
            }
        },
    );

    Ok(RunningAppServer {
        endpoint: ListenTarget::UnixSocket(socket_path.to_path_buf()),
        shutdown_tx: Some(shutdown_tx),
        fatal_rx: Some(fatal_rx),
        join_handle,
    })
}

#[cfg(not(unix))]
pub fn start_uds_server(
    _socket_path: &Path,
    _state: Arc<AppServerState>,
) -> PortResult<RunningAppServer> {
    Err(PortError::capability_unavailable("unix-domain-socket"))
}

/// Spawns a hardened raw-pipe Windows Named Pipe `lody-app-server` listener
/// (`first_pipe_instance(true)` on first instance only, `reject_remote_clients(true)`,
/// owner-only SDDL `D:P(A;;GA;;;<USER_SID>)(A;;GA;;;SY)` via `lody-win-pipe-acl`,
/// pre-created standby instances to prevent `ERROR_PIPE_BUSY` races, explicit close frames).
#[cfg(windows)]
pub fn start_named_pipe_server(
    pipe_name: &str,
    state: Arc<AppServerState>,
) -> PortResult<RunningAppServer> {
    use std::collections::VecDeque;

    let create_standby = |name: &str| lody_win_pipe_acl::create_owner_only_named_pipe(name, false);

    let first_server =
        lody_win_pipe_acl::create_owner_only_named_pipe(pipe_name, true).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to create named pipe {pipe_name}: {e}"),
                e,
            )
        })?;

    let mut standby = VecDeque::with_capacity(2);
    for _ in 0..2 {
        match create_standby(pipe_name) {
            Ok(inst) => standby.push_back(inst),
            Err(err) => {
                lody_telemetry::tracing::debug!(error = %err, "failed to pre-spawn standby named pipe");
            }
        }
    }

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let (fatal_tx, fatal_rx) = oneshot::channel::<String>();
    let pipe_owned = pipe_name.to_string();
    let accept_state = Arc::clone(&state);
    let join_handle = lody_task_scope::spawn_tracked_named(
        "app_server.transport_accept",
        async move {
            let mut current = Some(first_server);
            let mut manual_shutdown = false;
            let mut fatal_reason: Option<String> = None;
            let mut backoff_ms: u64 = 5;
            let next_standby = |standby: &mut VecDeque<_>, pipe_owned: &str| {
                if let Some(ready_standby) = standby.pop_front() {
                    if let Ok(replenish) = create_standby(pipe_owned) {
                        standby.push_back(replenish);
                    }
                    Ok(ready_standby)
                } else {
                    create_standby(pipe_owned)
                }
            };
            while let Some(active_pipe) = current.as_ref() {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        manual_shutdown = true;
                        break;
                    }
                    _ = accept_state.shutdown.wait_draining_or_stopped() => {
                        current = None;
                        break;
                    }
                    res = active_pipe.connect() => {
                        match res {
                            Ok(()) => {
                                backoff_ms = 5;
                                let next = match next_standby(&mut standby, &pipe_owned) {
                                    Ok(inst) => inst,
                                    Err(err) => {
                                        fatal_reason = Some(format!("failed to create next named pipe instance: {err}"));
                                        lody_telemetry::tracing::error!(error = %err, "failed to create next named pipe instance");
                                        break;
                                    }
                                };
                                if let Some(connected) = current.replace(next) {
                                    let st = Arc::clone(&state);
                                    let conn_id = st.ports.ids.next_prefixed("pipe");
                                    accept_state.shutdown.spawner().spawn(async move {
                                        if let Err(err) = Box::pin(serve_raw_pipe_stream(connected, st, conn_id)).await {
                                            lody_telemetry::tracing::debug!(error = %err, "Named Pipe connection ended");
                                        }
                                    });
                                }
                            }
                            Err(err) if is_transient_accept_error(&err) => {
                                lody_telemetry::tracing::warn!(
                                    error = %err,
                                    backoff_ms,
                                    "transient named pipe connect error; rotating instance and retrying"
                                );
                                let next = match next_standby(&mut standby, &pipe_owned) {
                                    Ok(inst) => inst,
                                    Err(create_err) => {
                                        fatal_reason = Some(format!("failed to replace named pipe instance: {create_err}"));
                                        lody_telemetry::tracing::error!(error = %create_err, "failed to replace named pipe instance");
                                        break;
                                    }
                                };
                                current = Some(next);
                                tokio::select! {
                                    _ = &mut shutdown_rx => {
                                        manual_shutdown = true;
                                        break;
                                    }
                                    _ = accept_state.shutdown.wait_draining_or_stopped() => {
                                        current = None;
                                        break;
                                    }
                                    _ = tokio::time::sleep(std::time::Duration::from_millis(backoff_ms)) => {
                                        backoff_ms = (backoff_ms * 2).min(250);
                                    }
                                }
                            }
                            Err(err) => {
                                fatal_reason = Some(format!("fatal named pipe connect error: {err}"));
                                lody_telemetry::tracing::error!(error = %err, "fatal named pipe connect failed");
                                break;
                            }
                        }
                    }
                }
            }
            drop(current);
            drop(standby);
            if let Some(reason) = fatal_reason {
                if fatal_tx.send(reason).is_err() {
                    lody_telemetry::tracing::debug!("fatal listener receiver already dropped");
                }
                return;
            }
            if !manual_shutdown {
                tokio::select! {
                    _ = &mut shutdown_rx => {}
                    _ = accept_state.shutdown.drive_drain_to_stopped(
                        &accept_state.diagnostics,
                        accept_state.ports.clock.as_ref(),
                    ) => {}
                }
            }
            drop(fatal_tx);
        },
    );

    Ok(RunningAppServer {
        endpoint: ListenTarget::NamedPipe(pipe_name.to_string()),
        shutdown_tx: Some(shutdown_tx),
        fatal_rx: Some(fatal_rx),
        join_handle,
    })
}

#[cfg(not(windows))]
pub fn start_named_pipe_server(
    _pipe_name: &str,
    _state: Arc<AppServerState>,
) -> PortResult<RunningAppServer> {
    Err(PortError::capability_unavailable("windows-named-pipe"))
}

/// Serves one raw duplex pipe stream using the 18-byte fixed big-endian hybrid frame protocol,
/// 3-level anti-HoL priority scheduling, 16 MiB outbound budget, and `seq_id`/`ack_id` replay.
pub async fn serve_raw_pipe_stream<S>(
    stream: S,
    state: Arc<AppServerState>,
    connection_id: String,
) -> PortResult<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut reader, mut writer) = tokio::io::split(stream);
    let outbound = Arc::new(OutboundQueue::new(state.outbound_config));
    let connected_at_ms = state.ports.clock.now_epoch_ms().as_i64();
    state.diagnostics.register_connection(
        connection_id.clone(),
        connected_at_ms,
        Arc::clone(&outbound),
    );
    let mut session = ConnectionSession::new(
        Arc::clone(&state),
        connection_id.clone(),
        true,
        Arc::clone(&outbound),
    );

    let writer_outbound = Arc::clone(&outbound);
    let (writer_done_tx, mut writer_done_rx) = oneshot::channel::<()>();
    let mut writer_task = state.shutdown.spawner().spawn_tracked(async move {
        while let Some((action, latest_ack_id, has_more)) = writer_outbound.next_action().await {
            match action {
                QueuedOutboundAction::Wire(mut frame) => {
                    if frame.ack_id == 0 && latest_ack_id > 0 {
                        frame.ack_id = latest_ack_id;
                    }
                    let encoded = match frame.encode() {
                        Ok(bytes) => bytes,
                        Err(err) => {
                            lody_telemetry::tracing::warn!(error = %err, "failed to encode outbound WireFrame");
                            continue;
                        }
                    };
                    if writer.write_all(&encoded).await.is_err() {
                        break;
                    }
                    if (!has_more || frame.kind.is_control()) && writer.flush().await.is_err() {
                        break;
                    }
                }
                QueuedOutboundAction::GracefulPreempt(notice) => {
                    if let Ok(params) = serde_json::to_value(&notice)
                        && let Ok(payload) = serde_json::to_vec(&JsonRpcNotification::new(
                            METHOD_HOST_PREEMPTED,
                            Some(params),
                        ))
                    {
                        let frame = WireFrame::new(
                            WireFrameKind::RpcJson,
                            0,
                            latest_ack_id,
                            0,
                            None,
                            payload,
                        );
                        if let Ok(encoded) = frame.encode()
                            && writer.write_all(&encoded).await.is_err()
                        {
                            break;
                        }
                    }
                    if let Ok(close_frame) = WireFrame::control(
                        WireFrameKind::Close,
                        latest_ack_id,
                        Some(HybridFrameHeader {
                            close_reason: Some("host_preempted".to_string()),
                            ..HybridFrameHeader::default()
                        }),
                    ) && let Ok(encoded) = close_frame.encode()
                        && writer.write_all(&encoded).await.is_err()
                    {
                        break;
                    }
                    if let Err(err) = writer.flush().await {
                        lody_telemetry::tracing::debug!(error = %err, "flush during host preemption");
                    }
                    break;
                }
                QueuedOutboundAction::Close { reason, flushed } => {
                    if let Ok(close_frame) = WireFrame::control(
                        WireFrameKind::Close,
                        latest_ack_id,
                        Some(HybridFrameHeader {
                            close_reason: reason,
                            ..HybridFrameHeader::default()
                        }),
                    ) && let Ok(encoded) = close_frame.encode()
                        && writer.write_all(&encoded).await.is_err()
                    {
                        drop(flushed);
                        break;
                    }
                    if let Err(err) = writer.flush().await {
                        lody_telemetry::tracing::debug!(error = %err, "flush during explicit close");
                    }
                    if let Some(signal) = flushed {
                        signal.mark_flushed();
                    }
                    break;
                }
            }
        }
        if writer_done_tx.send(()).is_err() {
            lody_telemetry::tracing::debug!("reader already exited before writer finished");
        }
    });

    let mut read_buf = RawReadBuffer::with_capacity(8192, MAX_RAW_READ_BUFFER_BYTES);
    let mut scratch = [0u8; 16 * 1024];
    let mut reassembler = WireFrameReassembler::new();
    let mut graceful_or_silent_close = false;

    'read_loop: loop {
        tokio::select! {
            _ = state.shutdown.wait_stopped() => {
                outbound.close_now();
                break 'read_loop;
            }
            _ = &mut writer_done_rx => {
                break 'read_loop;
            }
            read_res = reader.read(&mut scratch) => {
                let n = match read_res {
                    Ok(0) | Err(_) => break 'read_loop,
                    Ok(n) => n,
                };
                let Some(slice) = scratch.get(..n) else {
                    break 'read_loop;
                };
                if read_buf.push(slice).is_err() {
                    lody_telemetry::tracing::warn!(
                        conn_id = %connection_id,
                        error_class = lody_telemetry::ErrorClass::Actionable.as_str(),
                        error_code = lody_app_protocol::error_codes::PAYLOAD_TOO_LARGE,
                        "raw pipe read buffer exceeded frame ceiling"
                    );
                    state.diagnostics.record_event(
                        state.ports.clock.now_epoch_ms().as_i64(),
                        "transport",
                        "read_buffer_overflow",
                        None,
                        Some(&connection_id),
                        Some(lody_telemetry::ErrorClass::Actionable),
                        Some(lody_app_protocol::error_codes::PAYLOAD_TOO_LARGE),
                        "raw pipe read buffer exceeded frame ceiling",
                    );
                    outbound.close_now();
                    graceful_or_silent_close = true;
                    break 'read_loop;
                }

                loop {
                    match WireFrame::try_decode_prefix(read_buf.unread()) {
                        Ok(Some((frame, consumed))) => {
                            read_buf.consume(consumed);
                            match reassembler.push(frame) {
                                Ok(Some(msg)) => {
                                    if matches!(state.shutdown.phase(), ServerPhase::Stopped) {
                                        outbound.close_now();
                                        graceful_or_silent_close = true;
                                        break 'read_loop;
                                    }
                                    match session.dispatch_wire_message(msg) {
                                        ConnectionDirective::Continue => {}
                                        ConnectionDirective::CloseSilently => {
                                            outbound.close_now();
                                            graceful_or_silent_close = true;
                                            break 'read_loop;
                                        }
                                        ConnectionDirective::CloseGracefully => {
                                            outbound.enqueue_close(Some("peer_close".to_string()));
                                            graceful_or_silent_close = true;
                                            break 'read_loop;
                                        }
                                    }
                                }
                                Ok(None) => {}
                                Err(err) => {
                                    lody_telemetry::tracing::warn!(
                                        conn_id = %connection_id,
                                        error_class = lody_telemetry::ErrorClass::Actionable.as_str(),
                                        error = %err,
                                        "wire reassembly rejected"
                                    );
                                    state.diagnostics.record_event(
                                        state.ports.clock.now_epoch_ms().as_i64(),
                                        "transport",
                                        "wire_reassembly_rejected",
                                        None,
                                        Some(&connection_id),
                                        Some(lody_telemetry::ErrorClass::Actionable),
                                        Some(lody_app_protocol::error_codes::INVALID_REQUEST),
                                        &err.to_string(),
                                    );
                                    outbound.close_now();
                                    graceful_or_silent_close = true;
                                    break 'read_loop;
                                }
                            }
                        }
                        Ok(None) => {
                            read_buf.compact();
                            break;
                        }
                        Err(err) => {
                            lody_telemetry::tracing::warn!(
                                conn_id = %connection_id,
                                error_class = lody_telemetry::ErrorClass::Actionable.as_str(),
                                error = %err,
                                "wire frame decode rejected"
                            );
                            state.diagnostics.record_event(
                                state.ports.clock.now_epoch_ms().as_i64(),
                                "transport",
                                "wire_decode_rejected",
                                None,
                                Some(&connection_id),
                                Some(lody_telemetry::ErrorClass::Actionable),
                                Some(lody_app_protocol::error_codes::PARSE_ERROR),
                                &err.to_string(),
                            );
                            outbound.close_now();
                            graceful_or_silent_close = true;
                            break 'read_loop;
                        }
                    }
                }
            }
        }
    }

    session.shutdown_in_flight().await;
    session.on_disconnect();
    if graceful_or_silent_close {
        match tokio::time::timeout(std::time::Duration::from_millis(500), &mut writer_task).await {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                lody_telemetry::tracing::debug!(error = %err, "writer task join failed");
            }
            Err(_) => {
                writer_task.abort();
            }
        }
    } else {
        writer_task.abort();
    }
    Ok(())
}

/// Serves a single line-delimited JSON-RPC 2.0 stream (`stdio://`) over arbitrary async streams.
pub async fn serve_ndjson_stream<R, W>(
    reader: R,
    mut writer: W,
    state: Arc<AppServerState>,
    connection_id: String,
) -> PortResult<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut lines = BufReader::new(reader).lines();
    let outbound = Arc::new(OutboundQueue::new(state.outbound_config));
    let connected_at_ms = state.ports.clock.now_epoch_ms().as_i64();
    state.diagnostics.register_connection(
        connection_id.clone(),
        connected_at_ms,
        Arc::clone(&outbound),
    );
    let shutdown_state = Arc::clone(&state);
    let mut session = ConnectionSession::new(state, connection_id, false, Arc::clone(&outbound));
    let mut outbound_reassembler = WireFrameReassembler::new();

    loop {
        tokio::select! {
            _ = shutdown_state.shutdown.wait_stopped() => {
                outbound.close_now();
                break;
            }
            outbound_item = outbound.next_action() => {
                let Some((action, _ack_id, _has_more)) = outbound_item else {
                    break;
                };
                match action {
                    QueuedOutboundAction::Wire(frame) => {
                        if frame.kind == WireFrameKind::RpcJson {
                            match outbound_reassembler.push(*frame) {
                                Ok(Some(msg)) => {
                                    if writer.write_all(&msg.payload).await.is_err()
                                        || writer.write_all(b"\n").await.is_err()
                                        || writer.flush().await.is_err()
                                    {
                                        break;
                                    }
                                }
                                Ok(None) => {}
                                Err(err) => {
                                    lody_telemetry::tracing::warn!(
                                        error = %err,
                                        "failed to reassemble outbound stdio RpcJson frame"
                                    );
                                    break;
                                }
                            }
                        }
                    }
                    QueuedOutboundAction::GracefulPreempt(notice) => {
                        if let Ok(params) = serde_json::to_value(&notice)
                            && let Ok(text) = serde_json::to_string(&JsonRpcNotification::new(
                                METHOD_HOST_PREEMPTED,
                                Some(params),
                            ))
                            && (writer.write_all(text.as_bytes()).await.is_err()
                                || writer.write_all(b"\n").await.is_err()
                                || writer.flush().await.is_err())
                        {
                            break;
                        }
                        break;
                    }
                    QueuedOutboundAction::Close { flushed, .. } => {
                        if let Some(signal) = flushed {
                            signal.mark_flushed();
                        }
                        break;
                    }
                }
            }
            next_line = lines.next_line() => {
                match next_line {
                    Ok(Some(line)) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if matches!(shutdown_state.shutdown.phase(), ServerPhase::Stopped) {
                            outbound.close_now();
                            break;
                        }
                        match session.dispatch_text(trimmed) {
                            ConnectionDirective::Continue => {}
                            ConnectionDirective::CloseSilently => {
                                outbound.close_now();
                                break;
                            }
                            ConnectionDirective::CloseGracefully => break,
                        }
                    }
                    Ok(None) | Err(_) => break,
                }
            }
        }
    }

    session.shutdown_in_flight().await;
    session.on_disconnect();
    Ok(())
}

/// Serves `--listen stdio://` over process stdin/stdout.
pub async fn serve_stdio(state: Arc<AppServerState>) -> PortResult<()> {
    let conn_id = state.ports.ids.next_prefixed("stdio");
    serve_ndjson_stream(tokio::io::stdin(), tokio::io::stdout(), state, conn_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_runtime::lock::{
        DataDirLock, ERROR_CODE_LOCKED_LEGACY_OR_OTHER, ERROR_CODE_LOCKED_SAME_OR_NEWER,
        LockConflictKind, data_dir_lock_path,
    };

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

    fn encode_test_frame(seq_id: u32, payload: &[u8]) -> Vec<u8> {
        WireFrame::new(WireFrameKind::RpcJson, seq_id, 0, 0, None, payload.to_vec())
            .encode()
            .expect("encode frame")
    }

    #[test]
    fn raw_read_buffer_decodes_bursts_partial_frames_and_compacts() {
        let mut rb = RawReadBuffer::with_capacity(64, MAX_RAW_READ_BUFFER_BYTES);

        // Multi-frame burst in one push decodes all frames without draining mid-burst.
        let f1 = encode_test_frame(1, br#"{"jsonrpc":"2.0","id":1}"#);
        let f2 = encode_test_frame(2, br#"{"jsonrpc":"2.0","id":2}"#);
        let f3 = encode_test_frame(3, br#"{"jsonrpc":"2.0","id":3}"#);
        let mut burst = Vec::with_capacity(f1.len() + f2.len() + f3.len());
        burst.extend_from_slice(&f1);
        burst.extend_from_slice(&f2);
        burst.extend_from_slice(&f3);
        rb.push(&burst).expect("push burst");

        let mut decoded_seqs = Vec::new();
        while let Some((frame, consumed)) =
            WireFrame::try_decode_prefix(rb.unread()).expect("decode prefix")
        {
            decoded_seqs.push(frame.seq_id);
            rb.consume(consumed);
        }
        assert_eq!(decoded_seqs, vec![1, 2, 3]);
        assert_eq!(rb.read_pos, burst.len());
        rb.compact();
        assert_eq!(rb.buf.len(), 0);
        assert_eq!(rb.read_pos, 0);

        // Partial frame split across multiple pushes decodes once complete.
        let split_frame = encode_test_frame(4, br#"{"jsonrpc":"2.0","id":4,"ok":true}"#);
        let (part1, part2) = split_frame.split_at(11);
        let (part2, part3) = part2.split_at(10);
        rb.push(part1).expect("push part1");
        assert!(
            WireFrame::try_decode_prefix(rb.unread())
                .expect("partial1")
                .is_none()
        );
        rb.compact();
        rb.push(part2).expect("push part2");
        assert!(
            WireFrame::try_decode_prefix(rb.unread())
                .expect("partial2")
                .is_none()
        );
        rb.compact();
        rb.push(part3).expect("push part3");
        let (frame, consumed) = WireFrame::try_decode_prefix(rb.unread())
            .expect("decode complete")
            .expect("frame present");
        assert_eq!(frame.seq_id, 4);
        rb.consume(consumed);
        rb.compact();
        assert!(rb.buf.is_empty());
        assert_eq!(rb.read_pos, 0);

        // Compaction triggers once read_pos >= 64 KiB while preserving trailing unread bytes.
        let chunk_payload = vec![b'x'; 40 * 1024];
        let big_frame_a = encode_test_frame(5, &chunk_payload);
        let big_frame_b = encode_test_frame(6, &chunk_payload);
        let tail_partial = encode_test_frame(7, br#"{"partial":true}"#);
        rb.push(&big_frame_a).expect("push big_a");
        rb.push(&big_frame_b).expect("push big_b");
        rb.push(&tail_partial[..9]).expect("push tail partial");
        let mut big_seqs = Vec::new();
        while let Some((decoded, consumed)) =
            WireFrame::try_decode_prefix(rb.unread()).expect("decode big")
        {
            big_seqs.push(decoded.seq_id);
            rb.consume(consumed);
        }
        assert_eq!(big_seqs, vec![5, 6]);
        assert!(rb.read_pos >= RAW_READ_COMPACT_THRESHOLD_BYTES);
        rb.compact();
        assert_eq!(rb.read_pos, 0);
        assert_eq!(rb.buf.len(), 9);
        assert_eq!(rb.unread(), &tail_partial[..9]);
        rb.push(&tail_partial[9..]).expect("push tail rest");
        let (tail_decoded, consumed) = WireFrame::try_decode_prefix(rb.unread())
            .expect("decode tail")
            .expect("tail frame");
        assert_eq!(tail_decoded.seq_id, 7);
        rb.consume(consumed);
        rb.compact();
        assert!(rb.buf.is_empty());
    }

    #[test]
    fn raw_read_buffer_enforces_overflow_ceiling_with_nonzero_read_pos() {
        let mut rb = RawReadBuffer::with_capacity(64, 128);
        rb.push(&[1u8; 100]).expect("initial 100 bytes");
        rb.consume(60); // 40 unread bytes, buf.len() == 100, read_pos == 60.

        // buf.len() + 50 == 150 > 128, but unread (40) + 50 == 90 <= 128: compacts and succeeds.
        rb.push(&[2u8; 50])
            .expect("must compact before checking total vec len");
        assert_eq!(rb.read_pos, 0);
        assert_eq!(rb.buf.len(), 90);
        assert_eq!(&rb.unread()[..40], &[1u8; 40][..]);
        assert_eq!(&rb.unread()[40..], &[2u8; 50][..]);

        // Advance cursor by 10 -> 80 unread bytes; adding 49 exceeds 128 unread ceiling.
        rb.consume(10);
        assert!(rb.push(&[3u8; 49]).is_err());
        assert_eq!(rb.unread().len(), 80);

        // Exactly hitting ceiling succeeds after compaction.
        rb.push(&[4u8; 48]).expect("exact ceiling fits");
        assert_eq!(rb.read_pos, 0);
        assert_eq!(rb.buf.len(), 128);
        assert!(rb.push(&[5u8]).is_err());
    }
}
