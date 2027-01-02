use crate::assembly::{
    AgentSubsystemDisableParams, AgentSubsystemEnableParams, METHOD_AGENT_SUBSYSTEM_DISABLE,
    METHOD_AGENT_SUBSYSTEM_ENABLE, METHOD_AGENT_SUBSYSTEM_STATUS,
};
use crate::diagnostics::{
    SLOW_RPC_WARN_MS, collect_recent_sync_logs, emit_rpc_error_diagnostic,
    emit_rpc_error_diagnostic_with_op, emit_slow_rpc_diagnostic, port_error_class, port_error_data,
    rpc_protocol_error_class,
};
use crate::ports::{from_lody_client_reply, to_lody_client_command};
use crate::queue::{OutboundMessageSpec, OutboundQueue};
use crate::router::{AppServerState, ConnectionDirective, ServerPhase};
use crate::router_helpers::{
    authorize_app_server_ui_command, elapsed_ms, extract_client_command_trace_meta,
    handle_forward_enqueue_err,
};
#[cfg(feature = "desktop-next")]
use crate::router_helpers::{
    canonical_next_sink, next_error_data, next_key_json, normalize_attachment_stage_params,
};
#[cfg(feature = "desktop-next")]
use lody_app_protocol::commands::{
    DraftClearParams, DraftSaveParams, InputAbandonParams, InputRetryParams, InteractionHoldParams,
    InteractionRespondParams, QueueEditParams, QueueMoveParams, QueuePromoteParams,
    QueueWithdrawParams,
};
use lody_app_protocol::next::DesktopNextAction;
#[cfg(feature = "desktop-next")]
use lody_app_protocol::next::{
    AttachCapabilities, AttachmentCancelParams, AttachmentCancelResult, CONTROL_BYTES,
    CallCancelParams, CallCancelResult, Error as NextError, InputKey, Read as NextRead, StopTurn,
    Submit, Watch as NextWatch, WatchCloseParams, WatchCloseResult, WatchId, WorkspaceAttachParams,
    WorkspaceAttachResult, WorkspaceDetachParams, WorkspaceDetachResult, check_size,
};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientExecuteParams, ClientExecuteResult, ClientRole,
    DaemonDebugSnapshot, DaemonDebugSnapshotParams, DaemonStartParams, DaemonStopParams,
    JSONRPC_VERSION, JsonRpcResponse, METHOD_CLIENT_EXECUTE, METHOD_DAEMON_DEBUG_SNAPSHOT,
    METHOD_DAEMON_START, METHOD_DAEMON_STATUS, METHOD_DAEMON_STOP, METHOD_DESKTOP_WORKSPACE_EVENT,
    METHOD_MACHINE_RPC, METHOD_RUNNER_MINT_TOKEN, METHOD_SERVER_SHUTDOWN, METHOD_UI_MINT_TOKEN,
    ReassembledWireMessage, RequestId, RunnerInvocationScope, RunnerMintTokenParams,
    RunnerMintTokenResult, ServerShutdownDisposition, ServerShutdownParams, ServerShutdownResult,
    UiMintTokenParams, UiMintTokenResult, WIRE_FLAG_CAS_REF, WireFrameKind, WirePriority,
    authorize_wire_frame, error_codes,
};
#[cfg(feature = "desktop-next")]
use lody_app_protocol::{
    METHOD_ADMISSION_DECIDE, METHOD_AGENT_DELETE, METHOD_AGENT_RENAME,
    METHOD_AGENT_SELECT_SESSION_MODEL, METHOD_ATTACHMENT_CANCEL, METHOD_ATTACHMENT_STAGE,
    METHOD_AUTH_CANCEL, METHOD_AUTH_RETRY, METHOD_AUTH_SIGN_OUT, METHOD_AUTH_START,
    METHOD_AUTOMATION_CANCEL, METHOD_AUTOMATION_CONFIGURE, METHOD_CALL_CANCEL,
    METHOD_CATALOG_CREATE, METHOD_CATALOG_DELETE, METHOD_CATALOG_UPDATE, METHOD_DOC_CLOSE,
    METHOD_DOC_EDIT, METHOD_DOC_OPEN, METHOD_DOC_READ, METHOD_DRAFT_CLEAR, METHOD_DRAFT_SAVE,
    METHOD_INPUT_ABANDON, METHOD_INPUT_RETRY, METHOD_INPUT_SUBMIT, METHOD_INTERACTION_HOLD,
    METHOD_INTERACTION_RESPOND, METHOD_LEDGER_AUDIT, METHOD_LEDGER_COMPARE, METHOD_MACHINE_PING,
    METHOD_MACHINE_RESOLVE_CONFLICTS, METHOD_MACHINE_RESTART, METHOD_MACHINE_SAMPLE,
    METHOD_MACHINE_UPGRADE, METHOD_NAVIGATION_MOVE_SECTION, METHOD_NAVIGATION_MOVE_SESSION,
    METHOD_PAIRING_START, METHOD_PLUGIN_INVOKE, METHOD_PROJECT_ADD, METHOD_PROJECT_ARCHIVE,
    METHOD_PROJECT_ENABLE, METHOD_PROJECT_REMOVE, METHOD_PROJECT_STOP, METHOD_PROPOSAL_DECIDE,
    METHOD_PROVIDER_AUTHENTICATE, METHOD_PROVIDER_INSTALL, METHOD_PROVIDER_PROBE,
    METHOD_PUSH_REGISTER, METHOD_PUSH_UNREGISTER, METHOD_QUEUE_EDIT, METHOD_QUEUE_MOVE,
    METHOD_QUEUE_PROMOTE, METHOD_QUEUE_WITHDRAW, METHOD_SCHEDULE_RUN, METHOD_SCHEDULE_SAVE,
    METHOD_SESSION_ACKNOWLEDGE_FAILURE, METHOD_SESSION_BATCH, METHOD_SESSION_CREATE,
    METHOD_SESSION_CREATE_TAB, METHOD_SESSION_DELETE, METHOD_SESSION_EDIT_AND_RESEND,
    METHOD_SESSION_FORK, METHOD_SESSION_GOAL, METHOD_SESSION_MARK_READ, METHOD_SESSION_MARK_UNREAD,
    METHOD_SESSION_NEW_CHILD, METHOD_SESSION_RENAME, METHOD_SESSION_RETRY_SYNC,
    METHOD_SESSION_SET_ARCHIVED, METHOD_SESSION_SET_COLLABORATION_STOPPED,
    METHOD_SESSION_SET_PARENT, METHOD_SESSION_SET_PINNED, METHOD_SESSION_SET_STATUS,
    METHOD_SESSION_SET_TAB_CLOSED, METHOD_SESSION_SUGGEST_TITLE, METHOD_SESSION_TERMINATE,
    METHOD_SESSION_UNDO_STATUS, METHOD_SESSION_UPSERT_TURN, METHOD_SETTINGS_CHANGE,
    METHOD_SHARE_INTAKE, METHOD_SHARE_PUBLISH, METHOD_SURFACE_UPDATE, METHOD_TURN_STOP,
    METHOD_VIEW_READ, METHOD_VIEW_WATCH, METHOD_WATCH_CLOSE, METHOD_WORKSPACE_ATTACH,
    METHOD_WORKSPACE_CREATE, METHOD_WORKSPACE_DETACH, METHOD_WORKSPACE_RECONNECT,
    METHOD_WORKSPACE_SELECT, is_canonical_ui_control_method,
};
use lody_client::desktop_workspace::{
    DESKTOP_WORKSPACE_NAMESPACE, DesktopEventSink, DesktopWindow,
};
use lody_client::{ClientCommand, ClientReply};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use lody_telemetry::ErrorClass;
use lody_telemetry::tracing::Instrument;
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
        #[cfg(feature = "desktop-next")]
        method if lody_app_protocol::is_next_host_method(method) => true,
        #[cfg(feature = "desktop-next")]
        method if is_canonical_ui_control_method(method) => {
            check_size(params, CONTROL_BYTES).is_ok()
        }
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
            let action = cmd.get("action").and_then(Value::as_str).unwrap_or("");
            let version = cmd
                .get("schema_version")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or_default();
            // Scheduling only. Any remaining or removed `next*` action stays off
            // the legacy control lane; canonical `turn/stop`, `watch/close`, and
            // `call/cancel` use `is_canonical_ui_control_method` above.
            match DesktopNextAction::classify(action, version) {
                Ok(Some(_)) | Err(_) => return false,
                Ok(None) => {}
            }
            let action = action.trim().to_ascii_lowercase();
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

#[cfg(feature = "desktop-next")]
#[derive(Default)]
struct ArrivalState {
    pending_reads: std::collections::HashMap<u32, CancellationToken>,
    pending_opens: std::collections::HashMap<u32, CancellationToken>,
    closed_opens: std::collections::HashSet<u32>,
    closed_order: std::collections::VecDeque<u32>,
}

#[cfg(feature = "desktop-next")]
const MAX_ARRIVAL_ENTRIES: usize = 256;

/// Thread-safe per-connection desktop window registry serialized against teardown races.
pub(crate) struct ConnectionSubscriptions {
    #[cfg(feature = "desktop-next")]
    pub(crate) next: crate::next::Connection,
    #[cfg(feature = "desktop-next")]
    arrivals: parking_lot::Mutex<ArrivalState>,
    #[cfg(feature = "desktop-next")]
    pub(crate) cloud_scopes: crate::router_helpers::cloud_attach::CloudScopeRegistry,
    #[cfg(feature = "desktop-next")]
    pub(crate) surface:
        parking_lot::Mutex<crate::router_helpers::ext_commands::SurfaceVisibilityState>,
    #[cfg(feature = "desktop-next")]
    pub(crate) lifecycle_user: std::sync::OnceLock<Arc<()>>,
    desktop_window: std::sync::OnceLock<Option<Arc<DesktopWindow>>>,
    closed: AtomicBool,
}

impl ConnectionSubscriptions {
    pub(crate) fn new() -> Self {
        Self {
            #[cfg(feature = "desktop-next")]
            next: crate::next::Connection::default(),
            #[cfg(feature = "desktop-next")]
            arrivals: parking_lot::Mutex::default(),
            #[cfg(feature = "desktop-next")]
            cloud_scopes: crate::router_helpers::cloud_attach::CloudScopeRegistry::default(),
            #[cfg(feature = "desktop-next")]
            surface: parking_lot::Mutex::default(),
            #[cfg(feature = "desktop-next")]
            lifecycle_user: std::sync::OnceLock::new(),
            desktop_window: std::sync::OnceLock::new(),
            closed: AtomicBool::new(false),
        }
    }

    #[cfg(feature = "desktop-next")]
    pub(crate) fn register_read(&self, id: u32) -> CancellationToken {
        let token = CancellationToken::new();
        let mut st = self.arrivals.lock();
        if self.is_closed() || st.pending_reads.len() >= MAX_ARRIVAL_ENTRIES {
            token.cancel();
            return token;
        }
        st.pending_reads.insert(id, token.clone());
        token
    }

    #[cfg(feature = "desktop-next")]
    pub(crate) fn finish_read(&self, id: u32) {
        self.arrivals.lock().pending_reads.remove(&id);
    }

    #[cfg(feature = "desktop-next")]
    pub(crate) fn register_open(&self, id: u32) -> CancellationToken {
        let token = CancellationToken::new();
        let mut st = self.arrivals.lock();
        if self.is_closed()
            || st.closed_opens.contains(&id)
            || st.pending_opens.len() >= MAX_ARRIVAL_ENTRIES
        {
            token.cancel();
            return token;
        }
        st.pending_opens.insert(id, token.clone());
        token
    }

    #[cfg(feature = "desktop-next")]
    pub(crate) fn finish_open(&self, id: u32) {
        self.arrivals.lock().pending_opens.remove(&id);
    }

    #[cfg(feature = "desktop-next")]
    pub(crate) fn mark_read_cancelled(&self, id: u32) -> bool {
        self.arrivals
            .lock()
            .pending_reads
            .remove(&id)
            .is_some_and(|tok| {
                tok.cancel();
                true
            })
    }

    #[cfg(feature = "desktop-next")]
    pub(crate) fn mark_watch_closed(&self, id: u32) -> bool {
        let mut accepted = false;
        {
            let mut st = self.arrivals.lock();
            if let Some(tok) = st.pending_opens.remove(&id) {
                tok.cancel();
                accepted = true;
            }
            if st.closed_opens.insert(id) {
                if st.closed_order.len() >= MAX_ARRIVAL_ENTRIES
                    && let Some(evicted) = st.closed_order.pop_front()
                {
                    st.closed_opens.remove(&evicted);
                }
                st.closed_order.push_back(id);
            }
        }
        accepted | self.next.remove_watch(id)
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

    /// Cancels pending read/open arrivals and clears closed-open tombstones for the previous scope.
    #[cfg(feature = "desktop-next")]
    pub(crate) fn reset_arrivals(&self) {
        let mut st = self.arrivals.lock();
        for (_, tok) in st.pending_reads.drain() {
            tok.cancel();
        }
        for (_, tok) in st.pending_opens.drain() {
            tok.cancel();
        }
        st.closed_opens.clear();
        st.closed_order.clear();
    }

    /// Closes any opened desktop window and prevents new ones from opening.
    pub(crate) fn abort_all(&self) {
        self.closed.store(true, Ordering::Release);
        #[cfg(feature = "desktop-next")]
        self.reset_arrivals();
        #[cfg(feature = "desktop-next")]
        self.next.close();
        #[cfg(feature = "desktop-next")]
        self.cloud_scopes.clear();
        #[cfg(feature = "desktop-next")]
        self.surface.lock().clear();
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

/// Per-call RPC metadata shared across dispatch, scope validation, and reply helpers.
pub(crate) struct RpcCall<'a> {
    pub(crate) id: RequestId,
    pub(crate) req_id_str: &'a str,
    pub(crate) method: &'a str,
    pub(crate) workspace_id: Option<&'a str>,
    pub(crate) start_ms: i64,
}

/// Wire priority and diagnostic logging policy for an RPC reply.
#[derive(Clone, Copy)]
pub(crate) struct RpcReplyPolicy {
    pub(crate) ok_priority: WirePriority,
    pub(crate) err_p0_emergency: bool,
    pub(crate) info_summary: Option<&'static str>,
}

impl RpcReplyPolicy {
    pub(crate) const STANDARD: Self = Self {
        ok_priority: WirePriority::P1,
        err_p0_emergency: false,
        info_summary: None,
    };

    pub(crate) const fn info(summary: &'static str) -> Self {
        Self {
            ok_priority: WirePriority::P1,
            err_p0_emergency: false,
            info_summary: Some(summary),
        }
    }

    pub(crate) const fn control_p0(summary: &'static str) -> Self {
        Self {
            ok_priority: WirePriority::P0,
            err_p0_emergency: true,
            info_summary: Some(summary),
        }
    }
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
        #[cfg(feature = "desktop-next")]
        next_cancel: Option<CancellationToken>,
        #[cfg(feature = "desktop-next")]
        cancel_accepted: Option<bool>,
    },
    Binary {
        ctx: Arc<ReadySessionContext>,
        msg: ReassembledWireMessage,
    },
    #[cfg(test)]
    TestPanic {
        ctx: Arc<ReadySessionContext>,
        lane: DispatchLane,
        id: RequestId,
        req_id_str: String,
        method: String,
        workspace_id: Option<String>,
        req_start_ms: i64,
        #[cfg(feature = "desktop-next")]
        next_cancel: Option<CancellationToken>,
        message: &'static str,
    },
}

pub(crate) struct RequestPanicFallback {
    ctx: Arc<ReadySessionContext>,
    id: RequestId,
    req_id_str: String,
    method: String,
    workspace_id: Option<String>,
    req_start_ms: i64,
    is_write: bool,
    #[cfg(feature = "desktop-next")]
    arrival_id: Option<u32>,
}

impl RequestPanicFallback {
    pub(crate) fn send(self, reason: &str) {
        #[cfg(feature = "desktop-next")]
        if let Some(num) = self.arrival_id {
            if self.method == METHOD_VIEW_READ {
                self.ctx.subscriptions.finish_read(num);
            } else if self.method == METHOD_VIEW_WATCH {
                self.ctx.subscriptions.finish_open(num);
            }
        }
        let (rpc_code, wire_code, message) = if self.is_write {
            (
                error_codes::UNAVAILABLE,
                "unconfirmed",
                "request panicked before confirmation",
            )
        } else {
            (error_codes::INTERNAL_ERROR, "internal", "internal error")
        };
        lody_telemetry::tracing::error!(
            conn_id = %self.ctx.connection_id,
            req_id = %self.req_id_str,
            method = %self.method,
            workspace_id = ?self.workspace_id,
            is_write = self.is_write,
            reason,
            "request task panicked; returning fallback error"
        );
        self.ctx.record_rpc_error(
            Some(self.ctx.role),
            &self.req_id_str,
            &self.method,
            self.workspace_id.as_deref(),
            self.req_start_ms,
            rpc_code,
            reason,
        );
        self.ctx.server.diagnostics.record_event(
            self.ctx.server.ports.clock.now_epoch_ms().as_i64(),
            "dispatch",
            "request_task_panicked",
            self.workspace_id.as_deref(),
            Some(&self.ctx.connection_id),
            Some(ErrorClass::Invariant),
            Some(rpc_code),
            reason,
        );
        self.ctx
            .outbound
            .enqueue_emergency_p0_json_response(&JsonRpcResponse::err(
                self.id,
                rpc_code,
                message,
                Some(json!({
                    "code": wire_code,
                    "retryable": false,
                })),
            ));
    }
}

impl PendingRequestWork {
    pub(crate) fn lane(&self) -> DispatchLane {
        match self {
            Self::Rpc { lane, .. } => *lane,
            Self::Binary { .. } => DispatchLane::Business,
            #[cfg(test)]
            Self::TestPanic { lane, .. } => *lane,
        }
    }

    pub(crate) fn context(&self) -> &Arc<ReadySessionContext> {
        match self {
            Self::Rpc { ctx, .. } | Self::Binary { ctx, .. } => ctx,
            #[cfg(test)]
            Self::TestPanic { ctx, .. } => ctx,
        }
    }

    pub(crate) fn panic_fallback(&self) -> Option<RequestPanicFallback> {
        match self {
            Self::Rpc {
                ctx,
                id,
                req_id_str,
                method,
                workspace_id,
                req_start_ms,
                #[cfg(feature = "desktop-next")]
                next_cancel,
                ..
            } => {
                #[cfg(feature = "desktop-next")]
                let arrival_id = match (next_cancel, id) {
                    (Some(_), RequestId::Number(n)) => u32::try_from(*n).ok(),
                    _ => None,
                };
                Some(RequestPanicFallback {
                    ctx: Arc::clone(ctx),
                    id: id.clone(),
                    req_id_str: req_id_str.clone(),
                    method: method.clone(),
                    workspace_id: workspace_id.clone(),
                    req_start_ms: *req_start_ms,
                    is_write: !crate::router::is_read_only_method(method),
                    #[cfg(feature = "desktop-next")]
                    arrival_id,
                })
            }
            Self::Binary { ctx, msg } => {
                let header = msg.header.as_ref()?;
                let correlation_id = header.correlation_id.as_ref()?;
                if correlation_id.is_empty() {
                    return None;
                }
                Some(RequestPanicFallback {
                    ctx: Arc::clone(ctx),
                    id: RequestId::String(correlation_id.clone()),
                    req_id_str: correlation_id.clone(),
                    method: format!("binary:{:?}", msg.kind),
                    workspace_id: header.workspace_id.clone(),
                    req_start_ms: ctx.server.ports.clock.now_epoch_ms().as_i64(),
                    is_write: true,
                    #[cfg(feature = "desktop-next")]
                    arrival_id: None,
                })
            }
            #[cfg(test)]
            Self::TestPanic {
                ctx,
                id,
                req_id_str,
                method,
                workspace_id,
                req_start_ms,
                #[cfg(feature = "desktop-next")]
                next_cancel,
                ..
            } => {
                #[cfg(feature = "desktop-next")]
                let arrival_id = match (next_cancel, id) {
                    (Some(_), RequestId::Number(n)) => u32::try_from(*n).ok(),
                    _ => None,
                };
                Some(RequestPanicFallback {
                    ctx: Arc::clone(ctx),
                    id: id.clone(),
                    req_id_str: req_id_str.clone(),
                    method: method.clone(),
                    workspace_id: workspace_id.clone(),
                    req_start_ms: *req_start_ms,
                    is_write: !crate::router::is_read_only_method(method),
                    #[cfg(feature = "desktop-next")]
                    arrival_id,
                })
            }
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
                #[cfg(feature = "desktop-next")]
                next_cancel,
                ..
            } => {
                #[cfg(feature = "desktop-next")]
                if let (Some(_), RequestId::Number(n)) = (next_cancel, &id)
                    && let Ok(num) = u32::try_from(*n)
                {
                    if method == METHOD_VIEW_READ {
                        ctx.subscriptions.finish_read(num);
                    } else if method == METHOD_VIEW_WATCH {
                        ctx.subscriptions.finish_open(num);
                    }
                }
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
            #[cfg(test)]
            Self::TestPanic { .. } => {}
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
                lane,
                #[cfg(feature = "desktop-next")]
                next_cancel,
                #[cfg(feature = "desktop-next")]
                cancel_accepted,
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
                        let ui_call = ctx.dispatch_ui_client(
                            RpcCall {
                                id,
                                req_id_str: &req_id_str,
                                method: &method,
                                workspace_id: workspace_id.as_deref(),
                                start_ms: req_start_ms,
                            },
                            params,
                            lane,
                            #[cfg(feature = "desktop-next")]
                            next_cancel,
                            #[cfg(feature = "desktop-next")]
                            cancel_accepted,
                        );
                        #[cfg(feature = "desktop-next")]
                        {
                            Box::pin(
                                crate::router_helpers::next_wire::scope_next_request_log_context(
                                    &method,
                                    &req_id_str,
                                    ui_call,
                                ),
                            )
                            .await;
                        }
                        #[cfg(not(feature = "desktop-next"))]
                        {
                            ui_call.await;
                        }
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
            #[cfg(test)]
            Self::TestPanic { message, .. } => {
                panic!("{message}");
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
        let call = RpcCall {
            id,
            req_id_str,
            method: METHOD_DAEMON_DEBUG_SNAPSHOT,
            workspace_id: None,
            start_ms: req_start_ms,
        };
        let Ok(_parsed) = self.parse_rpc_params::<DaemonDebugSnapshotParams>(&call, params) else {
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
        self.send_ok(call.id, &snapshot);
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
        let call = RpcCall {
            id,
            req_id_str,
            method,
            workspace_id,
            start_ms: req_start_ms,
        };
        let epoch = self.desktop_epoch.unwrap_or(0);
        if let Err(err) = self
            .server
            .coordinator
            .require_active_host(epoch, &self.connection_id)
        {
            self.finish_rpc::<Value>(call, RpcReplyPolicy::control_p0(""), Err(err));
            return;
        }
        if lody_app_protocol::is_next_host_method(method) {
            #[cfg(feature = "desktop-next")]
            let result = match &self.server.host_lifecycle {
                Some(lifecycle) => lifecycle.handle(&self.server, epoch, method, params).await,
                None => Err(crate::host_lifecycle::forbidden()),
            };
            #[cfg(not(feature = "desktop-next"))]
            let result = Err(PortError::new(
                PortErrorKind::Forbidden,
                "managed Desktop Next host required",
            ));
            self.finish_rpc::<Value>(call, RpcReplyPolicy::control_p0("host control"), result);
            return;
        }
        // The legacy client setup/teardown and account-change path also owns
        // storage and must never run across a pause or an Agent restart.
        #[cfg(feature = "desktop-next")]
        let _transition = if let Some(lifecycle) = &self.server.host_lifecycle
            && matches!(
                method,
                METHOD_DAEMON_START
                    | METHOD_DAEMON_STOP
                    | METHOD_AGENT_SUBSYSTEM_ENABLE
                    | METHOD_AGENT_SUBSYSTEM_DISABLE
            ) {
            let guard = self.server.shutdown.lock_shutdown_transition().await;
            let check = || {
                self.server
                    .coordinator
                    .require_active_host(epoch, &self.connection_id)?;
                if lifecycle.managed() {
                    lifecycle.verify(&self.server, epoch)?;
                    if matches!(
                        method,
                        METHOD_AGENT_SUBSYSTEM_ENABLE | METHOD_AGENT_SUBSYSTEM_DISABLE
                    ) {
                        return Err(crate::host_lifecycle::forbidden());
                    }
                    lifecycle.verify_running()?;
                }
                Ok(())
            };
            if let Err(err) = check() {
                self.finish_rpc::<Value>(call, RpcReplyPolicy::control_p0(""), Err(err));
                return;
            }
            Some(guard)
        } else {
            None
        };
        match method {
            #[cfg(feature = "desktop-next")]
            METHOD_PUSH_REGISTER | METHOD_PUSH_UNREGISTER | METHOD_SHARE_INTAKE => {
                match crate::router_helpers::ext_commands::run_ext_host_command(method, params) {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
            }
            METHOD_DAEMON_START => {
                self.handle_rpc(
                    call,
                    params,
                    RpcReplyPolicy::info("daemon started"),
                    |parsed: DaemonStartParams| async move {
                        let mut res = self
                            .server
                            .ports
                            .host_control
                            .start_daemon(parsed, epoch)
                            .await?;
                        res.active_agent_turns =
                            self.server.agent_subsystem.active_agent_turns().await;
                        res.server_version = self.server.server_version.clone();
                        res.protocol_version = APP_PROTOCOL_VERSION;
                        Ok(res)
                    },
                )
                .await;
            }
            METHOD_DAEMON_STOP => {
                self.handle_rpc(
                    call,
                    params,
                    RpcReplyPolicy::control_p0("daemon stopped"),
                    |parsed: DaemonStopParams| async move {
                        let drain_timeout_ms = parsed.drain_timeout_ms;
                        let res = self.server.ports.host_control.stop_daemon(parsed).await?;
                        drop(
                            self.server
                                .agent_subsystem
                                .disable(AgentSubsystemDisableParams { drain_timeout_ms }, epoch)
                                .await,
                        );
                        Ok(res)
                    },
                )
                .await;
            }
            METHOD_DAEMON_STATUS => {
                let res = async {
                    let mut res = self.server.ports.host_control.daemon_status(epoch).await?;
                    res.active_agent_turns = self.server.agent_subsystem.active_agent_turns().await;
                    res.server_version = self.server.server_version.clone();
                    res.protocol_version = APP_PROTOCOL_VERSION;
                    Ok(res)
                }
                .await;
                self.finish_rpc(call, RpcReplyPolicy::STANDARD, res);
            }
            METHOD_SERVER_SHUTDOWN => {
                let Ok(parsed) = self.parse_rpc_params::<ServerShutdownParams>(&call, params)
                else {
                    return;
                };
                let _shutdown_guard = self.server.shutdown.lock_shutdown_transition().await;
                if let Err(err) = self
                    .server
                    .coordinator
                    .require_active_host(epoch, &self.connection_id)
                {
                    self.finish_rpc::<Value>(call, RpcReplyPolicy::control_p0(""), Err(err));
                    return;
                }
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
                    self.send_ok_with_priority(WirePriority::P0, call.id, &ack);
                    self.outbound
                        .enqueue_close(Some("server_shutdown".to_string()));
                    return;
                }
                let active_turns = match self.shutdown_active_turns(epoch).await {
                    Ok(turns) => turns,
                    Err(err) => {
                        self.finish_rpc::<Value>(call, RpcReplyPolicy::control_p0(""), Err(err));
                        return;
                    }
                };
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
                        call.id,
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
                self.send_ok_with_priority(WirePriority::P0, call.id, &ack);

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
                self.handle_rpc(
                    call,
                    params,
                    RpcReplyPolicy::info("agentSubsystem enabled"),
                    |parsed: AgentSubsystemEnableParams| {
                        self.server.agent_subsystem.enable(parsed, epoch)
                    },
                )
                .await;
            }
            METHOD_AGENT_SUBSYSTEM_DISABLE => {
                self.handle_rpc(
                    call,
                    params,
                    RpcReplyPolicy::control_p0("agentSubsystem disabled"),
                    |parsed: AgentSubsystemDisableParams| {
                        self.server.agent_subsystem.disable(parsed, epoch)
                    },
                )
                .await;
            }
            METHOD_AGENT_SUBSYSTEM_STATUS => {
                let res = self.server.agent_subsystem.status(epoch).await;
                self.finish_rpc(call, RpcReplyPolicy::STANDARD, res);
            }
            METHOD_UI_MINT_TOKEN => {
                self.handle_rpc(
                    call,
                    params,
                    RpcReplyPolicy::STANDARD,
                    |parsed: UiMintTokenParams| async move {
                        let (ui_token, expires_at_epoch_ms) = self.server.tokens.mint_ui_token(
                            self.server.ports.ids.as_ref(),
                            self.server.ports.clock.as_ref(),
                            parsed.window_label,
                            parsed.ttl_ms,
                        );
                        Ok(UiMintTokenResult {
                            ui_token,
                            role: ClientRole::UiClient,
                            expires_at_epoch_ms,
                        })
                    },
                )
                .await;
            }
            METHOD_RUNNER_MINT_TOKEN => {
                let Ok(parsed) = self.parse_rpc_params::<RunnerMintTokenParams>(&call, params)
                else {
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
                            call.req_id_str,
                            call.method,
                            call.workspace_id,
                            call.start_ms,
                            error_codes::INVALID_PARAMS,
                            "runner/mint-token scope requires both workspaceId and sessionId",
                        );
                        self.send_response(JsonRpcResponse::err(
                            call.id,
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
                self.finish_rpc(
                    call,
                    RpcReplyPolicy::STANDARD,
                    Ok(RunnerMintTokenResult {
                        runner_token,
                        invocation_token,
                        role: ClientRole::AgentRunner,
                        expires_at_epoch_ms,
                    }),
                );
            }
            _ => {
                self.finish_unknown_method(call);
            }
        }
    }

    async fn shutdown_active_turns(&self, epoch: u64) -> PortResult<u32> {
        #[cfg(feature = "desktop-next")]
        if let Some(lifecycle) = &self.server.host_lifecycle
            && lifecycle.managed()
        {
            lifecycle.verify(&self.server, epoch)?;
            let turns = self
                .server
                .agent_subsystem
                .checked_active_agent_turns()
                .await?;
            lifecycle.verify(&self.server, epoch)?;
            return Ok(turns);
        }
        let turns = self.server.agent_subsystem.active_agent_turns().await;
        self.server
            .coordinator
            .require_active_host(epoch, &self.connection_id)?;
        Ok(turns)
    }

    #[cfg(feature = "desktop-next")]
    fn send_next_ok<T: serde::Serialize>(
        &self,
        call: &RpcCall<'_>,
        priority: WirePriority,
        result: &T,
    ) {
        self.record_rpc_debug_with_op(
            self.role,
            call.req_id_str,
            call.method,
            None,
            call.workspace_id,
            None,
            call.start_ms,
        );
        self.send_ok_with_priority(priority, call.id.clone(), result);
    }

    #[cfg(feature = "desktop-next")]
    fn send_next_err(
        &self,
        call: &RpcCall<'_>,
        err: NextError,
        key: Option<Value>,
        priority: WirePriority,
    ) {
        self.send_next_err_msg(call, err, None, key, priority);
    }

    #[cfg(feature = "desktop-next")]
    fn send_next_err_msg(
        &self,
        call: &RpcCall<'_>,
        err: NextError,
        detail: Option<&str>,
        key: Option<Value>,
        priority: WirePriority,
    ) {
        let code = err.to_jsonrpc_code();
        self.record_rpc_error(
            Some(self.role),
            call.req_id_str,
            call.method,
            call.workspace_id,
            call.start_ms,
            code,
            err.wire_code(),
        );
        self.send_response_with_priority(
            priority,
            JsonRpcResponse::err(
                call.id.clone(),
                code,
                detail.unwrap_or_else(|| err.wire_code()),
                Some(next_error_data(err, key)),
            ),
        );
    }

    async fn dispatch_ui_client(
        &self,
        call: RpcCall<'_>,
        params: Value,
        lane: DispatchLane,
        #[cfg(feature = "desktop-next")] next_cancel: Option<CancellationToken>,
        #[cfg(feature = "desktop-next")] cancel_accepted: Option<bool>,
    ) {
        #[cfg(feature = "desktop-next")]
        match call.method {
            METHOD_WORKSPACE_ATTACH => {
                let Ok(parsed) = self.parse_rpc_params::<WorkspaceAttachParams>(&call, params)
                else {
                    return;
                };
                if let Some(cloud_res) =
                    crate::router_helpers::cloud_attach::try_attach_cloud(self, &parsed).await
                {
                    match cloud_res {
                        Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                        Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                    }
                    return;
                }
                let Some(window) = self.desktop_window() else {
                    self.send_next_err(&call, NextError::Unsupported, None, WirePriority::P1);
                    return;
                };
                let prev_scope = self.subscriptions.next.current_scope();
                match self
                    .subscriptions
                    .next
                    .attach_canonical(
                        &self.server,
                        window,
                        canonical_next_sink(Arc::clone(&self.outbound)),
                        &self.connection_id,
                        parsed,
                    )
                    .await
                {
                    Ok(attached) => {
                        if prev_scope.is_some_and(|scope| scope != attached.scope_id) {
                            self.subscriptions.reset_arrivals();
                        }
                        let res = WorkspaceAttachResult {
                            scope_id: attached.scope_id,
                            workspace_id: attached.workspace_id,
                            machine_id: attached.machine_id,
                            user_id: attached.user_id,
                            capabilities: AttachCapabilities {
                                page_replace: true,
                                view_delta: Some(1),
                                turn_stop: true,
                                input_submit: true,
                                input_receipt: true,
                                range_read: true,
                                replace_watch: true,
                            },
                        };
                        self.send_next_ok(&call, WirePriority::P1, &res);
                    }
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_WORKSPACE_DETACH => {
                let Ok(parsed) = self.parse_rpc_params::<WorkspaceDetachParams>(&call, params)
                else {
                    return;
                };
                if let Some(cloud_res) =
                    crate::router_helpers::cloud_attach::try_detach_cloud(self, parsed.scope_id)
                        .await
                {
                    match cloud_res {
                        Ok(detached) => self.send_next_ok(
                            &call,
                            WirePriority::P0,
                            &WorkspaceDetachResult { detached },
                        ),
                        Err(err) => self.send_next_err(&call, err, None, WirePriority::P0),
                    }
                    return;
                }
                match self.subscriptions.next.detach_canonical(parsed.scope_id) {
                    Ok(detached) => {
                        if detached {
                            self.subscriptions.reset_arrivals();
                        }
                        self.send_next_ok(
                            &call,
                            WirePriority::P0,
                            &WorkspaceDetachResult { detached },
                        );
                    }
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P0),
                }
                return;
            }
            METHOD_VIEW_WATCH => {
                let RequestId::Number(raw_id) = call.id else {
                    self.send_next_err(&call, NextError::InvalidRequest, None, WirePriority::P1);
                    return;
                };
                let Ok(num_id) = u32::try_from(raw_id) else {
                    self.send_next_err(&call, NextError::InvalidRequest, None, WirePriority::P1);
                    return;
                };
                let Ok(parsed) = self.parse_rpc_params::<NextWatch>(&call, params) else {
                    self.subscriptions.finish_open(num_id);
                    return;
                };
                if let Some(Err(err)) =
                    crate::router_helpers::cloud_attach::try_watch_cloud(self, &parsed)
                {
                    self.subscriptions.finish_open(num_id);
                    self.send_next_err(&call, err, None, WirePriority::P1);
                    return;
                }
                let open_cancel = next_cancel.unwrap_or_default();
                let result = self
                    .subscriptions
                    .next
                    .watch_canonical(WatchId(num_id), parsed, open_cancel)
                    .await;
                self.subscriptions.finish_open(num_id);
                match result {
                    Ok((snapshot, start_tx)) => {
                        self.send_next_ok(&call, WirePriority::P1, &snapshot);
                        if start_tx.send(()).is_err() {
                            lody_telemetry::tracing::debug!(
                                "canonical watch closed before start gate"
                            );
                        }
                    }
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_VIEW_READ => {
                let RequestId::Number(raw_id) = call.id else {
                    self.send_next_err(&call, NextError::InvalidRequest, None, WirePriority::P1);
                    return;
                };
                let Ok(num_id) = u32::try_from(raw_id) else {
                    self.send_next_err(&call, NextError::InvalidRequest, None, WirePriority::P1);
                    return;
                };
                let Ok(parsed) = self.parse_rpc_params::<NextRead>(&call, params) else {
                    self.subscriptions.finish_read(num_id);
                    return;
                };
                let read_cancel = next_cancel.unwrap_or_default();
                if let Some(cloud_res) =
                    crate::router_helpers::cloud_attach::try_read_cloud(self, &parsed, &read_cancel)
                        .await
                {
                    self.subscriptions.finish_read(num_id);
                    match cloud_res {
                        Ok(val) => self.send_next_ok(&call, WirePriority::P1, &val),
                        Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                    }
                    return;
                }
                let result = self
                    .subscriptions
                    .next
                    .read_canonical(num_id, parsed, read_cancel)
                    .await;
                self.subscriptions.finish_read(num_id);
                match result {
                    Ok((val, gate)) => {
                        self.send_next_ok(&call, WirePriority::P1, &val);
                        if let Some(tx) = gate
                            && tx.send(()).is_err()
                        {
                            lody_telemetry::tracing::debug!("canonical refresh closed before gate");
                        }
                    }
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_WATCH_CLOSE => {
                let Ok(parsed) = self.parse_rpc_params::<WatchCloseParams>(&call, params) else {
                    return;
                };
                if let Err(err) = parsed.validate() {
                    self.send_next_err(&call, err, None, WirePriority::P0);
                    return;
                }
                self.send_next_ok(&call, WirePriority::P0, &WatchCloseResult { closed: true });
                return;
            }
            METHOD_CALL_CANCEL => {
                let Ok(parsed) = self.parse_rpc_params::<CallCancelParams>(&call, params) else {
                    return;
                };
                if let Err(err) = parsed.validate() {
                    self.send_next_err(&call, err, None, WirePriority::P0);
                    return;
                }
                self.send_next_ok(
                    &call,
                    WirePriority::P0,
                    &CallCancelResult {
                        accepted: cancel_accepted.unwrap_or(false),
                    },
                );
                return;
            }
            METHOD_INPUT_SUBMIT => {
                let Ok(parsed) = self.parse_rpc_params::<Submit>(&call, params) else {
                    return;
                };
                let key = next_key_json(&parsed.key());
                match self.subscriptions.next.submit_canonical(parsed).await {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err((err, msg)) => {
                        self.send_next_err_msg(&call, err, msg, key, WirePriority::P1)
                    }
                }
                return;
            }
            METHOD_INPUT_RETRY => {
                let Ok(parsed) = self.parse_rpc_params::<InputRetryParams>(&call, params) else {
                    return;
                };
                let key = next_key_json(&InputKey {
                    target: parsed.target.clone(),
                    input_id: parsed.input_id.clone(),
                });
                match self.subscriptions.next.input_retry_canonical(parsed).await {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err(err) => self.send_next_err(&call, err, key, WirePriority::P1),
                }
                return;
            }
            METHOD_INPUT_ABANDON => {
                let Ok(parsed) = self.parse_rpc_params::<InputAbandonParams>(&call, params) else {
                    return;
                };
                let key = next_key_json(&InputKey {
                    target: parsed.target.clone(),
                    input_id: parsed.input_id.clone(),
                });
                match self
                    .subscriptions
                    .next
                    .input_abandon_canonical(parsed)
                    .await
                {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P0, &res),
                    Err(err) => self.send_next_err(&call, err, key, WirePriority::P0),
                }
                return;
            }
            METHOD_QUEUE_MOVE => {
                let Ok(parsed) = self.parse_rpc_params::<QueueMoveParams>(&call, params) else {
                    return;
                };
                match self.subscriptions.next.queue_move_canonical(parsed).await {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_QUEUE_EDIT => {
                let Ok(parsed) = self.parse_rpc_params::<QueueEditParams>(&call, params) else {
                    return;
                };
                match self.subscriptions.next.queue_edit_canonical(parsed).await {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_QUEUE_PROMOTE => {
                let Ok(parsed) = self.parse_rpc_params::<QueuePromoteParams>(&call, params) else {
                    return;
                };
                match self
                    .subscriptions
                    .next
                    .queue_promote_canonical(parsed)
                    .await
                {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_QUEUE_WITHDRAW => {
                let Ok(parsed) = self.parse_rpc_params::<QueueWithdrawParams>(&call, params) else {
                    return;
                };
                match self
                    .subscriptions
                    .next
                    .queue_withdraw_canonical(parsed)
                    .await
                {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_INTERACTION_RESPOND => {
                let Ok(parsed) = self.parse_rpc_params::<InteractionRespondParams>(&call, params)
                else {
                    return;
                };
                match self
                    .subscriptions
                    .next
                    .interaction_respond_canonical(parsed)
                    .await
                {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_INTERACTION_HOLD => {
                let Ok(parsed) = self.parse_rpc_params::<InteractionHoldParams>(&call, params)
                else {
                    return;
                };
                match self
                    .subscriptions
                    .next
                    .interaction_hold_canonical(parsed)
                    .await
                {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_DRAFT_SAVE => {
                let Ok(parsed) = self.parse_rpc_params::<DraftSaveParams>(&call, params) else {
                    return;
                };
                match self.subscriptions.next.draft_save_canonical(parsed).await {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_DRAFT_CLEAR => {
                let Ok(parsed) = self.parse_rpc_params::<DraftClearParams>(&call, params) else {
                    return;
                };
                match self.subscriptions.next.draft_clear_canonical(parsed).await {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_TURN_STOP => {
                let Ok(parsed) = self.parse_rpc_params::<StopTurn>(&call, params) else {
                    return;
                };
                let key = next_key_json(&parsed);
                match self.subscriptions.next.stop_canonical(parsed).await {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P0, &res),
                    Err(err) => self.send_next_err(&call, err, key, WirePriority::P0),
                }
                return;
            }
            METHOD_ATTACHMENT_STAGE => {
                let (ws, data) = match normalize_attachment_stage_params(params) {
                    Ok(pair) => pair,
                    Err(err) => {
                        self.send_next_err(&call, err, None, WirePriority::P1);
                        return;
                    }
                };
                match self
                    .subscriptions
                    .next
                    .attachments_canonical(&ws, data)
                    .await
                {
                    Ok(res) => self.send_next_ok(&call, WirePriority::P1, &res),
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P1),
                }
                return;
            }
            METHOD_ATTACHMENT_CANCEL => {
                let Ok(parsed) = self.parse_rpc_params::<AttachmentCancelParams>(&call, params)
                else {
                    return;
                };
                if let Err(err) = parsed.validate() {
                    self.send_next_err(&call, err, None, WirePriority::P0);
                    return;
                }
                let data = json!({
                    "sessionId": parsed.session_id,
                    "inputId": parsed.input_id,
                    "action": "cancel",
                });
                let result = self
                    .subscriptions
                    .next
                    .attachments_canonical(&parsed.workspace_id, data)
                    .await
                    .and_then(|v| v.as_bool().ok_or(NextError::Unconfirmed));
                match result {
                    Ok(canceled) => self.send_next_ok(
                        &call,
                        WirePriority::P0,
                        &AttachmentCancelResult { canceled },
                    ),
                    Err(err) => self.send_next_err(&call, err, None, WirePriority::P0),
                }
                return;
            }
            METHOD_SESSION_CREATE
            | METHOD_SESSION_RENAME
            | METHOD_SESSION_SET_ARCHIVED
            | METHOD_SESSION_SET_PINNED
            | METHOD_SESSION_DELETE
            | METHOD_SESSION_BATCH
            | METHOD_SESSION_CREATE_TAB
            | METHOD_SESSION_NEW_CHILD
            | METHOD_NAVIGATION_MOVE_SESSION
            | METHOD_NAVIGATION_MOVE_SECTION
            | METHOD_SETTINGS_CHANGE
            | METHOD_SCHEDULE_SAVE
            | METHOD_SCHEDULE_RUN
            | METHOD_AUTOMATION_CONFIGURE
            | METHOD_AUTOMATION_CANCEL
            | METHOD_PROVIDER_INSTALL
            | METHOD_PROVIDER_PROBE
            | METHOD_PROVIDER_AUTHENTICATE
            | METHOD_CATALOG_CREATE
            | METHOD_CATALOG_UPDATE
            | METHOD_CATALOG_DELETE
            | METHOD_PROJECT_ADD
            | METHOD_PROJECT_REMOVE
            | METHOD_PROJECT_ARCHIVE
            | METHOD_PROJECT_ENABLE
            | METHOD_PROJECT_STOP
            | METHOD_AGENT_RENAME
            | METHOD_AGENT_DELETE
            | METHOD_AGENT_SELECT_SESSION_MODEL => {
                let priority = if call.method == METHOD_AUTOMATION_CANCEL {
                    WirePriority::P0
                } else {
                    WirePriority::P1
                };
                match Box::pin(
                    crate::router_helpers::workspace_commands::run_workspace_command(
                        &self.subscriptions.next,
                        call.method,
                        params,
                    ),
                )
                .await
                {
                    Ok(res) => self.send_next_ok(&call, priority, &res),
                    Err(err) => self.send_next_err(&call, err, None, priority),
                }
                return;
            }
            METHOD_AUTH_START
            | METHOD_AUTH_CANCEL
            | METHOD_AUTH_RETRY
            | METHOD_AUTH_SIGN_OUT
            | METHOD_WORKSPACE_SELECT
            | METHOD_WORKSPACE_CREATE
            | METHOD_WORKSPACE_RECONNECT
            | METHOD_PAIRING_START
            | METHOD_ADMISSION_DECIDE
            | METHOD_MACHINE_RESOLVE_CONFLICTS
            | METHOD_LEDGER_AUDIT
            | METHOD_LEDGER_COMPARE => {
                let priority = if matches!(call.method, METHOD_AUTH_CANCEL | METHOD_AUTH_SIGN_OUT) {
                    WirePriority::P0
                } else {
                    WirePriority::P1
                };
                let window = self.desktop_window();
                match Box::pin(crate::router_helpers::cloud_commands::run_cloud_command(
                    self,
                    window,
                    call.method,
                    params,
                ))
                .await
                {
                    Ok(res) => self.send_next_ok(&call, priority, &res),
                    Err(err) => self.send_next_err(&call, err, None, priority),
                }
                return;
            }
            METHOD_SESSION_RETRY_SYNC
            | METHOD_SESSION_EDIT_AND_RESEND
            | METHOD_SESSION_FORK
            | METHOD_SESSION_GOAL
            | METHOD_PROPOSAL_DECIDE
            | METHOD_SESSION_MARK_READ
            | METHOD_SESSION_MARK_UNREAD
            | METHOD_SESSION_ACKNOWLEDGE_FAILURE
            | METHOD_SESSION_SUGGEST_TITLE
            | METHOD_SESSION_SET_TAB_CLOSED
            | METHOD_SESSION_SET_COLLABORATION_STOPPED
            | METHOD_SESSION_SET_PARENT
            | METHOD_SESSION_SET_STATUS
            | METHOD_SESSION_UNDO_STATUS
            | METHOD_SESSION_TERMINATE
            | METHOD_SESSION_UPSERT_TURN => {
                let priority = if call.method == METHOD_SESSION_TERMINATE {
                    WirePriority::P0
                } else {
                    WirePriority::P1
                };
                match Box::pin(
                    crate::router_helpers::session_commands::run_session_command(
                        &self.subscriptions.next,
                        call.method,
                        params,
                    ),
                )
                .await
                {
                    Ok(res) => self.send_next_ok(&call, priority, &res),
                    Err(err) => self.send_next_err(&call, err, None, priority),
                }
                return;
            }
            METHOD_DOC_OPEN
            | METHOD_DOC_READ
            | METHOD_DOC_EDIT
            | METHOD_DOC_CLOSE
            | METHOD_PLUGIN_INVOKE
            | METHOD_MACHINE_PING
            | METHOD_MACHINE_SAMPLE
            | METHOD_MACHINE_RESTART
            | METHOD_MACHINE_UPGRADE
            | METHOD_SURFACE_UPDATE
            | METHOD_SHARE_PUBLISH => {
                let priority = if call.method == METHOD_DOC_CLOSE {
                    WirePriority::P0
                } else {
                    WirePriority::P1
                };
                match Box::pin(crate::router_helpers::ext_commands::run_ext_ui_command(
                    &self.subscriptions.next,
                    &self.subscriptions.surface,
                    call.method,
                    params,
                ))
                .await
                {
                    Ok(res) => self.send_next_ok(&call, priority, &res),
                    Err(err) => self.send_next_err(&call, err, None, priority),
                }
                return;
            }
            _ => {}
        }
        match call.method {
            METHOD_CLIENT_EXECUTE => {
                let ok_priority = match lane {
                    DispatchLane::Control => WirePriority::P0,
                    DispatchLane::Business => WirePriority::P1,
                };
                let Ok(parsed) = self.parse_rpc_params::<ClientExecuteParams>(&call, params) else {
                    return;
                };
                let next = match authorize_app_server_ui_command(&parsed.command) {
                    Ok(next) => next,
                    Err(err) => {
                        self.finish_rpc::<ClientExecuteResult>(
                            call,
                            RpcReplyPolicy::STANDARD,
                            Err(err),
                        );
                        return;
                    }
                };
                let cmd = to_lody_client_command(parsed.command);
                let (op_label, cmd_ws, cmd_session_id) = extract_client_command_trace_meta(&cmd);
                let ws_eff = call.workspace_id.or(cmd_ws.as_deref());
                let rpc_span = lody_telemetry::tracing::debug_span!(
                    "lody.rpc",
                    conn_id = %self.connection_id,
                    role = self.role.as_str(),
                    req_id = %call.req_id_str,
                    method = call.method,
                    op = %op_label,
                    workspace_id = ws_eff.unwrap_or(""),
                    session_id = cmd_session_id.as_deref().unwrap_or(""),
                );
                let result = async {
                    match cmd {
                        ClientCommand::Extended {
                            namespace,
                            action,
                            payload,
                            ..
                        } if namespace == DESKTOP_WORKSPACE_NAMESPACE => {
                            self.execute_desktop_workspace(&action, next, payload).await
                        }
                        cmd => self.execute_authorized_ui_command(cmd).await,
                    }
                    .map(|reply| ClientExecuteResult {
                        reply: from_lody_client_reply(reply),
                    })
                }
                .instrument(rpc_span)
                .await;
                self.finish_rpc_with_op(
                    RpcCall {
                        workspace_id: ws_eff,
                        ..call
                    },
                    Some(op_label.as_str()),
                    cmd_session_id.as_deref(),
                    RpcReplyPolicy {
                        ok_priority,
                        err_p0_emergency: false,
                        info_summary: None,
                    },
                    result,
                );
            }
            _ => {
                self.finish_unknown_method(call);
            }
        }
    }

    pub(crate) fn init_desktop_window(&self) {
        drop(self.desktop_window());
    }

    pub(crate) fn desktop_window(&self) -> Option<Arc<DesktopWindow>> {
        self.subscriptions
            .open_desktop_window(&self.server.ports.client_port, self.desktop_event_sink())
    }

    async fn execute_authorized_ui_command(&self, cmd: ClientCommand) -> PortResult<ClientReply> {
        let window = self
            .desktop_window()
            .ok_or_else(|| PortError::capability_unavailable(DESKTOP_WORKSPACE_NAMESPACE))?;
        let e2ee_lease_op = match &cmd {
            ClientCommand::E2ee {
                action,
                workspace_id,
                payload,
            } if action.trim().to_ascii_lowercase().starts_with("desktop_") => {
                window.track_e2ee_workspace(workspace_id);
                if action == "desktop_open" {
                    Some((workspace_id.clone(), true, None))
                } else if action == "desktop_close" {
                    Some((
                        workspace_id.clone(),
                        false,
                        payload
                            .get("readerOwner")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned),
                    ))
                } else {
                    None
                }
            }
            _ => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "UiClient is forbidden from non-desktop client/execute command",
                ));
            }
        };
        let reply = self.server.ports.client_port.execute(cmd).await?;
        if let Some((workspace_id, is_open, requested_owner)) = e2ee_lease_op
            && let ClientReply::Json { ref data, .. } = reply
        {
            if is_open {
                if let Some(owner) = data.get("readerOwner").and_then(Value::as_str) {
                    window.record_e2ee_reader(workspace_id, owner.to_owned());
                }
            } else if data.get("closed").and_then(Value::as_bool) != Some(false) {
                window.remove_e2ee_reader(&workspace_id, requested_owner.as_deref());
            }
        }
        Ok(reply)
    }

    /// Runs a `desktopWorkspace` method on this connection's window, opening it on first use.
    async fn execute_desktop_workspace(
        &self,
        action: &str,
        next: Option<DesktopNextAction>,
        payload: Value,
    ) -> PortResult<ClientReply> {
        if action == "scanStableUnsynced" {
            return self.execute_scan_stable_unsynced(payload).await;
        }
        let window = self
            .desktop_window()
            .ok_or_else(|| PortError::capability_unavailable(DESKTOP_WORKSPACE_NAMESPACE))?;
        #[cfg(not(feature = "desktop-next"))]
        if next.is_some() {
            return Err(PortError::capability_unavailable("desktop-next"));
        }
        #[cfg(all(feature = "desktop-next", feature = "connected"))]
        if next == Some(DesktopNextAction::Cloud) {
            let directory = self
                .server
                .next_cloud
                .as_ref()
                .filter(|_| self.role == ClientRole::UiClient)
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::Forbidden, "connected Desktop UI required")
                })?;
            let data = self
                .subscriptions
                .next
                .dispatch_cloud(directory, &window, &self.connection_id, payload)
                .await;
            return Ok(ClientReply::Json {
                schema_version: 1,
                data,
            });
        }
        #[cfg(all(feature = "desktop-next", not(feature = "connected")))]
        if next == Some(DesktopNextAction::Cloud) {
            return Err(PortError::capability_unavailable("connected"));
        }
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

    async fn execute_scan_stable_unsynced(&self, payload: Value) -> PortResult<ClientReply> {
        if self.role != ClientRole::UiClient {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "scanStableUnsynced requires UiClient",
            ));
        }
        let ws = payload
            .get("workspaceId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| lody_engine::stable_unsynced::is_valid_recovery_workspace_id(s))
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "invalid workspaceId"))?
            .to_owned();
        let window = self
            .desktop_window()
            .ok_or_else(|| PortError::capability_unavailable(DESKTOP_WORKSPACE_NAMESPACE))?;
        let user_id = window
            .acting_user_id(&WorkspaceId(ws.clone()))
            .await
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "authentication required"))?;
        let data_dir = self.server.data_dir.clone();
        let report = tokio::task::spawn_blocking(move || {
            lody_engine::stable_unsynced::scan_stable_unsynced(&data_dir, &ws, &user_id)
        })
        .await
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
        let data = serde_json::to_value(report)
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
        Ok(ClientReply::Json {
            schema_version: 1,
            data,
        })
    }

    fn desktop_event_sink(&self) -> DesktopEventSink {
        #[derive(Serialize)]
        struct JsonRpcNotificationRef<'a, P: Serialize> {
            jsonrpc: &'static str,
            method: &'a str,
            params: P,
        }

        #[derive(Serialize)]
        struct DesktopWorkspaceEventParamsRef<'a> {
            channel: &'a str,
            payload: &'a Value,
        }

        let outbound = Arc::clone(&self.outbound);
        let clock = Arc::clone(&self.server.ports.clock);
        let diagnostics = Arc::clone(&self.server.diagnostics);
        let conn_id = self.connection_id.clone();
        Arc::new(move |event| {
            let note = JsonRpcNotificationRef {
                jsonrpc: JSONRPC_VERSION,
                method: METHOD_DESKTOP_WORKSPACE_EVENT,
                params: DesktopWorkspaceEventParamsRef {
                    channel: event.channel.as_str(),
                    payload: &event.payload,
                },
            };
            let Ok(bytes) = serde_json::to_vec(&note) else {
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

    pub(crate) fn parse_rpc_params<T: DeserializeOwned>(
        &self,
        call: &RpcCall<'_>,
        value: Value,
    ) -> Result<T, ()> {
        serde_json::from_value(value).map_err(|err| {
            let msg = format!("invalid params: {err}");
            self.record_rpc_error(
                Some(self.role),
                call.req_id_str,
                call.method,
                call.workspace_id,
                call.start_ms,
                error_codes::INVALID_PARAMS,
                &msg,
            );
            self.send_response(JsonRpcResponse::err(
                call.id.clone(),
                error_codes::INVALID_PARAMS,
                msg,
                None,
            ));
        })
    }

    pub(crate) async fn handle_rpc<P, R, F, Fut>(
        &self,
        call: RpcCall<'_>,
        params: Value,
        policy: RpcReplyPolicy,
        handler: F,
    ) where
        P: DeserializeOwned,
        R: Serialize,
        F: FnOnce(P) -> Fut,
        Fut: std::future::Future<Output = PortResult<R>>,
    {
        let Ok(parsed) = self.parse_rpc_params::<P>(&call, params) else {
            return;
        };
        let res = handler(parsed).await;
        self.finish_rpc(call, policy, res);
    }

    pub(crate) fn finish_rpc<T: Serialize>(
        &self,
        call: RpcCall<'_>,
        policy: RpcReplyPolicy,
        res: PortResult<T>,
    ) {
        self.finish_rpc_with_op(call, None, None, policy, res);
    }

    pub(crate) fn finish_rpc_with_op<T: Serialize>(
        &self,
        call: RpcCall<'_>,
        op: Option<&str>,
        session_id: Option<&str>,
        policy: RpcReplyPolicy,
        res: PortResult<T>,
    ) {
        match res {
            Ok(val) => {
                if let Some(summary) = policy.info_summary {
                    self.record_rpc_info(
                        self.role,
                        call.req_id_str,
                        call.method,
                        call.workspace_id,
                        call.start_ms,
                        summary,
                    );
                } else {
                    self.record_rpc_debug_with_op(
                        self.role,
                        call.req_id_str,
                        call.method,
                        op,
                        call.workspace_id,
                        session_id,
                        call.start_ms,
                    );
                }
                self.send_ok_with_priority(policy.ok_priority, call.id, &val);
            }
            Err(err) => {
                self.record_port_error_with_op(
                    Some(self.role),
                    call.req_id_str,
                    call.method,
                    op,
                    call.workspace_id,
                    session_id,
                    call.start_ms,
                    &err,
                );
                if policy.err_p0_emergency {
                    self.send_port_err_p0(call.id, &err);
                } else {
                    self.send_port_err(call.id, &err);
                }
            }
        }
    }

    pub(crate) fn finish_unknown_method(&self, call: RpcCall<'_>) {
        let role_label = match self.role {
            ClientRole::DesktopHost => "DesktopHost",
            ClientRole::UiClient => "UiClient",
            ClientRole::AgentRunner => "AgentRunner",
        };
        let summary = format!("unknown {role_label} method");
        self.record_rpc_error(
            Some(self.role),
            call.req_id_str,
            call.method,
            call.workspace_id,
            call.start_ms,
            error_codes::METHOD_NOT_FOUND,
            &summary,
        );
        self.send_response(JsonRpcResponse::err(
            call.id,
            error_codes::METHOD_NOT_FOUND,
            format!("unknown {role_label} method '{}'", call.method),
            None,
        ));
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
        self.record_rpc_debug_with_op(role, req_id, method, None, workspace_id, None, start_ms);
    }

    #[allow(clippy::too_many_arguments)]
    fn record_rpc_debug_with_op(
        &self,
        role: ClientRole,
        req_id: &str,
        method: &str,
        op: Option<&str>,
        workspace_id: Option<&str>,
        session_id: Option<&str>,
        start_ms: i64,
    ) {
        let now_ms = self.server.ports.clock.now_epoch_ms().as_i64();
        let duration_ms = elapsed_ms(start_ms, now_ms);
        if duration_ms >= SLOW_RPC_WARN_MS {
            emit_slow_rpc_diagnostic(
                &self.server.diagnostics,
                now_ms,
                &self.connection_id,
                role,
                req_id,
                method,
                op,
                workspace_id,
                session_id,
                duration_ms,
            );
            return;
        }
        lody_telemetry::tracing::debug!(
            conn_id = %self.connection_id,
            role = role.as_str(),
            req_id = %req_id,
            method = %method,
            op = op.unwrap_or(""),
            workspace_id = workspace_id.unwrap_or(""),
            session_id = session_id.unwrap_or(""),
            duration_ms,
            "rpc completed"
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn record_port_error_with_op(
        &self,
        role: Option<ClientRole>,
        req_id: &str,
        method: &str,
        op: Option<&str>,
        workspace_id: Option<&str>,
        session_id: Option<&str>,
        start_ms: i64,
        err: &PortError,
    ) {
        emit_rpc_error_diagnostic_with_op(
            &self.server.diagnostics,
            self.server.ports.clock.as_ref(),
            &self.connection_id,
            role,
            req_id,
            method,
            op,
            workspace_id,
            session_id,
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
        self.outbound.enqueue_json_ok_response(priority, &id, value);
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
