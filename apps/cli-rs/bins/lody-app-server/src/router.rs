use crate::auth::{DesktopHostCoordinator, OutboundMessage, TokenRegistry};
use crate::ports::{
    AppServerPorts, from_lody_client_event, from_lody_client_reply, to_lody_client_command,
};
use lody_app_protocol::{
    APP_PROTOCOL_NAME, APP_PROTOCOL_VERSION, BinaryFrame, BinaryFrameKind, ClientExecuteParams,
    ClientExecuteResult, ClientRole, ClientSubscribeEventsParams, ClientSubscribeEventsResult,
    ClientUnsubscribeEventsResult, DaemonStartParams, DaemonStopParams,
    DocBridgeApplyLocalUpdateParams, DocBridgeApplyLocalUpdateResult, DocBridgeCloseParams,
    DocBridgeCloseResult, DocBridgeOpenParams, DocBridgeOpenResult, DocBridgeSubscribeParams,
    DocBridgeSubscribeResult, FileResolveLocalParams, HandshakePhase, HandshakeState,
    InitializeParams, InitializedNotification, JsonRpcNotification, JsonRpcRequest,
    JsonRpcResponse, METHOD_CLIENT_EVENT, METHOD_CLIENT_EXECUTE, METHOD_CLIENT_SUBSCRIBE_EVENTS,
    METHOD_CLIENT_UNSUBSCRIBE_EVENTS, METHOD_DAEMON_START, METHOD_DAEMON_STATUS,
    METHOD_DAEMON_STOP, METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE, METHOD_DOC_BRIDGE_CLOSE,
    METHOD_DOC_BRIDGE_OPEN, METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES, METHOD_FILE_RESOLVE_LOCAL,
    METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_INITIALIZED_LEGACY, METHOD_MACHINE_RPC,
    METHOD_MCP_CALL_TOOL, METHOD_MCP_INITIALIZE, METHOD_MCP_LIST_TOOLS,
    METHOD_PREVIEW_ENDPOINT_REPORT, METHOD_PREVIEW_ENDPOINT_REVOKE, METHOD_PREVIEW_ENDPOINT_STATUS,
    METHOD_PROFILE_SWITCH, METHOD_RUNNER_MINT_TOKEN, METHOD_SESSION_CALL_TOOL,
    METHOD_UI_MINT_TOKEN, MachineRpcParams, McpCallToolParams, McpListToolsParams,
    PreviewEndpointReportParams, PreviewEndpointRevokeParams, PreviewEndpointStatusParams,
    ProfileSwitchParams, RequestId, RunnerInvocationScope, RunnerMintTokenParams,
    RunnerMintTokenResult, ServerHandshakeInfo, SessionCallToolParams, UiMintTokenParams,
    UiMintTokenResult, authorize_agent_runner_machine_rpc, authorize_binary_frame,
    authorize_role_method, authorize_ui_client_command, error_codes, normalize_method_name,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

/// Shared server-wide state injected into every transport connection.
pub struct AppServerState {
    pub server_name: String,
    pub server_version: String,
    pub tokens: Arc<TokenRegistry>,
    pub coordinator: Arc<DesktopHostCoordinator>,
    pub ports: Arc<AppServerPorts>,
}

/// Control directive returned to the transport loop after processing a frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionDirective {
    Continue,
    /// Disconnect immediately without echoing any role/token hint (anti-probing).
    CloseSilently,
}

/// Per-connection protocol session enforcing the 3-step handshake and role binding.
pub struct ConnectionSession {
    server: Arc<AppServerState>,
    connection_id: String,
    supports_binary: bool,
    handshake: HandshakeState,
    runner_scope: Option<RunnerInvocationScope>,
    desktop_epoch: Option<u64>,
    outbound_tx: mpsc::UnboundedSender<OutboundMessage>,
    client_event_sub: Option<JoinHandle<()>>,
    doc_subs: HashMap<String, JoinHandle<()>>,
}

impl ConnectionSession {
    /// Creates a new unauthenticated connection session awaiting `initialize`.
    pub fn new(
        server: Arc<AppServerState>,
        connection_id: String,
        supports_binary: bool,
        outbound_tx: mpsc::UnboundedSender<OutboundMessage>,
    ) -> Self {
        Self {
            server,
            connection_id,
            supports_binary,
            handshake: HandshakeState::new(),
            runner_scope: None,
            desktop_epoch: None,
            outbound_tx,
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

    /// Processes one inbound WebSocket Binary frame (`ExternalDocBridgePort` / attachment chunks).
    pub async fn handle_binary(&mut self, raw: &[u8]) -> ConnectionDirective {
        let Ok(role) = self.handshake.require_ready() else {
            self.send_response(JsonRpcResponse::err(
                RequestId::Number(0),
                error_codes::NOT_INITIALIZED,
                "connection handshake incomplete",
                None,
            ));
            return ConnectionDirective::Continue;
        };

        let frame = match BinaryFrame::decode(raw) {
            Ok(f) => f,
            Err(err) => {
                self.send_response(JsonRpcResponse::err(
                    RequestId::Number(0),
                    error_codes::INVALID_PARAMS,
                    err.message,
                    None,
                ));
                return ConnectionDirective::Continue;
            }
        };

        if let Err(err) = authorize_binary_frame(role, frame.kind) {
            if !frame.correlation_id.is_empty() {
                self.send_response(JsonRpcResponse::err(
                    RequestId::String(frame.correlation_id),
                    error_codes::FORBIDDEN,
                    err.message,
                    None,
                ));
            }
            return ConnectionDirective::Continue;
        }

        match frame.kind {
            BinaryFrameKind::DocLocalUpdate => {
                let len = frame.payload.len();
                let doc_id = frame.stream_key.clone();
                let res = self
                    .server
                    .ports
                    .client_port
                    .doc_bridge()
                    .apply_local_update(&doc_id, frame.payload)
                    .await;
                if !frame.correlation_id.is_empty() {
                    let id = RequestId::String(frame.correlation_id);
                    match res {
                        Ok(()) => self.send_ok(
                            id,
                            &DocBridgeApplyLocalUpdateResult {
                                doc_id,
                                applied_bytes: len,
                            },
                        ),
                        Err(err) => self.send_port_err(id, &err),
                    }
                }
            }
            BinaryFrameKind::EncryptedAttachmentChunk => {
                if !frame.correlation_id.is_empty() {
                    let id = RequestId::String(frame.correlation_id);
                    self.send_response(JsonRpcResponse::ok(
                        id,
                        json!({
                            "resourceId": frame.stream_key,
                            "partIndex": frame.part_index,
                            "acceptedBytes": frame.payload.len(),
                        }),
                    ));
                }
            }
            BinaryFrameKind::DocOpenSnapshot | BinaryFrameKind::DocRemoteUpdate => {
                // Server-outbound frame kinds cannot be pushed from client to server.
                if !frame.correlation_id.is_empty() {
                    self.send_response(JsonRpcResponse::err(
                        RequestId::String(frame.correlation_id),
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
                    self.outbound_tx.clone(),
                );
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
                self.send_response(JsonRpcResponse::err(
                    req.id,
                    error_codes::CONFLICT,
                    "initialize may only be sent once per connection",
                    None,
                ));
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

            let epoch = self.server.coordinator.allocate_epoch();
            let mut caps = vec![APP_PROTOCOL_NAME.to_string()];
            if self.supports_binary {
                caps.push("binary-frames".to_string());
            } else {
                caps.push("stdio-ndjson".to_string());
            }

            match self.handshake.accept_initialize(
                &init_params,
                ServerHandshakeInfo {
                    server_name: self.server.server_name.clone(),
                    server_version: self.server.server_version.clone(),
                    connection_epoch: epoch,
                    assigned_connection_id: self.connection_id.clone(),
                    capabilities: caps,
                    bound_scope: peer.runner_scope.clone(),
                },
            ) {
                Ok(result) => {
                    self.runner_scope = peer.runner_scope;
                    if peer.role == ClientRole::DesktopHost {
                        self.desktop_epoch = Some(epoch);
                    }
                    self.send_ok(req.id, &result);
                    ConnectionDirective::Continue
                }
                Err(err) => {
                    self.send_port_err(req.id, &err);
                    ConnectionDirective::Continue
                }
            }
        } else {
            let Ok(role) = self.handshake.require_ready() else {
                self.send_response(JsonRpcResponse::err(
                    req.id,
                    error_codes::NOT_INITIALIZED,
                    "connection handshake incomplete; complete initialize -> initialized first",
                    None,
                ));
                return ConnectionDirective::Continue;
            };

            if let Err(err) = authorize_role_method(role, &req.method) {
                self.send_port_err(req.id, &err);
                return ConnectionDirective::Continue;
            }

            let method = normalize_method_name(req.method.trim()).to_string();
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
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_DAEMON_STOP => {
                let Ok(parsed) = parse_params::<DaemonStopParams>(&id, params, self) else {
                    return;
                };
                match self.server.ports.host_control.stop_daemon(parsed).await {
                    Ok(res) => self.send_ok(id, &res),
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_DAEMON_STATUS => {
                match self.server.ports.host_control.daemon_status(epoch).await {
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
                if let Err(err) = authorize_ui_client_command(&parsed.command) {
                    self.send_port_err(id, &err);
                    return;
                }
                let cmd = to_lody_client_command(parsed.command);
                match self.server.ports.client_port.execute(cmd).await {
                    Ok(reply) => self.send_ok(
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
                let tx = self.outbound_tx.clone();
                let since_seq = parsed.since_seq.unwrap_or(0);
                let filters = parsed.filter_categories;
                let handle = tokio::spawn(async move {
                    loop {
                        match rx.recv().await {
                            Ok(event) => {
                                if event.seq <= since_seq {
                                    continue;
                                }
                                let dto = from_lody_client_event(event);
                                if !filters.is_empty() {
                                    let cat = match &dto.kind {
                                        lody_app_protocol::ClientEventKindDto::Catalog(_) => {
                                            "catalog"
                                        }
                                        lody_app_protocol::ClientEventKindDto::Session(_) => {
                                            "session"
                                        }
                                        lody_app_protocol::ClientEventKindDto::E2ee(_) => "e2ee",
                                        lody_app_protocol::ClientEventKindDto::Status(_) => {
                                            "status"
                                        }
                                    };
                                    if !filters.iter().any(|f| f == cat) {
                                        continue;
                                    }
                                }
                                if let Ok(note_val) = serde_json::to_value(dto)
                                    && let Ok(msg) = OutboundMessage::json_notification(
                                        &JsonRpcNotification::new(
                                            METHOD_CLIENT_EVENT,
                                            Some(note_val),
                                        ),
                                    )
                                    && tx.send(msg).is_err()
                                {
                                    break;
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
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
                self.send_ok(id, &ClientUnsubscribeEventsResult { unsubscribed: true });
            }
            METHOD_DOC_BRIDGE_OPEN => {
                if !self.supports_binary {
                    self.send_port_err(
                        id,
                        &PortError::capability_unavailable("websocket-binary-frames"),
                    );
                    return;
                }
                let Ok(parsed) = parse_params::<DocBridgeOpenParams>(&id, params, self) else {
                    return;
                };
                match self
                    .server
                    .ports
                    .client_port
                    .doc_bridge()
                    .open_doc(&parsed.doc_id)
                    .await
                {
                    Ok(snapshot) => {
                        let byte_len = snapshot.len();
                        let corr = match &id {
                            RequestId::Number(n) => n.to_string(),
                            RequestId::String(s) => s.clone(),
                        };
                        let bin_frame = BinaryFrame::new(
                            BinaryFrameKind::DocOpenSnapshot,
                            corr,
                            &parsed.doc_id,
                            snapshot,
                        );
                        match bin_frame.encode() {
                            Ok(encoded) => {
                                if self
                                    .outbound_tx
                                    .send(OutboundMessage::Binary(encoded))
                                    .is_err()
                                {
                                    return;
                                }
                                self.send_ok(
                                    id,
                                    &DocBridgeOpenResult {
                                        doc_id: parsed.doc_id,
                                        snapshot_bytes: byte_len,
                                        binary_frame_kind: BinaryFrameKind::DocOpenSnapshot,
                                    },
                                );
                            }
                            Err(err) => self.send_port_err(id, &err),
                        }
                    }
                    Err(err) => self.send_port_err(id, &err),
                }
            }
            METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE => {
                if !self.supports_binary {
                    self.send_port_err(
                        id,
                        &PortError::capability_unavailable("websocket-binary-frames"),
                    );
                    return;
                }
                let Ok(parsed) = parse_params::<DocBridgeApplyLocalUpdateParams>(&id, params, self)
                else {
                    return;
                };
                self.send_ok(
                    id,
                    &DocBridgeApplyLocalUpdateResult {
                        doc_id: parsed.doc_id,
                        applied_bytes: parsed.expected_bytes,
                    },
                );
            }
            METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES => {
                if !self.supports_binary {
                    self.send_port_err(
                        id,
                        &PortError::capability_unavailable("websocket-binary-frames"),
                    );
                    return;
                }
                let Ok(parsed) = parse_params::<DocBridgeSubscribeParams>(&id, params, self) else {
                    return;
                };
                let mut rx = match self
                    .server
                    .ports
                    .client_port
                    .doc_bridge()
                    .subscribe_updates(&parsed.doc_id)
                    .await
                {
                    Ok(rx) => rx,
                    Err(err) => {
                        self.send_port_err(id, &err);
                        return;
                    }
                };
                if let Some(prev) = self.doc_subs.remove(&parsed.doc_id) {
                    prev.abort();
                }
                let doc_id = parsed.doc_id.clone();
                let tx = self.outbound_tx.clone();
                let handle = tokio::spawn(async move {
                    loop {
                        match rx.recv().await {
                            Ok(bytes) => {
                                let frame = BinaryFrame::new(
                                    BinaryFrameKind::DocRemoteUpdate,
                                    "",
                                    &doc_id,
                                    bytes,
                                );
                                if let Ok(encoded) = frame.encode()
                                    && tx.send(OutboundMessage::Binary(encoded)).is_err()
                                {
                                    break;
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                });
                self.doc_subs.insert(parsed.doc_id.clone(), handle);
                self.send_ok(
                    id,
                    &DocBridgeSubscribeResult {
                        doc_id: parsed.doc_id,
                        subscribed: true,
                    },
                );
            }
            METHOD_DOC_BRIDGE_CLOSE => {
                let Ok(parsed) = parse_params::<DocBridgeCloseParams>(&id, params, self) else {
                    return;
                };
                if let Some(prev) = self.doc_subs.remove(&parsed.doc_id) {
                    prev.abort();
                }
                match self
                    .server
                    .ports
                    .client_port
                    .doc_bridge()
                    .close_doc(&parsed.doc_id)
                    .await
                {
                    Ok(()) => self.send_ok(
                        id,
                        &DocBridgeCloseResult {
                            doc_id: parsed.doc_id,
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
        match serde_json::to_value(value) {
            Ok(v) => self.send_response(JsonRpcResponse::ok(id, v)),
            Err(err) => self.send_response(JsonRpcResponse::err(
                id,
                error_codes::INTERNAL_ERROR,
                err.to_string(),
                None,
            )),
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

    fn send_response(&self, resp: JsonRpcResponse) {
        match OutboundMessage::json_response(&resp) {
            Ok(msg) => {
                if self.outbound_tx.send(msg).is_err() {
                    lody_telemetry::tracing::debug!("connection outbound channel closed");
                }
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(error = %err, "failed to serialize JsonRpcResponse");
            }
        }
    }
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
