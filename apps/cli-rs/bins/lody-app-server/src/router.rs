use crate::assembly::{
    AgentSubsystemController, METHOD_AGENT_SUBSYSTEM_DISABLE, METHOD_AGENT_SUBSYSTEM_STATUS,
    is_desktop_host_agent_subsystem_method,
};
use crate::auth::{DesktopHostCoordinator, TokenRegistry};
use crate::cas::CasStore;
use crate::diagnostics::{
    DiagnosticTracker, emit_rpc_error_diagnostic, port_error_class, port_error_data,
    rpc_protocol_error_class,
};
use crate::ports::AppServerPorts;
use crate::queue::{
    OutboundEnqueueError, OutboundQueue, OutboundQueueConfig, ReplayRegistry,
    ReplayedLogicalMessage, RetainedReplaySession,
};
pub use crate::router_dispatch::{
    ConnectionDispatchConfig, DEFAULT_DISCONNECT_DRAIN_BUDGET,
    DEFAULT_MAX_IN_FLIGHT_CONTROL_REQUESTS_PER_CONNECTION,
    DEFAULT_MAX_IN_FLIGHT_REQUESTS_PER_CONNECTION,
};
use crate::router_dispatch::{
    ConnectionSubscriptions, DispatchLane, DispatchOutcome, PendingRequestWork,
    ReadySessionContext, is_control_lane_request,
};
use crate::router_helpers::{elapsed_ms, extract_workspace_id, format_request_id};
#[cfg(feature = "desktop-next")]
use lody_app_protocol::next::{Ack, CONTROL_BYTES, CallCancelParams, WatchCloseParams, check_size};
use lody_app_protocol::{
    APP_PROTOCOL_NAME, ClientRole, HandshakePhase, HandshakeState, InitializeParams,
    InitializedNotification, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse,
    METHOD_DAEMON_DEBUG_SNAPSHOT, METHOD_DAEMON_STATUS, METHOD_DAEMON_STOP, METHOD_INITIALIZE,
    METHOD_INITIALIZED, METHOD_INITIALIZED_LEGACY, METHOD_SERVER_SHUTDOWN, ReassembledWireMessage,
    RequestId, RunnerInvocationScope, ServerHandshakeInfo, ServerShutdownParams, WireFrameKind,
    WirePriority, authorize_role_method, error_codes,
};
use lody_app_protocol::{
    METHOD_AGENT_STATUS, METHOD_DOC_READ, METHOD_LEDGER_AUDIT, METHOD_LEDGER_COMPARE,
    METHOD_MACHINE_PING, METHOD_MACHINE_SAMPLE, METHOD_MCP_LIST_TOOLS,
    METHOD_PREVIEW_ENDPOINT_STATUS, METHOD_PROVIDER_PROBE,
};
#[cfg(feature = "desktop-next")]
use lody_app_protocol::{
    METHOD_CALL_CANCEL, METHOD_VIEW_ACK, METHOD_VIEW_READ, METHOD_VIEW_WATCH, METHOD_WATCH_CLOSE,
};
#[cfg(not(feature = "desktop-next"))]
use lody_app_protocol::{METHOD_VIEW_READ, METHOD_VIEW_WATCH};
use lody_ports::{ClockPort, PortError, PortErrorKind};
use lody_runtime::{TaskScope, TaskSpawner};
use lody_telemetry::ErrorClass;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::{Semaphore, watch};
use tokio_util::sync::CancellationToken;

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
    transition_lock: tokio::sync::Mutex<()>,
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
            transition_lock: tokio::sync::Mutex::new(()),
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

    /// Serializes `server/shutdown` busy check + `begin_draining` transition (`C-04`).
    pub async fn lock_shutdown_transition(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.transition_lock.lock().await
    }

    /// Transitions `Serving -> Draining` atomically, writing `drain_state` before notifying
    /// `phase_tx` watchers so `drive_drain_to_stopped` never observes `Idle` (`C-03`).
    pub fn begin_draining(
        &self,
        drain_budget: Duration,
        params: ServerShutdownParams,
        flush_gate: Option<(watch::Receiver<bool>, Arc<OutboundQueue>, String)>,
    ) -> bool {
        let mut drain_guard = self.drain_state.lock();
        let params_for_slot = params.clone();
        let next_drain = match flush_gate {
            Some((flush_rx, outbound, conn_id)) => DrainDriveState::PendingWithFlush {
                flush_rx,
                outbound,
                conn_id,
                drain_budget,
            },
            None => DrainDriveState::PendingTimer { drain_budget },
        };
        let mut modified = false;
        self.phase_tx.send_if_modified(|phase| {
            if matches!(phase, ServerPhase::Serving) {
                *self.params_slot.lock() = Some(params_for_slot);
                *drain_guard = next_drain;
                *phase = ServerPhase::Draining {
                    drain_budget,
                    params,
                };
                modified = true;
                true
            } else {
                false
            }
        });
        modified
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

    /// Waits until `Stopped` has been reached and returns the captured shutdown parameters.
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
    #[cfg(feature = "desktop-next")]
    pub(crate) desktop_next_allowed: bool,
    #[cfg(feature = "desktop-next")]
    pub(crate) desktop_next_cloud_allowed: bool,
    #[cfg(feature = "desktop-next")]
    pub(crate) host_lifecycle: Option<crate::host_lifecycle::HostLifecycle>,
    #[cfg(all(feature = "desktop-next", feature = "connected"))]
    pub(crate) next_cloud: Option<Arc<crate::next::cloud::Directory>>,
    #[cfg(feature = "desktop-next")]
    pub(crate) next_lists: crate::next::ListRegistry,
    #[cfg(feature = "desktop-next")]
    pub(crate) next_pending: Arc<crate::next::NextPendingStore>,
    #[cfg(feature = "desktop-next")]
    pub(crate) cloud_attachments: Option<Arc<dyn lody_ports::CloudAttachmentUploadPort>>,
    pub tokens: Arc<TokenRegistry>,
    pub coordinator: Arc<DesktopHostCoordinator>,
    pub ports: Arc<AppServerPorts>,
    pub agent_subsystem: Arc<AgentSubsystemController>,
    pub cas: Arc<CasStore>,
    pub replays: Arc<ReplayRegistry>,
    pub diagnostics: Arc<DiagnosticTracker>,
    pub outbound_config: OutboundQueueConfig,
    pub dispatch_config: ConnectionDispatchConfig,
    pub cas_bypass_threshold_bytes: usize,
    pub shutdown: ShutdownCoordinator,
    /// In-process `RepoClient` created by assembly; closed during shutdown so the duplex server task exits.
    pub(crate) owned_in_process_repo_client: Option<Arc<loro_repo_client::RepoClient>>,
    /// Owned `LoroEngineHub` created by assembly; suspended during shutdown to release `loro/files.lock`.
    pub(crate) owned_engine_hub: Option<Arc<lody_engine::LoroEngineHub>>,
    /// Process-level storage lease acquired before opening `LoroEngineHub` and SQLite stores.
    /// Kept last so `ports`, `agent_subsystem`, and `owned_engine_hub` drop all storage handles before releasing locks.
    pub storage_lease: Option<Arc<dyn lody_ports::StorageLeasePort>>,
}

pub(crate) async fn shutdown_storage_handles(
    client_port: &dyn lody_client::LodyClientPort,
    owned_in_process_repo_client: Option<&Arc<loro_repo_client::RepoClient>>,
    owned_engine_hub: Option<&Arc<lody_engine::LoroEngineHub>>,
) {
    if let Err(err) = client_port.stop().await {
        lody_telemetry::tracing::debug!(
            error = %err,
            "client_port stop returned error during app-server storage shutdown"
        );
    }
    if let Some(client) = owned_in_process_repo_client
        && let Err(err) = client.close().await
    {
        lody_telemetry::tracing::debug!(
            error = %err,
            "in-process RepoClient close returned error during app-server storage shutdown"
        );
    }
    if let Some(hub) = owned_engine_hub
        && let Err(err) = hub.suspend_storage().await
    {
        lody_telemetry::tracing::warn!(
            error = %err,
            "LoroEngineHub suspend_storage failed during app-server storage shutdown"
        );
    }
}

impl AppServerState {
    /// Stops the client port, closes any assembly-owned in-process `RepoClient`, and suspends
    /// `LoroEngineHub` so `loro/files.lock` and namespace SQLite handles release before locks drop.
    pub async fn shutdown_storage(&self) {
        shutdown_storage_handles(
            self.ports.client_port.as_ref(),
            self.owned_in_process_repo_client.as_ref(),
            self.owned_engine_hub.as_ref(),
        )
        .await;
    }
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

/// Per-connection protocol session enforcing the 3-step handshake, role binding,
/// non-blocking control/reverse-RPC routing, and bounded concurrent request dispatch.
pub struct ConnectionSession {
    pub(crate) server: Arc<AppServerState>,
    connection_id: String,
    connected_at_ms: i64,
    supports_binary: bool,
    handshake: HandshakeState,
    client_instance_id: Option<String>,
    pub(crate) runner_scope: Option<RunnerInvocationScope>,
    desktop_epoch: Option<u64>,
    #[cfg(feature = "desktop-next")]
    next_host: bool,
    doctor_readonly: bool,
    graceful_closed: Arc<AtomicBool>,
    pending_replay: Vec<ReplayedLogicalMessage>,
    outbound: Arc<OutboundQueue>,
    subscriptions: Arc<ConnectionSubscriptions>,
    conn_scope: Option<TaskScope>,
    business_cancel: CancellationToken,
    business_sem: Arc<Semaphore>,
    control_sem: Arc<Semaphore>,
    host_preempted: Option<CancellationToken>,
    ready_ctx: Option<Arc<ReadySessionContext>>,
    disconnected: bool,
    torn_down: bool,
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
        let conn_scope =
            TaskScope::child_from_token(server.shutdown.spawner().token(), "app_server_connection");
        let business_cancel = conn_scope.token().child_token();
        let business_limit = server.dispatch_config.effective_business_limit();
        let control_limit = server.dispatch_config.effective_control_limit();
        Self {
            server,
            connection_id,
            connected_at_ms,
            supports_binary,
            handshake: HandshakeState::new(),
            client_instance_id: None,
            runner_scope: None,
            desktop_epoch: None,
            #[cfg(feature = "desktop-next")]
            next_host: false,
            doctor_readonly: false,
            graceful_closed: Arc::new(AtomicBool::new(false)),
            pending_replay: Vec::new(),
            outbound,
            subscriptions: Arc::new(ConnectionSubscriptions::new()),
            conn_scope: Some(conn_scope),
            business_cancel,
            business_sem: Arc::new(Semaphore::new(business_limit)),
            control_sem: Arc::new(Semaphore::new(control_limit)),
            host_preempted: None,
            ready_ctx: None,
            disconnected: false,
            torn_down: false,
        }
    }

    /// Cancels all in-flight request and forwarder tasks owned by this connection and awaits
    /// their exit within the bounded `disconnect_drain_budget`.
    pub async fn shutdown_in_flight(&mut self) {
        self.business_cancel.cancel();
        self.subscriptions.abort_all();
        if let Some(scope) = self.conn_scope.take() {
            let budget = self.server.dispatch_config.disconnect_drain_budget;
            let report = scope.shutdown(budget).await;
            if !report.completed {
                lody_telemetry::tracing::debug!(
                    conn_id = %self.connection_id,
                    scope = report.scope,
                    "connection in-flight task drain timed out"
                );
            }
        }
    }

    /// Cleans up per-connection subscriptions, cancels any remaining connection-scoped tasks,
    /// and releases any active `DesktopHost` slot.
    pub fn teardown(&mut self) {
        if self.torn_down {
            return;
        }
        self.torn_down = true;
        self.business_cancel.cancel();
        if let Some(scope) = self.conn_scope.as_ref() {
            scope.cancel();
        }
        self.subscriptions.abort_all();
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
        if self.disconnected {
            return;
        }
        self.disconnected = true;
        let now_ms = self.server.ports.clock.now_epoch_ms().as_i64();
        let duration_ms =
            u64::try_from(now_ms.saturating_sub(self.connected_at_ms).max(0)).unwrap_or(0);
        let role = self.handshake.bound_role();
        let graceful_closed = self.graceful_closed.load(Ordering::Acquire);
        let retain_replay = !graceful_closed
            && self.supports_binary
            && role.is_some()
            && self.client_instance_id.is_some()
            && role != Some(ClientRole::DesktopHost);

        if let Some(bound_role) = role {
            lody_telemetry::tracing::info!(
                conn_id = %self.connection_id,
                role = bound_role.as_str(),
                duration_ms,
                graceful = graceful_closed,
                retain_replay,
                "connection disconnected"
            );
            if !graceful_closed && !self.doctor_readonly {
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
                graceful = graceful_closed,
                "unauthenticated connection closed"
            );
        }

        self.pending_replay.clear();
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

    /// Synchronously processes one reassembled 18-byte hybrid wire message in the transport
    /// read loop without ever awaiting business request execution.
    ///
    /// Control frames, reverse-RPC responses, and handshake steps execute inline and serially;
    /// Ready-phase requests are dispatched onto bounded per-connection concurrency slots.
    pub fn dispatch_wire_message(&mut self, msg: ReassembledWireMessage) -> ConnectionDirective {
        match self.prepare_wire_message(msg) {
            DispatchOutcome::Done(directive) => directive,
            DispatchOutcome::AsyncWork(work) => {
                self.spawn_bounded_work(*work);
                ConnectionDirective::Continue
            }
        }
    }

    /// Synchronously processes one inbound JSON-RPC 2.0 text line in the transport read loop
    /// without ever awaiting business request execution.
    pub fn dispatch_text(&mut self, raw: &str) -> ConnectionDirective {
        match self.prepare_text(raw) {
            DispatchOutcome::Done(directive) => directive,
            DispatchOutcome::AsyncWork(work) => {
                self.spawn_bounded_work(*work);
                ConnectionDirective::Continue
            }
        }
    }

    /// Processes one inbound JSON-RPC 2.0 text frame inline (direct test/caller helper).
    pub async fn handle_text(&mut self, raw: &str) -> ConnectionDirective {
        match self.prepare_text(raw) {
            DispatchOutcome::Done(directive) => directive,
            DispatchOutcome::AsyncWork(work) => {
                Box::pin((*work).execute()).await;
                ConnectionDirective::Continue
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn spawn_bounded_work_for_test(&self, work: PendingRequestWork) {
        self.spawn_bounded_work(work);
    }

    fn spawn_bounded_work(&self, work: PendingRequestWork) {
        if self.torn_down || self.disconnected {
            return;
        }
        let (sem, limit) = match work.lane() {
            DispatchLane::Business => (
                &self.business_sem,
                self.server.dispatch_config.effective_business_limit(),
            ),
            DispatchLane::Control => (
                &self.control_sem,
                self.server.dispatch_config.effective_control_limit(),
            ),
        };
        let Ok(permit) = Arc::clone(sem).try_acquire_owned() else {
            work.reject_busy(limit);
            return;
        };
        // A host closing its connection must not cancel a partially completed
        // storage transition or tear down IPC cleanup mid-restart. Keep the
        // same admission permit, but own the transition in the server scope.
        #[cfg(feature = "desktop-next")]
        if let PendingRequestWork::Rpc { method, ctx, .. } = &work
            && ctx.role == ClientRole::DesktopHost
            && lody_app_protocol::is_next_host_method(method)
        {
            let fallback = work.panic_fallback();
            self.server.shutdown.spawner().spawn(async move {
                let _permit = permit;
                run_work_with_panic_fallback(fallback, Box::pin(work.execute())).await;
            });
            return;
        }
        let Some(scope) = self.conn_scope.as_ref() else {
            drop(permit);
            return;
        };
        let lane = work.lane();
        let business_cancel = self.business_cancel.clone();
        let host_preempted = work.context().host_preempted.clone();
        let fallback = work.panic_fallback();
        scope.spawner().spawn(async move {
            let _permit = permit;
            let work_fut = Box::pin(work.execute());
            let exec_fut = async move {
                match (lane, host_preempted) {
                    (DispatchLane::Business, Some(preempted)) => {
                        business_cancel
                            .run_until_cancelled(preempted.run_until_cancelled(work_fut))
                            .await;
                    }
                    (DispatchLane::Business, None) => {
                        business_cancel.run_until_cancelled(work_fut).await;
                    }
                    (DispatchLane::Control, Some(preempted)) => {
                        preempted.run_until_cancelled(work_fut).await;
                    }
                    (DispatchLane::Control, None) => {
                        work_fut.await;
                    }
                }
            };
            run_work_with_panic_fallback(fallback, exec_fut).await;
        });
    }

    fn prepare_wire_message(&mut self, msg: ReassembledWireMessage) -> DispatchOutcome {
        self.outbound.ack_peer_seq(msg.ack_id);
        self.outbound.note_inbound_seq(msg.seq_id);

        match msg.kind {
            WireFrameKind::Ping => {
                self.outbound.enqueue_control_p0(WireFrameKind::Pong, None);
                DispatchOutcome::Done(ConnectionDirective::Continue)
            }
            WireFrameKind::Pong | WireFrameKind::Ack => {
                DispatchOutcome::Done(ConnectionDirective::Continue)
            }
            WireFrameKind::Close => {
                self.graceful_closed.store(true, Ordering::Release);
                self.server.replays.discard(&self.connection_id);
                DispatchOutcome::Done(ConnectionDirective::CloseGracefully)
            }
            WireFrameKind::RpcJson => {
                let Ok(text) = std::str::from_utf8(&msg.payload) else {
                    if !self.handshake.is_ready() {
                        return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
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
                    return DispatchOutcome::Done(ConnectionDirective::Continue);
                };
                self.prepare_text(text)
            }
            WireFrameKind::DocLocalUpdate
            | WireFrameKind::EncryptedAttachmentChunk
            | WireFrameKind::DocOpenSnapshot
            | WireFrameKind::DocRemoteUpdate => {
                let Some(ctx) = self.ready_ctx.as_ref().map(Arc::clone) else {
                    self.send_response_with_priority(
                        WirePriority::P0,
                        JsonRpcResponse::err(
                            RequestId::Number(0),
                            error_codes::NOT_INITIALIZED,
                            "connection handshake incomplete",
                            None,
                        ),
                    );
                    return DispatchOutcome::Done(ConnectionDirective::Continue);
                };
                DispatchOutcome::AsyncWork(Box::new(PendingRequestWork::Binary { ctx, msg }))
            }
        }
    }

    fn prepare_text(&mut self, raw: &str) -> DispatchOutcome {
        let value: Value = match serde_json::from_str(raw) {
            Ok(v) => v,
            Err(_) => {
                if !self.handshake.is_ready() {
                    return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
                }
                self.send_response(JsonRpcResponse::err(
                    RequestId::Number(0),
                    error_codes::PARSE_ERROR,
                    "Parse error",
                    None,
                ));
                return DispatchOutcome::Done(ConnectionDirective::Continue);
            }
        };

        let Some(obj) = value.as_object() else {
            if !self.handshake.is_ready() {
                return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
            }
            self.send_response(JsonRpcResponse::err(
                RequestId::Number(0),
                error_codes::INVALID_REQUEST,
                "Invalid Request",
                None,
            ));
            return DispatchOutcome::Done(ConnectionDirective::Continue);
        };

        let has_id = obj.contains_key("id") && !obj.get("id").is_some_and(Value::is_null);
        let has_method = obj.get("method").and_then(Value::as_str).is_some();

        if has_id && !has_method {
            // Inbound JsonRpcResponse to a Server->Client reverse request: always routed
            // synchronously in the read loop, never gated by request concurrency permits.
            if !self.handshake.is_ready()
                || self.handshake.bound_role() != Some(ClientRole::DesktopHost)
            {
                return DispatchOutcome::Done(ConnectionDirective::Continue);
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
            return DispatchOutcome::Done(ConnectionDirective::Continue);
        }

        if has_method && !has_id {
            let Ok(note) = serde_json::from_value::<JsonRpcNotification>(value) else {
                if !self.handshake.is_ready() {
                    return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
                }
                return DispatchOutcome::Done(ConnectionDirective::Continue);
            };
            return DispatchOutcome::Done(self.handle_notification(note));
        }

        if has_method && has_id {
            let Ok(req) = serde_json::from_value::<JsonRpcRequest>(value) else {
                if !self.handshake.is_ready() {
                    return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
                }
                self.send_response(JsonRpcResponse::err(
                    RequestId::Number(0),
                    error_codes::INVALID_REQUEST,
                    "Invalid Request",
                    None,
                ));
                return DispatchOutcome::Done(ConnectionDirective::Continue);
            };
            return self.prepare_request(req);
        }

        if !self.handshake.is_ready() {
            return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
        }
        self.send_response(JsonRpcResponse::err(
            RequestId::Number(0),
            error_codes::INVALID_REQUEST,
            "Invalid Request",
            None,
        ));
        DispatchOutcome::Done(ConnectionDirective::Continue)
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
                let (active, preemption_notice) =
                    self.server.coordinator.activate_host_with_report(
                        epoch,
                        self.connection_id.clone(),
                        Arc::clone(&self.outbound),
                    );
                self.host_preempted = Some(active.preempted.clone());
                #[cfg(feature = "desktop-next")]
                if self.next_host
                    && let Some(lifecycle) = &self.server.host_lifecycle
                {
                    lifecycle.bind(epoch, &self.server.coordinator);
                }
                #[cfg(all(feature = "desktop-next", feature = "connected"))]
                if let Some(directory) = &self.server.next_cloud {
                    directory.bind_host(epoch, &active.preempted);
                }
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
            let ctx = Arc::new(ReadySessionContext {
                server: Arc::clone(&self.server),
                connection_id: self.connection_id.clone(),
                role,
                runner_scope: self.runner_scope.clone(),
                desktop_epoch: self.desktop_epoch,
                outbound: Arc::clone(&self.outbound),
                graceful_closed: Arc::clone(&self.graceful_closed),
                subscriptions: Arc::clone(&self.subscriptions),
                business_cancel: self.business_cancel.clone(),
                host_preempted: self.host_preempted.clone(),
            });
            if role == ClientRole::UiClient {
                ctx.init_desktop_window();
            }
            self.ready_ctx = Some(ctx);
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
        #[cfg(feature = "desktop-next")]
        if note.method == METHOD_VIEW_ACK
            && let Some(role) = self.handshake.bound_role()
            && authorize_role_method(role, &note.method).is_ok()
            && check_size(&note, CONTROL_BYTES).is_ok()
            && let Some(params) = note.params
            && let Ok(ack) = serde_json::from_value::<Ack>(params)
            && let Err(err) = self.subscriptions.next.ack_canonical(ack)
        {
            lody_telemetry::tracing::debug!(reason = ?err, "canonical view/ack ignored");
        }
        ConnectionDirective::Continue
    }

    fn prepare_request(&mut self, req: JsonRpcRequest) -> DispatchOutcome {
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
                return DispatchOutcome::Done(ConnectionDirective::Continue);
            }

            let Some(params_val) = req.params else {
                return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
            };
            let Ok(init_params) = serde_json::from_value::<InitializeParams>(params_val) else {
                return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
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
                return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
            };

            let is_doctor_readonly = peer.role == ClientRole::DesktopHost
                && init_params
                    .capabilities
                    .iter()
                    .any(|c| c == "doctor-readonly");
            if !matches!(self.server.shutdown.phase(), ServerPhase::Serving) && !is_doctor_readonly
            {
                self.record_rpc_error(
                    Some(peer.role),
                    &req_id_str,
                    METHOD_INITIALIZE,
                    None,
                    req_start_ms,
                    error_codes::BUSY,
                    "server is draining; retry against replacement instance",
                );
                self.send_response_with_priority(
                    WirePriority::P0,
                    JsonRpcResponse::err(
                        req.id,
                        error_codes::BUSY,
                        "server is draining; retry against replacement instance",
                        Some(json!({ "code": "server_draining", "retryable": true })),
                    ),
                );
                return DispatchOutcome::Done(ConnectionDirective::Continue);
            }

            let mut resumed = false;
            #[cfg(feature = "desktop-next")]
            if peer.role != ClientRole::DesktopHost
                && let Some(lifecycle) = &self.server.host_lifecycle
            {
                match lifecycle.admit_observer() {
                    Ok(lease) => {
                        if self.subscriptions.lifecycle_user.set(lease).is_err() {
                            return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
                        }
                    }
                    Err(err) => {
                        return self.reject_port_error_p0(
                            Some(peer.role),
                            &req_id_str,
                            METHOD_INITIALIZE,
                            None,
                            req_start_ms,
                            req.id,
                            &err,
                        );
                    }
                }
            }
            let mut replayed_frames_count = 0u32;
            let mut pending_replay = Vec::new();
            let mut effective_conn_id = self.connection_id.clone();

            if let Some(resume_id) = init_params.resume_connection_id.as_deref() {
                if peer.role == ClientRole::DesktopHost {
                    let err = PortError::new(
                        PortErrorKind::Conflict,
                        "DesktopHost role does not support connection resume",
                    );
                    return self.reject_port_error_p0(
                        Some(peer.role),
                        &req_id_str,
                        METHOD_INITIALIZE,
                        None,
                        req_start_ms,
                        req.id,
                        &err,
                    );
                }
                if !self.supports_binary {
                    let err = PortError::capability_unavailable("raw-pipe-replay");
                    return self.reject_port_error_p0(
                        Some(peer.role),
                        &req_id_str,
                        METHOD_INITIALIZE,
                        None,
                        req_start_ms,
                        req.id,
                        &err,
                    );
                }
                let mut retained = match self.server.replays.take_for_resume(
                    resume_id,
                    peer.role,
                    init_params.client_instance_id.trim(),
                    &peer.runner_scope,
                ) {
                    Ok(slot) => slot,
                    Err(err) => {
                        return self.reject_port_error_p0(
                            Some(peer.role),
                            &req_id_str,
                            METHOD_INITIALIZE,
                            None,
                            req_start_ms,
                            req.id,
                            &err,
                        );
                    }
                };
                let ack = init_params.last_ack_id.unwrap_or(0);
                let messages = match retained.replay.drain_since(ack) {
                    Ok(m) => m,
                    Err(err) => {
                        return self.reject_port_error_p0(
                            Some(peer.role),
                            &req_id_str,
                            METHOD_INITIALIZE,
                            None,
                            req_start_ms,
                            req.id,
                            &err,
                        );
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

            let epoch = if is_doctor_readonly {
                0
            } else {
                self.server.coordinator.allocate_epoch()
            };
            let mut caps = vec![APP_PROTOCOL_NAME.to_string()];
            #[cfg(feature = "desktop-next")]
            let next_host = !is_doctor_readonly
                && peer.role == ClientRole::DesktopHost
                && self.supports_binary
                && self.server.host_lifecycle.is_some()
                && init_params
                    .capabilities
                    .iter()
                    .any(|cap| cap == lody_app_protocol::NEXT_HOST_CAPABILITY);
            #[cfg(feature = "desktop-next")]
            if next_host {
                caps.push(lody_app_protocol::NEXT_HOST_CAPABILITY.to_owned());
            }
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
                    #[cfg(feature = "desktop-next")]
                    if !is_doctor_readonly
                        && peer.role == ClientRole::DesktopHost
                        && let Some(lifecycle) = &self.server.host_lifecycle
                        && !lifecycle.select_mode(next_host)
                    {
                        return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
                    }
                    #[cfg(feature = "desktop-next")]
                    if next_host {
                        self.next_host = true;
                        result.server_instance_id =
                            Some(self.server.agent_subsystem.server_instance_id().to_owned());
                    }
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
                    self.runner_scope = peer.runner_scope;
                    self.pending_replay = pending_replay;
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
                    DispatchOutcome::Done(ConnectionDirective::Continue)
                }
                Err(err) => self.reject_port_error_p0(
                    Some(peer.role),
                    &req_id_str,
                    METHOD_INITIALIZE,
                    None,
                    req_start_ms,
                    req.id,
                    &err,
                ),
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
                return DispatchOutcome::Done(ConnectionDirective::Continue);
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
                return DispatchOutcome::Done(ConnectionDirective::Continue);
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
                    return DispatchOutcome::Done(ConnectionDirective::Continue);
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
                return DispatchOutcome::Done(ConnectionDirective::Continue);
            }

            if !matches!(self.server.shutdown.phase(), ServerPhase::Serving)
                && !is_draining_allowed_method(&method)
            {
                self.record_rpc_error(
                    Some(role),
                    &req_id_str,
                    &method,
                    workspace_id.as_deref(),
                    req_start_ms,
                    error_codes::BUSY,
                    "server is draining; retry against replacement instance",
                );
                self.send_response_with_priority(
                    WirePriority::P0,
                    JsonRpcResponse::err(
                        req.id,
                        error_codes::BUSY,
                        "server is draining; retry against replacement instance",
                        Some(json!({ "code": "server_draining", "retryable": true })),
                    ),
                );
                return DispatchOutcome::Done(ConnectionDirective::Continue);
            }

            if role == ClientRole::DesktopHost && method != METHOD_DAEMON_DEBUG_SNAPSHOT {
                let epoch = self.desktop_epoch.unwrap_or(0);
                if let Err(err) = self
                    .server
                    .coordinator
                    .require_active_host(epoch, &self.connection_id)
                {
                    self.record_port_error(
                        Some(ClientRole::DesktopHost),
                        &req_id_str,
                        &method,
                        workspace_id.as_deref(),
                        req_start_ms,
                        &err,
                    );
                    self.send_port_err_p0(req.id, &err);
                    return DispatchOutcome::Done(ConnectionDirective::Continue);
                }
            }

            let Some(ctx) = self.ready_ctx.as_ref().map(Arc::clone) else {
                return DispatchOutcome::Done(ConnectionDirective::CloseSilently);
            };
            #[cfg(feature = "desktop-next")]
            let (next_cancel, cancel_accepted) = if role == ClientRole::UiClient {
                match method.as_str() {
                    METHOD_VIEW_READ | METHOD_VIEW_WATCH | METHOD_WATCH_CLOSE
                    | METHOD_CALL_CANCEL => {
                        let numeric_id = match &req.id {
                            RequestId::Number(n) => u32::try_from(*n).ok().filter(|&v| v > 0),
                            RequestId::String(_) => None,
                        };
                        let Some(id) = numeric_id else {
                            self.send_response(JsonRpcResponse::err(
                                req.id,
                                error_codes::INVALID_PARAMS,
                                "canonical UI call requires numeric request id in 1..=u32::MAX",
                                Some(json!({ "code": "invalidRequest", "retryable": false })),
                            ));
                            return DispatchOutcome::Done(ConnectionDirective::Continue);
                        };
                        match method.as_str() {
                            METHOD_VIEW_READ => (Some(ctx.subscriptions.register_read(id)), None),
                            METHOD_VIEW_WATCH => (Some(ctx.subscriptions.register_open(id)), None),
                            METHOD_WATCH_CLOSE => {
                                let closed =
                                    serde_json::from_value::<WatchCloseParams>(params_val.clone())
                                        .ok()
                                        .filter(|p| p.validate().is_ok())
                                        .map(|p| ctx.subscriptions.mark_watch_closed(p.watch_id.0));
                                (None, closed)
                            }
                            METHOD_CALL_CANCEL => {
                                let accepted =
                                    serde_json::from_value::<CallCancelParams>(params_val.clone())
                                        .ok()
                                        .filter(|p| p.validate().is_ok())
                                        .map(|p| ctx.subscriptions.mark_read_cancelled(p.id));
                                (None, accepted)
                            }
                            _ => (None, None),
                        }
                    }
                    _ => (None, None),
                }
            } else {
                (None, None)
            };
            let lane = if is_control_lane_request(&method, &params_val) {
                DispatchLane::Control
            } else {
                DispatchLane::Business
            };
            DispatchOutcome::AsyncWork(Box::new(PendingRequestWork::Rpc {
                ctx,
                lane,
                id: req.id,
                req_id_str,
                method,
                params: params_val,
                workspace_id,
                req_start_ms,
                #[cfg(feature = "desktop-next")]
                next_cancel,
                #[cfg(feature = "desktop-next")]
                cancel_accepted,
            }))
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn reject_port_error_p0(
        &self,
        role: Option<ClientRole>,
        req_id: &str,
        method: &str,
        workspace_id: Option<&str>,
        start_ms: i64,
        id: RequestId,
        err: &PortError,
    ) -> DispatchOutcome {
        self.record_port_error(role, req_id, method, workspace_id, start_ms, err);
        self.send_port_err_p0(id, err);
        DispatchOutcome::Done(ConnectionDirective::Continue)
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

impl Drop for ConnectionSession {
    fn drop(&mut self) {
        self.teardown();
    }
}

pub(crate) fn panic_payload_message(payload: &(dyn std::any::Any + Send)) -> &str {
    payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("non-string panic payload")
}

/// Explicitly allowlisted read-only methods. Everything else (writes,
/// `client/execute`, `machine/rpc`, binary frames, unknown methods) fails
/// closed to `Unconfirmed` on panic so clients never auto-resend mutations.
pub(crate) fn is_read_only_method(method: &str) -> bool {
    matches!(
        method,
        METHOD_VIEW_READ
            | METHOD_VIEW_WATCH
            | METHOD_DAEMON_STATUS
            | METHOD_DAEMON_DEBUG_SNAPSHOT
            | METHOD_AGENT_STATUS
            | METHOD_DOC_READ
            | METHOD_LEDGER_AUDIT
            | METHOD_LEDGER_COMPARE
            | METHOD_MACHINE_PING
            | METHOD_MACHINE_SAMPLE
            | METHOD_PROVIDER_PROBE
            | METHOD_PREVIEW_ENDPOINT_STATUS
            | METHOD_MCP_LIST_TOOLS
    )
}

async fn run_work_with_panic_fallback<F>(
    fallback: Option<crate::router_dispatch::RequestPanicFallback>,
    fut: F,
) where
    F: std::future::Future<Output = ()>,
{
    if let Err(payload) =
        futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(fut)).await
    {
        let reason = panic_payload_message(&*payload);
        if let Some(fb) = fallback {
            fb.send(reason);
        } else {
            lody_telemetry::tracing::error!(reason, "request task panicked without reply target");
        }
    }
}

fn is_draining_allowed_method(method: &str) -> bool {
    matches!(
        method,
        METHOD_SERVER_SHUTDOWN
            | METHOD_DAEMON_DEBUG_SNAPSHOT
            | METHOD_DAEMON_STATUS
            | METHOD_AGENT_SUBSYSTEM_STATUS
            | METHOD_DAEMON_STOP
            | METHOD_AGENT_SUBSYSTEM_DISABLE
    )
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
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

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn c03_driver_prewaiting_on_wait_draining_never_observes_idle_drain_state() {
        let coord = Arc::new(ShutdownCoordinator::default());
        let diagnostics = Arc::new(DiagnosticTracker::new(0));
        let clock = Arc::new(SystemClock::new());

        let drv_coord = Arc::clone(&coord);
        let drv_diag = Arc::clone(&diagnostics);
        let drv_clock = Arc::clone(&clock);
        let driver = tokio::spawn(async move {
            if drv_coord.wait_draining().await.is_some() {
                drv_coord
                    .drive_drain_to_stopped(&drv_diag, drv_clock.as_ref())
                    .await;
            }
        });

        tokio::task::yield_now().await;
        let params = ServerShutdownParams {
            reason: ServerShutdownReason::UserExit,
            force: false,
            drain_timeout_ms: Some(50),
        };
        assert!(coord.begin_draining(Duration::from_millis(50), params, None));

        let stopped = tokio::time::timeout(Duration::from_millis(200), coord.wait_stopped())
            .await
            .expect(
                "C-03: pre-waiting driver must see PendingTimer and reach Stopped without hanging",
            );
        assert!(stopped.is_some());
        driver.await.expect("driver join");
    }
}
