use crate::assembly::{
    AgentSubsystemController, AgentSubsystemDisableParams, AgentSubsystemEnableParams,
    METHOD_AGENT_SUBSYSTEM_DISABLE, METHOD_AGENT_SUBSYSTEM_ENABLE, METHOD_AGENT_SUBSYSTEM_STATUS,
    is_desktop_host_agent_subsystem_method,
};
use crate::auth::{DesktopHostCoordinator, TokenRegistry};
use crate::cas::CasStore;
use crate::diagnostics::{DiagnosticTracker, classify_jsonrpc_error, collect_recent_sync_logs};
use crate::ports::{
    AppServerPorts, from_lody_client_event, from_lody_client_reply, to_lody_client_command,
};
use crate::queue::{
    OutboundEnqueueError, OutboundMessageSpec, OutboundQueue, OutboundQueueConfig, ReplayRegistry,
    ReplayedLogicalMessage, RetainedReplaySession,
};
use lody_app_protocol::{
    APP_PROTOCOL_NAME, APP_PROTOCOL_VERSION, ClientExecuteParams, ClientExecuteResult, ClientRole,
    ClientSubscribeEventsParams, ClientSubscribeEventsResult, ClientUnsubscribeEventsResult,
    DaemonDebugSnapshot, DaemonDebugSnapshotParams, DaemonStartParams, DaemonStopParams,
    DocBridgeApplyLocalUpdateParams, DocBridgeApplyLocalUpdateResult, DocBridgeCloseParams,
    DocBridgeCloseResult, DocBridgeNeedsResyncNotification, DocBridgeOpenParams,
    DocBridgeOpenResult, DocBridgeSubscribeParams, DocBridgeSubscribeResult, HandshakePhase,
    HandshakeState, HybridFrameHeader, InitializeParams, InitializedNotification,
    JsonRpcNotification, JsonRpcRequest, JsonRpcResponse, MAX_WIRE_FRAME_PAYLOAD_BYTES,
    METHOD_CLIENT_EVENT, METHOD_CLIENT_EXECUTE, METHOD_CLIENT_SUBSCRIBE_EVENTS,
    METHOD_CLIENT_UNSUBSCRIBE_EVENTS, METHOD_DAEMON_DEBUG_SNAPSHOT, METHOD_DAEMON_START,
    METHOD_DAEMON_STATUS, METHOD_DAEMON_STOP, METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE,
    METHOD_DOC_BRIDGE_CLOSE, METHOD_DOC_BRIDGE_NEEDS_RESYNC, METHOD_DOC_BRIDGE_OPEN,
    METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES, METHOD_INITIALIZE, METHOD_INITIALIZED,
    METHOD_INITIALIZED_LEGACY, METHOD_PROFILE_SWITCH, METHOD_RUNNER_MINT_TOKEN,
    METHOD_SERVER_SHUTDOWN, METHOD_UI_MINT_TOKEN, ProfileSwitchParams, ReassembledWireMessage,
    RequestId, RunnerInvocationScope, RunnerMintTokenParams, RunnerMintTokenResult,
    ServerHandshakeInfo, ServerShutdownDisposition, ServerShutdownParams, ServerShutdownResult,
    UiMintTokenParams, UiMintTokenResult, WIRE_FLAG_CAS_REF, WireFrameKind, WirePriority,
    authorize_role_method, authorize_ui_client_command, authorize_wire_frame, error_codes,
};
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult, WorkspaceId};
use lody_runtime::{TaskScope, TaskSpawner};
use lody_telemetry::ErrorClass;
use parking_lot::Mutex;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use tokio::task::JoinHandle;

/// Explicit lifecycle phase for `lody-app-server`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerPhase {
    Serving,
    Draining {
        drain_budget: Duration,
        params: ServerShutdownParams,
    },
    Stopped,
}

enum DrainDriveState {
    Idle,
    PendingWithFlush {
        flush_rx: watch::Receiver<bool>,
        outbound: Arc<OutboundQueue>,
        conn_id: String,
        drain_budget: Duration,
    },
    PendingTimer {
        drain_budget: Duration,
    },
    Claimed,
}

/// Level-triggered phase and task-scope coordinator shared across `AppServerState`, listeners, and `main`.
pub struct ShutdownCoordinator {
    phase_tx: watch::Sender<ServerPhase>,
    params_slot: Mutex<Option<ServerShutdownParams>>,
    drain_state: Mutex<DrainDriveState>,
    scope: Mutex<Option<TaskScope>>,
    spawner: TaskSpawner,
}

impl std::fmt::Debug for ShutdownCoordinator {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShutdownCoordinator")
            .field("phase", &*self.phase_tx.borrow())
            .finish()
    }
}

impl Default for ShutdownCoordinator {
    fn default() -> Self {
        let (phase_tx, _) = watch::channel(ServerPhase::Serving);
        let scope = TaskScope::root("app_server");
        let spawner = scope.spawner();
        Self {
            phase_tx,
            params_slot: Mutex::new(None),
            drain_state: Mutex::new(DrainDriveState::Idle),
            scope: Mutex::new(Some(scope)),
            spawner,
        }
    }
}

impl ShutdownCoordinator {
    /// Returns the background task spawner scoped to the server's lifetime.
    pub fn spawner(&self) -> &TaskSpawner {
        &self.spawner
    }

    /// Returns the current server lifecycle phase.
    pub fn phase(&self) -> ServerPhase {
        self.phase_tx.borrow().clone()
    }

    /// Transitions `Serving -> Draining` atomically, returning `true` for the first caller.
    pub fn begin_draining(
        &self,
        drain_budget: Duration,
        params: ServerShutdownParams,
        flush_gate: Option<(watch::Receiver<bool>, Arc<OutboundQueue>, String)>,
    ) -> bool {
        let claimed = self.phase_tx.send_if_modified(|phase| {
            if matches!(phase, ServerPhase::Serving) {
                *phase = ServerPhase::Draining {
                    drain_budget,
                    params: params.clone(),
                };
                true
            } else {
                false
            }
        });
        if claimed {
            *self.params_slot.lock() = Some(params);
            let next_drain = match flush_gate {
                Some((flush_rx, outbound, conn_id)) => DrainDriveState::PendingWithFlush {
                    flush_rx,
                    outbound,
                    conn_id,
                    drain_budget,
                },
                None => DrainDriveState::PendingTimer { drain_budget },
            };
            *self.drain_state.lock() = next_drain;
        }
        claimed
    }

    /// Transitions `Serving | Draining -> Stopped` immediately.
    pub fn advance_to_stopped(&self) {
        *self.drain_state.lock() = DrainDriveState::Claimed;
        self.phase_tx.send_if_modified(|phase| {
            if !matches!(phase, ServerPhase::Stopped) {
                *phase = ServerPhase::Stopped;
                true
            } else {
                false
            }
        });
    }

    /// Drives an active `Draining` phase through its flush/timer budget and transitions to `Stopped`.
    pub async fn drive_drain_to_stopped(
        &self,
        diagnostics: &DiagnosticTracker,
        clock: &dyn ClockPort,
    ) {
        let state = {
            let mut guard = self.drain_state.lock();
            std::mem::replace(&mut *guard, DrainDriveState::Claimed)
        };
        match state {
            DrainDriveState::PendingWithFlush {
                mut flush_rx,
                outbound,
                conn_id,
                drain_budget,
            } => {
                match tokio::time::timeout(drain_budget, flush_rx.wait_for(|flushed| *flushed))
                    .await
                {
                    Ok(Ok(_)) => {}
                    Ok(Err(_)) => {
                        lody_telemetry::tracing::debug!(
                            conn_id = %conn_id,
                            "shutdown flush sender dropped; proceeding with shutdown"
                        );
                    }
                    Err(_) => {
                        lody_telemetry::tracing::warn!(
                            conn_id = %conn_id,
                            error_class = ErrorClass::Retryable.as_str(),
                            error_code = error_codes::TIMEOUT,
                            drain_timeout_ms = drain_budget.as_millis() as u64,
                            "server/shutdown drain budget expired; forcing connection close"
                        );
                        diagnostics.record_event(
                            clock.now_epoch_ms().as_i64(),
                            "shutdown",
                            "shutdown_drain_timeout",
                            None,
                            Some(&conn_id),
                            Some(ErrorClass::Retryable),
                            Some(error_codes::TIMEOUT),
                            "server/shutdown drain budget expired",
                        );
                        outbound.close_now();
                    }
                }
                self.advance_to_stopped();
            }
            DrainDriveState::PendingTimer { drain_budget } => {
                tokio::time::sleep(drain_budget).await;
                self.advance_to_stopped();
            }
            DrainDriveState::Idle | DrainDriveState::Claimed => {
                self.wait_stopped().await;
            }
        }
    }

    /// Waits until the server enters `Draining` or `Stopped`.
    pub async fn wait_draining_or_stopped(&self) -> ServerPhase {
        let mut rx = self.phase_tx.subscribe();
        match rx
            .wait_for(|phase| !matches!(phase, ServerPhase::Serving))
            .await
        {
            Ok(guard) => guard.clone(),
            Err(_) => ServerPhase::Stopped,
        }
    }

    /// Waits until the server enters `Draining` (returning budget and params) or `Stopped`.
    pub async fn wait_draining(&self) -> Option<(Duration, ServerShutdownParams)> {
        let mut rx = self.phase_tx.subscribe();
        let Ok(guard) = rx
            .wait_for(|phase| !matches!(phase, ServerPhase::Serving))
            .await
        else {
            return None;
        };
        match &*guard {
            ServerPhase::Draining {
                drain_budget,
                params,
            } => Some((*drain_budget, params.clone())),
            ServerPhase::Serving | ServerPhase::Stopped => None,
        }
    }

    /// Signals full server shutdown (`Stopped`), preserving compatibility for direct callers.
    pub fn trigger_shutdown(&self, params: ServerShutdownParams) {
        *self.params_slot.lock() = Some(params);
        self.advance_to_stopped();
    }

    /// Returns the captured `server/shutdown` parameters once shutdown has been triggered.
    pub fn shutdown_params(&self) -> Option<ServerShutdownParams> {
        self.params_slot.lock().clone()
    }

    /// Waits until `Stopped` has been reached and returns the captured shutdown parameters.
    pub async fn wait_stopped(&self) -> Option<ServerShutdownParams> {
        let mut rx = self.phase_tx.subscribe();
        if rx
            .wait_for(|phase| matches!(phase, ServerPhase::Stopped))
            .await
            .is_ok()
        {
            return self.shutdown_params();
        }
        None
    }

    /// Shuts down all tracked connection and forwarder background tasks within `budget`.
    pub async fn shutdown_scope(&self, budget: Duration) {
        let scope = self.scope.lock().take();
        if let Some(scope) = scope {
            scope.shutdown(budget).await;
        }
    }
}

/// Shared server-wide state injected into every transport connection.
pub struct AppServerState {
    pub server_name: String,
    pub server_version: String,
    pub data_dir: PathBuf,
    pub tokens: Arc<TokenRegistry>,
    pub coordinator: Arc<DesktopHostCoordinator>,
    pub ports: Arc<AppServerPorts>,
    pub agent_subsystem: Arc<AgentSubsystemController>,
    pub cas: Arc<CasStore>,
    pub replays: Arc<ReplayRegistry>,
    pub diagnostics: Arc<DiagnosticTracker>,
    pub outbound_config: OutboundQueueConfig,
    pub cas_bypass_threshold_bytes: usize,
    pub shutdown: ShutdownCoordinator,
}

/// Control directive returned to the transport loop after processing a frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionDirective {
    Continue,
    /// Disconnect immediately without echoing any role/token hint (anti-probing).
    CloseSilently,
    /// Peer sent an explicit `WireFrameKind::Close` frame; flush/exit cleanly without retaining replay state.
    CloseGracefully,
}

/// Per-connection protocol session enforcing the 3-step handshake and role binding.
pub struct ConnectionSession {
    pub(crate) server: Arc<AppServerState>,
    connection_id: String,
    connected_at_ms: i64,
    supports_binary: bool,
    handshake: HandshakeState,
    client_instance_id: Option<String>,
    pub(crate) runner_scope: Option<RunnerInvocationScope>,
    desktop_epoch: Option<u64>,
    doctor_readonly: bool,
    cas_refs_enabled: bool,
    graceful_closed: bool,
    pending_replay: Vec<ReplayedLogicalMessage>,
    outbound: Arc<OutboundQueue>,
    client_event_sub: Option<JoinHandle<()>>,
    doc_subs: HashMap<String, JoinHandle<()>>,
}

impl ConnectionSession {
    /// Creates a new unauthenticated connection session awaiting `initialize`.
    pub fn new(
        server: Arc<AppServerState>,
        connection_id: String,
        supports_binary: bool,
        outbound: Arc<OutboundQueue>,
    ) -> Self {
        let connected_at_ms = server.ports.clock.now_epoch_ms().as_i64();
        Self {
            server,
            connection_id,
            connected_at_ms,
            supports_binary,
            handshake: HandshakeState::new(),
            client_instance_id: None,
            runner_scope: None,
            desktop_epoch: None,
            doctor_readonly: false,
            cas_refs_enabled: false,
            graceful_closed: false,
            pending_replay: Vec::new(),
            outbound,
            client_event_sub: None,
            doc_subs: HashMap::new(),
        }
    }

    /// Cleans up per-connection subscriptions and releases any active `DesktopHost` slot.
    pub fn teardown(&mut self) {
        if let Some(handle) = self.client_event_sub.take() {
            handle.abort();
        }
        for (_, handle) in self.doc_subs.drain() {
            handle.abort();
        }
        if let Some(epoch) = self.desktop_epoch.take()
            && !self.doctor_readonly
        {
            self.server.coordinator.deactivate_host_if_epoch(epoch);
        }
        self.server
            .diagnostics
            .unregister_connection(&self.connection_id);
    }

    /// Saves unacknowledged replay state on abrupt transport drop (when not explicitly closed).
    pub fn on_disconnect(&mut self) {
        let now_ms = self.server.ports.clock.now_epoch_ms().as_i64();
        let duration_ms =
            u64::try_from(now_ms.saturating_sub(self.connected_at_ms).max(0)).unwrap_or(0);
        let role = self.handshake.bound_role();
        let retain_replay = !self.graceful_closed
            && self.supports_binary
            && role.is_some()
            && self.client_instance_id.is_some()
            && role != Some(ClientRole::DesktopHost);

        if let Some(bound_role) = role {
            lody_telemetry::tracing::info!(
                conn_id = %self.connection_id,
                role = bound_role.as_str(),
                duration_ms,
                graceful = self.graceful_closed,
                retain_replay,
                "connection disconnected"
            );
            if !self.graceful_closed && !self.doctor_readonly {
                self.server.diagnostics.record_event(
                    now_ms,
                    "connection",
                    "connection_dropped",
                    None,
                    Some(&self.connection_id),
                    Some(ErrorClass::Retryable),
                    None,
                    &format!(
                        "{} disconnected ungracefully after {duration_ms}ms (retain_replay={retain_replay})",
                        bound_role.as_str()
                    ),
                );
            }
        } else {
            lody_telemetry::tracing::debug!(
                conn_id = %self.connection_id,
                duration_ms,
                graceful = self.graceful_closed,
                "unauthenticated connection closed"
            );
        }

        self.teardown();
        if retain_replay
            && let (Some(role), Some(instance_id)) = (role, self.client_instance_id.as_ref())
        {
            let (next_seq_id, next_stream_id, replay) = self.outbound.snapshot_replay_state();
            self.server.replays.retain(
                self.connection_id.clone(),
                RetainedReplaySession {
                    role,
                    client_instance_id: instance_id.clone(),
                    runner_scope: self.runner_scope.clone(),
                    next_seq_id,
                    next_stream_id,
                    replay,
                },
            );
        } else {
            self.outbound.clear_replay();
        }
        self.outbound.close_now();
    }

    /// Processes one reassembled 18-byte hybrid wire message.
    pub async fn handle_wire_message(
        &mut self,
        msg: ReassembledWireMessage,
    ) -> ConnectionDirective {
        self.outbound.ack_peer_seq(msg.ack_id);
        self.outbound.note_inbound_seq(msg.seq_id);

        match msg.kind {
            WireFrameKind::Ping => {
                self.outbound.enqueue_control_p0(WireFrameKind::Pong, None);
                ConnectionDirective::Continue
            }
            WireFrameKind::Pong | WireFrameKind::Ack => ConnectionDirective::Continue,
            WireFrameKind::Close => {
                self.graceful_closed = true;
                self.server.replays.discard(&self.connection_id);
                ConnectionDirective::CloseGracefully
            }
            WireFrameKind::RpcJson => {
                let Ok(text) = std::str::from_utf8(&msg.payload) else {
                    if !self.handshake.is_ready() {
                        return ConnectionDirective::CloseSilently;
                    }
                    self.send_response_with_priority(
                        WirePriority::P0,
                        JsonRpcResponse::err(
                            RequestId::Number(0),
                            error_codes::PARSE_ERROR,
                            "Invalid UTF-8 in RpcJson frame",
                            None,
                        ),
                    );
                    return ConnectionDirective::Continue;
                };
                self.handle_text(text).await
            }
            WireFrameKind::DocLocalUpdate
            | WireFrameKind::EncryptedAttachmentChunk
            | WireFrameKind::DocOpenSnapshot
            | WireFrameKind::DocRemoteUpdate => self.handle_hybrid_binary(msg).await,
        }
    }

    /// Processes one inbound JSON-RPC 2.0 text frame.
    pub async fn handle_text(&mut self, raw: &str) -> ConnectionDirective {
        let value: Value = match serde_json::from_str(raw) {
            Ok(v) => v,
            Err(_) => {
                if !self.handshake.is_ready() {
                    return ConnectionDirective::CloseSilently;
                }
                self.send_response(JsonRpcResponse::err(
                    RequestId::Number(0),
                    error_codes::PARSE_ERROR,
                    "Parse error",
                    None,
                ));
                return ConnectionDirective::Continue;
            }
        };

        let Some(obj) = value.as_object() else {
            if !self.handshake.is_ready() {
                return ConnectionDirective::CloseSilently;
            }
            self.send_response(JsonRpcResponse::err(
                RequestId::Number(0),
                error_codes::INVALID_REQUEST,
                "Invalid Request",
                None,
            ));
            return ConnectionDirective::Continue;
        };

        let has_id = obj.contains_key("id") && !obj.get("id").is_some_and(Value::is_null);
        let has_method = obj.get("method").and_then(Value::as_str).is_some();

        if has_id && !has_method {
            // Inbound JsonRpcResponse to a Server->Client reverse request.
            if !self.handshake.is_ready()
                || self.handshake.bound_role() != Some(ClientRole::DesktopHost)
            {
                return ConnectionDirective::Continue;
            }
            if let Ok(resp) = serde_json::from_value::<JsonRpcResponse>(value)
                && let Some(epoch) = self.desktop_epoch
            {
                let matched = self
                    .server
                    .coordinator
                    .resolve_reverse_response(epoch, resp);
                if !matched {
                    lody_telemetry::tracing::debug!(
                        epoch,
                        "received unsolicited or timed-out reverse RPC response"
                    );
                }
            }
            return ConnectionDirective::Continue;
        }

        if has_method && !has_id {
            let Ok(note) = serde_json::from_value::<JsonRpcNotification>(value) else {
                if !self.handshake.is_ready() {
                    return ConnectionDirective::CloseSilently;
                }
                return ConnectionDirective::Continue;
            };
            return self.handle_notification(note);
        }

        if has_method && has_id {
            let Ok(req) = serde_json::from_value::<JsonRpcRequest>(value) else {
                if !self.handshake.is_ready() {
                    return ConnectionDirective::CloseSilently;
                }
                return ConnectionDirective::Continue;
            };
            return self.handle_request(req).await;
        }

        if !self.handshake.is_ready() {
            return ConnectionDirective::CloseSilently;
        }
        self.send_response(JsonRpcResponse::err(
            RequestId::Number(0),
            error_codes::INVALID_REQUEST,
            "Invalid Request",
            None,
        ));
        ConnectionDirective::Continue
    }

    /// Processes one inbound hybrid binary message (`ExternalDocBridgePort` / attachment chunks / CAS refs).
    async fn handle_hybrid_binary(&mut self, msg: ReassembledWireMessage) -> ConnectionDirective {
        let Ok(role) = self.handshake.require_ready() else {
            self.send_response_with_priority(
                WirePriority::P0,
                JsonRpcResponse::err(
                    RequestId::Number(0),
                    error_codes::NOT_INITIALIZED,
                    "connection handshake incomplete",
                    None,
                ),
            );
            return ConnectionDirective::Continue;
        };

        let header = msg.header.unwrap_or_default();
        let correlation_id = header.correlation_id.unwrap_or_default();
        let stream_key = header.stream_key.unwrap_or_default();
        let part_index = header.part_index.unwrap_or(0);

        if let Err(err) = authorize_wire_frame(role, msg.kind) {
            if !correlation_id.is_empty() {
                self.send_response(JsonRpcResponse::err(
                    RequestId::String(correlation_id),
                    error_codes::FORBIDDEN,
                    err.message,
                    None,
                ));
            }
            return ConnectionDirective::Continue;
        }

        let payload = if (msg.flags & WIRE_FLAG_CAS_REF) != 0 {
            let Some(cas_ref) = header.cas_ref else {
                if !correlation_id.is_empty() {
                    self.send_response(JsonRpcResponse::err(
                        RequestId::String(correlation_id),
                        error_codes::INVALID_PARAMS,
                        "WIRE_FLAG_CAS_REF missing casRef header",
                        None,
                    ));
                }
                return ConnectionDirective::Continue;
            };
            if !msg.payload.is_empty() {
                if !correlation_id.is_empty() {
                    self.send_response(JsonRpcResponse::err(
                        RequestId::String(correlation_id),
                        error_codes::INVALID_PARAMS,
                        "WIRE_FLAG_CAS_REF must not include inline payload",
                        None,
                    ));
                }
                return ConnectionDirective::Continue;
            }
            match self.server.cas.consume_verified_blob_async(cas_ref).await {
                Ok(bytes) => bytes,
                Err(err) => {
                    if !correlation_id.is_empty() {
                        self.send_port_err(RequestId::String(correlation_id), &err);
                    }
                    return ConnectionDirective::Continue;
                }
            }
        } else {
            msg.payload
        };

        match msg.kind {
            WireFrameKind::DocLocalUpdate => {
                let len = payload.len();
                let workspace_id_raw = header.workspace_id.as_deref().unwrap_or("");
                let (ws_id, doc_id, scoped_key) =
                    match format_scoped_doc_key(workspace_id_raw, &stream_key) {
                        Ok(parts) => parts,
                        Err(err) => {
                            let req_id = if correlation_id.is_empty() {
                                RequestId::Number(0)
                            } else {
                                RequestId::String(correlation_id)
                            };
                            self.send_port_err(req_id, &err);
                            return ConnectionDirective::Continue;
                        }
                    };
                let res = self
                    .server
                    .ports
                    .client_port
                    .doc_bridge()
                    .apply_local_update(&scoped_key, payload)
                    .await;
                if !correlation_id.is_empty() {
                    let id = RequestId::String(correlation_id);
                    match res {
                        Ok(()) => self.send_ok(
                            id,
                            &DocBridgeApplyLocalUpdateResult {
                                workspace_id: ws_id,
                                doc_id,
                                applied_bytes: len,
                            },
                        ),
                        Err(err) => self.send_port_err(id, &err),
                    }
                }
            }
            WireFrameKind::EncryptedAttachmentChunk => {
                if !correlation_id.is_empty() {
                    let id = RequestId::String(correlation_id);
                    self.send_response(JsonRpcResponse::ok(
                        id,
                        json!({
                            "resourceId": stream_key,
                            "partIndex": part_index,
                            "acceptedBytes": payload.len(),
                        }),
                    ));
                }
            }
            WireFrameKind::DocOpenSnapshot
            | WireFrameKind::DocRemoteUpdate
            | WireFrameKind::RpcJson
            | WireFrameKind::Ack
            | WireFrameKind::Ping
            | WireFrameKind::Pong
            | WireFrameKind::Close => {
                if !correlation_id.is_empty() {
                    self.send_response(JsonRpcResponse::err(
                        RequestId::String(correlation_id),
                        error_codes::FORBIDDEN,
                        "server-outbound binary frame kind rejected from client",
                        None,
                    ));
                }
            }
        }

        ConnectionDirective::Continue
    }

    fn handle_notification(&mut self, note: JsonRpcNotification) -> ConnectionDirective {
        if note.method == METHOD_INITIALIZED || note.method == METHOD_INITIALIZED_LEGACY {
            let parsed: InitializedNotification = match note.params {
                None => InitializedNotification::default(),
                Some(val) => match serde_json::from_value(val) {
                    Ok(p) => p,
                    Err(_) => return ConnectionDirective::CloseSilently,
                },
            };
            let Ok(role) = self.handshake.accept_initialized(&parsed) else {
                lody_telemetry::tracing::warn!(
                    conn_id = %self.connection_id,
                    error_class = ErrorClass::Actionable.as_str(),
                    error_code = error_codes::INVALID_REQUEST,
                    "initialized handshake validation failed; closing silently"
                );
                return ConnectionDirective::CloseSilently;
            };
            self.server
                .diagnostics
                .set_connection_role(&self.connection_id, role);
            let now_ms = self.server.ports.clock.now_epoch_ms().as_i64();
            let epoch = self.handshake.connection_epoch();
            if role == ClientRole::DesktopHost
                && !self.doctor_readonly
                && let Some(epoch) = epoch
            {
                self.desktop_epoch = Some(epoch);
                let (_active, preemption_notice) =
                    self.server.coordinator.activate_host_with_report(
                        epoch,
                        self.connection_id.clone(),
                        Arc::clone(&self.outbound),
                    );
                if let Some(notice) = preemption_notice {
                    self.server.diagnostics.record_event(
                        now_ms,
                        "desktop_host",
                        "host_preempted",
                        None,
                        Some(&self.connection_id),
                        Some(ErrorClass::Actionable),
                        Some(error_codes::CONFLICT),
                        &format!(
                            "DesktopHost epoch {} preempted -> epoch {} ({})",
                            notice.old_epoch, notice.new_epoch, notice.reason
                        ),
                    );
                }
            }
            if !self.doctor_readonly {
                lody_telemetry::tracing::info!(
                    conn_id = %self.connection_id,
                    role = role.as_str(),
                    connection_epoch = epoch.unwrap_or(0),
                    "connection handshake ready"
                );
                self.server.diagnostics.record_event(
                    now_ms,
                    "handshake",
                    "connection_ready",
                    None,
                    Some(&self.connection_id),
                    None,
                    None,
                    &format!("{} ready (epoch={})", role.as_str(), epoch.unwrap_or(0)),
                );
            }
            if !self.pending_replay.is_empty() {
                let messages = std::mem::take(&mut self.pending_replay);
                match self.outbound.enqueue_replayed_messages(messages) {
                    Ok(()) => {}
                    Err(OutboundEnqueueError::Busy(busy)) => {
                        lody_telemetry::tracing::warn!(
                            conn_id = %self.connection_id,
                            role = role.as_str(),
                            error_class = ErrorClass::Retryable.as_str(),
                            error_code = error_codes::BUSY,
                            queued_bytes = busy.queued_bytes,
                            max_bytes = busy.max_bytes,
                            "outbound queue busy during reconnect replay"
                        );
                        self.server.diagnostics.record_event(
                            now_ms,
                            "outbound_queue",
                            "backpressure_busy",
                            None,
                            Some(&self.connection_id),
                            Some(ErrorClass::Retryable),
                            Some(error_codes::BUSY),
                            &busy.to_message(),
                        );
                        self.outbound.notify_stream_overload(&busy);
                    }
                    Err(OutboundEnqueueError::PayloadTooLarge(too_large)) => {
                        lody_telemetry::tracing::warn!(
                            conn_id = %self.connection_id,
                            role = role.as_str(),
                            error_class = ErrorClass::Actionable.as_str(),
                            error_code = error_codes::PAYLOAD_TOO_LARGE,
                            payload_bytes = too_large.payload_bytes,
                            max_bytes = too_large.max_bytes,
                            "outbound payload too large during reconnect replay"
                        );
                        self.server.diagnostics.record_event(
                            now_ms,
                            "outbound_queue",
                            "payload_too_large",
                            None,
                            Some(&self.connection_id),
                            Some(ErrorClass::Actionable),
                            Some(error_codes::PAYLOAD_TOO_LARGE),
                            &too_large.to_message(),
                        );
                        self.outbound.notify_payload_too_large(&too_large);
                    }
                }
            }
            return ConnectionDirective::Continue;
        }

        if !self.handshake.is_ready() {
            return ConnectionDirective::CloseSilently;
        }
        ConnectionDirective::Continue
    }

    async fn handle_request(&mut self, req: JsonRpcRequest) -> ConnectionDirective {
        let req_start_ms = self.server.ports.clock.now_epoch_ms().as_i64();
        let req_id_str = format_request_id(&req.id);
        if req.method == METHOD_INITIALIZE {
            if !matches!(self.handshake.phase(), HandshakePhase::AwaitingInitialize) {
                self.record_rpc_error(
                    None,
                    &req_id_str,
                    METHOD_INITIALIZE,
                    None,
                    req_start_ms,
                    error_codes::CONFLICT,
                    "initialize may only be sent once per connection",
                );
                self.send_response_with_priority(
                    WirePriority::P0,
                    JsonRpcResponse::err(
                        req.id,
                        error_codes::CONFLICT,
                        "initialize may only be sent once per connection",
                        None,
                    ),
                );
                return ConnectionDirective::Continue;
            }

            let Some(params_val) = req.params else {
                return ConnectionDirective::CloseSilently;
            };
            let Ok(init_params) = serde_json::from_value::<InitializeParams>(params_val) else {
                return ConnectionDirective::CloseSilently;
            };

            let Some(peer) = self
                .server
                .tokens
                .authenticate_initialize(&init_params, self.server.ports.clock.as_ref())
            else {
                lody_telemetry::tracing::warn!(
                    conn_id = %self.connection_id,
                    role = init_params.role.as_str(),
                    req_id = %req_id_str,
                    method = METHOD_INITIALIZE,
                    error_class = ErrorClass::Actionable.as_str(),
                    error_code = error_codes::UNAUTHORIZED,
                    "initialize authentication rejected; closing silently"
                );
                self.server.diagnostics.record_event(
                    req_start_ms,
                    "handshake",
                    "auth_rejected",
                    None,
                    Some(&self.connection_id),
                    Some(ErrorClass::Actionable),
                    Some(error_codes::UNAUTHORIZED),
                    &format!(
                        "authentication failed for role {}",
                        init_params.role.as_str()
                    ),
                );
                // Anti-probing: disconnect immediately without echoing role or token hints.
                return ConnectionDirective::CloseSilently;
            };

            let mut resumed = false;
            let mut replayed_frames_count = 0u32;
            let mut pending_replay = Vec::new();
            let mut effective_conn_id = self.connection_id.clone();

            if let Some(resume_id) = init_params.resume_connection_id.as_deref() {
                if peer.role == ClientRole::DesktopHost {
                    let err = PortError::new(
                        PortErrorKind::Conflict,
                        "DesktopHost role does not support connection resume",
                    );
                    self.record_port_error(
                        Some(peer.role),
                        &req_id_str,
                        METHOD_INITIALIZE,
                        None,
                        req_start_ms,
                        &err,
                    );
                    self.send_port_err_p0(req.id, &err);
                    return ConnectionDirective::Continue;
                }
                if !self.supports_binary {
                    let err = PortError::capability_unavailable("raw-pipe-replay");
                    self.record_port_error(
                        Some(peer.role),
                        &req_id_str,
                        METHOD_INITIALIZE,
                        None,
                        req_start_ms,
                        &err,
                    );
                    self.send_port_err_p0(req.id, &err);
                    return ConnectionDirective::Continue;
                }
                let mut retained = match self.server.replays.take_for_resume(
                    resume_id,
                    peer.role,
                    init_params.client_instance_id.trim(),
                    &peer.runner_scope,
                ) {
                    Ok(slot) => slot,
                    Err(err) => {
                        self.record_port_error(
                            Some(peer.role),
                            &req_id_str,
                            METHOD_INITIALIZE,
                            None,
                            req_start_ms,
                            &err,
                        );
                        self.send_port_err_p0(req.id, &err);
                        return ConnectionDirective::Continue;
                    }
                };
                let ack = init_params.last_ack_id.unwrap_or(0);
                let messages = match retained.replay.drain_since(ack) {
                    Ok(m) => m,
                    Err(err) => {
                        self.record_port_error(
                            Some(peer.role),
                            &req_id_str,
                            METHOD_INITIALIZE,
                            None,
                            req_start_ms,
                            &err,
                        );
                        self.send_port_err_p0(req.id, &err);
                        return ConnectionDirective::Continue;
                    }
                };
                let frame_count: usize = messages.iter().map(|m| m.frames.len()).sum();
                effective_conn_id = resume_id.to_string();
                replayed_frames_count = u32::try_from(frame_count).unwrap_or(u32::MAX);
                self.outbound.restore_replay_state(
                    retained.next_seq_id,
                    retained.next_stream_id,
                    retained.replay,
                );
                pending_replay = messages;
                resumed = true;
            }

            let is_doctor_readonly = peer.role == ClientRole::DesktopHost
                && init_params
                    .capabilities
                    .iter()
                    .any(|c| c == "doctor-readonly");
            let epoch = if is_doctor_readonly {
                0
            } else {
                self.server.coordinator.allocate_epoch()
            };
            let mut caps = vec![APP_PROTOCOL_NAME.to_string()];
            if self.supports_binary {
                caps.push("raw-pipe-v1".to_string());
                caps.push("binary-frames".to_string());
                caps.push("cas-refs".to_string());
            } else {
                caps.push("stdio-ndjson".to_string());
            }

            match self.handshake.accept_initialize(
                &init_params,
                ServerHandshakeInfo {
                    server_name: self.server.server_name.clone(),
                    server_version: self.server.server_version.clone(),
                    connection_epoch: epoch,
                    assigned_connection_id: effective_conn_id.clone(),
                    capabilities: caps,
                    bound_scope: peer.runner_scope.clone(),
                },
            ) {
                Ok(mut result) => {
                    result.resumed = resumed;
                    result.replayed_frames = replayed_frames_count;
                    if effective_conn_id != self.connection_id {
                        self.server
                            .diagnostics
                            .rename_connection(&self.connection_id, effective_conn_id.clone());
                    }
                    self.connection_id = effective_conn_id;
                    self.client_instance_id =
                        Some(init_params.client_instance_id.trim().to_string());
                    self.doctor_readonly = is_doctor_readonly;
                    self.cas_refs_enabled =
                        init_params.capabilities.iter().any(|c| c == "cas-refs");
                    self.runner_scope = peer.runner_scope;
                    self.pending_replay = pending_replay;
                    if peer.role == ClientRole::DesktopHost && !is_doctor_readonly {
                        self.desktop_epoch = Some(epoch);
                    }
                    let duration_ms = elapsed_ms(
                        req_start_ms,
                        self.server.ports.clock.now_epoch_ms().as_i64(),
                    );
                    lody_telemetry::tracing::debug!(
                        conn_id = %self.connection_id,
                        role = peer.role.as_str(),
                        req_id = %req_id_str,
                        method = METHOD_INITIALIZE,
                        duration_ms,
                        resumed,
                        replayed_frames = replayed_frames_count,
                        connection_epoch = epoch,
                        "handshake initialize accepted"
                    );
                    if let Ok(val) = serde_json::to_value(&result) {
                        self.outbound
                            .enqueue_emergency_p0_json_response(&JsonRpcResponse::ok(req.id, val));
                    }
                    ConnectionDirective::Continue
                }
                Err(err) => {
                    self.record_port_error(
                        Some(peer.role),
                        &req_id_str,
                        METHOD_INITIALIZE,
                        None,
                        req_start_ms,
                        &err,
                    );
                    self.send_port_err_p0(req.id, &err);
                    ConnectionDirective::Continue
                }
            }
        } else {
            let Ok(role) = self.handshake.require_ready() else {
                self.record_rpc_error(
                    None,
                    &req_id_str,
                    req.method.trim(),
                    None,
                    req_start_ms,
                    error_codes::NOT_INITIALIZED,
                    "connection handshake incomplete",
                );
                self.send_response_with_priority(
                    WirePriority::P0,
                    JsonRpcResponse::err(
                        req.id,
                        error_codes::NOT_INITIALIZED,
                        "connection handshake incomplete; complete initialize -> initialized first",
                        None,
                    ),
                );
                return ConnectionDirective::Continue;
            };

            let method = req.method.trim().to_string();
            let params_val = req.params.unwrap_or_else(|| json!({}));
            let workspace_id = extract_workspace_id(&params_val)
                .or_else(|| self.runner_scope.as_ref().map(|s| s.workspace_id.clone()));

            if self.doctor_readonly && method != METHOD_DAEMON_DEBUG_SNAPSHOT {
                let err = PortError::new(
                    PortErrorKind::Forbidden,
                    "doctor-readonly DesktopHost session may only call daemon/debug-snapshot",
                );
                self.record_port_error(
                    Some(role),
                    &req_id_str,
                    &method,
                    workspace_id.as_deref(),
                    req_start_ms,
                    &err,
                );
                self.send_port_err(req.id, &err);
                return ConnectionDirective::Continue;
            }

            if is_desktop_host_agent_subsystem_method(&method) {
                if role != ClientRole::DesktopHost {
                    let err = PortError::new(
                        PortErrorKind::Forbidden,
                        format!(
                            "role '{}' is forbidden from calling '{method}'",
                            role.as_str()
                        ),
                    );
                    self.record_port_error(
                        Some(role),
                        &req_id_str,
                        &method,
                        workspace_id.as_deref(),
                        req_start_ms,
                        &err,
                    );
                    self.send_port_err(req.id, &err);
                    return ConnectionDirective::Continue;
                }
            } else if let Err(err) = authorize_role_method(role, &req.method) {
                self.record_port_error(
                    Some(role),
                    &req_id_str,
                    &method,
                    workspace_id.as_deref(),
                    req_start_ms,
                    &err,
                );
                self.send_port_err(req.id, &err);
                return ConnectionDirective::Continue;
            }

            if method == METHOD_DAEMON_DEBUG_SNAPSHOT {
                self.dispatch_debug_snapshot(req.id, role, &req_id_str, params_val, req_start_ms)
                    .await;
                return ConnectionDirective::Continue;
            }

            match role {
                ClientRole::DesktopHost => {
                    self.dispatch_desktop_host(
                        req.id,
                        &req_id_str,
                        &method,
                        params_val,
                        workspace_id.as_deref(),
                        req_start_ms,
                    )
                    .await
                }
                ClientRole::UiClient => {
                    self.dispatch_ui_client(
                        req.id,
                        &req_id_str,
                        &method,
                        params_val,
                        workspace_id.as_deref(),
                        req_start_ms,
                    )
                    .await
                }
                ClientRole::AgentRunner => {
                    self.dispatch_agent_runner(
                        req.id,
                        &req_id_str,
                        &method,
                        params_val,
                        workspace_id.as_deref(),
                        req_start_ms,
                    )
                    .await
                }
            }
            ConnectionDirective::Continue
        }
    }

    async fn dispatch_debug_snapshot(
        &self,
        id: RequestId,
        role: ClientRole,
        req_id_str: &str,
        params: Value,
        req_start_ms: i64,
    ) {
        let Ok(_parsed) = self.parse_rpc_params::<DaemonDebugSnapshotParams>(
            role,
            req_id_str,
            METHOD_DAEMON_DEBUG_SNAPSHOT,
            None,
            req_start_ms,
            &id,
            params,
        ) else {
            return;
        };
        let now_ms = self.server.ports.clock.now_epoch_ms().as_i64();
        let sync_log_dir = self.server.data_dir.join("sync-logs");
        let snapshot = DaemonDebugSnapshot {
            version: self.server.server_version.clone(),
            pid: std::process::id(),
            uptime_ms: self.server.diagnostics.uptime_ms(now_ms),
            data_dir: self.server.data_dir.display().to_string(),
            active_connections: self.server.diagnostics.active_connections(now_ms),
            active_host_epoch: self.server.coordinator.active_epoch(),
            agent_subsystem_enabled: self.server.agent_subsystem.is_enabled(),
            active_agent_turns: self.server.agent_subsystem.active_agent_turns().await,
            sync_log_dir: sync_log_dir.display().to_string(),
            sync_log_files: collect_recent_sync_logs(&sync_log_dir, now_ms),
            recent_events: self.server.diagnostics.recent_events(),
        };
        let duration_ms = elapsed_ms(req_start_ms, now_ms);
        lody_telemetry::tracing::debug!(
            conn_id = %self.connection_id,
            role = role.as_str(),
            req_id = %req_id_str,
            method = METHOD_DAEMON_DEBUG_SNAPSHOT,
            duration_ms,
            connections = snapshot.active_connections.len(),
            recent_events = snapshot.recent_events.len(),
            "served daemon/debug-snapshot"
        );
        self.send_ok(id, &snapshot);
    }

    async fn dispatch_desktop_host(
        &mut self,
        id: RequestId,
        req_id_str: &str,
        method: &str,
        params: Value,
        workspace_id: Option<&str>,
        req_start_ms: i64,
    ) {
        let epoch = self.desktop_epoch.unwrap_or(0);
        if let Err(err) = self
            .server
            .coordinator
            .require_active_host(epoch, &self.connection_id)
        {
            self.record_port_error(
                Some(ClientRole::DesktopHost),
                req_id_str,
                method,
                workspace_id,
                req_start_ms,
                &err,
            );
            self.send_port_err_p0(id, &err);
            return;
        }
        match method {
            METHOD_PROFILE_SWITCH => {
                let Ok(parsed) = self.parse_rpc_params::<ProfileSwitchParams>(
                    ClientRole::DesktopHost,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                match self.server.ports.host_control.switch_profile(parsed).await {
                    Ok(res) => {
                        self.record_rpc_info(
                            ClientRole::DesktopHost,
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                            "profile switched",
                        );
                        self.send_ok(id, &res);
                    }
                    Err(err) => self.record_and_send_port_err(
                        Some(ClientRole::DesktopHost),
                        req_id_str,
                        method,
                        workspace_id,
                        req_start_ms,
                        id,
                        &err,
                    ),
                }
            }
            METHOD_DAEMON_START => {
                let Ok(parsed) = self.parse_rpc_params::<DaemonStartParams>(
                    ClientRole::DesktopHost,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                match self
                    .server
                    .ports
                    .host_control
                    .start_daemon(parsed, epoch)
                    .await
                {
                    Ok(mut res) => {
                        res.active_agent_turns =
                            self.server.agent_subsystem.active_agent_turns().await;
                        res.server_version = self.server.server_version.clone();
                        res.protocol_version = APP_PROTOCOL_VERSION;
                        self.record_rpc_info(
                            ClientRole::DesktopHost,
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                            "daemon started",
                        );
                        self.send_ok(id, &res);
                    }
                    Err(err) => self.record_and_send_port_err(
                        Some(ClientRole::DesktopHost),
                        req_id_str,
                        method,
                        workspace_id,
                        req_start_ms,
                        id,
                        &err,
                    ),
                }
            }
            METHOD_DAEMON_STOP => {
                let Ok(parsed) = self.parse_rpc_params::<DaemonStopParams>(
                    ClientRole::DesktopHost,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                match self.server.ports.host_control.stop_daemon(parsed).await {
                    Ok(res) => {
                        drop(
                            self.server
                                .agent_subsystem
                                .disable(AgentSubsystemDisableParams::default(), epoch)
                                .await,
                        );
                        self.record_rpc_info(
                            ClientRole::DesktopHost,
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                            "daemon stopped",
                        );
                        self.send_ok_with_priority(WirePriority::P0, id, &res);
                    }
                    Err(err) => {
                        self.record_port_error(
                            Some(ClientRole::DesktopHost),
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                            &err,
                        );
                        self.send_port_err_p0(id, &err);
                    }
                }
            }
            METHOD_DAEMON_STATUS => {
                match self.server.ports.host_control.daemon_status(epoch).await {
                    Ok(mut res) => {
                        res.active_agent_turns =
                            self.server.agent_subsystem.active_agent_turns().await;
                        res.server_version = self.server.server_version.clone();
                        res.protocol_version = APP_PROTOCOL_VERSION;
                        self.record_rpc_debug(
                            ClientRole::DesktopHost,
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                        );
                        self.send_ok(id, &res);
                    }
                    Err(err) => self.record_and_send_port_err(
                        Some(ClientRole::DesktopHost),
                        req_id_str,
                        method,
                        workspace_id,
                        req_start_ms,
                        id,
                        &err,
                    ),
                }
            }
            METHOD_SERVER_SHUTDOWN => {
                let Ok(parsed) = self.parse_rpc_params::<ServerShutdownParams>(
                    ClientRole::DesktopHost,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                let active_turns = self.server.agent_subsystem.active_agent_turns().await;
                let now_ms = self.server.ports.clock.now_epoch_ms().as_i64();
                let duration_ms = elapsed_ms(req_start_ms, now_ms);
                if active_turns > 0 && !parsed.force {
                    lody_telemetry::tracing::warn!(
                        conn_id = %self.connection_id,
                        role = ClientRole::DesktopHost.as_str(),
                        req_id = %req_id_str,
                        method = METHOD_SERVER_SHUTDOWN,
                        duration_ms,
                        error_class = ErrorClass::Retryable.as_str(),
                        error_code = error_codes::BUSY,
                        active_agent_turns = active_turns,
                        "server/shutdown rejected as busy"
                    );
                    self.server.diagnostics.record_event(
                        now_ms,
                        "shutdown",
                        "shutdown_busy",
                        None,
                        Some(&self.connection_id),
                        Some(ErrorClass::Retryable),
                        Some(error_codes::BUSY),
                        &format!("server/shutdown busy with {active_turns} active turn(s)"),
                    );
                    self.send_ok_with_priority(
                        WirePriority::P0,
                        id,
                        &ServerShutdownResult {
                            disposition: ServerShutdownDisposition::Busy,
                            accepted: false,
                            shutting_down: false,
                            active_agent_turns: active_turns,
                            reason: parsed.reason,
                            message: Some(format!(
                                "refusing server shutdown while {active_turns} agent turn(s) are active; pass force=true to override"
                            )),
                        },
                    );
                    return;
                }

                lody_telemetry::tracing::info!(
                    conn_id = %self.connection_id,
                    role = ClientRole::DesktopHost.as_str(),
                    req_id = %req_id_str,
                    method = METHOD_SERVER_SHUTDOWN,
                    duration_ms,
                    active_agent_turns = active_turns,
                    force = parsed.force,
                    "server/shutdown accepted"
                );
                self.server.diagnostics.record_event(
                    now_ms,
                    "shutdown",
                    "shutdown_accepted",
                    None,
                    Some(&self.connection_id),
                    None,
                    None,
                    &format!(
                        "server/shutdown accepted (force={}, active_turns={active_turns})",
                        parsed.force
                    ),
                );
                let ack = ServerShutdownResult {
                    disposition: ServerShutdownDisposition::Ack,
                    accepted: true,
                    shutting_down: true,
                    active_agent_turns: active_turns,
                    reason: parsed.reason,
                    message: Some("server shutdown acknowledged".to_string()),
                };
                self.graceful_closed = true;
                self.server.replays.discard(&self.connection_id);
                self.send_ok_with_priority(WirePriority::P0, id, &ack);

                let drain_budget = parsed
                    .drain_timeout_ms
                    .map(std::time::Duration::from_millis)
                    .unwrap_or_else(|| std::time::Duration::from_secs(3));
                let flush_rx = self
                    .outbound
                    .enqueue_close_with_flush_signal(Some("server_shutdown".to_string()));
                if !self.server.shutdown.begin_draining(
                    drain_budget,
                    parsed,
                    Some((
                        flush_rx,
                        Arc::clone(&self.outbound),
                        self.connection_id.clone(),
                    )),
                ) {
                    self.outbound
                        .enqueue_close(Some("server_shutdown".to_string()));
                }
            }
            METHOD_AGENT_SUBSYSTEM_ENABLE => {
                let Ok(parsed) = self.parse_rpc_params::<AgentSubsystemEnableParams>(
                    ClientRole::DesktopHost,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                match self.server.agent_subsystem.enable(parsed, epoch).await {
                    Ok(res) => {
                        self.record_rpc_info(
                            ClientRole::DesktopHost,
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                            "agentSubsystem enabled",
                        );
                        self.send_ok(id, &res);
                    }
                    Err(err) => self.record_and_send_port_err(
                        Some(ClientRole::DesktopHost),
                        req_id_str,
                        method,
                        workspace_id,
                        req_start_ms,
                        id,
                        &err,
                    ),
                }
            }
            METHOD_AGENT_SUBSYSTEM_DISABLE => {
                let Ok(parsed) = self.parse_rpc_params::<AgentSubsystemDisableParams>(
                    ClientRole::DesktopHost,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                match self.server.agent_subsystem.disable(parsed, epoch).await {
                    Ok(res) => {
                        self.record_rpc_info(
                            ClientRole::DesktopHost,
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                            "agentSubsystem disabled",
                        );
                        self.send_ok_with_priority(WirePriority::P0, id, &res);
                    }
                    Err(err) => {
                        self.record_port_error(
                            Some(ClientRole::DesktopHost),
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                            &err,
                        );
                        self.send_port_err_p0(id, &err);
                    }
                }
            }
            METHOD_AGENT_SUBSYSTEM_STATUS => {
                let res = self.server.agent_subsystem.status(epoch).await;
                self.finish_rpc_result(
                    ClientRole::DesktopHost,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    id,
                    res,
                );
            }
            METHOD_UI_MINT_TOKEN => {
                let Ok(parsed) = self.parse_rpc_params::<UiMintTokenParams>(
                    ClientRole::DesktopHost,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                let (ui_token, expires_at_epoch_ms) = self.server.tokens.mint_ui_token(
                    self.server.ports.ids.as_ref(),
                    self.server.ports.clock.as_ref(),
                    parsed.window_label,
                    parsed.ttl_ms,
                );
                self.record_rpc_debug(
                    ClientRole::DesktopHost,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                );
                self.send_ok(
                    id,
                    &UiMintTokenResult {
                        ui_token,
                        role: ClientRole::UiClient,
                        expires_at_epoch_ms,
                    },
                );
            }
            METHOD_RUNNER_MINT_TOKEN => {
                let Ok(parsed) = self.parse_rpc_params::<RunnerMintTokenParams>(
                    ClientRole::DesktopHost,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                let scope = match (parsed.workspace_id, parsed.session_id) {
                    (Some(workspace_id), Some(session_id)) => Some(RunnerInvocationScope {
                        workspace_id,
                        session_id,
                        turn_id: parsed.turn_id,
                    }),
                    (None, None) if parsed.turn_id.is_none() => None,
                    _ => {
                        self.record_rpc_error(
                            Some(ClientRole::DesktopHost),
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                            error_codes::INVALID_PARAMS,
                            "runner/mint-token scope requires both workspaceId and sessionId",
                        );
                        self.send_response(JsonRpcResponse::err(
                            id,
                            error_codes::INVALID_PARAMS,
                            "runner/mint-token scope requires both workspaceId and sessionId",
                            None,
                        ));
                        return;
                    }
                };
                let (runner_token, invocation_token, expires_at_epoch_ms) =
                    self.server.tokens.mint_runner_token(
                        self.server.ports.ids.as_ref(),
                        self.server.ports.clock.as_ref(),
                        scope,
                        parsed.ttl_ms,
                    );
                self.record_rpc_debug(
                    ClientRole::DesktopHost,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                );
                self.send_ok(
                    id,
                    &RunnerMintTokenResult {
                        runner_token,
                        invocation_token,
                        role: ClientRole::AgentRunner,
                        expires_at_epoch_ms,
                    },
                );
            }
            _ => {
                self.record_rpc_error(
                    Some(ClientRole::DesktopHost),
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    error_codes::METHOD_NOT_FOUND,
                    "unknown DesktopHost method",
                );
                self.send_response(JsonRpcResponse::err(
                    id,
                    error_codes::METHOD_NOT_FOUND,
                    format!("unknown DesktopHost method '{method}'"),
                    None,
                ));
            }
        }
    }

    async fn dispatch_ui_client(
        &mut self,
        id: RequestId,
        req_id_str: &str,
        method: &str,
        params: Value,
        workspace_id: Option<&str>,
        req_start_ms: i64,
    ) {
        match method {
            METHOD_CLIENT_EXECUTE => {
                let Ok(parsed) = self.parse_rpc_params::<ClientExecuteParams>(
                    ClientRole::UiClient,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                if let Err(err) = authorize_app_server_ui_command(&parsed.command) {
                    self.record_and_send_port_err(
                        Some(ClientRole::UiClient),
                        req_id_str,
                        method,
                        workspace_id,
                        req_start_ms,
                        id,
                        &err,
                    );
                    return;
                }
                let cmd = to_lody_client_command(parsed.command);
                let reply_prio = if is_priority_p0_command(&cmd) {
                    WirePriority::P0
                } else {
                    WirePriority::P1
                };
                match self.server.ports.client_port.execute(cmd).await {
                    Ok(reply) => {
                        self.record_rpc_debug(
                            ClientRole::UiClient,
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                        );
                        self.send_ok_with_priority(
                            reply_prio,
                            id,
                            &ClientExecuteResult {
                                reply: from_lody_client_reply(reply),
                            },
                        );
                    }
                    Err(err) => {
                        self.record_and_send_port_err(
                            Some(ClientRole::UiClient),
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                            id,
                            &err,
                        );
                    }
                }
            }
            METHOD_CLIENT_SUBSCRIBE_EVENTS => {
                let Ok(parsed) = self.parse_rpc_params::<ClientSubscribeEventsParams>(
                    ClientRole::UiClient,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                let rx = match self.server.ports.client_port.subscribe_events().await {
                    Ok(rx) => rx,
                    Err(err) => {
                        self.record_and_send_port_err(
                            Some(ClientRole::UiClient),
                            req_id_str,
                            method,
                            workspace_id,
                            req_start_ms,
                            id,
                            &err,
                        );
                        return;
                    }
                };
                if let Some(prev) = self.client_event_sub.take() {
                    prev.abort();
                }
                let since_seq = parsed.since_seq.unwrap_or(0);
                let handle =
                    self.spawn_client_event_forwarder(rx, since_seq, parsed.filter_categories);
                self.client_event_sub = Some(handle);
                self.record_rpc_debug(
                    ClientRole::UiClient,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                );
                self.send_ok(
                    id,
                    &ClientSubscribeEventsResult {
                        subscribed: true,
                        current_seq: since_seq,
                    },
                );
            }
            METHOD_CLIENT_UNSUBSCRIBE_EVENTS => {
                if let Some(prev) = self.client_event_sub.take() {
                    prev.abort();
                }
                self.record_rpc_debug(
                    ClientRole::UiClient,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                );
                self.send_ok_with_priority(
                    WirePriority::P0,
                    id,
                    &ClientUnsubscribeEventsResult { unsubscribed: true },
                );
            }
            METHOD_DOC_BRIDGE_OPEN => {
                if !self.require_binary_support(&id, req_id_str, method, workspace_id, req_start_ms)
                {
                    return;
                }
                let Ok(parsed) = self.parse_rpc_params::<DocBridgeOpenParams>(
                    ClientRole::UiClient,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                let (ws_id, doc_id, scoped_key) =
                    match format_scoped_doc_key(&parsed.workspace_id.0, &parsed.doc_id) {
                        Ok(parts) => parts,
                        Err(err) => {
                            self.record_and_send_port_err(
                                Some(ClientRole::UiClient),
                                req_id_str,
                                method,
                                workspace_id,
                                req_start_ms,
                                id,
                                &err,
                            );
                            return;
                        }
                    };
                let snapshot = match self
                    .server
                    .ports
                    .client_port
                    .doc_bridge()
                    .open_doc(&scoped_key)
                    .await
                {
                    Ok(snapshot) => snapshot,
                    Err(err) => {
                        self.record_and_send_port_err(
                            Some(ClientRole::UiClient),
                            req_id_str,
                            method,
                            Some(&ws_id.0),
                            req_start_ms,
                            id,
                            &err,
                        );
                        return;
                    }
                };
                let byte_len = snapshot.len();
                let corr = format_request_id(&id);
                let enqueue_res = match self
                    .enqueue_doc_frame(
                        WirePriority::P2,
                        WireFrameKind::DocOpenSnapshot,
                        Some(corr),
                        &ws_id,
                        &doc_id,
                        snapshot,
                    )
                    .await
                {
                    Ok(res) => res,
                    Err(err) => {
                        self.record_and_send_port_err(
                            Some(ClientRole::UiClient),
                            req_id_str,
                            method,
                            Some(&ws_id.0),
                            req_start_ms,
                            id,
                            &err,
                        );
                        return;
                    }
                };
                match enqueue_res {
                    Ok(()) => {
                        self.record_rpc_debug(
                            ClientRole::UiClient,
                            req_id_str,
                            method,
                            Some(&ws_id.0),
                            req_start_ms,
                        );
                        self.send_ok(
                            id,
                            &DocBridgeOpenResult {
                                workspace_id: ws_id,
                                doc_id,
                                snapshot_bytes: byte_len,
                                wire_frame_kind: WireFrameKind::DocOpenSnapshot,
                            },
                        );
                    }
                    Err(OutboundEnqueueError::Busy(busy)) => {
                        self.record_rpc_error(
                            Some(ClientRole::UiClient),
                            req_id_str,
                            method,
                            Some(&ws_id.0),
                            req_start_ms,
                            error_codes::BUSY,
                            &busy.to_message(),
                        );
                        self.send_response_with_priority(
                            WirePriority::P0,
                            JsonRpcResponse::err(
                                id,
                                error_codes::BUSY,
                                busy.to_message(),
                                Some(json!({ "code": "busy" })),
                            ),
                        );
                    }
                    Err(OutboundEnqueueError::PayloadTooLarge(too_large)) => {
                        self.record_rpc_error(
                            Some(ClientRole::UiClient),
                            req_id_str,
                            method,
                            Some(&ws_id.0),
                            req_start_ms,
                            error_codes::PAYLOAD_TOO_LARGE,
                            &too_large.to_message(),
                        );
                        self.send_response_with_priority(
                            WirePriority::P0,
                            JsonRpcResponse::err(
                                id,
                                error_codes::PAYLOAD_TOO_LARGE,
                                too_large.to_message(),
                                Some(json!({
                                    "code": "payload_too_large",
                                    "limitBytes": too_large.max_bytes,
                                    "payloadBytes": too_large.payload_bytes,
                                })),
                            ),
                        );
                    }
                }
            }
            METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE => {
                if !self.require_binary_support(&id, req_id_str, method, workspace_id, req_start_ms)
                {
                    return;
                }
                let Ok(parsed) = self.parse_rpc_params::<DocBridgeApplyLocalUpdateParams>(
                    ClientRole::UiClient,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                let (ws_id, doc_id, _scoped_key) =
                    match format_scoped_doc_key(&parsed.workspace_id.0, &parsed.doc_id) {
                        Ok(parts) => parts,
                        Err(err) => {
                            self.record_and_send_port_err(
                                Some(ClientRole::UiClient),
                                req_id_str,
                                method,
                                workspace_id,
                                req_start_ms,
                                id,
                                &err,
                            );
                            return;
                        }
                    };
                self.record_rpc_debug(
                    ClientRole::UiClient,
                    req_id_str,
                    method,
                    Some(&ws_id.0),
                    req_start_ms,
                );
                self.send_ok(
                    id,
                    &DocBridgeApplyLocalUpdateResult {
                        workspace_id: ws_id,
                        doc_id,
                        applied_bytes: parsed.expected_bytes,
                    },
                );
            }
            METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES => {
                if !self.require_binary_support(&id, req_id_str, method, workspace_id, req_start_ms)
                {
                    return;
                }
                let Ok(parsed) = self.parse_rpc_params::<DocBridgeSubscribeParams>(
                    ClientRole::UiClient,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                let (ws_id, doc_id, scoped_key) =
                    match format_scoped_doc_key(&parsed.workspace_id.0, &parsed.doc_id) {
                        Ok(parts) => parts,
                        Err(err) => {
                            self.record_and_send_port_err(
                                Some(ClientRole::UiClient),
                                req_id_str,
                                method,
                                workspace_id,
                                req_start_ms,
                                id,
                                &err,
                            );
                            return;
                        }
                    };
                let rx = match self
                    .server
                    .ports
                    .client_port
                    .doc_bridge()
                    .subscribe_updates(&scoped_key)
                    .await
                {
                    Ok(rx) => rx,
                    Err(err) => {
                        self.record_and_send_port_err(
                            Some(ClientRole::UiClient),
                            req_id_str,
                            method,
                            Some(&ws_id.0),
                            req_start_ms,
                            id,
                            &err,
                        );
                        return;
                    }
                };
                if let Some(prev) = self.doc_subs.remove(&scoped_key) {
                    prev.abort();
                }
                let handle = self.spawn_doc_update_forwarder(rx, &ws_id, &doc_id);
                self.doc_subs.insert(scoped_key, handle);
                self.record_rpc_debug(
                    ClientRole::UiClient,
                    req_id_str,
                    method,
                    Some(&ws_id.0),
                    req_start_ms,
                );
                self.send_ok(
                    id,
                    &DocBridgeSubscribeResult {
                        workspace_id: ws_id,
                        doc_id,
                        subscribed: true,
                    },
                );
            }
            METHOD_DOC_BRIDGE_CLOSE => {
                let Ok(parsed) = self.parse_rpc_params::<DocBridgeCloseParams>(
                    ClientRole::UiClient,
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    &id,
                    params,
                ) else {
                    return;
                };
                let (ws_id, doc_id, scoped_key) =
                    match format_scoped_doc_key(&parsed.workspace_id.0, &parsed.doc_id) {
                        Ok(parts) => parts,
                        Err(err) => {
                            self.record_and_send_port_err(
                                Some(ClientRole::UiClient),
                                req_id_str,
                                method,
                                workspace_id,
                                req_start_ms,
                                id,
                                &err,
                            );
                            return;
                        }
                    };
                if let Some(prev) = self.doc_subs.remove(&scoped_key) {
                    prev.abort();
                }
                match self
                    .server
                    .ports
                    .client_port
                    .doc_bridge()
                    .close_doc(&scoped_key)
                    .await
                {
                    Ok(()) => {
                        self.record_rpc_debug(
                            ClientRole::UiClient,
                            req_id_str,
                            method,
                            Some(&ws_id.0),
                            req_start_ms,
                        );
                        self.send_ok_with_priority(
                            WirePriority::P0,
                            id,
                            &DocBridgeCloseResult {
                                workspace_id: ws_id,
                                doc_id,
                                closed: true,
                            },
                        );
                    }
                    Err(err) => {
                        self.record_and_send_port_err(
                            Some(ClientRole::UiClient),
                            req_id_str,
                            method,
                            Some(&ws_id.0),
                            req_start_ms,
                            id,
                            &err,
                        );
                    }
                }
            }
            _ => {
                self.record_rpc_error(
                    Some(ClientRole::UiClient),
                    req_id_str,
                    method,
                    workspace_id,
                    req_start_ms,
                    error_codes::METHOD_NOT_FOUND,
                    "unknown UiClient method",
                );
                self.send_response(JsonRpcResponse::err(
                    id,
                    error_codes::METHOD_NOT_FOUND,
                    format!("unknown UiClient method '{method}'"),
                    None,
                ));
            }
        }
    }

    fn require_binary_support(
        &self,
        id: &RequestId,
        req_id_str: &str,
        method: &str,
        workspace_id: Option<&str>,
        req_start_ms: i64,
    ) -> bool {
        if self.supports_binary {
            return true;
        }
        let err = PortError::capability_unavailable("raw-pipe-binary-frames");
        self.record_and_send_port_err(
            Some(ClientRole::UiClient),
            req_id_str,
            method,
            workspace_id,
            req_start_ms,
            id.clone(),
            &err,
        );
        false
    }

    async fn enqueue_doc_frame(
        &self,
        priority: WirePriority,
        kind: WireFrameKind,
        correlation_id: Option<String>,
        ws_id: &WorkspaceId,
        doc_id: &str,
        bytes: Vec<u8>,
    ) -> PortResult<Result<(), OutboundEnqueueError>> {
        enqueue_doc_frame_parts(
            &self.outbound,
            &self.server.cas,
            self.cas_refs_enabled,
            self.server.cas_bypass_threshold_bytes,
            priority,
            kind,
            correlation_id,
            ws_id,
            doc_id,
            bytes,
        )
        .await
    }

    fn spawn_client_event_forwarder(
        &self,
        mut rx: tokio::sync::broadcast::Receiver<lody_client::ClientEvent>,
        since_seq: u64,
        filters: Vec<String>,
    ) -> JoinHandle<()> {
        let outbound = Arc::clone(&self.outbound);
        let clock = Arc::clone(&self.server.ports.clock);
        let diagnostics = Arc::clone(&self.server.diagnostics);
        let conn_id = self.connection_id.clone();
        self.server.shutdown.spawner().spawn_tracked(async move {
            let mut last_seq = since_seq;
            loop {
                match rx.recv().await {
                    Ok(event) => {
                        if event.seq <= since_seq {
                            continue;
                        }
                        last_seq = event.seq;
                        let dto = from_lody_client_event(event);
                        if !client_event_matches_filters(&dto, &filters) {
                            continue;
                        }
                        if let Ok(note_val) = serde_json::to_value(dto)
                            && let Ok(bytes) = serde_json::to_vec(&JsonRpcNotification::new(
                                METHOD_CLIENT_EVENT,
                                Some(note_val),
                            ))
                        {
                            let res = outbound.try_enqueue_message(OutboundMessageSpec {
                                priority: WirePriority::P1,
                                kind: WireFrameKind::RpcJson,
                                base_flags: 0,
                                stream_id: None,
                                header: None,
                                payload: &bytes,
                                record_in_replay: true,
                                cas_lease: None,
                            });
                            handle_forward_enqueue_err(
                                &outbound,
                                clock.as_ref(),
                                &diagnostics,
                                &conn_id,
                                Some(METHOD_CLIENT_EVENT),
                                None,
                                "client event",
                                res,
                            );
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        let now_ms = clock.now_epoch_ms();
                        lody_telemetry::tracing::warn!(
                            conn_id = %conn_id,
                            role = ClientRole::UiClient.as_str(),
                            method = METHOD_CLIENT_EVENT,
                            error_class = ErrorClass::Retryable.as_str(),
                            skipped_messages = skipped,
                            "client event broadcast lagged; emitting NeedsResync"
                        );
                        diagnostics.record_event(
                            now_ms.as_i64(),
                            "client_events",
                            "needs_resync",
                            None,
                            Some(&conn_id),
                            Some(ErrorClass::Retryable),
                            None,
                            &format!("client event broadcast lagged by {skipped} message(s)"),
                        );
                        let resync = lody_app_protocol::ClientEventDto {
                            seq: last_seq,
                            timestamp_ms: now_ms,
                            kind: lody_app_protocol::ClientEventKindDto::NeedsResync {
                                skipped_messages: skipped,
                                reason: "client event broadcast channel lagged".to_string(),
                            },
                        };
                        if let Ok(note_val) = serde_json::to_value(resync) {
                            outbound.enqueue_p0_notification(&JsonRpcNotification::new(
                                METHOD_CLIENT_EVENT,
                                Some(note_val),
                            ));
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        })
    }

    fn spawn_doc_update_forwarder(
        &self,
        mut rx: tokio::sync::broadcast::Receiver<Vec<u8>>,
        ws_id: &WorkspaceId,
        doc_id: &str,
    ) -> JoinHandle<()> {
        let ws_for_task = ws_id.clone();
        let doc_id_for_task = doc_id.to_string();
        let outbound = Arc::clone(&self.outbound);
        let cas = Arc::clone(&self.server.cas);
        let clock = Arc::clone(&self.server.ports.clock);
        let diagnostics = Arc::clone(&self.server.diagnostics);
        let conn_id = self.connection_id.clone();
        let cas_enabled = self.cas_refs_enabled;
        let cas_threshold = self.server.cas_bypass_threshold_bytes;
        self.server.shutdown.spawner().spawn_tracked(async move {
            loop {
                match rx.recv().await {
                    Ok(bytes) => {
                        let prio = if bytes.len() > MAX_WIRE_FRAME_PAYLOAD_BYTES {
                            WirePriority::P2
                        } else {
                            WirePriority::P1
                        };
                        match enqueue_doc_frame_parts(
                            &outbound,
                            &cas,
                            cas_enabled,
                            cas_threshold,
                            prio,
                            WireFrameKind::DocRemoteUpdate,
                            None,
                            &ws_for_task,
                            &doc_id_for_task,
                            bytes,
                        )
                        .await
                        {
                            Ok(res) => handle_forward_enqueue_err(
                                &outbound,
                                clock.as_ref(),
                                &diagnostics,
                                &conn_id,
                                None,
                                Some(&ws_for_task.0),
                                "doc-bridge remote update",
                                res,
                            ),
                            Err(err) => {
                                lody_telemetry::tracing::warn!(
                                    conn_id = %conn_id,
                                    workspace_id = %ws_for_task.0,
                                    error_class = ErrorClass::Invariant.as_str(),
                                    error = %err,
                                    "CAS write failed for DocRemoteUpdate"
                                );
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        lody_telemetry::tracing::warn!(
                            conn_id = %conn_id,
                            role = ClientRole::UiClient.as_str(),
                            method = METHOD_DOC_BRIDGE_NEEDS_RESYNC,
                            workspace_id = %ws_for_task.0,
                            doc_id = %doc_id_for_task,
                            error_class = ErrorClass::Retryable.as_str(),
                            skipped_messages = skipped,
                            "doc-bridge broadcast lagged; emitting NeedsResync"
                        );
                        diagnostics.record_event(
                            clock.now_epoch_ms().as_i64(),
                            "doc_bridge",
                            "needs_resync",
                            Some(&ws_for_task.0),
                            Some(&conn_id),
                            Some(ErrorClass::Retryable),
                            None,
                            &format!(
                                "doc-bridge {} lagged by {skipped} update(s)",
                                doc_id_for_task
                            ),
                        );
                        let resync = DocBridgeNeedsResyncNotification {
                            workspace_id: ws_for_task.clone(),
                            doc_id: doc_id_for_task.clone(),
                            skipped_messages: skipped,
                            reason: "doc update broadcast channel lagged".to_string(),
                        };
                        if let Ok(note_val) = serde_json::to_value(resync) {
                            outbound.enqueue_p0_notification(&JsonRpcNotification::new(
                                METHOD_DOC_BRIDGE_NEEDS_RESYNC,
                                Some(note_val),
                            ));
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn parse_rpc_params<T: DeserializeOwned>(
        &self,
        role: ClientRole,
        req_id: &str,
        method: &str,
        workspace_id: Option<&str>,
        start_ms: i64,
        id: &RequestId,
        value: Value,
    ) -> Result<T, ()> {
        serde_json::from_value(value).map_err(|err| {
            let msg = format!("invalid params: {err}");
            self.record_rpc_error(
                Some(role),
                req_id,
                method,
                workspace_id,
                start_ms,
                error_codes::INVALID_PARAMS,
                &msg,
            );
            self.send_response(JsonRpcResponse::err(
                id.clone(),
                error_codes::INVALID_PARAMS,
                msg,
                None,
            ));
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn finish_rpc_result<T: Serialize>(
        &self,
        role: ClientRole,
        req_id: &str,
        method: &str,
        workspace_id: Option<&str>,
        start_ms: i64,
        id: RequestId,
        res: PortResult<T>,
    ) {
        match res {
            Ok(val) => {
                self.record_rpc_debug(role, req_id, method, workspace_id, start_ms);
                self.send_ok(id, &val);
            }
            Err(err) => {
                self.record_and_send_port_err(
                    Some(role),
                    req_id,
                    method,
                    workspace_id,
                    start_ms,
                    id,
                    &err,
                );
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn record_and_send_port_err(
        &self,
        role: Option<ClientRole>,
        req_id: &str,
        method: &str,
        workspace_id: Option<&str>,
        start_ms: i64,
        id: RequestId,
        err: &PortError,
    ) {
        self.record_port_error(role, req_id, method, workspace_id, start_ms, err);
        self.send_port_err(id, err);
    }

    fn record_rpc_info(
        &self,
        role: ClientRole,
        req_id: &str,
        method: &str,
        workspace_id: Option<&str>,
        start_ms: i64,
        summary: &str,
    ) {
        let now_ms = self.server.ports.clock.now_epoch_ms().as_i64();
        let duration_ms = elapsed_ms(start_ms, now_ms);
        lody_telemetry::tracing::info!(
            conn_id = %self.connection_id,
            role = role.as_str(),
            req_id = %req_id,
            method = %method,
            workspace_id = workspace_id.unwrap_or(""),
            duration_ms,
            "{summary}"
        );
        self.server.diagnostics.record_event(
            now_ms,
            "rpc",
            method,
            workspace_id,
            Some(&self.connection_id),
            None,
            None,
            summary,
        );
    }

    pub(crate) fn record_rpc_debug(
        &self,
        role: ClientRole,
        req_id: &str,
        method: &str,
        workspace_id: Option<&str>,
        start_ms: i64,
    ) {
        let now_ms = self.server.ports.clock.now_epoch_ms().as_i64();
        let duration_ms = elapsed_ms(start_ms, now_ms);
        lody_telemetry::tracing::debug!(
            conn_id = %self.connection_id,
            role = role.as_str(),
            req_id = %req_id,
            method = %method,
            workspace_id = workspace_id.unwrap_or(""),
            duration_ms,
            "rpc completed"
        );
    }

    fn record_port_error(
        &self,
        role: Option<ClientRole>,
        req_id: &str,
        method: &str,
        workspace_id: Option<&str>,
        start_ms: i64,
        err: &PortError,
    ) {
        let code = map_port_error_code(err.kind);
        self.record_rpc_error(
            role,
            req_id,
            method,
            workspace_id,
            start_ms,
            code,
            &err.message,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn record_rpc_error(
        &self,
        role: Option<ClientRole>,
        req_id: &str,
        method: &str,
        workspace_id: Option<&str>,
        start_ms: i64,
        error_code: i64,
        summary: &str,
    ) {
        let now_ms = self.server.ports.clock.now_epoch_ms().as_i64();
        let duration_ms = elapsed_ms(start_ms, now_ms);
        let error_class = classify_jsonrpc_error(error_code);
        let role_str = role.map_or("unknown", ClientRole::as_str);
        lody_telemetry::tracing::warn!(
            conn_id = %self.connection_id,
            role = role_str,
            req_id = %req_id,
            method = %method,
            workspace_id = workspace_id.unwrap_or(""),
            duration_ms,
            error_class = error_class.as_str(),
            error_code,
            error = %lody_telemetry::redact_log_text(summary),
            "rpc failed"
        );
        self.server.diagnostics.record_event(
            now_ms,
            "rpc",
            "rpc_error",
            workspace_id,
            Some(&self.connection_id),
            Some(error_class),
            Some(error_code),
            &format!("{method}: {summary}"),
        );
    }

    pub(crate) fn send_ok<T: Serialize>(&self, id: RequestId, value: &T) {
        self.send_ok_with_priority(WirePriority::P1, id, value);
    }

    pub(crate) fn send_ok_with_priority<T: Serialize>(
        &self,
        priority: WirePriority,
        id: RequestId,
        value: &T,
    ) {
        match serde_json::to_value(value) {
            Ok(v) => self.send_response_with_priority(priority, JsonRpcResponse::ok(id, v)),
            Err(err) => self.send_response_with_priority(
                priority,
                JsonRpcResponse::err(id, error_codes::INTERNAL_ERROR, err.to_string(), None),
            ),
        }
    }

    fn send_port_err(&self, id: RequestId, err: &PortError) {
        self.send_response(JsonRpcResponse::err(
            id,
            map_port_error_code(err.kind),
            err.message.clone(),
            Some(json!({ "code": err.code.as_str() })),
        ));
    }

    fn send_port_err_p0(&self, id: RequestId, err: &PortError) {
        self.outbound
            .enqueue_emergency_p0_json_response(&JsonRpcResponse::err(
                id,
                map_port_error_code(err.kind),
                err.message.clone(),
                Some(json!({ "code": err.code.as_str() })),
            ));
    }

    pub(crate) fn send_response(&self, resp: JsonRpcResponse) {
        self.send_response_with_priority(WirePriority::P1, resp);
    }

    fn send_response_with_priority(&self, priority: WirePriority, resp: JsonRpcResponse) {
        self.outbound.enqueue_json_response(priority, &resp);
    }
}

fn authorize_app_server_ui_command(
    command: &lody_app_protocol::ClientCommandDto,
) -> PortResult<()> {
    match command {
        lody_app_protocol::ClientCommandDto::E2ee { action, .. }
            if action.trim().eq_ignore_ascii_case("rewrap_kek") =>
        {
            Ok(())
        }
        lody_app_protocol::ClientCommandDto::Extended { namespace, .. }
            if namespace
                .trim()
                .to_ascii_lowercase()
                .starts_with("agentsubsystem") =>
        {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "UiClient is forbidden from invoking agentSubsystem via extended lane",
            ))
        }
        _ => authorize_ui_client_command(command),
    }
}

fn is_priority_p0_command(cmd: &lody_client::ClientCommand) -> bool {
    let action = match cmd {
        lody_client::ClientCommand::Session { action, .. }
        | lody_client::ClientCommand::Automation { action, .. }
        | lody_client::ClientCommand::Extended { action, .. } => action.as_str(),
        _ => return false,
    };
    let lower = action.trim().to_ascii_lowercase();
    lower.contains("cancel")
        || lower.contains("stop")
        || lower.contains("abort")
        || lower.contains("interrupt")
}

impl Drop for ConnectionSession {
    fn drop(&mut self) {
        self.teardown();
    }
}

fn client_event_matches_filters(
    dto: &lody_app_protocol::ClientEventDto,
    filters: &[String],
) -> bool {
    if filters.is_empty() {
        return true;
    }
    let cat = match &dto.kind {
        lody_app_protocol::ClientEventKindDto::Catalog(_) => Some("catalog"),
        lody_app_protocol::ClientEventKindDto::Session(_) => Some("session"),
        lody_app_protocol::ClientEventKindDto::E2ee(_) => Some("e2ee"),
        lody_app_protocol::ClientEventKindDto::Status(_) => Some("status"),
        lody_app_protocol::ClientEventKindDto::NeedsResync { .. } => None,
    };
    cat.is_none_or(|c| filters.iter().any(|f| f == c))
}

#[allow(clippy::too_many_arguments)]
async fn enqueue_doc_frame_parts(
    outbound: &Arc<OutboundQueue>,
    cas: &Arc<crate::cas::CasStore>,
    cas_enabled: bool,
    cas_threshold: usize,
    priority: WirePriority,
    kind: WireFrameKind,
    correlation_id: Option<String>,
    ws_id: &WorkspaceId,
    doc_id: &str,
    bytes: Vec<u8>,
) -> PortResult<Result<(), OutboundEnqueueError>> {
    let byte_len = bytes.len();
    if cas_enabled && byte_len >= cas_threshold {
        let (cas_ref, lease) = cas.write_blob_leased_async(bytes).await?;
        let hdr = HybridFrameHeader {
            correlation_id,
            workspace_id: Some(ws_id.0.clone()),
            stream_key: Some(doc_id.to_string()),
            total_bytes: Some(byte_len as u64),
            priority: Some(priority),
            cas_ref: Some(cas_ref),
            ..HybridFrameHeader::default()
        };
        Ok(outbound.try_enqueue_message(OutboundMessageSpec {
            priority,
            kind,
            base_flags: WIRE_FLAG_CAS_REF,
            stream_id: None,
            header: Some(hdr),
            payload: &[],
            record_in_replay: true,
            cas_lease: Some(lease),
        }))
    } else {
        let hdr = HybridFrameHeader {
            correlation_id,
            workspace_id: Some(ws_id.0.clone()),
            stream_key: Some(doc_id.to_string()),
            total_bytes: Some(byte_len as u64),
            priority: Some(priority),
            ..HybridFrameHeader::default()
        };
        Ok(outbound.try_enqueue_message(OutboundMessageSpec {
            priority,
            kind,
            base_flags: 0,
            stream_id: None,
            header: Some(hdr),
            payload: &bytes,
            record_in_replay: true,
            cas_lease: None,
        }))
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_forward_enqueue_err(
    outbound: &Arc<OutboundQueue>,
    clock: &dyn lody_ports::ClockPort,
    diagnostics: &crate::diagnostics::DiagnosticTracker,
    conn_id: &str,
    method: Option<&str>,
    workspace_id: Option<&str>,
    label: &str,
    res: Result<(), OutboundEnqueueError>,
) {
    match res {
        Ok(()) => {}
        Err(OutboundEnqueueError::Busy(busy)) => {
            lody_telemetry::tracing::warn!(
                conn_id = %conn_id,
                role = ClientRole::UiClient.as_str(),
                method = method.unwrap_or(""),
                workspace_id = workspace_id.unwrap_or(""),
                error_class = ErrorClass::Retryable.as_str(),
                error_code = error_codes::BUSY,
                queued_bytes = busy.queued_bytes,
                max_bytes = busy.max_bytes,
                "{label} outbound queue busy"
            );
            diagnostics.record_event(
                clock.now_epoch_ms().as_i64(),
                "outbound_queue",
                "backpressure_busy",
                workspace_id,
                Some(conn_id),
                Some(ErrorClass::Retryable),
                Some(error_codes::BUSY),
                &busy.to_message(),
            );
            outbound.notify_stream_overload(&busy);
        }
        Err(OutboundEnqueueError::PayloadTooLarge(too_large)) => {
            lody_telemetry::tracing::warn!(
                conn_id = %conn_id,
                role = ClientRole::UiClient.as_str(),
                method = method.unwrap_or(""),
                workspace_id = workspace_id.unwrap_or(""),
                error_class = ErrorClass::Actionable.as_str(),
                error_code = error_codes::PAYLOAD_TOO_LARGE,
                payload_bytes = too_large.payload_bytes,
                max_bytes = too_large.max_bytes,
                "{label} exceeded 16 MiB cap"
            );
            diagnostics.record_event(
                clock.now_epoch_ms().as_i64(),
                "outbound_queue",
                "payload_too_large",
                workspace_id,
                Some(conn_id),
                Some(ErrorClass::Actionable),
                Some(error_codes::PAYLOAD_TOO_LARGE),
                &too_large.to_message(),
            );
            outbound.notify_payload_too_large(&too_large);
        }
    }
}

fn format_scoped_doc_key(
    workspace_id: &str,
    doc_id: &str,
) -> PortResult<(WorkspaceId, String, String)> {
    let ws = workspace_id.trim();
    let doc = doc_id.trim();
    if ws.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "workspaceId must not be empty",
        ));
    }
    if doc.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "docId must not be empty",
        ));
    }
    Ok((
        WorkspaceId(ws.to_string()),
        doc.to_string(),
        format!("ws::{ws}::{doc}"),
    ))
}

fn format_request_id(id: &RequestId) -> String {
    match id {
        RequestId::Number(n) => n.to_string(),
        RequestId::String(s) => s.clone(),
    }
}

fn elapsed_ms(start_ms: i64, end_ms: i64) -> u64 {
    u64::try_from(end_ms.saturating_sub(start_ms).max(0)).unwrap_or(0)
}

fn extract_workspace_id(params: &Value) -> Option<String> {
    params
        .get("workspaceId")
        .or_else(|| params.get("workspace_id"))
        .or_else(|| {
            params
                .get("command")
                .and_then(|c| c.get("workspace_id").or_else(|| c.get("workspaceId")))
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn map_port_error_code(kind: PortErrorKind) -> i64 {
    match kind {
        PortErrorKind::InvalidInput => error_codes::INVALID_PARAMS,
        PortErrorKind::Unauthorized => error_codes::UNAUTHORIZED,
        PortErrorKind::Forbidden | PortErrorKind::EntitlementReadOnly => error_codes::FORBIDDEN,
        PortErrorKind::NotFound => error_codes::METHOD_NOT_FOUND,
        PortErrorKind::Conflict => error_codes::CONFLICT,
        PortErrorKind::CapabilityUnavailable | PortErrorKind::Unavailable => {
            error_codes::UNAVAILABLE
        }
        PortErrorKind::Timeout => error_codes::TIMEOUT,
        PortErrorKind::Internal => error_codes::INTERNAL_ERROR,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queue::OutboundQueueConfig;
    use lody_app_protocol::ServerShutdownReason;
    use lody_runtime::SystemClock;

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn shutdown_coordinator_advances_serving_draining_stopped_within_paused_budget() {
        let coord = Arc::new(ShutdownCoordinator::default());
        assert_eq!(coord.phase(), ServerPhase::Serving);

        let outbound = Arc::new(OutboundQueue::new(OutboundQueueConfig::default()));
        let flush_rx = outbound.enqueue_close_with_flush_signal(Some("upgrade".to_string()));
        let params = ServerShutdownParams {
            reason: ServerShutdownReason::UserExit,
            force: false,
            drain_timeout_ms: Some(250),
        };
        let budget = Duration::from_millis(250);
        assert!(coord.begin_draining(
            budget,
            params.clone(),
            Some((flush_rx, Arc::clone(&outbound), "conn-1".to_string())),
        ));
        assert!(!coord.begin_draining(budget, params, None));
        assert!(matches!(coord.phase(), ServerPhase::Draining { .. }));

        let diagnostics = DiagnosticTracker::new(0);
        let clock = SystemClock::new();
        let driver = Arc::clone(&coord);
        let drv_handle = tokio::spawn(async move {
            driver.drive_drain_to_stopped(&diagnostics, &clock).await;
        });

        let stopped_params = tokio::time::timeout(Duration::from_millis(400), coord.wait_stopped())
            .await
            .expect("Draining must transition to Stopped when paused budget elapses");
        assert!(stopped_params.is_some());
        assert_eq!(coord.phase(), ServerPhase::Stopped);
        drv_handle.await.expect("driver join");
    }
}
