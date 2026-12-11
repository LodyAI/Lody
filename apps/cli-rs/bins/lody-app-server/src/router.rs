use crate::assembly::{
    AgentSubsystemController, AgentSubsystemDisableParams, AgentSubsystemEnableParams,
    METHOD_AGENT_SUBSYSTEM_DISABLE, METHOD_AGENT_SUBSYSTEM_ENABLE, METHOD_AGENT_SUBSYSTEM_STATUS,
    is_desktop_host_agent_subsystem_method,
};
use crate::auth::{DesktopHostCoordinator, TokenRegistry};
use crate::cas::CasStore;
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
    DaemonStartParams, DaemonStopParams, DocBridgeApplyLocalUpdateParams,
    DocBridgeApplyLocalUpdateResult, DocBridgeCloseParams, DocBridgeCloseResult,
    DocBridgeNeedsResyncNotification, DocBridgeOpenParams, DocBridgeOpenResult,
    DocBridgeSubscribeParams, DocBridgeSubscribeResult, FileResolveLocalParams, HandshakePhase,
    HandshakeState, HybridFrameHeader, InitializeParams, InitializedNotification,
    JsonRpcNotification, JsonRpcRequest, JsonRpcResponse, MAX_WIRE_FRAME_PAYLOAD_BYTES,
    METHOD_CLIENT_EVENT, METHOD_CLIENT_EXECUTE, METHOD_CLIENT_SUBSCRIBE_EVENTS,
    METHOD_CLIENT_UNSUBSCRIBE_EVENTS, METHOD_DAEMON_START, METHOD_DAEMON_STATUS,
    METHOD_DAEMON_STOP, METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE, METHOD_DOC_BRIDGE_CLOSE,
    METHOD_DOC_BRIDGE_NEEDS_RESYNC, METHOD_DOC_BRIDGE_OPEN, METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
    METHOD_FILE_RESOLVE_LOCAL, METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_INITIALIZED_LEGACY,
    METHOD_MACHINE_RPC, METHOD_MCP_CALL_TOOL, METHOD_MCP_INITIALIZE, METHOD_MCP_LIST_TOOLS,
    METHOD_PREVIEW_ENDPOINT_REPORT, METHOD_PREVIEW_ENDPOINT_REVOKE, METHOD_PREVIEW_ENDPOINT_STATUS,
    METHOD_PROFILE_SWITCH, METHOD_RUNNER_MINT_TOKEN, METHOD_SERVER_SHUTDOWN,
    METHOD_SESSION_CALL_TOOL, METHOD_UI_MINT_TOKEN, MachineRpcParams, McpCallToolParams,
    McpListToolsParams, PreviewEndpointReportParams, PreviewEndpointRevokeParams,
    PreviewEndpointStatusParams, ProfileSwitchParams, ReassembledWireMessage, RequestId,
    RunnerInvocationScope, RunnerMintTokenParams, RunnerMintTokenResult, ServerHandshakeInfo,
    ServerShutdownDisposition, ServerShutdownParams, ServerShutdownResult, SessionCallToolParams,
    UiMintTokenParams, UiMintTokenResult, WIRE_FLAG_CAS_REF, WireFrameKind, WirePriority,
    authorize_agent_runner_machine_rpc, authorize_role_method, authorize_ui_client_command,
    authorize_wire_frame, error_codes,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::watch;
use tokio::task::JoinHandle;

/// Level-triggered shutdown coordinator shared across `AppServerState`, listeners, and `main`.
#[derive(Debug)]
pub struct ShutdownCoordinator {
    shutdown_started: AtomicBool,
    accept_stop_tx: watch::Sender<bool>,
    shutdown_tx: watch::Sender<Option<ServerShutdownParams>>,
}

impl Default for ShutdownCoordinator {
    fn default() -> Self {
        let (accept_stop_tx, _) = watch::channel(false);
        let (shutdown_tx, _) = watch::channel(None);
        Self {
            shutdown_started: AtomicBool::new(false),
            accept_stop_tx,
            shutdown_tx,
        }
    }
}

impl ShutdownCoordinator {
    /// Claims the one-shot shutdown transition, returning `true` for the first caller.
    pub fn begin_shutdown_once(&self) -> bool {
        !self.shutdown_started.swap(true, Ordering::SeqCst)
    }

    /// Stops listener `accept()` loops immediately while active connections flush `Ack`.
    pub fn stop_accepting(&self) {
        if self.accept_stop_tx.send(true).is_err() {
            lody_telemetry::tracing::debug!("accept_stop receiver already dropped");
        }
    }

    /// Waits until `stop_accepting()` has been triggered.
    pub async fn wait_stop_accepting(&self) {
        let mut rx = self.accept_stop_tx.subscribe();
        if rx.wait_for(|stopped| *stopped).await.is_err() {
            lody_telemetry::tracing::debug!("accept_stop sender dropped");
        }
    }

    /// Signals full server shutdown (socket cleanup, lock release, `serve` loop exit).
    pub fn trigger_shutdown(&self, params: ServerShutdownParams) {
        if self.accept_stop_tx.send(true).is_err() {
            lody_telemetry::tracing::debug!("accept_stop receiver already dropped");
        }
        if self.shutdown_tx.send(Some(params)).is_err() {
            lody_telemetry::tracing::debug!("shutdown receiver already dropped");
        }
    }

    /// Returns the captured `server/shutdown` parameters once shutdown has been triggered.
    pub fn shutdown_params(&self) -> Option<ServerShutdownParams> {
        self.shutdown_tx.borrow().clone()
    }

    /// Waits until `trigger_shutdown()` has been called and returns the shutdown parameters.
    pub async fn wait_for_shutdown(&self) -> Option<ServerShutdownParams> {
        let mut rx = self.shutdown_tx.subscribe();
        if let Ok(guard) = rx.wait_for(|v| v.is_some()).await {
            return guard.clone();
        }
        None
    }
}

/// Shared server-wide state injected into every transport connection.
pub struct AppServerState {
    pub server_name: String,
    pub server_version: String,
    pub tokens: Arc<TokenRegistry>,
    pub coordinator: Arc<DesktopHostCoordinator>,
    pub ports: Arc<AppServerPorts>,
    pub agent_subsystem: Arc<AgentSubsystemController>,
    pub cas: Arc<CasStore>,
    pub replays: Arc<ReplayRegistry>,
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
    server: Arc<AppServerState>,
    connection_id: String,
    supports_binary: bool,
    handshake: HandshakeState,
    client_instance_id: Option<String>,
    runner_scope: Option<RunnerInvocationScope>,
    desktop_epoch: Option<u64>,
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
        Self {
            server,
            connection_id,
            supports_binary,
            handshake: HandshakeState::new(),
            client_instance_id: None,
            runner_scope: None,
            desktop_epoch: None,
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
        if let Some(epoch) = self.desktop_epoch.take() {
            self.server.coordinator.deactivate_host_if_epoch(epoch);
        }
    }

    /// Saves unacknowledged replay state on abrupt transport drop (when not explicitly closed).
    pub fn on_disconnect(&mut self) {
        self.teardown();
        if !self.graceful_closed
            && self.supports_binary
            && let (Some(role), Some(instance_id)) = (
                self.handshake.bound_role(),
                self.client_instance_id.as_ref(),
            )
            && role != ClientRole::DesktopHost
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
                return ConnectionDirective::CloseSilently;
            };
            if role == ClientRole::DesktopHost
                && let Some(epoch) = self.handshake.connection_epoch()
            {
                self.desktop_epoch = Some(epoch);
                self.server.coordinator.activate_host(
                    epoch,
                    self.connection_id.clone(),
                    Arc::clone(&self.outbound),
                );
            }
            if !self.pending_replay.is_empty() {
                let messages = std::mem::take(&mut self.pending_replay);
                match self.outbound.enqueue_replayed_messages(messages) {
                    Ok(()) => {}
                    Err(OutboundEnqueueError::Busy(busy)) => {
                        self.outbound.notify_stream_overload(&busy);
                    }
                    Err(OutboundEnqueueError::PayloadTooLarge(too_large)) => {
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
        if req.method == METHOD_INITIALIZE {
            if !matches!(self.handshake.phase(), HandshakePhase::AwaitingInitialize) {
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
                // Anti-probing: disconnect immediately without echoing role or token hints.
                return ConnectionDirective::CloseSilently;
            };

            let mut resumed = false;
            let mut replayed_frames_count = 0u32;
            let mut pending_replay = Vec::new();
            let mut effective_conn_id = self.connection_id.clone();

            if let Some(resume_id) = init_params.resume_connection_id.as_deref() {
                if peer.role == ClientRole::DesktopHost {
                    self.send_port_err_p0(
                        req.id,
                        &PortError::new(
                            PortErrorKind::Conflict,
                            "DesktopHost role does not support connection resume",
                        ),
                    );
                    return ConnectionDirective::Continue;
                }
                if !self.supports_binary {
                    self.send_port_err_p0(
                        req.id,
                        &PortError::capability_unavailable("raw-pipe-replay"),
                    );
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
                        self.send_port_err_p0(req.id, &err);
                        return ConnectionDirective::Continue;
                    }
                };
                let ack = init_params.last_ack_id.unwrap_or(0);
                let messages = match retained.replay.drain_since(ack) {
                    Ok(m) => m,
                    Err(err) => {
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

            let epoch = self.server.coordinator.allocate_epoch();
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
                    self.connection_id = effective_conn_id;
                    self.client_instance_id =
                        Some(init_params.client_instance_id.trim().to_string());
                    self.cas_refs_enabled =
                        init_params.capabilities.iter().any(|c| c == "cas-refs");
                    self.runner_scope = peer.runner_scope;
                    self.pending_replay = pending_replay;
                    if peer.role == ClientRole::DesktopHost {
                        self.desktop_epoch = Some(epoch);
                    }
                    if let Ok(val) = serde_json::to_value(&result) {
                        self.outbound
                            .enqueue_emergency_p0_json_response(&JsonRpcResponse::ok(req.id, val));
                    }
                    ConnectionDirective::Continue
                }
                Err(err) => {
                    self.send_port_err_p0(req.id, &err);
                    ConnectionDirective::Continue
                }
            }
        } else {
            let Ok(role) = self.handshake.require_ready() else {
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
            if is_desktop_host_agent_subsystem_method(&method) {
                if role != ClientRole::DesktopHost {
                    self.send_port_err(
                        req.id,
                        &PortError::new(
                            PortErrorKind::Forbidden,
                            format!(
                                "role '{}' is forbidden from calling '{method}'",
                                role.as_str()
                            ),
                        ),
                    );
                    return ConnectionDirective::Continue;
                }
            } else if let Err(err) = authorize_role_method(role, &req.method) {
                self.send_port_err(req.id, &err);
                return ConnectionDirective::Continue;
            }

            let params_val = req.params.unwrap_or_else(|| json!({}));

            match role {
                ClientRole::DesktopHost => {
                    self.dispatch_desktop_host(req.id, &method, params_val)
                        .await
                }
                ClientRole::UiClient => self.dispatch_ui_client(req.id, &method, params_val).await,
                ClientRole::AgentRunner => {
                    self.dispatch_agent_runner(req.id, &method, params_val)
                        .await
                }
            }
            ConnectionDirective::Continue
        }
    }

    async fn dispatch_desktop_host(&mut self, id: RequestId, method: &str, params: Value) {
        let epoch = self.desktop_epoch.unwrap_or(0);
        if let Err(err) = self
            .server
            .coordinator
            .require_active_host(epoch, &self.connection_id)
        {
            self.send_port_err_p0(id, &err);
            return;
        }
        match method {
            METHOD_PROFILE_SWITCH => {
                let Ok(parsed) = parse_params::<ProfileSwitchParams>(&id, params, self) else {
                    return;
                };
                match self.server.ports.host_control.switch_profile(parsed).await {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_DAEMON_START => {
                let Ok(parsed) = parse_params::<DaemonStartParams>(&id, params, self) else {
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
                        self.send_ok(id, &res);
                    }
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_DAEMON_STOP => {
                let Ok(parsed) = parse_params::<DaemonStopParams>(&id, params, self) else {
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
                        self.send_ok_with_priority(WirePriority::P0, id, &res);
                    }
                    Err(err) => self.send_port_err_p0(id, &err),
                }
            }
            METHOD_DAEMON_STATUS => {
                match self.server.ports.host_control.daemon_status(epoch).await {
                    Ok(mut res) => {
                        res.active_agent_turns =
                            self.server.agent_subsystem.active_agent_turns().await;
                        res.server_version = self.server.server_version.clone();
                        res.protocol_version = APP_PROTOCOL_VERSION;
                        self.send_ok(id, &res);
                    }
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_SERVER_SHUTDOWN => {
                let Ok(parsed) = parse_params::<ServerShutdownParams>(&id, params, self) else {
                    return;
                };
                let active_turns = self.server.agent_subsystem.active_agent_turns().await;
                if active_turns > 0 && !parsed.force {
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

                if self.server.shutdown.begin_shutdown_once() {
                    self.server.shutdown.stop_accepting();
                    let drain_budget = parsed
                        .drain_timeout_ms
                        .map(std::time::Duration::from_millis)
                        .unwrap_or_else(|| std::time::Duration::from_secs(3));
                    let mut flush_rx = self
                        .outbound
                        .enqueue_close_with_flush_signal(Some("server_shutdown".to_string()));
                    let outbound = Arc::clone(&self.outbound);
                    let server = Arc::clone(&self.server);
                    tokio::spawn(async move {
                        match tokio::time::timeout(
                            drain_budget,
                            flush_rx.wait_for(|flushed| *flushed),
                        )
                        .await
                        {
                            Ok(Ok(_)) => {}
                            Ok(Err(_)) => {
                                lody_telemetry::tracing::debug!(
                                    "shutdown flush sender dropped; proceeding with shutdown"
                                );
                            }
                            Err(_) => {
                                lody_telemetry::tracing::warn!(
                                    drain_timeout_ms = drain_budget.as_millis() as u64,
                                    "server/shutdown drain budget expired; forcing connection close"
                                );
                                outbound.close_now();
                            }
                        }
                        server.shutdown.trigger_shutdown(parsed);
                    });
                } else {
                    self.outbound
                        .enqueue_close(Some("server_shutdown".to_string()));
                }
            }
            METHOD_AGENT_SUBSYSTEM_ENABLE => {
                let Ok(parsed) = parse_params::<AgentSubsystemEnableParams>(&id, params, self)
                else {
                    return;
                };
                match self.server.agent_subsystem.enable(parsed, epoch).await {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_AGENT_SUBSYSTEM_DISABLE => {
                let Ok(parsed) = parse_params::<AgentSubsystemDisableParams>(&id, params, self)
                else {
                    return;
                };
                match self.server.agent_subsystem.disable(parsed, epoch).await {
                    Ok(res) => self.send_ok_with_priority(WirePriority::P0, id, &res),
                    Err(err) => self.send_port_err_p0(id, &err),
                }
            }
            METHOD_AGENT_SUBSYSTEM_STATUS => {
                match self.server.agent_subsystem.status(epoch).await {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_UI_MINT_TOKEN => {
                let Ok(parsed) = parse_params::<UiMintTokenParams>(&id, params, self) else {
                    return;
                };
                let (ui_token, expires_at_epoch_ms) = self.server.tokens.mint_ui_token(
                    self.server.ports.ids.as_ref(),
                    self.server.ports.clock.as_ref(),
                    parsed.window_label,
                    parsed.ttl_ms,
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
                let Ok(parsed) = parse_params::<RunnerMintTokenParams>(&id, params, self) else {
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
                self.send_response(JsonRpcResponse::err(
                    id,
                    error_codes::METHOD_NOT_FOUND,
                    format!("unknown DesktopHost method '{method}'"),
                    None,
                ));
            }
        }
    }

    async fn dispatch_ui_client(&mut self, id: RequestId, method: &str, params: Value) {
        match method {
            METHOD_CLIENT_EXECUTE => {
                let Ok(parsed) = parse_params::<ClientExecuteParams>(&id, params, self) else {
                    return;
                };
                if let Err(err) = authorize_app_server_ui_command(&parsed.command) {
                    self.send_port_err(id, &err);
                    return;
                }
                let cmd = to_lody_client_command(parsed.command);
                let reply_prio = if is_priority_p0_command(&cmd) {
                    WirePriority::P0
                } else {
                    WirePriority::P1
                };
                match self.server.ports.client_port.execute(cmd).await {
                    Ok(reply) => self.send_ok_with_priority(
                        reply_prio,
                        id,
                        &ClientExecuteResult {
                            reply: from_lody_client_reply(reply),
                        },
                    ),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_CLIENT_SUBSCRIBE_EVENTS => {
                let Ok(parsed) = parse_params::<ClientSubscribeEventsParams>(&id, params, self)
                else {
                    return;
                };
                let mut rx = match self.server.ports.client_port.subscribe_events().await {
                    Ok(rx) => rx,
                    Err(err) => {
                        self.send_port_err(id, &err);
                        return;
                    }
                };
                if let Some(prev) = self.client_event_sub.take() {
                    prev.abort();
                }
                let outbound = Arc::clone(&self.outbound);
                let clock = Arc::clone(&self.server.ports.clock);
                let since_seq = parsed.since_seq.unwrap_or(0);
                let filters = parsed.filter_categories;
                let handle = tokio::spawn(async move {
                    let mut last_seq = since_seq;
                    loop {
                        match rx.recv().await {
                            Ok(event) => {
                                if event.seq <= since_seq {
                                    continue;
                                }
                                last_seq = event.seq;
                                let dto = from_lody_client_event(event);
                                if !filters.is_empty() {
                                    let cat = match &dto.kind {
                                        lody_app_protocol::ClientEventKindDto::Catalog(_) => {
                                            Some("catalog")
                                        }
                                        lody_app_protocol::ClientEventKindDto::Session(_) => {
                                            Some("session")
                                        }
                                        lody_app_protocol::ClientEventKindDto::E2ee(_) => {
                                            Some("e2ee")
                                        }
                                        lody_app_protocol::ClientEventKindDto::Status(_) => {
                                            Some("status")
                                        }
                                        lody_app_protocol::ClientEventKindDto::NeedsResync {
                                            ..
                                        } => None,
                                    };
                                    if let Some(cat) = cat
                                        && !filters.iter().any(|f| f == cat)
                                    {
                                        continue;
                                    }
                                }
                                if let Ok(note_val) = serde_json::to_value(dto)
                                    && let Ok(bytes) =
                                        serde_json::to_vec(&JsonRpcNotification::new(
                                            METHOD_CLIENT_EVENT,
                                            Some(note_val),
                                        ))
                                {
                                    match outbound.try_enqueue_message(OutboundMessageSpec {
                                        priority: WirePriority::P1,
                                        kind: WireFrameKind::RpcJson,
                                        base_flags: 0,
                                        stream_id: None,
                                        header: None,
                                        payload: &bytes,
                                        record_in_replay: true,
                                        cas_lease: None,
                                    }) {
                                        Ok(()) => {}
                                        Err(OutboundEnqueueError::Busy(busy)) => {
                                            outbound.notify_stream_overload(&busy);
                                        }
                                        Err(OutboundEnqueueError::PayloadTooLarge(too_large)) => {
                                            outbound.notify_payload_too_large(&too_large);
                                        }
                                    }
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                                let resync = lody_app_protocol::ClientEventDto {
                                    seq: last_seq,
                                    timestamp_ms: clock.now_epoch_ms(),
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
                });
                self.client_event_sub = Some(handle);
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
                self.send_ok_with_priority(
                    WirePriority::P0,
                    id,
                    &ClientUnsubscribeEventsResult { unsubscribed: true },
                );
            }
            METHOD_DOC_BRIDGE_OPEN => {
                if !self.supports_binary {
                    self.send_port_err(
                        id,
                        &PortError::capability_unavailable("raw-pipe-binary-frames"),
                    );
                    return;
                }
                let Ok(parsed) = parse_params::<DocBridgeOpenParams>(&id, params, self) else {
                    return;
                };
                let (ws_id, doc_id, scoped_key) =
                    match format_scoped_doc_key(&parsed.workspace_id.0, &parsed.doc_id) {
                        Ok(parts) => parts,
                        Err(err) => {
                            self.send_port_err(id, &err);
                            return;
                        }
                    };
                match self
                    .server
                    .ports
                    .client_port
                    .doc_bridge()
                    .open_doc(&scoped_key)
                    .await
                {
                    Ok(snapshot) => {
                        let byte_len = snapshot.len();
                        let corr = match &id {
                            RequestId::Number(n) => n.to_string(),
                            RequestId::String(s) => s.clone(),
                        };
                        let enqueue_res = if self.cas_refs_enabled
                            && byte_len >= self.server.cas_bypass_threshold_bytes
                        {
                            match self.server.cas.write_blob_leased_async(snapshot).await {
                                Ok((cas_ref, lease)) => {
                                    let hdr = HybridFrameHeader {
                                        correlation_id: Some(corr),
                                        workspace_id: Some(ws_id.0.clone()),
                                        stream_key: Some(doc_id.clone()),
                                        total_bytes: Some(byte_len as u64),
                                        priority: Some(WirePriority::P2),
                                        cas_ref: Some(cas_ref),
                                        ..HybridFrameHeader::default()
                                    };
                                    self.outbound.try_enqueue_message(OutboundMessageSpec {
                                        priority: WirePriority::P2,
                                        kind: WireFrameKind::DocOpenSnapshot,
                                        base_flags: WIRE_FLAG_CAS_REF,
                                        stream_id: None,
                                        header: Some(hdr),
                                        payload: &[],
                                        record_in_replay: true,
                                        cas_lease: Some(lease),
                                    })
                                }
                                Err(err) => {
                                    self.send_port_err(id, &err);
                                    return;
                                }
                            }
                        } else {
                            let hdr = HybridFrameHeader {
                                correlation_id: Some(corr),
                                workspace_id: Some(ws_id.0.clone()),
                                stream_key: Some(doc_id.clone()),
                                total_bytes: Some(byte_len as u64),
                                priority: Some(WirePriority::P2),
                                ..HybridFrameHeader::default()
                            };
                            self.outbound.try_enqueue_message(OutboundMessageSpec {
                                priority: WirePriority::P2,
                                kind: WireFrameKind::DocOpenSnapshot,
                                base_flags: 0,
                                stream_id: None,
                                header: Some(hdr),
                                payload: &snapshot,
                                record_in_replay: true,
                                cas_lease: None,
                            })
                        };
                        match enqueue_res {
                            Ok(()) => {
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
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE => {
                if !self.supports_binary {
                    self.send_port_err(
                        id,
                        &PortError::capability_unavailable("raw-pipe-binary-frames"),
                    );
                    return;
                }
                let Ok(parsed) = parse_params::<DocBridgeApplyLocalUpdateParams>(&id, params, self)
                else {
                    return;
                };
                let (ws_id, doc_id, _scoped_key) =
                    match format_scoped_doc_key(&parsed.workspace_id.0, &parsed.doc_id) {
                        Ok(parts) => parts,
                        Err(err) => {
                            self.send_port_err(id, &err);
                            return;
                        }
                    };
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
                if !self.supports_binary {
                    self.send_port_err(
                        id,
                        &PortError::capability_unavailable("raw-pipe-binary-frames"),
                    );
                    return;
                }
                let Ok(parsed) = parse_params::<DocBridgeSubscribeParams>(&id, params, self) else {
                    return;
                };
                let (ws_id, doc_id, scoped_key) =
                    match format_scoped_doc_key(&parsed.workspace_id.0, &parsed.doc_id) {
                        Ok(parts) => parts,
                        Err(err) => {
                            self.send_port_err(id, &err);
                            return;
                        }
                    };
                let mut rx = match self
                    .server
                    .ports
                    .client_port
                    .doc_bridge()
                    .subscribe_updates(&scoped_key)
                    .await
                {
                    Ok(rx) => rx,
                    Err(err) => {
                        self.send_port_err(id, &err);
                        return;
                    }
                };
                if let Some(prev) = self.doc_subs.remove(&scoped_key) {
                    prev.abort();
                }
                let ws_for_task = ws_id.clone();
                let doc_id_for_task = doc_id.clone();
                let outbound = Arc::clone(&self.outbound);
                let cas = Arc::clone(&self.server.cas);
                let cas_enabled = self.cas_refs_enabled;
                let cas_threshold = self.server.cas_bypass_threshold_bytes;
                let handle = tokio::spawn(async move {
                    loop {
                        match rx.recv().await {
                            Ok(bytes) => {
                                let byte_len = bytes.len();
                                let prio = if byte_len > MAX_WIRE_FRAME_PAYLOAD_BYTES {
                                    WirePriority::P2
                                } else {
                                    WirePriority::P1
                                };
                                let res = if cas_enabled && byte_len >= cas_threshold {
                                    match cas.write_blob_leased_async(bytes).await {
                                        Ok((cas_ref, lease)) => {
                                            let hdr = HybridFrameHeader {
                                                workspace_id: Some(ws_for_task.0.clone()),
                                                stream_key: Some(doc_id_for_task.clone()),
                                                total_bytes: Some(byte_len as u64),
                                                priority: Some(prio),
                                                cas_ref: Some(cas_ref),
                                                ..HybridFrameHeader::default()
                                            };
                                            outbound.try_enqueue_message(OutboundMessageSpec {
                                                priority: prio,
                                                kind: WireFrameKind::DocRemoteUpdate,
                                                base_flags: WIRE_FLAG_CAS_REF,
                                                stream_id: None,
                                                header: Some(hdr),
                                                payload: &[],
                                                record_in_replay: true,
                                                cas_lease: Some(lease),
                                            })
                                        }
                                        Err(err) => {
                                            lody_telemetry::tracing::warn!(error = %err, "CAS write failed for DocRemoteUpdate");
                                            continue;
                                        }
                                    }
                                } else {
                                    let hdr = HybridFrameHeader {
                                        workspace_id: Some(ws_for_task.0.clone()),
                                        stream_key: Some(doc_id_for_task.clone()),
                                        total_bytes: Some(byte_len as u64),
                                        priority: Some(prio),
                                        ..HybridFrameHeader::default()
                                    };
                                    outbound.try_enqueue_message(OutboundMessageSpec {
                                        priority: prio,
                                        kind: WireFrameKind::DocRemoteUpdate,
                                        base_flags: 0,
                                        stream_id: None,
                                        header: Some(hdr),
                                        payload: &bytes,
                                        record_in_replay: true,
                                        cas_lease: None,
                                    })
                                };
                                match res {
                                    Ok(()) => {}
                                    Err(OutboundEnqueueError::Busy(busy)) => {
                                        outbound.notify_stream_overload(&busy);
                                    }
                                    Err(OutboundEnqueueError::PayloadTooLarge(too_large)) => {
                                        outbound.notify_payload_too_large(&too_large);
                                    }
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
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
                });
                self.doc_subs.insert(scoped_key, handle);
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
                let Ok(parsed) = parse_params::<DocBridgeCloseParams>(&id, params, self) else {
                    return;
                };
                let (ws_id, doc_id, scoped_key) =
                    match format_scoped_doc_key(&parsed.workspace_id.0, &parsed.doc_id) {
                        Ok(parts) => parts,
                        Err(err) => {
                            self.send_port_err(id, &err);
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
                    Ok(()) => self.send_ok_with_priority(
                        WirePriority::P0,
                        id,
                        &DocBridgeCloseResult {
                            workspace_id: ws_id,
                            doc_id,
                            closed: true,
                        },
                    ),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            _ => {
                self.send_response(JsonRpcResponse::err(
                    id,
                    error_codes::METHOD_NOT_FOUND,
                    format!("unknown UiClient method '{method}'"),
                    None,
                ));
            }
        }
    }

    async fn dispatch_agent_runner(&mut self, id: RequestId, method: &str, params: Value) {
        if !self.server.agent_subsystem.is_enabled() {
            self.send_port_err(
                id,
                &PortError::new(
                    PortErrorKind::Unavailable,
                    "agentSubsystem is disabled; AgentRunner access unavailable",
                ),
            );
            return;
        }
        match method {
            METHOD_MACHINE_RPC => {
                let Ok(mut parsed) = parse_params::<MachineRpcParams>(&id, params, self) else {
                    return;
                };
                if let Err(err) = authorize_agent_runner_machine_rpc(&parsed.method) {
                    self.send_port_err(id, &err);
                    return;
                }
                if let Err(err) = self.enforce_runner_scope(
                    parsed.workspace_id.as_deref(),
                    parsed.session_id.as_deref(),
                    parsed.turn_id.as_deref(),
                ) {
                    self.send_port_err(id, &err);
                    return;
                }
                if let Some(scope) = &self.runner_scope {
                    if parsed.workspace_id.is_none() {
                        parsed.workspace_id = Some(scope.workspace_id.clone());
                    }
                    if parsed.session_id.is_none() {
                        parsed.session_id = Some(scope.session_id.clone());
                    }
                }
                match self.server.ports.agent_port.machine_rpc(parsed).await {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_MCP_INITIALIZE => {
                self.send_response(JsonRpcResponse::ok(
                    id,
                    json!({
                        "protocolVersion": APP_PROTOCOL_VERSION,
                        "serverInfo": {
                            "name": self.server.server_name,
                            "version": self.server.server_version,
                        },
                        "capabilities": { "tools": {} }
                    }),
                ));
            }
            METHOD_MCP_LIST_TOOLS => {
                let Ok(parsed) = parse_params::<McpListToolsParams>(&id, params, self) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    parsed.workspace_id.as_deref(),
                    parsed.session_id.as_deref(),
                    None,
                ) {
                    self.send_port_err(id, &err);
                    return;
                }
                match self.server.ports.agent_port.mcp_list_tools(parsed).await {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_MCP_CALL_TOOL => {
                let Ok(mut parsed) = parse_params::<McpCallToolParams>(&id, params, self) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    parsed.workspace_id.as_deref(),
                    parsed.session_id.as_deref(),
                    parsed.turn_id.as_deref(),
                ) {
                    self.send_port_err(id, &err);
                    return;
                }
                if let Some(scope) = &self.runner_scope {
                    if parsed.workspace_id.is_none() {
                        parsed.workspace_id = Some(scope.workspace_id.clone());
                    }
                    if parsed.session_id.is_none() {
                        parsed.session_id = Some(scope.session_id.clone());
                    }
                }
                match self.server.ports.agent_port.mcp_call_tool(parsed).await {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_SESSION_CALL_TOOL => {
                let Ok(parsed) = parse_params::<SessionCallToolParams>(&id, params, self) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    Some(&parsed.workspace_id),
                    Some(&parsed.session_id),
                    parsed.turn_id.as_deref(),
                ) {
                    self.send_port_err(id, &err);
                    return;
                }
                match self.server.ports.agent_port.session_call_tool(parsed).await {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_FILE_RESOLVE_LOCAL => {
                let Ok(parsed) = parse_params::<FileResolveLocalParams>(&id, params, self) else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    Some(&parsed.workspace_id),
                    Some(&parsed.session_id),
                    None,
                ) {
                    self.send_port_err(id, &err);
                    return;
                }
                match self
                    .server
                    .ports
                    .agent_port
                    .file_resolve_local(parsed)
                    .await
                {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_PREVIEW_ENDPOINT_REPORT => {
                let Ok(parsed) = parse_params::<PreviewEndpointReportParams>(&id, params, self)
                else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    Some(&parsed.workspace_id),
                    Some(&parsed.session_id),
                    None,
                ) {
                    self.send_port_err(id, &err);
                    return;
                }
                match self
                    .server
                    .ports
                    .agent_port
                    .preview_endpoint_report(parsed)
                    .await
                {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_PREVIEW_ENDPOINT_STATUS => {
                let Ok(parsed) = parse_params::<PreviewEndpointStatusParams>(&id, params, self)
                else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    Some(&parsed.workspace_id),
                    Some(&parsed.session_id),
                    None,
                ) {
                    self.send_port_err(id, &err);
                    return;
                }
                match self
                    .server
                    .ports
                    .agent_port
                    .preview_endpoint_status(parsed)
                    .await
                {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_PREVIEW_ENDPOINT_REVOKE => {
                let Ok(parsed) = parse_params::<PreviewEndpointRevokeParams>(&id, params, self)
                else {
                    return;
                };
                if let Err(err) = self.enforce_runner_scope(
                    Some(&parsed.workspace_id),
                    Some(&parsed.session_id),
                    None,
                ) {
                    self.send_port_err(id, &err);
                    return;
                }
                match self
                    .server
                    .ports
                    .agent_port
                    .preview_endpoint_revoke(parsed)
                    .await
                {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            _ => {
                self.send_response(JsonRpcResponse::err(
                    id,
                    error_codes::METHOD_NOT_FOUND,
                    format!("unknown AgentRunner method '{method}'"),
                    None,
                ));
            }
        }
    }

    fn enforce_runner_scope(
        &self,
        workspace_id: Option<&str>,
        session_id: Option<&str>,
        turn_id: Option<&str>,
    ) -> PortResult<()> {
        let Some(scope) = &self.runner_scope else {
            return Ok(());
        };
        if let Some(ws) = workspace_id
            && ws != scope.workspace_id
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner invocation_token workspace mismatch",
            ));
        }
        if let Some(sid) = session_id
            && sid != scope.session_id
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner invocation_token session mismatch",
            ));
        }
        if let Some(bound_turn) = &scope.turn_id
            && let Some(tid) = turn_id
            && tid != bound_turn
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner invocation_token turn mismatch",
            ));
        }
        Ok(())
    }

    fn send_ok<T: Serialize>(&self, id: RequestId, value: &T) {
        self.send_ok_with_priority(WirePriority::P1, id, value);
    }

    fn send_ok_with_priority<T: Serialize>(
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

    fn send_response(&self, resp: JsonRpcResponse) {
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

fn parse_params<T: DeserializeOwned>(
    id: &RequestId,
    value: Value,
    session: &ConnectionSession,
) -> Result<T, ()> {
    serde_json::from_value(value).map_err(|err| {
        session.send_response(JsonRpcResponse::err(
            id.clone(),
            error_codes::INVALID_PARAMS,
            format!("invalid params: {err}"),
            None,
        ));
    })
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
