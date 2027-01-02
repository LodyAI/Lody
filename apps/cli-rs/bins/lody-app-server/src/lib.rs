#![forbid(unsafe_code)]
#![recursion_limit = "256"]
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::unreachable,
        clippy::todo,
        clippy::unimplemented,
        clippy::indexing_slicing,
        clippy::string_slice,
        clippy::get_unwrap,
        clippy::unwrap_in_result,
        clippy::panic_in_result_fn,
    )
)]

//! Desktop resident app-server transport, three-role isolation, and bidirectional
//! JSON-RPC 2.0 + binary frame router.

pub mod assembly;
pub mod auth;
pub mod cas;
pub mod cli;
#[cfg(feature = "connected")]
mod connected_rpc;
pub mod diagnostics;
#[cfg(feature = "desktop-next")]
mod host_lifecycle;
#[cfg(test)]
#[path = "mock_convex_server.rs"]
mod mock_convex_server;
#[cfg(feature = "desktop-next")]
mod next;
#[cfg(feature = "desktop-next")]
mod next_error_log;
pub mod ports;
pub mod queue;
#[cfg(feature = "connected")]
mod remote_automation_wiring;
pub mod router;
mod router_agent;
mod router_dispatch;
mod router_helpers;
pub mod transport;

/// Compile-time server version string aligned with `CARGO_PKG_VERSION` or optional build env override.
pub const APP_SERVER_VERSION: &str = match option_env!("LODY_APP_SERVER_VERSION") {
    Some(v) if !v.is_empty() => v,
    _ => match option_env!("LODY_VERSION") {
        Some(v) if !v.is_empty() => v,
        _ => env!("CARGO_PKG_VERSION"),
    },
};

use crate::auth::{DesktopHostCoordinator, TokenRegistry};
use crate::cas::CasStore;
use crate::diagnostics::DiagnosticTracker;
use crate::ports::{
    AppServerPorts, DefaultHostControlPort, StubAgentRunnerPort, StubLodyClientPort,
};
use crate::queue::{OutboundQueueConfig, ReplayRegistry};
use crate::router::{AppServerState, ConnectionDispatchConfig, ShutdownCoordinator};
pub use assembly::{
    AgentSubsystemController, AgentSubsystemDisableParams, AgentSubsystemEnableParams,
    AgentSubsystemStatusResult, AgentSubsystemWorkspace, AppServerAssemblyConfig,
    DaemonAgentRunnerPort, DaemonSubsystemConfig, DaemonSubsystemFactory,
    LocalAppServerControlBackend, LocalDaemonSubsystemFactory, METHOD_AGENT_SUBSYSTEM_DISABLE,
    METHOD_AGENT_SUBSYSTEM_ENABLE, METHOD_AGENT_SUBSYSTEM_STATUS, build_assembled_server_state,
    build_client_runtime_with_e2ee,
};
use lody_app_protocol::{
    APP_PROTOCOL_NAME, APP_PROTOCOL_VERSION, CAS_BYPASS_THRESHOLD_BYTES, HandshakeState,
    InitializeParams, InitializeResult, ServerHandshakeInfo,
};
use lody_core::OFFICIAL_CLOUD_SERVER_ID;
use lody_ports::{ClockPort, IdGeneratorPort, PortResult};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// Boot configuration summary for the `lody-app-server` L3 composition root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppServerBootstrap {
    pub protocol_name: &'static str,
    pub protocol_version: u32,
    pub default_server_id: &'static str,
}

impl Default for AppServerBootstrap {
    fn default() -> Self {
        Self {
            protocol_name: APP_PROTOCOL_NAME,
            protocol_version: APP_PROTOCOL_VERSION,
            default_server_id: OFFICIAL_CLOUD_SERVER_ID,
        }
    }
}

/// Validates a handshake request against the server's supported protocol version.
pub fn negotiate_handshake(
    state: &mut HandshakeState,
    request: &InitializeParams,
    connection_epoch: u64,
    connection_id: &str,
) -> PortResult<InitializeResult> {
    state.accept_initialize(
        request,
        ServerHandshakeInfo {
            server_name: "lody-app-server".to_string(),
            server_version: APP_SERVER_VERSION.to_string(),
            connection_epoch,
            assigned_connection_id: connection_id.to_string(),
            capabilities: vec![APP_PROTOCOL_NAME.to_string()],
            bound_scope: None,
        },
    )
}

/// Builds an [`AppServerState`] wired to default stub ports for standalone execution
/// or deterministic integration testing.
pub fn build_default_server_state(
    data_dir: PathBuf,
    host_secret: String,
    startup_runner_token: Option<String>,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
    reverse_rpc_timeout: Duration,
) -> PortResult<Arc<AppServerState>> {
    let client_port = Arc::new(StubLodyClientPort::new(Arc::clone(&clock)));
    let host_control = Arc::new(DefaultHostControlPort::new(
        data_dir.clone(),
        client_port.clone(),
    ));
    let agent_port = Arc::new(StubAgentRunnerPort::new(data_dir.clone()));
    let ports = Arc::new(AppServerPorts {
        client_port,
        host_control,
        agent_port,
        clock,
        ids,
    });
    build_server_state_with_data_dir_and_ports(
        data_dir,
        host_secret,
        startup_runner_token,
        ports,
        reverse_rpc_timeout,
    )
}

/// Builds an [`AppServerState`] with caller-injected [`AppServerPorts`] using an ephemeral CAS dir.
pub fn build_server_state_with_ports(
    host_secret: String,
    startup_runner_token: Option<String>,
    ports: Arc<AppServerPorts>,
    reverse_rpc_timeout: Duration,
) -> PortResult<Arc<AppServerState>> {
    let fallback_dir = std::env::temp_dir().join(format!(
        "lody-app-server-{}",
        ports.ids.next_prefixed("cas")
    ));
    build_server_state_with_data_dir_and_ports(
        fallback_dir,
        host_secret,
        startup_runner_token,
        ports,
        reverse_rpc_timeout,
    )
}

/// Builds an [`AppServerState`] with caller-injected [`AppServerPorts`] and explicit `data_dir`
/// for `0600` CAS storage and `app-server.json` state.
pub fn build_server_state_with_data_dir_and_ports(
    data_dir: PathBuf,
    host_secret: String,
    startup_runner_token: Option<String>,
    ports: Arc<AppServerPorts>,
    reverse_rpc_timeout: Duration,
) -> PortResult<Arc<AppServerState>> {
    let tokens = Arc::new(TokenRegistry::new(host_secret, startup_runner_token)?);
    let coordinator = Arc::new(DesktopHostCoordinator::new(reverse_rpc_timeout));
    let cas = Arc::new(CasStore::new(data_dir.join("cas"))?);
    let replays = Arc::new(ReplayRegistry::default());
    let agent_subsystem = Arc::new(AgentSubsystemController::stub(true));
    let started_at_ms = ports.clock.now_epoch_ms().as_i64();
    let diagnostics = Arc::new(DiagnosticTracker::new(started_at_ms));
    Ok(Arc::new(AppServerState {
        server_name: "lody-app-server".to_string(),
        server_version: APP_SERVER_VERSION.to_string(),
        #[cfg(feature = "desktop-next")]
        next_pending: Arc::new(crate::next::NextPendingStore::new(&data_dir)),
        #[cfg(feature = "desktop-next")]
        cloud_attachments: None,
        data_dir,
        #[cfg(feature = "desktop-next")]
        desktop_next_allowed: false,
        #[cfg(feature = "desktop-next")]
        desktop_next_cloud_allowed: false,
        #[cfg(feature = "desktop-next")]
        host_lifecycle: None,
        #[cfg(all(feature = "desktop-next", feature = "connected"))]
        next_cloud: None,
        #[cfg(feature = "desktop-next")]
        next_lists: Default::default(),
        tokens,
        coordinator,
        ports,
        agent_subsystem,
        cas,
        replays,
        diagnostics,
        outbound_config: OutboundQueueConfig::default(),
        dispatch_config: ConnectionDispatchConfig::default(),
        cas_bypass_threshold_bytes: CAS_BYPASS_THRESHOLD_BYTES,
        shutdown: ShutdownCoordinator::default(),
        owned_in_process_repo_client: None,
        owned_engine_hub: None,
        storage_lease: None,
    }))
}
