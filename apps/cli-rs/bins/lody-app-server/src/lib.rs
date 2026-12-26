#![forbid(unsafe_code)]
#![recursion_limit = "256"]

//! Desktop resident app-server transport, three-role isolation, bidirectional
//! JSON-RPC 2.0 + binary frame router, and schema codegen CLI support.

pub mod assembly;
pub mod auth;
pub mod cas;
pub mod cli;
#[cfg(feature = "connected")]
mod connected_rpc;
#[cfg(feature = "connected")]
mod desktop_rpc_http;
pub mod diagnostics;
pub mod lock;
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
    AssembledLodyClientPort, DaemonAgentRunnerPort, DaemonSubsystemConfig, DaemonSubsystemFactory,
    LocalAppServerControlBackend, LocalDaemonSubsystemFactory, METHOD_AGENT_SUBSYSTEM_DISABLE,
    METHOD_AGENT_SUBSYSTEM_ENABLE, METHOD_AGENT_SUBSYSTEM_STATUS, build_assembled_server_state,
    build_client_runtime_with_e2ee,
};
use lody_app_protocol::{
    APP_PROTOCOL_NAME, APP_PROTOCOL_VERSION, CAS_BYPASS_THRESHOLD_BYTES, HandshakeState,
    InitializeParams, InitializeResult, ServerHandshakeInfo, generate_json_schema_bundle,
    generate_json_schema_document, generate_typescript_bundle, generate_typescript_single_file,
};
use lody_core::OFFICIAL_CLOUD_SERVER_ID;
use lody_ports::{ClockPort, IdGeneratorPort, PortError, PortErrorKind, PortResult};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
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
        data_dir,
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

/// Writes a generated file bundle deterministically to `out_dir`.
pub fn write_generated_bundle(
    out_dir: &Path,
    bundle: &BTreeMap<String, String>,
) -> PortResult<Vec<PathBuf>> {
    fs::create_dir_all(out_dir).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("failed to create output dir {}: {e}", out_dir.display()),
            e,
        )
    })?;
    let mut written = Vec::with_capacity(bundle.len());
    for (rel_path, content) in bundle {
        let dest = out_dir.join(rel_path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                PortError::from_source(
                    PortErrorKind::Internal,
                    format!("failed to create parent dir {}: {e}", parent.display()),
                    e,
                )
            })?;
        }
        fs::write(&dest, content).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to write {}: {e}", dest.display()),
                e,
            )
        })?;
        written.push(dest);
    }
    Ok(written)
}

/// Executes `generate-ts` either writing to `out_dir` or returning single-file TypeScript.
pub fn run_generate_ts(out_dir: Option<&Path>) -> PortResult<String> {
    match out_dir {
        Some(dir) => {
            let bundle = generate_typescript_bundle();
            let paths = write_generated_bundle(dir, &bundle)?;
            Ok(paths
                .into_iter()
                .map(|p| p.display().to_string())
                .collect::<Vec<_>>()
                .join("\n"))
        }
        None => Ok(generate_typescript_single_file()),
    }
}

/// Executes `generate-json-schema` either writing to `out_dir` or returning `protocol.schema.json`.
pub fn run_generate_json_schema(out_dir: Option<&Path>) -> PortResult<String> {
    match out_dir {
        Some(dir) => {
            let bundle = generate_json_schema_bundle();
            let paths = write_generated_bundle(dir, &bundle)?;
            Ok(paths
                .into_iter()
                .map(|p| p.display().to_string())
                .collect::<Vec<_>>()
                .join("\n"))
        }
        None => {
            let doc = generate_json_schema_document();
            serde_json::to_string_pretty(&doc)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
        }
    }
}
