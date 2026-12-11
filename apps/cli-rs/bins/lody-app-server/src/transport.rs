use crate::auth::OutboundMessage;
use crate::router::{AppServerState, ConnectionDirective, ConnectionSession};
use futures_util::{SinkExt, StreamExt};
use lody_app_protocol::{JsonRpcNotification, METHOD_HOST_PREEMPTED};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

/// Supported transport endpoints for `lody-app-server`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ListenTarget {
    /// WebSocket over a `0600` Unix Domain Socket.
    UnixSocket(PathBuf),
    /// WebSocket over a Windows Named Pipe.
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
}

/// Public non-secret runtime metadata (intentionally excludes `host_secret` and all tokens).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppServerEndpointMetadata {
    pub pid: u32,
    pub endpoint: String,
    pub protocol_version: u32,
    pub version: String,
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

/// Spawns a WebSocket-over-UDS `lody-app-server` listener with strict `0600` permissions.
#[cfg(unix)]
pub fn start_uds_websocket_server(
    socket_path: &Path,
    state: Arc<AppServerState>,
) -> PortResult<RunningAppServer> {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    if let Some(parent) = socket_path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!(
                    "failed to create socket parent dir {}: {e}",
                    parent.display()
                ),
                e,
            )
        })?;
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700)).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to chmod 0700 {}: {e}", parent.display()),
                e,
            )
        })?;
    }

    if socket_path.exists() {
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

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let owned_path = socket_path.to_path_buf();
    let join_handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => {
                    break;
                }
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, _addr)) => {
                            let st = Arc::clone(&state);
                            let conn_id = st.ports.ids.next_prefixed("ws");
                            tokio::spawn(async move {
                                if let Err(err) = serve_ws_stream(stream, st, conn_id).await {
                                    lody_telemetry::tracing::debug!(error = %err, "UDS WebSocket connection ended");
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
        if owned_path.exists()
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
pub fn start_uds_websocket_server(
    _socket_path: &Path,
    _state: Arc<AppServerState>,
) -> PortResult<RunningAppServer> {
    Err(PortError::capability_unavailable("unix-domain-socket"))
}

/// Spawns a WebSocket-over-Named-Pipe `lody-app-server` listener on Windows.
#[cfg(windows)]
pub fn start_named_pipe_websocket_server(
    pipe_name: &str,
    state: Arc<AppServerState>,
) -> PortResult<RunningAppServer> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let first_server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(pipe_name)
        .map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to create named pipe {pipe_name}: {e}"),
                e,
            )
        })?;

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
                    let connected = current;
                    match ServerOptions::new().create(&pipe_owned) {
                        Ok(next) => {
                            current = next;
                        }
                        Err(err) => {
                            lody_telemetry::tracing::warn!(error = %err, "failed to create next named pipe instance");
                            break;
                        }
                    }
                    let st = Arc::clone(&state);
                    let conn_id = st.ports.ids.next_prefixed("pipe");
                    tokio::spawn(async move {
                        if let Err(err) = serve_ws_stream(connected, st, conn_id).await {
                            lody_telemetry::tracing::debug!(error = %err, "Named Pipe WebSocket connection ended");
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
pub fn start_named_pipe_websocket_server(
    _pipe_name: &str,
    _state: Arc<AppServerState>,
) -> PortResult<RunningAppServer> {
    Err(PortError::capability_unavailable("windows-named-pipe"))
}

/// Serves one upgraded WebSocket stream (Text JSON-RPC 2.0 + Binary `LBF1` frames).
pub async fn serve_ws_stream<S>(
    stream: S,
    state: Arc<AppServerState>,
    connection_id: String,
) -> PortResult<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let ws_stream = tokio_tungstenite::accept_async(stream).await.map_err(|e| {
        PortError::from_source(PortErrorKind::Internal, format!("ws accept: {e}"), e)
    })?;
    let (mut sink, mut source) = ws_stream.split();
    let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<OutboundMessage>();
    let mut session = ConnectionSession::new(state, connection_id, true, outbound_tx);

    loop {
        tokio::select! {
            outbound = outbound_rx.recv() => {
                let Some(msg) = outbound else {
                    break;
                };
                match msg {
                    OutboundMessage::JsonText(text) => {
                        if sink.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    OutboundMessage::Binary(bytes) => {
                        if sink.send(Message::Binary(bytes.into())).await.is_err() {
                            break;
                        }
                    }
                    OutboundMessage::GracefulPreempt(notice) => {
                        if let Ok(params) = serde_json::to_value(&notice)
                            && let Ok(text) = serde_json::to_string(&JsonRpcNotification::new(
                                METHOD_HOST_PREEMPTED,
                                Some(params),
                            ))
                            && sink.send(Message::Text(text.into())).await.is_err()
                        {
                            break;
                        }
                        if let Err(err) = sink.send(Message::Close(None)).await {
                            lody_telemetry::tracing::debug!(error = %err, "close during host preemption");
                        }
                        if let Err(err) = sink.flush().await {
                            lody_telemetry::tracing::debug!(error = %err, "flush during host preemption");
                        }
                        break;
                    }
                }
            }
            inbound = source.next() => {
                let Some(frame_res) = inbound else {
                    break;
                };
                let frame = match frame_res {
                    Ok(f) => f,
                    Err(_) => break,
                };
                match frame {
                    Message::Text(text) => {
                        if session.handle_text(text.as_str()).await == ConnectionDirective::CloseSilently {
                            if let Err(err) = sink.close().await {
                                lody_telemetry::tracing::debug!(error = %err, "silent close after auth failure");
                            }
                            break;
                        }
                    }
                    Message::Binary(bytes) => {
                        if session.handle_binary(bytes.as_ref()).await == ConnectionDirective::CloseSilently {
                            if let Err(err) = sink.close().await {
                                lody_telemetry::tracing::debug!(error = %err, "silent close on binary frame");
                            }
                            break;
                        }
                    }
                    Message::Ping(payload) => {
                        if sink.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Message::Pong(_) | Message::Frame(_) => {}
                    Message::Close(_) => break,
                }
            }
        }
    }

    session.teardown();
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
    let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<OutboundMessage>();
    let mut session = ConnectionSession::new(state, connection_id, false, outbound_tx);

    loop {
        tokio::select! {
            outbound = outbound_rx.recv() => {
                let Some(msg) = outbound else {
                    break;
                };
                match msg {
                    OutboundMessage::JsonText(text) => {
                        if writer.write_all(text.as_bytes()).await.is_err()
                            || writer.write_all(b"\n").await.is_err()
                            || writer.flush().await.is_err()
                        {
                            break;
                        }
                    }
                    OutboundMessage::Binary(_) => {
                        // NDJSON stdio transport never emits raw binary frames.
                    }
                    OutboundMessage::GracefulPreempt(notice) => {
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
                }
            }
            next_line = lines.next_line() => {
                match next_line {
                    Ok(Some(line)) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if session.handle_text(trimmed).await == ConnectionDirective::CloseSilently {
                            break;
                        }
                    }
                    Ok(None) | Err(_) => break,
                }
            }
        }
    }

    session.teardown();
    Ok(())
}

/// Serves `--listen stdio://` over process stdin/stdout.
pub async fn serve_stdio(state: Arc<AppServerState>) -> PortResult<()> {
    let conn_id = state.ports.ids.next_prefixed("stdio");
    serve_ndjson_stream(tokio::io::stdin(), tokio::io::stdout(), state, conn_id).await
}
