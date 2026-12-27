use crate::assembly::{
    AgentSubsystemDisableParams, AgentSubsystemEnableParams, METHOD_AGENT_SUBSYSTEM_DISABLE,
    METHOD_AGENT_SUBSYSTEM_ENABLE, METHOD_AGENT_SUBSYSTEM_STATUS,
};
use crate::diagnostics::{
    collect_recent_sync_logs, emit_rpc_error_diagnostic, port_error_class, port_error_data,
    rpc_protocol_error_class,
};
use crate::ports::{from_lody_client_reply, to_lody_client_command};
use crate::queue::{OutboundMessageSpec, OutboundQueue};
use crate::router::{AppServerState, ConnectionDirective, ServerPhase};
use crate::router_helpers::{
    authorize_app_server_ui_command, elapsed_ms, handle_forward_enqueue_err, is_priority_p0_command,
};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientExecuteParams, ClientExecuteResult, ClientRole,
    DaemonDebugSnapshot, DaemonDebugSnapshotParams, DaemonStartParams, DaemonStopParams,
    JsonRpcNotification, JsonRpcResponse, METHOD_CLIENT_EXECUTE, METHOD_DAEMON_DEBUG_SNAPSHOT,
    METHOD_DAEMON_START, METHOD_DAEMON_STATUS, METHOD_DAEMON_STOP, METHOD_DESKTOP_WORKSPACE_EVENT,
    METHOD_MACHINE_RPC, METHOD_PROFILE_SWITCH, METHOD_RUNNER_MINT_TOKEN, METHOD_SERVER_SHUTDOWN,
    METHOD_UI_MINT_TOKEN, ProfileSwitchParams, ReassembledWireMessage, RequestId,
    RunnerInvocationScope, RunnerMintTokenParams, RunnerMintTokenResult, ServerShutdownDisposition,
    ServerShutdownParams, ServerShutdownResult, UiMintTokenParams, UiMintTokenResult,
    WIRE_FLAG_CAS_REF, WireFrameKind, WirePriority, authorize_wire_frame, error_codes,
};
use lody_client::desktop_workspace::{
    DESKTOP_WORKSPACE_NAMESPACE, DesktopEventSink, DesktopWindow,
};
use lody_client::{ClientCommand, ClientReply};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use lody_telemetry::ErrorClass;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// Default maximum concurrent in-flight regular business requests per connection.
pub const DEFAULT_MAX_IN_FLIGHT_REQUESTS_PER_CONNECTION: usize = 32;

/// Default maximum concurrent in-flight control/cancel/shutdown requests per connection.
pub const DEFAULT_MAX_IN_FLIGHT_CONTROL_REQUESTS_PER_CONNECTION: usize = 8;

/// Default bounded wait budget for draining cancelled in-flight tasks on disconnect or shutdown.
pub const DEFAULT_DISCONNECT_DRAIN_BUDGET: Duration = Duration::from_millis(250);

/// Per-connection bounded request concurrency and teardown drain configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConnectionDispatchConfig {
    /// Maximum concurrent in-flight regular business requests per connection.
    pub max_in_flight_requests: usize,
    /// Maximum concurrent in-flight high-priority control/cancel/shutdown requests per connection.
    pub max_in_flight_control_requests: usize,
    /// Bounded wait budget when cancelling and draining in-flight tasks on disconnect or shutdown.
    pub disconnect_drain_budget: Duration,
}

impl Default for ConnectionDispatchConfig {
    fn default() -> Self {
        Self {
            max_in_flight_requests: DEFAULT_MAX_IN_FLIGHT_REQUESTS_PER_CONNECTION,
            max_in_flight_control_requests: DEFAULT_MAX_IN_FLIGHT_CONTROL_REQUESTS_PER_CONNECTION,
            disconnect_drain_budget: DEFAULT_DISCONNECT_DRAIN_BUDGET,
        }
    }
}

impl ConnectionDispatchConfig {
    pub(crate) fn effective_business_limit(self) -> usize {
        self.max_in_flight_requests.max(1)
    }

    pub(crate) fn effective_control_limit(self) -> usize {
        self.max_in_flight_control_requests.max(1)
    }
}

/// Concurrency lane separating normal business work from control/cancel/shutdown requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DispatchLane {
    Business,
    Control,
}

/// Classifies whether an inbound RPC belongs on the dedicated bounded control lane so
/// saturated business requests cannot starve shutdown or cancel operations.
pub(crate) fn is_control_lane_request(method: &str, params: &Value) -> bool {
    match method {
        METHOD_SERVER_SHUTDOWN | METHOD_DAEMON_STOP | METHOD_AGENT_SUBSYSTEM_DISABLE => true,
        METHOD_CLIENT_EXECUTE => {
            let Some(cmd) = params.get("command").and_then(Value::as_object) else {
                return false;
            };
            let domain = cmd.get("domain").and_then(Value::as_str).unwrap_or("");
            let namespace = cmd.get("namespace").and_then(Value::as_str).unwrap_or("");
            if domain != "extended" || namespace != DESKTOP_WORKSPACE_NAMESPACE {
                return false;
            }
            let action = cmd
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            action.contains("cancel")
                || action.contains("stop")
                || action.contains("abort")
                || action.contains("interrupt")
        }
        METHOD_MACHINE_RPC => {
            params.get("method").and_then(Value::as_str).map(str::trim) == Some("session/cancel")
        }
        _ => false,
    }
}

/// Thread-safe per-connection desktop window registry serialized against teardown races.
pub(crate) struct ConnectionSubscriptions {
    desktop_window: std::sync::OnceLock<Option<Arc<DesktopWindow>>>,
    closed: AtomicBool,
}

impl ConnectionSubscriptions {
    pub(crate) fn new() -> Self {
        Self {
            desktop_window: std::sync::OnceLock::new(),
            closed: AtomicBool::new(false),
        }
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    pub(crate) fn open_desktop_window(
        &self,
        client_port: &Arc<dyn lody_client::LodyClientPort>,
        sink: DesktopEventSink,
    ) -> Option<Arc<DesktopWindow>> {
        if self.is_closed() {
            return None;
        }
        let window = self
            .desktop_window
            .get_or_init(|| Arc::clone(client_port).open_desktop_window(sink))
            .clone()?;
        if self.is_closed() {
            window.close();
            return None;
        }
        Some(window)
    }

    /// Closes any opened desktop window and prevents new ones from opening.
    pub(crate) fn abort_all(&self) {
        self.closed.store(true, Ordering::Release);
        if let Some(Some(window)) = self.desktop_window.get() {
            window.close();
        }
    }
}

/// Immutable Ready-phase session identity & shared handles used by concurrent request tasks.
pub(crate) struct ReadySessionContext {
    pub(crate) server: Arc<AppServerState>,
    pub(crate) connection_id: String,
    pub(crate) role: ClientRole,
    pub(crate) runner_scope: Option<RunnerInvocationScope>,
    pub(crate) desktop_epoch: Option<u64>,
    pub(crate) outbound: Arc<OutboundQueue>,
    pub(crate) graceful_closed: Arc<AtomicBool>,
    pub(crate) subscriptions: Arc<ConnectionSubscriptions>,
    pub(crate) business_cancel: CancellationToken,
    pub(crate) host_preempted: Option<CancellationToken>,
}

/// Synchronous classification result returned by `ConnectionSession` read-loop intake.
pub(crate) enum DispatchOutcome {
    /// Fully handled synchronously in the read loop (control, handshake, reverse-RPC response, or sync error).
    Done(ConnectionDirective),
    /// Authorized Ready-phase request to run asynchronously inside bounded connection concurrency limits.
    AsyncWork(Box<PendingRequestWork>),
}

/// Owned, `'static` async work unit for a validated Ready-phase request or binary frame.
pub(crate) enum PendingRequestWork {
    Rpc {
        ctx: Arc<ReadySessionContext>,
        lane: DispatchLane,
        id: RequestId,
        req_id_str: String,
        method: String,
        params: Value,
        workspace_id: Option<String>,
        req_start_ms: i64,
    },
    Binary {
        ctx: Arc<ReadySessionContext>,
        msg: ReassembledWireMessage,
    },
}

impl PendingRequestWork {
    pub(crate) fn lane(&self) -> DispatchLane {
        match self {
            Self::Rpc { lane, .. } => *lane,
            Self::Binary { .. } => DispatchLane::Business,
        }
    }

    pub(crate) fn context(&self) -> &Arc<ReadySessionContext> {
        match self {
            Self::Rpc { ctx, .. } | Self::Binary { ctx, .. } => ctx,
        }
    }

    /// Immediately rejects this work unit with `-32001 BUSY` (`P0`) without blocking the read loop.
    pub(crate) fn reject_busy(self, max_in_flight: usize) {
        match self {
            Self::Rpc {
                ctx,
                id,
                req_id_str,
                method,
                workspace_id,
                req_start_ms,
                ..
            } => {
                let message = format!(
                    "connection in-flight request limit exceeded (max={max_in_flight}); retry shortly"
                );
                ctx.record_rpc_error(
                    Some(ctx.role),
                    &req_id_str,
                    &method,
                    workspace_id.as_deref(),
                    req_start_ms,
                    error_codes::BUSY,
                    &message,
                );
                ctx.server.diagnostics.record_event(
                    ctx.server.ports.clock.now_epoch_ms().as_i64(),
                    "dispatch",
                    "in_flight_limit_exceeded",
                    workspace_id.as_deref(),
                    Some(&ctx.connection_id),
                    Some(ErrorClass::Retryable),
                    Some(error_codes::BUSY),
                    &message,
                );
                ctx.outbound
                    .enqueue_emergency_p0_json_response(&JsonRpcResponse::err(
                        id,
                        error_codes::BUSY,
                        message,
                        Some(json!({
                            "code": "busy",
                            "retryable": true,
                            "maxInFlight": max_in_flight,
                        })),
                    ));
            }
            Self::Binary { ctx, msg } => {
                let header = msg.header.unwrap_or_default();
                let correlation_id = header.correlation_id.unwrap_or_default();
                let message = format!(
                    "connection in-flight request limit exceeded (max={max_in_flight}); retry shortly"
                );
                ctx.server.diagnostics.record_event(
                    ctx.server.ports.clock.now_epoch_ms().as_i64(),
                    "dispatch",
                    "in_flight_limit_exceeded",
                    header.workspace_id.as_deref(),
                    Some(&ctx.connection_id),
                    Some(ErrorClass::Retryable),
                    Some(error_codes::BUSY),
                    &message,
                );
                if !correlation_id.is_empty() {
                    ctx.outbound
                        .enqueue_emergency_p0_json_response(&JsonRpcResponse::err(
                            RequestId::String(correlation_id),
                            error_codes::BUSY,
                            message,
                            Some(json!({
                                "code": "busy",
                                "retryable": true,
                                "maxInFlight": max_in_flight,
                            })),
                        ));
                }
            }
        }
    }

    /// Executes the request asynchronously, sending its correlated response onto `outbound`.
    pub(crate) async fn execute(self) {
        match self {
            Self::Rpc {
                ctx,
                id,
                req_id_str,
                method,
                params,
                workspace_id,
                req_start_ms,
                ..
            } => {
                if method == METHOD_DAEMON_DEBUG_SNAPSHOT {
                    ctx.dispatch_debug_snapshot(id, &req_id_str, params, req_start_ms)
                        .await;
                    return;
                }
                match ctx.role {
                    ClientRole::DesktopHost => {
                        ctx.dispatch_desktop_host(
                            id,
                            &req_id_str,
                            &method,
                            params,
                            workspace_id.as_deref(),
                            req_start_ms,
                        )
                        .await;
                    }
                    ClientRole::UiClient => {
                        ctx.dispatch_ui_client(
                            id,
                            &req_id_str,
                            &method,
                            params,
                            workspace_id.as_deref(),
                            req_start_ms,
                        )
                        .await;
                    }
                    ClientRole::AgentRunner => {
                        ctx.dispatch_agent_runner(
                            id,
                            &req_id_str,
                            &method,
                            params,
                            workspace_id.as_deref(),
                            req_start_ms,
                        )
                        .await;
                    }
                }
            }
            Self::Binary { ctx, msg } => {
                ctx.handle_hybrid_binary(msg).await;
            }
        }
    }
}

impl ReadySessionContext {
    /// Processes one inbound hybrid binary message (`ExternalDocBridgePort` / attachment chunks / CAS refs).
    pub(crate) async fn handle_hybrid_binary(&self, msg: ReassembledWireMessage) {
        let header = msg.header.unwrap_or_default();
        let correlation_id = header.correlation_id.unwrap_or_default();
        let stream_key = header.stream_key.unwrap_or_default();
        let part_index = header.part_index.unwrap_or(0);

        if let Err(err) = authorize_wire_frame(self.role, msg.kind) {
            if !correlation_id.is_empty() {
                self.send_port_err(RequestId::String(correlation_id), &err);
            }
            return;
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
                return;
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
                return;
            }
            match self.server.cas.consume_verified_blob_async(cas_ref).await {
                Ok(bytes) => bytes,
                Err(err) => {
                    if !correlation_id.is_empty() {
                        self.send_port_err(RequestId::String(correlation_id), &err);
                    }
                    return;
                }
            }
        } else {
            msg.payload
        };

        match msg.kind {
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
            WireFrameKind::DocLocalUpdate
            | WireFrameKind::DocOpenSnapshot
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
                        "server-outbound or retired binary frame kind rejected from client",
                        None,
                    ));
                }
            }
        }
    }

    async fn dispatch_debug_snapshot(
        &self,
        id: RequestId,
        req_id_str: &str,
        params: Value,
        req_start_ms: i64,
    ) {
        let Ok(_parsed) = self.parse_rpc_params::<DaemonDebugSnapshotParams>(
            self.role,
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
            role = self.role.as_str(),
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
        &self,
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
                let _shutdown_guard = self.server.shutdown.lock_shutdown_transition().await;
                if !matches!(self.server.shutdown.phase(), ServerPhase::Serving) {
                    let ack = ServerShutdownResult {
                        disposition: ServerShutdownDisposition::Ack,
                        accepted: true,
                        shutting_down: true,
                        active_agent_turns: 0,
                        reason: parsed.reason,
                        message: Some("server already draining".to_string()),
                    };
                    self.graceful_closed.store(true, Ordering::Release);
                    self.business_cancel.cancel();
                    self.server.replays.discard(&self.connection_id);
                    self.send_ok_with_priority(WirePriority::P0, id, &ack);
                    self.outbound
                        .enqueue_close(Some("server_shutdown".to_string()));
                    return;
                }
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
                self.graceful_closed.store(true, Ordering::Release);
                // Immediately cancel in-flight business requests on this connection while
                // keeping the outbound queue open to flush the shutdown Ack and Close frame.
                self.business_cancel.cancel();
                self.server.replays.discard(&self.connection_id);
                self.send_ok_with_priority(WirePriority::P0, id, &ack);

                let drain_budget = parsed
                    .drain_timeout_ms
                    .map(Duration::from_millis)
                    .unwrap_or_else(|| Duration::from_secs(3));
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
        &self,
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
                let result = match cmd {
                    ClientCommand::Extended {
                        namespace,
                        action,
                        payload,
                        ..
                    } if namespace == DESKTOP_WORKSPACE_NAMESPACE => {
                        self.execute_desktop_workspace(&action, payload).await
                    }
                    cmd => self.execute_authorized_ui_command(cmd).await,
                };
                match result {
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

    pub(crate) fn init_desktop_window(&self) {
        drop(self.desktop_window());
    }

    fn desktop_window(&self) -> Option<Arc<DesktopWindow>> {
        self.subscriptions
            .open_desktop_window(&self.server.ports.client_port, self.desktop_event_sink())
    }

    async fn execute_authorized_ui_command(&self, cmd: ClientCommand) -> PortResult<ClientReply> {
        let window = self
            .desktop_window()
            .ok_or_else(|| PortError::capability_unavailable(DESKTOP_WORKSPACE_NAMESPACE))?;
        match &cmd {
            ClientCommand::E2ee {
                action,
                workspace_id,
                ..
            } if action.trim().to_ascii_lowercase().starts_with("desktop_") => {
                window.track_e2ee_workspace(workspace_id);
            }
            _ => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "UiClient is forbidden from non-desktop client/execute command",
                ));
            }
        }
        self.server.ports.client_port.execute(cmd).await
    }

    /// Runs a `desktopWorkspace` method on this connection's window, opening it on first use.
    async fn execute_desktop_workspace(
        &self,
        action: &str,
        payload: Value,
    ) -> PortResult<ClientReply> {
        let window = self
            .desktop_window()
            .ok_or_else(|| PortError::capability_unavailable(DESKTOP_WORKSPACE_NAMESPACE))?;
        if let Some(ws) = payload
            .get("workspaceId")
            .or_else(|| payload.get("workspace_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            window.track_e2ee_workspace(&WorkspaceId(ws.to_owned()));
        }
        let data = window.execute(action, payload).await?;
        Ok(ClientReply::Json {
            schema_version: 1,
            data,
        })
    }

    fn desktop_event_sink(&self) -> DesktopEventSink {
        let outbound = Arc::clone(&self.outbound);
        let clock = Arc::clone(&self.server.ports.clock);
        let diagnostics = Arc::clone(&self.server.diagnostics);
        let conn_id = self.connection_id.clone();
        Arc::new(move |event| {
            let body = json!({
                "channel": event.channel.as_str(),
                "payload": event.payload,
            });
            let Ok(bytes) = serde_json::to_vec(&JsonRpcNotification::new(
                METHOD_DESKTOP_WORKSPACE_EVENT,
                Some(body),
            )) else {
                return;
            };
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
                Some(METHOD_DESKTOP_WORKSPACE_EVENT),
                None,
                "desktop workspace event",
                res,
            );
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
        emit_rpc_error_diagnostic(
            &self.server.diagnostics,
            self.server.ports.clock.as_ref(),
            &self.connection_id,
            role,
            req_id,
            method,
            workspace_id,
            start_ms,
            port_error_class(err),
            err.code().app_rpc_code(),
            err.message(),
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
        emit_rpc_error_diagnostic(
            &self.server.diagnostics,
            self.server.ports.clock.as_ref(),
            &self.connection_id,
            role,
            req_id,
            method,
            workspace_id,
            start_ms,
            rpc_protocol_error_class(error_code),
            error_code,
            summary,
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
            err.code().app_rpc_code(),
            err.message(),
            Some(port_error_data(err)),
        ));
    }

    fn send_port_err_p0(&self, id: RequestId, err: &PortError) {
        self.outbound
            .enqueue_emergency_p0_json_response(&JsonRpcResponse::err(
                id,
                err.code().app_rpc_code(),
                err.message(),
                Some(port_error_data(err)),
            ));
    }

    pub(crate) fn send_response(&self, resp: JsonRpcResponse) {
        self.send_response_with_priority(WirePriority::P1, resp);
    }

    fn send_response_with_priority(&self, priority: WirePriority, resp: JsonRpcResponse) {
        self.outbound.enqueue_json_response(priority, &resp);
    }
}

#[cfg(test)]
#[path = "router_dispatch_tests.rs"]
mod tests;
