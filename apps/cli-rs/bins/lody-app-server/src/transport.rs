use crate::queue::{OutboundQueue, QueuedOutboundAction};
use crate::router::{AppServerState, ConnectionDirective, ConnectionSession};
use lody_app_protocol::{
    HybridFrameHeader, JsonRpcNotification, MAX_WIRE_FRAME_HEADER_BYTES,
    MAX_WIRE_FRAME_PAYLOAD_BYTES, METHOD_HOST_PREEMPTED, WIRE_FRAME_HEADER_BYTES, WireFrame,
    WireFrameKind, WireFrameReassembler,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::oneshot;

/// Recommended Windows Named Pipe owner-only SDDL policy (`Owner` + `SYSTEM` full access).
pub const WINDOWS_PIPE_OWNER_SDDL_POLICY: &str = "D:P(A;;GA;;;OW)(A;;GA;;;SY)";

const MAX_RAW_READ_BUFFER_BYTES: usize = WIRE_FRAME_HEADER_BYTES
    + MAX_WIRE_FRAME_HEADER_BYTES
    + MAX_WIRE_FRAME_PAYLOAD_BYTES
    + 64 * 1024;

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
        if let Err(err) = self.join_handle.await {
            lody_telemetry::tracing::debug!(error = %err, "app-server listener task join failed");
        }
    }
}

fn ensure_private_dir(dir: &Path) -> PortResult<()> {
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

#[cfg(unix)]
fn socket_lock_path(socket_path: &Path) -> PathBuf {
    let mut os = socket_path.as_os_str().to_os_string();
    os.push(".lock");
    PathBuf::from(os)
}

#[cfg(unix)]
struct HeldSocketLock {
    release_tx: Option<std::sync::mpsc::Sender<()>>,
    holder: Option<std::thread::JoinHandle<()>>,
}

#[cfg(unix)]
impl HeldSocketLock {
    fn try_acquire(lock_path: &Path) -> PortResult<Option<Self>> {
        use std::io::ErrorKind;
        use std::os::unix::fs::OpenOptionsExt;
        use std::sync::mpsc;

        let path_owned = lock_path.to_path_buf();
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<bool, String>>(1);
        let (release_tx, release_rx) = mpsc::channel::<()>();

        let holder = std::thread::spawn(move || {
            let file = match OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .mode(0o600)
                .open(&path_owned)
            {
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
                        lody_telemetry::tracing::debug!(error = %recv_err, "socket lock released");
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
                    lody_telemetry::tracing::warn!("socket lock holder thread panicked");
                }
                Ok(None)
            }
            Ok(Err(msg)) => {
                if holder.join().is_err() {
                    lody_telemetry::tracing::warn!("socket lock holder thread panicked");
                }
                Err(PortError::new(PortErrorKind::Internal, msg))
            }
            Err(err) => {
                if holder.join().is_err() {
                    lody_telemetry::tracing::warn!("socket lock holder thread panicked");
                }
                Err(PortError::new(PortErrorKind::Internal, err.to_string()))
            }
        }
    }
}

#[cfg(unix)]
impl Drop for HeldSocketLock {
    fn drop(&mut self) {
        drop(self.release_tx.take());
        if let Some(handle) = self.holder.take()
            && handle.join().is_err()
        {
            lody_telemetry::tracing::warn!("socket lock holder thread panicked during drop");
        }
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
    let Some(socket_lock) = HeldSocketLock::try_acquire(&lock_path)? else {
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
    let owned_path = socket_path.to_path_buf();
    let join_handle = tokio::spawn(async move {
        let _held_lock = socket_lock;
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => {
                    break;
                }
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, _addr)) => {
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
                            tokio::spawn(async move {
                                if let Err(err) = serve_raw_pipe_stream(stream, st, conn_id).await {
                                    lody_telemetry::tracing::debug!(error = %err, "UDS pipe connection ended");
                                }
                            });
                        }
                        Err(err) => {
                            lody_telemetry::tracing::warn!(error = %err, "UDS listener accept error");
                            break;
                        }
                    }
                }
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
    });

    Ok(RunningAppServer {
        endpoint: ListenTarget::UnixSocket(socket_path.to_path_buf()),
        shutdown_tx: Some(shutdown_tx),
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
/// pre-created standby instances to prevent `ERROR_PIPE_BUSY` races, explicit close frames).
#[cfg(windows)]
pub fn start_named_pipe_server(
    pipe_name: &str,
    state: Arc<AppServerState>,
) -> PortResult<RunningAppServer> {
    use std::collections::VecDeque;
    use tokio::net::windows::named_pipe::{PipeMode, ServerOptions};

    let create_standby = |name: &str| {
        let mut opts = ServerOptions::new();
        opts.pipe_mode(PipeMode::Byte);
        opts.first_pipe_instance(false);
        opts.reject_remote_clients(true);
        opts.create(name)
    };

    let mut first_opts = ServerOptions::new();
    first_opts.pipe_mode(PipeMode::Byte);
    first_opts.first_pipe_instance(true);
    first_opts.reject_remote_clients(true);
    let first_server = first_opts.create(pipe_name).map_err(|e| {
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
    let pipe_owned = pipe_name.to_string();
    let join_handle = tokio::spawn(async move {
        let mut current = first_server;
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => {
                    break;
                }
                res = current.connect() => {
                    if let Err(err) = res {
                        lody_telemetry::tracing::warn!(error = %err, "named pipe connect failed");
                        break;
                    }
                    let next = if let Some(ready_standby) = standby.pop_front() {
                        if let Ok(replenish) = create_standby(&pipe_owned) {
                            standby.push_back(replenish);
                        }
                        ready_standby
                    } else {
                        match create_standby(&pipe_owned) {
                            Ok(inst) => inst,
                            Err(err) => {
                                lody_telemetry::tracing::warn!(error = %err, "failed to create next named pipe instance");
                                break;
                            }
                        }
                    };
                    let connected = std::mem::replace(&mut current, next);
                    let st = Arc::clone(&state);
                    let conn_id = st.ports.ids.next_prefixed("pipe");
                    tokio::spawn(async move {
                        if let Err(err) = serve_raw_pipe_stream(connected, st, conn_id).await {
                            lody_telemetry::tracing::debug!(error = %err, "Named Pipe connection ended");
                        }
                    });
                }
            }
        }
    });

    Ok(RunningAppServer {
        endpoint: ListenTarget::NamedPipe(pipe_name.to_string()),
        shutdown_tx: Some(shutdown_tx),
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
    let mut session = ConnectionSession::new(
        Arc::clone(&state),
        connection_id,
        true,
        Arc::clone(&outbound),
    );

    let writer_outbound = Arc::clone(&outbound);
    let (writer_done_tx, mut writer_done_rx) = oneshot::channel::<()>();
    let writer_task = tokio::spawn(async move {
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
                QueuedOutboundAction::Close(reason) => {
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
                        break;
                    }
                    if let Err(err) = writer.flush().await {
                        lody_telemetry::tracing::debug!(error = %err, "flush during explicit close");
                    }
                    break;
                }
            }
        }
        if writer_done_tx.send(()).is_err() {
            lody_telemetry::tracing::debug!("reader already exited before writer finished");
        }
    });

    let mut buf: Vec<u8> = Vec::with_capacity(8192);
    let mut scratch = [0u8; 16 * 1024];
    let mut reassembler = WireFrameReassembler::new();
    let mut graceful_or_silent_close = false;

    'read_loop: loop {
        tokio::select! {
            _ = &mut writer_done_rx => {
                break 'read_loop;
            }
            read_res = reader.read(&mut scratch) => {
                let n = match read_res {
                    Ok(0) | Err(_) => break 'read_loop,
                    Ok(n) => n,
                };
                if buf.len().saturating_add(n) > MAX_RAW_READ_BUFFER_BYTES {
                    lody_telemetry::tracing::warn!("raw pipe read buffer exceeded frame ceiling");
                    outbound.close_now();
                    graceful_or_silent_close = true;
                    break 'read_loop;
                }
                buf.extend_from_slice(&scratch[..n]);

                loop {
                    match WireFrame::try_decode_prefix(&buf) {
                        Ok(Some((frame, consumed))) => {
                            buf.drain(..consumed);
                            match reassembler.push(frame) {
                                Ok(Some(msg)) => {
                                    match session.handle_wire_message(msg).await {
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
                                    lody_telemetry::tracing::debug!(error = %err, "wire reassembly rejected");
                                    outbound.close_now();
                                    graceful_or_silent_close = true;
                                    break 'read_loop;
                                }
                            }
                        }
                        Ok(None) => break,
                        Err(err) => {
                            lody_telemetry::tracing::debug!(error = %err, "wire frame decode rejected");
                            outbound.close_now();
                            graceful_or_silent_close = true;
                            break 'read_loop;
                        }
                    }
                }
            }
        }
    }

    session.on_disconnect();
    if graceful_or_silent_close {
        if let Err(err) = writer_task.await {
            lody_telemetry::tracing::debug!(error = %err, "writer task join failed");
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
    let mut session = ConnectionSession::new(state, connection_id, false, Arc::clone(&outbound));

    loop {
        tokio::select! {
            outbound_item = outbound.next_action() => {
                let Some((action, _ack_id, _has_more)) = outbound_item else {
                    break;
                };
                match action {
                    QueuedOutboundAction::Wire(frame) => {
                        if frame.kind == WireFrameKind::RpcJson
                            && (writer.write_all(&frame.payload).await.is_err()
                                || writer.write_all(b"\n").await.is_err()
                                || writer.flush().await.is_err())
                        {
                            break;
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
                    QueuedOutboundAction::Close(_) => {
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
                        match session.handle_text(trimmed).await {
                            ConnectionDirective::Continue => {}
                            ConnectionDirective::CloseSilently
                            | ConnectionDirective::CloseGracefully => break,
                        }
                    }
                    Ok(None) | Err(_) => break,
                }
            }
        }
    }

    session.on_disconnect();
    Ok(())
}

/// Serves `--listen stdio://` over process stdin/stdout.
pub async fn serve_stdio(state: Arc<AppServerState>) -> PortResult<()> {
    let conn_id = state.ports.ids.next_prefixed("stdio");
    serve_ndjson_stream(tokio::io::stdin(), tokio::io::stdout(), state, conn_id).await
}
