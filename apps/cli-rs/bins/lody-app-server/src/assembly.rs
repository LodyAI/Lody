use crate::auth::{DesktopHostCoordinator, TokenRegistry};
use crate::cas::CasStore;
#[cfg(feature = "connected")]
use crate::connected_rpc::ProfileE2eeCloudRpc;
use crate::diagnostics::DiagnosticTracker;
use crate::ports::{
    AgentRunnerPort, AppServerPorts, DefaultHostControlPort, RemoteDesktopHostBridge,
    is_loopback_host,
};
use crate::queue::{OutboundQueueConfig, ReplayRegistry};
use crate::router::{AppServerState, ShutdownCoordinator};
use async_trait::async_trait;
use lody_agent::SorbetControlPort;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, RemoteE2eeRpcEnvelope, VerifiedPrincipal,
};
use lody_app_protocol::{
    CAS_BYPASS_THRESHOLD_BYTES, FileResolveLocalParams, FileResolveLocalResult, MachineRpcParams,
    MachineRpcResult, McpCallToolParams, McpCallToolResult, McpListToolsParams, McpListToolsResult,
    McpToolDescriptor, PreviewEndpointInfo, PreviewEndpointReportParams,
    PreviewEndpointReportResult, PreviewEndpointRevokeParams, PreviewEndpointRevokeResult,
    PreviewEndpointStatusParams, PreviewEndpointStatusResult, RunnerInvocationScope,
    SessionCallToolParams, SessionCallToolResult,
};
#[cfg(feature = "connected")]
use lody_backend::{E2eeMachineLifecycleController, E2eeWorkspaceAccessProvider};
#[cfg(feature = "connected")]
use lody_client::BlindE2eeBackendFactory;
#[cfg(feature = "connected")]
use lody_client::room_sync::{OwnedEngineRooms, SharedEngineRooms};
use lody_client::{
    AtRestKeyRing, ClientE2eeEngine, ClientHostBridge, E2eeCloudRpcPort, LocalAgentE2eeControlPort,
    LodyClientPort, LodyClientRuntime, LoroE2eeRuntimeEngine,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, E2eeControlPort,
    LodyControlBackend, OFFICIAL_CLOUD_SERVER_ID, ServerId, ServerProfile, StreamsTokenPort,
    WellKnownDiscoveryDoc,
};
use lody_engine::LoroEngineHub;
use lody_engine::e2ee_keyring::{
    HubKeyringAdapter, HubKeyringSigner, HubKeyringState, KeyringOwner,
};
use lody_engine::hub::{AtRestKey, AtRestKeyProvider};
use lody_env::HostEnv;
use lody_ports::{
    BackendPort, BackendProfile, ClockPort, CloudMachineWakeDecision, CloudMachineWakeRequest,
    ControlPlanePort, EntitlementPort, EntitlementStatus, IdGeneratorPort, MachineAccessCheck,
    MachineAccessDecision, MachineId, MachineIdentityPort, PortError, PortErrorKind, PortResult,
    PreviewCandidateRecord, SessionId, StorageLeaseMode, StorageLeasePort, StreamsSyncToken,
    UserId, WorkspaceId,
};
use lody_runtime::{DaemonRuntime, E2eeWorkspaceTrustPort};
use lody_sqlite::{LocalMachineIdentityStore, MachineIdentityConfig};
use loro_e2ee::{
    E2eeBackend, E2eeStore, KeyringError, KeyringSync, LedgerVerifier, NamespaceKeyringState,
    NamespaceWiper, RuntimeError, SqliteE2eeStore,
};
#[cfg(test)]
use loro_repo_client::loro_repo_types::{ClientEnvelope, KeyringSecretEnvelope, ServerMessage};
#[cfg(test)]
use loro_repo_client::{ClientError, RepoTransport};
use loro_repo_client::{ClientOptions, RepoClient};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;

/// `DesktopHost`-exclusive control-plane methods for toggling the local `lody-daemon` subsystem.
pub const METHOD_AGENT_SUBSYSTEM_ENABLE: &str = "agentSubsystem/enable";
pub const METHOD_AGENT_SUBSYSTEM_DISABLE: &str = "agentSubsystem/disable";
pub const METHOD_AGENT_SUBSYSTEM_STATUS: &str = "agentSubsystem/status";

/// Returns `true` when `method` is one of the `DesktopHost`-exclusive `agentSubsystem/*` RPCs.
pub fn is_desktop_host_agent_subsystem_method(method: &str) -> bool {
    matches!(
        method,
        METHOD_AGENT_SUBSYSTEM_ENABLE
            | METHOD_AGENT_SUBSYSTEM_DISABLE
            | METHOD_AGENT_SUBSYSTEM_STATUS
    )
}

/// `agentSubsystem/enable` parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubsystemEnableParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only_offline: Option<bool>,
}

/// `agentSubsystem/disable` parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubsystemDisableParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drain_timeout_ms: Option<u64>,
}

/// Connected workspace entry reported by `agentSubsystem/status` and `agentSubsystem/enable`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubsystemWorkspace {
    pub id: String,
    pub name: String,
}

/// `agentSubsystem/enable`, `agentSubsystem/disable`, and `agentSubsystem/status` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubsystemStatusResult {
    pub enabled: bool,
    pub state: String,
    pub connection_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    pub sorbet_mirror_active: bool,
    pub e2ee_gateway_active: bool,
    #[serde(default)]
    pub cloud_sync_active: bool,
    #[serde(default)]
    pub active_agent_turns: u32,
    #[serde(default)]
    pub connected_workspaces: Vec<AgentSubsystemWorkspace>,
}

/// Running local daemon IPC server embedded inside `lody-app-server`'s `agentSubsystem`.
pub struct EmbeddedDaemonIpcHandle {
    shutdown: tokio_util::sync::CancellationToken,
    task: tokio::task::JoinHandle<PortResult<()>>,
    e2ee_rpc_task: Option<tokio::task::JoinHandle<()>>,
    #[cfg(feature = "connected")]
    remote_automation: Option<Arc<crate::remote_automation_wiring::EmbeddedRemoteAutomationWiring>>,
}

impl EmbeddedDaemonIpcHandle {
    /// Cancels the embedded local daemon IPC server and awaits bounded teardown so
    /// `run/daemon.json` and local sockets are removed cleanly.
    pub async fn shutdown(self, budget: Duration) {
        #[cfg(feature = "connected")]
        crate::remote_automation_wiring::clear_if_some(&self.remote_automation);
        self.shutdown.cancel();
        if let Some(mut rpc_task) = self.e2ee_rpc_task {
            match tokio::time::timeout(budget, &mut rpc_task).await {
                Ok(Ok(())) => {}
                Ok(Err(join_err)) => {
                    lody_telemetry::tracing::warn!(
                        error = %join_err,
                        "embedded daemon E2EE Streams RPC supervisor join error during shutdown"
                    );
                }
                Err(_) => {
                    rpc_task.abort();
                    lody_telemetry::tracing::warn!(
                        budget_ms = budget.as_millis() as u64,
                        "embedded daemon E2EE Streams RPC supervisor shutdown exceeded budget; aborted"
                    );
                }
            }
        }
        let mut task = self.task;
        match tokio::time::timeout(budget, &mut task).await {
            Ok(Ok(Ok(()))) => {}
            Ok(Ok(Err(err))) => {
                lody_telemetry::tracing::warn!(
                    error = %err.message,
                    "embedded daemon local IPC server exited with error during shutdown"
                );
            }
            Ok(Err(join_err)) => {
                lody_telemetry::tracing::warn!(
                    error = %join_err,
                    "embedded daemon local IPC task join error during shutdown"
                );
            }
            Err(_) => {
                task.abort();
                lody_telemetry::tracing::warn!(
                    budget_ms = budget.as_millis() as u64,
                    "embedded daemon local IPC shutdown exceeded budget; aborted"
                );
            }
        }
    }
}

/// Started daemon subsystem returned by [`DaemonSubsystemFactory::start_daemon`].
pub struct StartedDaemonSubsystem {
    pub runtime: Arc<DaemonRuntime>,
    pub sorbet_mirror_active: bool,
    pub cloud_sync_active: Arc<AtomicBool>,
    pub ipc_handle: Option<EmbeddedDaemonIpcHandle>,
    #[cfg(feature = "connected")]
    pub e2ee_bundle: Option<lody::e2ee_wiring::WiredE2eeBundle>,
    #[cfg(feature = "connected")]
    pub convex_control: Option<Arc<lody_backend::ConvexControlBackend>>,
}

struct EnabledDaemon {
    runtime: Option<Arc<DaemonRuntime>>,
    ipc_handle: Option<EmbeddedDaemonIpcHandle>,
    sorbet_mirror_active: bool,
    cloud_sync_active: Arc<AtomicBool>,
    machine_id: Option<String>,
    mcp_dispatcher: Option<Arc<lody_entry::McpDispatcher>>,
    #[cfg(feature = "connected")]
    e2ee_bundle: Option<lody::e2ee_wiring::WiredE2eeBundle>,
    #[cfg(feature = "connected")]
    convex_control: Option<Arc<lody_backend::ConvexControlBackend>>,
}

enum SubsystemState {
    Disabled { closed: bool },
    Enabled(Box<EnabledDaemon>),
    Draining,
}

/// Asynchronous factory building and starting a live [`DaemonRuntime`] instance when
/// `agentSubsystem/enable` is invoked.
#[async_trait]
pub trait DaemonSubsystemFactory: Send + Sync {
    /// Constructs and starts the [`DaemonRuntime`] along with Sorbet store mirroring and local IPC.
    async fn start_daemon(&self) -> PortResult<StartedDaemonSubsystem>;
}

/// Configuration for building a real [`DaemonRuntime`] inside `lody-app-server`.
pub struct DaemonSubsystemConfig {
    pub data_dir: PathBuf,
    pub host_env: Option<HostEnv>,
    pub has_isolated_backend_profile: bool,
    pub clock: Arc<dyn ClockPort>,
    pub ids: Arc<dyn IdGeneratorPort>,
    pub storage_lease_mode: StorageLeaseMode,
    pub use_storage_lease: bool,
    pub in_memory_hub: Option<Arc<LoroEngineHub>>,
    pub sorbet_control: Option<Arc<dyn SorbetControlPort>>,
    pub e2ee_trust: Option<Arc<dyn E2eeWorkspaceTrustPort>>,
    pub e2ee_remote_control_enabled: bool,
    pub enable_local_ipc: bool,
    pub remote_sync: Option<Arc<dyn lody_ports::RemoteSyncBridge>>,
    pub server_profile: Option<ServerProfile>,
    pub host_bridge: Option<Arc<dyn ClientHostBridge>>,
    pub desktop_host_managed: bool,
    pub mirror_workspaces: Vec<WorkspaceId>,
    pub backend: Option<Arc<dyn BackendPort>>,
    #[cfg(feature = "connected")]
    pub convex_control: Option<Arc<lody_backend::ConvexControlBackend>>,
    /// Set when the workspace client shares this daemon's engine, and so owns its cloud remotes.
    #[cfg(feature = "connected")]
    pub engine_rooms: Option<Arc<dyn lody_core::EngineRooms>>,
    /// Pre-acquired storage lease owned by the outer `lody-app-server` process so
    /// `LocalDaemonSubsystemFactory` never re-acquires `storage.lock`.
    /// Declared after `in_memory_hub` so the hub (`loro/files.lock`) drops before the lease.
    pub preacquired_storage_lease: Option<Arc<dyn StorageLeasePort>>,
}

impl DaemonSubsystemConfig {
    /// Creates a production-ready daemon subsystem config rooted at `data_dir`.
    pub fn new(
        data_dir: PathBuf,
        clock: Arc<dyn ClockPort>,
        ids: Arc<dyn IdGeneratorPort>,
    ) -> Self {
        Self {
            data_dir,
            host_env: None,
            has_isolated_backend_profile: false,
            clock,
            ids,
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            use_storage_lease: true,
            in_memory_hub: None,
            sorbet_control: None,
            e2ee_trust: None,
            e2ee_remote_control_enabled: true,
            enable_local_ipc: true,
            remote_sync: None,
            server_profile: None,
            host_bridge: None,
            desktop_host_managed: false,
            mirror_workspaces: Vec::new(),
            backend: None,
            #[cfg(feature = "connected")]
            convex_control: None,
            #[cfg(feature = "connected")]
            engine_rooms: None,
            preacquired_storage_lease: None,
        }
    }
}

#[cfg(feature = "connected")]
fn ca_bundle_from_host_env(host_env: &HostEnv) -> Option<PathBuf> {
    host_env.custom_ca_bundle_path.clone()
}

#[cfg(feature = "connected")]
fn sync_control_backend_credentials(
    convex_control: Option<&Arc<lody_backend::ConvexControlBackend>>,
    creds: Option<lody_backend::CloudCredentials>,
) {
    let Some(ctrl) = convex_control else {
        return;
    };
    if let Err(err) = ctrl.set_cli_credentials(creds) {
        lody_telemetry::tracing::warn!(
            error = %err.message,
            "embedded daemon failed to update control backend CLI credentials"
        );
    }
}

#[cfg(feature = "connected")]
struct DesktopHostCredentialReloader {
    host_bridge: Arc<dyn ClientHostBridge>,
    server_id: ServerId,
    site_origin: String,
    endpoints: lody_backend::CloudAuthEndpoints,
    machine_id: String,
    machine_name: String,
    e2ee_controller: Option<Arc<E2eeMachineLifecycleController>>,
    convex_control: Option<Arc<lody_backend::ConvexControlBackend>>,
}

#[cfg(feature = "connected")]
#[async_trait]
impl lody_backend::InMemoryCredentialReloader for DesktopHostCredentialReloader {
    async fn reload_credentials(
        &self,
        force_refresh: bool,
    ) -> PortResult<Option<lody_backend::CloudCredentials>> {
        let Some((api_key, expected_user_id)) = self
            .host_bridge
            .current_daemon_cli_credential(&self.server_id, &self.site_origin, force_refresh)
            .await?
        else {
            sync_control_backend_credentials(self.convex_control.as_ref(), None);
            return Ok(None);
        };
        let ep = self.endpoints.clone();
        let mid = self.machine_id.clone();
        let mname = self.machine_name.clone();
        let creds = match tokio::task::spawn_blocking(move || {
            lody_backend::validate_in_memory_cli_api_key_blocking(
                &ep,
                &api_key,
                expected_user_id.as_deref(),
                &mid,
                &mname,
            )
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        {
            Ok(creds) => creds,
            Err(err) if err.kind == PortErrorKind::Unauthorized => {
                sync_control_backend_credentials(self.convex_control.as_ref(), None);
                return Err(err);
            }
            Err(err) => return Err(err),
        };
        if let Some(ref ctrl) = self.e2ee_controller {
            // A CLI API key is an action argument, never a Convex bearer JWT.
            ctrl.set_cli_token(Some(creds.token.clone()));
        }
        sync_control_backend_credentials(self.convex_control.as_ref(), Some(creds.clone()));
        Ok(Some(creds))
    }
}

#[cfg(feature = "connected")]
fn resolve_embedded_cloud_profile(config: &DaemonSubsystemConfig) -> Option<ServerProfile> {
    let host_env = config.host_env.as_ref();
    let ca_from_env = host_env.and_then(ca_bundle_from_host_env);

    // In DesktopHost-managed mode, derive profile strictly from Electron's trusted HostEnv
    // overrides and never trust endpoints from a persisted ServerProfile.
    let raw_profile = if config.desktop_host_managed {
        host_env.and_then(build_desktop_host_profile_from_env)
    } else {
        config.server_profile.clone()
    };

    raw_profile.map(|mut profile| {
        if profile
            .network
            .custom_ca_bundle_path
            .as_ref()
            .is_none_or(|p| p.as_os_str().is_empty())
        {
            profile.network.custom_ca_bundle_path = ca_from_env.clone();
        }
        if profile.network.connect_timeout_ms.is_none() {
            profile.network.connect_timeout_ms = Some(10_000);
        }
        profile
    })
}

#[cfg(feature = "connected")]
async fn attach_e2ee_controller_to_bridge(
    bridge: &lody_backend::CloudSyncBridge,
    e2ee_controller: Option<&Arc<E2eeMachineLifecycleController>>,
    cli_token: Option<String>,
) {
    let Some(ctrl) = e2ee_controller else {
        return;
    };
    if let Some(tok) = cli_token {
        // Keep the machine device grant separate from personal Convex authentication.
        ctrl.set_cli_token(Some(tok));
    }
    bridge.set_e2ee_provider(Some(
        Arc::clone(ctrl) as Arc<dyn E2eeWorkspaceAccessProvider>
    ));
    if let Err(err) = ctrl.restore_persisted_workspaces().await {
        lody_telemetry::tracing::warn!(
            error = %err.message,
            "embedded daemon failed to restore persisted E2EE workspaces after cloud attach"
        );
    }
}

#[cfg(feature = "connected")]
pub(crate) async fn resolve_embedded_remote_sync(
    config: &DaemonSubsystemConfig,
    machine_id: &str,
    e2ee_controller: Option<&Arc<E2eeMachineLifecycleController>>,
    remote_automation: Option<&crate::remote_automation_wiring::EmbeddedRemoteAutomationWiring>,
) -> Option<(Arc<lody_backend::CloudSyncBridge>, Option<String>)> {
    let host_env = config.host_env.as_ref();
    let ca_from_env = host_env.and_then(ca_bundle_from_host_env);
    let profile_with_ca = resolve_embedded_cloud_profile(config);

    let is_cloud_platform = host_env
        .is_some_and(|env| env.platform == lody_env::InstallationPlatform::Cloud)
        || profile_with_ca
            .as_ref()
            .is_some_and(|p| p.supports(lody_ports::PlatformCapability::CloudSync));
    if !is_cloud_platform {
        return None;
    }

    // When pinned to an explicit ServerProfile, keep CloudEnvConfig URL overrides empty so
    // CloudSessionConfig::check_profile_env_conflicts never rejects baked-in cloud defaults
    // when running against a self-hosted profile.
    let cloud_env = lody_backend::CloudEnvConfig {
        is_cloud_platform,
        auth_url: if profile_with_ca.is_some() {
            None
        } else {
            host_env.and_then(|env| env.auth_url.clone())
        },
        auth_site_url: if profile_with_ca.is_some() {
            None
        } else {
            host_env.and_then(|env| env.auth_site_url.clone())
        },
        server_url: if profile_with_ca.is_some() {
            None
        } else {
            host_env.and_then(|env| env.server_url.clone())
        },
        loro_streams_ws_enabled: host_env.is_some_and(|env| env.loro_streams_ws_enabled),
        https_proxy: host_env.and_then(|env| env.https_proxy.clone()),
        no_proxy: host_env.map(|env| env.no_proxy.clone()).unwrap_or_default(),
    };

    // In standalone (non-DesktopHost-managed) mode, honor existing disk credentials as before.
    // In DesktopHost-managed mode, NEVER load unverified on-disk credentials.json so another
    // account's CLI credentials on disk can never override the desktop identity.
    if !config.desktop_host_managed {
        if let Some(ref profile) = profile_with_ca {
            if let Ok(Some(bridge)) = lody_backend::CloudSyncBridge::from_profile_and_env(
                profile,
                &cloud_env,
                &config.data_dir,
            ) {
                crate::remote_automation_wiring::configure_embedded_bridge(
                    &bridge,
                    remote_automation,
                );
                let disk_token = lody_backend::load_server_bearer_token(&config.data_dir, profile);
                attach_e2ee_controller_to_bridge(&bridge, e2ee_controller, disk_token).await;
                return Some((bridge, None));
            }
        } else if let Some(bridge) = lody_backend::CloudSyncBridge::from_env_with_ca(
            cloud_env.clone(),
            &config.data_dir,
            ca_from_env.clone(),
        ) {
            crate::remote_automation_wiring::configure_embedded_bridge(&bridge, remote_automation);
            attach_e2ee_controller_to_bridge(&bridge, e2ee_controller, None).await;
            return Some((bridge, None));
        }
    }

    let host_bridge = config.host_bridge.as_ref()?;
    let server_id = profile_with_ca
        .as_ref()
        .map(|p| p.server_id.clone())
        .unwrap_or_else(lody_core::ServerId::official_cloud);

    let endpoints = if let Some(ref profile) = profile_with_ca {
        let site_url = {
            let auth_issuer = profile.discovery.auth_issuer_url.trim();
            if !auth_issuer.is_empty() {
                auth_issuer.to_string()
            } else {
                profile
                    .discovery
                    .site_origin
                    .clone()
                    .unwrap_or_else(|| profile.discovery.control_api_url.clone())
            }
        }
        .trim_end_matches('/')
        .to_string();
        let convex_url = profile
            .discovery
            .control_api_url
            .trim_end_matches('/')
            .to_string();
        lody_backend::CloudAuthEndpoints {
            site_url,
            convex_url,
            network: profile.network.clone(),
            effective_data_dir: config.data_dir.clone(),
            has_isolated_backend_profile: !profile.server_id.is_official_cloud(),
            server_profile: Some(profile.clone()),
        }
    } else {
        let net = lody_ports::BackendNetworkPolicy {
            custom_ca_bundle_path: ca_from_env.clone(),
            https_proxy: cloud_env.https_proxy.clone(),
            no_proxy: cloud_env.no_proxy.clone(),
            connect_timeout_ms: Some(10_000),
        };
        match lody_backend::resolve_cloud_auth_endpoints(
            &config.data_dir,
            &cloud_env,
            None,
            net.clone(),
            net,
        ) {
            Ok(mut ep) => {
                ep.effective_data_dir = config.data_dir.clone();
                ep
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    error = %err.message,
                    "embedded daemon failed to resolve cloud auth endpoints"
                );
                return None;
            }
        }
    };

    let site_origin = lody_backend::canonical_http_origin(&endpoints.site_url)?;
    let machine_name = lody_entry::resolve_local_machine_name(machine_id);

    let mut force_refresh = false;
    let creds = loop {
        let Some((api_key, expected_user_id)) = (match host_bridge
            .current_daemon_cli_credential(&server_id, &site_origin, force_refresh)
            .await
        {
            Ok(cred) => cred,
            Err(err) => {
                lody_telemetry::tracing::debug!(
                    server_id = server_id.as_str(),
                    error = %err.message,
                    "embedded daemon skipped cloud sync bootstrap: host/auth-token unavailable"
                );
                return None;
            }
        }) else {
            sync_control_backend_credentials(config.convex_control.as_ref(), None);
            return None;
        };

        let ep = endpoints.clone();
        let mid = machine_id.to_string();
        let mname = machine_name.clone();
        match tokio::task::spawn_blocking(move || {
            lody_backend::validate_in_memory_cli_api_key_blocking(
                &ep,
                &api_key,
                expected_user_id.as_deref(),
                &mid,
                &mname,
            )
        })
        .await
        {
            Ok(Ok(creds)) => break creds,
            Ok(Err(err)) if err.kind == PortErrorKind::Unauthorized && !force_refresh => {
                lody_telemetry::tracing::info!(
                    error = %err.message,
                    "embedded daemon cached DesktopHost CLI credential rejected; retrying once with force_refresh"
                );
                force_refresh = true;
            }
            Ok(Err(err)) => {
                if err.kind == PortErrorKind::Unauthorized {
                    sync_control_backend_credentials(config.convex_control.as_ref(), None);
                }
                lody_telemetry::tracing::warn!(
                    error = %err.message,
                    "embedded daemon DesktopHost CLI credential validation failed; continuing local-only"
                );
                return None;
            }
            Err(join_err) => {
                lody_telemetry::tracing::warn!(
                    error = %join_err,
                    "embedded daemon CLI credential validation task panicked; continuing local-only"
                );
                return None;
            }
        }
    };

    let confirmed_user_id = creds.user_id.clone();
    let cli_token = Some(creds.token.clone());
    sync_control_backend_credentials(config.convex_control.as_ref(), Some(creds.clone()));
    let session_cfg = if let Some(ref profile) = profile_with_ca {
        match lody_backend::CloudSessionConfig::from_profile_and_credentials(
            profile, &cloud_env, creds,
        ) {
            Ok(cfg) => cfg,
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    error = %err.message,
                    "embedded daemon failed to construct profile cloud session config"
                );
                return None;
            }
        }
    } else {
        lody_backend::CloudSessionConfig::from_env_and_credentials(&cloud_env, creds, ca_from_env)?
    };

    let reloader: Arc<dyn lody_backend::InMemoryCredentialReloader> =
        Arc::new(DesktopHostCredentialReloader {
            host_bridge: Arc::clone(host_bridge),
            server_id,
            site_origin,
            endpoints,
            machine_id: machine_id.to_string(),
            machine_name,
            e2ee_controller: e2ee_controller.cloned(),
            convex_control: config.convex_control.clone(),
        });

    match lody_backend::CloudSyncBridge::from_in_memory_session_with_reloader(
        cloud_env,
        session_cfg,
        profile_with_ca,
        &config.data_dir,
        Some(reloader),
    ) {
        Ok(bridge) => {
            crate::remote_automation_wiring::configure_embedded_bridge(&bridge, remote_automation);
            attach_e2ee_controller_to_bridge(&bridge, e2ee_controller, cli_token).await;
            Some((bridge, confirmed_user_id))
        }
        Err(err) => {
            lody_telemetry::tracing::warn!(
                error = %err.message,
                "embedded daemon failed to construct in-memory CloudSyncBridge"
            );
            None
        }
    }
}

#[cfg(not(feature = "connected"))]
async fn resolve_embedded_remote_sync(
    _config: &DaemonSubsystemConfig,
    _machine_id: &str,
) -> Option<(Arc<dyn lody_ports::RemoteSyncBridge>, Option<String>)> {
    None
}

/// Bounded grace window after local IPC is ready to let fast cloud bootstrap settle
/// before returning from `agentSubsystem/enable`. Stays far below Electron's 15s control timeout
/// so a hanging cloud never stalls local daemon availability.
const EMBEDDED_CLOUD_STARTUP_GRACE: Duration = Duration::from_millis(1_500);

struct EmbeddedDeferredRemoteSyncResolver {
    data_dir: PathBuf,
    host_env: Option<HostEnv>,
    server_profile: Option<ServerProfile>,
    host_bridge: Option<Arc<dyn ClientHostBridge>>,
    desktop_host_managed: bool,
    #[cfg(feature = "connected")]
    e2ee_controller: Option<Arc<E2eeMachineLifecycleController>>,
    #[cfg(feature = "connected")]
    convex_control: Option<Arc<lody_backend::ConvexControlBackend>>,
    #[cfg(feature = "connected")]
    engine_rooms: Arc<dyn lody_core::EngineRooms>,
    #[cfg(feature = "connected")]
    remote_automation: Option<Arc<crate::remote_automation_wiring::EmbeddedRemoteAutomationWiring>>,
}

impl lody_entry::DeferredRemoteSyncResolver for EmbeddedDeferredRemoteSyncResolver {
    fn resolve(
        &self,
        machine_id: String,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Option<(Arc<dyn lody_ports::RemoteSyncBridge>, Option<String>)>,
                > + Send
                + '_,
        >,
    > {
        Box::pin(async move {
            let cfg = DaemonSubsystemConfig {
                data_dir: self.data_dir.clone(),
                host_env: self.host_env.clone(),
                has_isolated_backend_profile: false,
                clock: Arc::new(lody_runtime::SystemClock::new()),
                ids: Arc::new(lody_ports::SequentialIdGenerator::new(1)),
                backend: None,
                #[cfg(feature = "connected")]
                convex_control: self.convex_control.clone(),
                #[cfg(feature = "connected")]
                engine_rooms: None,
                server_profile: self.server_profile.clone(),
                host_bridge: self.host_bridge.clone(),
                desktop_host_managed: self.desktop_host_managed,
                storage_lease_mode: StorageLeaseMode::OnlineHost,
                use_storage_lease: false,
                preacquired_storage_lease: None,
                in_memory_hub: None,
                sorbet_control: None,
                e2ee_trust: None,
                e2ee_remote_control_enabled: false,
                mirror_workspaces: Vec::new(),
                enable_local_ipc: true,
                remote_sync: None,
            };
            #[cfg(feature = "connected")]
            {
                let (bridge, user_id) = resolve_embedded_remote_sync(
                    &cfg,
                    &machine_id,
                    self.e2ee_controller.as_ref(),
                    self.remote_automation.as_deref(),
                )
                .await?;
                Some((bridge.with_rooms(Arc::clone(&self.engine_rooms)), user_id))
            }
            #[cfg(not(feature = "connected"))]
            {
                resolve_embedded_remote_sync(&cfg, &machine_id).await
            }
        })
    }
}

/// Default [`DaemonSubsystemFactory`] assembling real `DaemonRuntime`, `LoroEngineHub`,
/// SQLite stores, `E2eeRemoteRpcGateway`, `sorbet/*` bridge, local daemon IPC, and
/// `DaemonStoreMirrorSink`.
pub struct LocalDaemonSubsystemFactory {
    config: DaemonSubsystemConfig,
}

impl LocalDaemonSubsystemFactory {
    /// Creates a new factory from `config`.
    pub fn new(config: DaemonSubsystemConfig) -> Self {
        Self { config }
    }
}

#[async_trait]
impl DaemonSubsystemFactory for LocalDaemonSubsystemFactory {
    async fn start_daemon(&self) -> PortResult<StartedDaemonSubsystem> {
        let effective_server_profile = self.config.server_profile.clone();
        let effective_has_isolated = self.config.has_isolated_backend_profile;
        let effective_backend = self.config.backend.clone();
        #[cfg(feature = "connected")]
        let effective_convex_control = self.config.convex_control.clone();
        let mut cfg = lody_entry::DaemonHostConfig::new(
            self.config.data_dir.clone(),
            Arc::clone(&self.config.clock),
            Arc::clone(&self.config.ids),
        );
        cfg.host_env = self.config.host_env.clone();
        cfg.has_isolated_backend_profile = effective_has_isolated;
        cfg.backend = effective_backend.clone();
        cfg.storage_lease_mode = self.config.storage_lease_mode;
        cfg.use_storage_lease = self.config.use_storage_lease;
        cfg.preacquired_storage_lease = self.config.preacquired_storage_lease.clone();
        cfg.default_cwd = None;
        cfg.enable_mcp_stdio_mount = false;
        cfg.launch_mode = Some("electron".to_string());

        #[cfg(feature = "connected")]
        let wired_e2ee = if self.config.e2ee_trust.is_none() {
            let profile_lookup_cfg = make_profile_lookup_config(
                &self.config,
                effective_server_profile.clone(),
                effective_has_isolated,
            );
            if let Some(cloud_profile) = resolve_embedded_cloud_profile(&profile_lookup_cfg)
                .filter(|p| p.supports(lody_ports::PlatformCapability::CloudSync))
            {
                let data_dir_str = self.config.data_dir.to_string_lossy().into_owned();
                let host_env = match self.config.host_env.clone() {
                    Some(env) => env,
                    None => HostEnv::from_lookup(|key| {
                        (key == "LODY_DATA_DIR").then(|| data_dir_str.clone())
                    })
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e))?,
                };
                let is_default_data_dir = !self.config.has_isolated_backend_profile
                    && self.config.data_dir == host_env.data_dir;
                let identity_store = LocalMachineIdentityStore::new(MachineIdentityConfig {
                    data_dir: self.config.data_dir.clone(),
                    is_default_data_dir,
                    namespace: host_env.platform.namespace().to_string(),
                    user_identity: host_env.user_identity.clone(),
                    state_anchor_dir: host_env.state_anchor_dir.clone(),
                    platform: HostEnv::os_platform_tag(),
                })
                .with_clock(Arc::clone(&self.config.clock));
                let machine_id = identity_store.get_or_create_machine_id()?;
                // Keep the embedded daemon's machine E2EE state out of `<data_dir>/e2ee/`
                // when DesktopHost-managed so an existing old-mode TS CLI daemon directory
                // is never flagged `local_data_incompatible` or overwritten (switching back
                // to old mode must continue to work).
                let e2ee_data_dir = if self.config.desktop_host_managed {
                    let dir = self.config.data_dir.join("app-server-machine-e2ee");
                    std::fs::create_dir_all(&dir).map_err(|e| {
                        PortError::new(
                            PortErrorKind::Internal,
                            format!("create app-server machine E2EE dir {}: {e}", dir.display()),
                        )
                    })?;
                    dir
                } else {
                    self.config.data_dir.clone()
                };
                Some(
                    lody::e2ee_wiring::WiredE2eeBundle::prepare_with_profile_and_token(
                        &host_env,
                        &e2ee_data_dir,
                        machine_id.0,
                        cloud_profile,
                        None,
                        Arc::clone(&self.config.clock),
                    )?,
                )
            } else {
                None
            }
        } else {
            None
        };

        #[cfg(feature = "connected")]
        let effective_e2ee_trust = self
            .config
            .e2ee_trust
            .clone()
            .or_else(|| wired_e2ee.as_ref().map(|b| Arc::clone(&b.trust)));
        #[cfg(not(feature = "connected"))]
        let effective_e2ee_trust = self.config.e2ee_trust.clone();

        #[cfg(feature = "connected")]
        let effective_e2ee_remote_control =
            self.config.e2ee_remote_control_enabled || wired_e2ee.is_some();
        #[cfg(not(feature = "connected"))]
        let effective_e2ee_remote_control = self.config.e2ee_remote_control_enabled;

        let host = lody_entry::open_standard_daemon_host!(
            config: cfg,
            in_memory_hub: self.config.in_memory_hub.clone(),
            sorbet_control: self.config.sorbet_control.clone(),
            e2ee_trust: effective_e2ee_trust,
            e2ee_remote_control_enabled: effective_e2ee_remote_control,
        )?;
        let (_machine_id, runtime, _service, engine_hub) = host.into_parts();

        #[cfg(feature = "connected")]
        if let Some(ref bundle) = wired_e2ee
            && let Err(err) = bundle
                .bind_and_restore(&runtime, Arc::clone(&engine_hub), None)
                .await
        {
            runtime.shutdown().await;
            return Err(err);
        }

        for ws in &self.config.mirror_workspaces {
            runtime.store_mirror_sink().register_workspace(ws.clone());
        }

        let sorbet_mirror_active = match runtime.start_sorbet_store_mirror().await {
            Ok(()) => true,
            Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => false,
            Err(err) => {
                runtime.shutdown().await;
                return Err(err);
            }
        };
        runtime.start_managed_runtime_updates();
        runtime.start_sqlite_repo_maintenance(self.config.data_dir.clone());

        let cloud_sync_active = Arc::new(AtomicBool::new(false));
        let ipc_handle = if self.config.enable_local_ipc {
            let data_dir = self.config.data_dir.clone();
            let home_dir = self
                .config
                .host_env
                .as_ref()
                .and_then(|env| env.home_dir.clone())
                .unwrap_or_else(|| data_dir.clone());
            let namespace = self
                .config
                .host_env
                .as_ref()
                .map(|env| env.platform.namespace().to_string())
                .unwrap_or_else(|| "lody".to_string());
            let enable_mcp_http = self
                .config
                .host_env
                .as_ref()
                .is_none_or(|env| !env.mcp_http_disabled);
            let service = Arc::clone(&runtime) as Arc<dyn ApplicationService>;
            #[cfg(feature = "connected")]
            let remote_automation = {
                let usage_rt = Arc::downgrade(&runtime);
                Some(Arc::new(
                    crate::remote_automation_wiring::EmbeddedRemoteAutomationWiring::new(
                        Arc::downgrade(&service),
                    )
                    .with_workspace_online_hook(Arc::new(move |ws| {
                        if let Some(rt) = usage_rt.upgrade() {
                            rt.flush_workspace_usage(&ws);
                        }
                    })),
                ))
            };
            let data_plane = Some(Arc::clone(&engine_hub) as Arc<dyn lody_app::DataPlaneSyncPort>);
            let (remote_sync, deferred_remote_sync) = match self.config.remote_sync.clone() {
                Some(bridge) => (Some(bridge), None),
                None => {
                    let resolver: Arc<dyn lody_entry::DeferredRemoteSyncResolver> =
                        Arc::new(EmbeddedDeferredRemoteSyncResolver {
                            data_dir: self.config.data_dir.clone(),
                            host_env: self.config.host_env.clone(),
                            server_profile: effective_server_profile.clone(),
                            host_bridge: self.config.host_bridge.clone(),
                            desktop_host_managed: self.config.desktop_host_managed,
                            #[cfg(feature = "connected")]
                            e2ee_controller: wired_e2ee.as_ref().map(|b| Arc::clone(&b.controller)),
                            #[cfg(feature = "connected")]
                            convex_control: effective_convex_control.clone(),
                            #[cfg(feature = "connected")]
                            engine_rooms: self.config.engine_rooms.clone().unwrap_or_else(|| {
                                let client = engine_hub
                                    .engine()
                                    .connect_in_process(ClientOptions::default());
                                let hub = Arc::clone(&engine_hub);
                                Arc::new(OwnedEngineRooms::new(client, move |ws| {
                                    hub.workspace_security_mode(ws)
                                }))
                            }),
                            #[cfg(feature = "connected")]
                            remote_automation: remote_automation.clone(),
                        });
                    (None, Some(resolver))
                }
            };
            let ipc_shutdown = tokio_util::sync::CancellationToken::new();
            #[cfg(feature = "connected")]
            let e2ee_rpc_task = match wired_e2ee.as_ref() {
                Some(bundle) => match bundle.start_streams_rpc_supervisor(
                    Arc::clone(&runtime),
                    lody_backend::E2eeRpcLiveMode::Sse,
                    ipc_shutdown.child_token(),
                ) {
                    Ok(handle) => Some(handle),
                    Err(err) => {
                        ipc_shutdown.cancel();
                        runtime.shutdown().await;
                        return Err(err);
                    }
                },
                None => None,
            };
            #[cfg(not(feature = "connected"))]
            let e2ee_rpc_task: Option<tokio::task::JoinHandle<()>> = None;
            let (ready_tx, mut ready_rx) = tokio::sync::watch::channel(false);
            let (cloud_settled_tx, mut cloud_settled_rx) = tokio::sync::watch::channel(false);
            let options = lody_entry::LocalDaemonOptions {
                exit_on_stdin_eof: false,
                shutdown_budget: Some(Duration::from_secs(3)),
                external_shutdown: Some(ipc_shutdown.clone()),
                skip_data_dir_lock: true,
                skip_signal_handlers: true,
                ready_tx: Some(ready_tx),
                desktop_host_managed: self.config.desktop_host_managed,
                authenticated_user_id: None,
                deferred_remote_sync,
                cloud_sync_active_flag: Some(Arc::clone(&cloud_sync_active)),
                cloud_sync_settled_tx: Some(cloud_settled_tx),
            };
            runtime.tonbo_hold().mark_activity("daemon-start");
            let mut task = tokio::spawn(async move {
                Box::pin(lody_entry::serve_local_daemon(
                    &data_dir,
                    &home_dir,
                    &namespace,
                    crate::APP_SERVER_VERSION,
                    enable_mcp_http,
                    service,
                    data_plane,
                    remote_sync,
                    options,
                ))
                .await
            });

            enum ReadyOutcome {
                Ready,
                ChannelClosed,
                ExitedEarly(PortError),
            }
            let outcome = tokio::select! {
                changed = async { ready_rx.wait_for(|ready| *ready).await.is_ok() } => {
                    if changed {
                        ReadyOutcome::Ready
                    } else {
                        ReadyOutcome::ChannelClosed
                    }
                }
                finished = &mut task => {
                    let err = match finished {
                        Ok(Err(err)) => err,
                        Ok(Ok(())) => PortError::new(
                            PortErrorKind::Unavailable,
                            "embedded daemon local IPC server exited before becoming ready",
                        ),
                        Err(join_err) => PortError::new(
                            PortErrorKind::Internal,
                            format!("embedded daemon local IPC task panicked: {join_err}"),
                        ),
                    };
                    ReadyOutcome::ExitedEarly(err)
                }
            };
            match outcome {
                ReadyOutcome::Ready => {
                    // Local IPC is already up; give fast cloud attach a short bounded grace so
                    // healthy startups report online immediately without letting a hanging cloud
                    // stall enable().
                    if tokio::time::timeout(
                        EMBEDDED_CLOUD_STARTUP_GRACE,
                        cloud_settled_rx.wait_for(|settled| *settled),
                    )
                    .await
                    .is_err()
                    {
                        lody_telemetry::tracing::debug!(
                            "embedded daemon cloud sync still attaching in background after startup grace"
                        );
                    }
                }
                ReadyOutcome::ExitedEarly(err) => {
                    #[cfg(feature = "connected")]
                    crate::remote_automation_wiring::clear_if_some(&remote_automation);
                    ipc_shutdown.cancel();
                    if let Some(rpc) = e2ee_rpc_task {
                        rpc.abort();
                    }
                    runtime.shutdown().await;
                    return Err(err);
                }
                ReadyOutcome::ChannelClosed => {
                    let err = match (&mut task).await {
                        Ok(Err(err)) => err,
                        Ok(Ok(())) => PortError::new(
                            PortErrorKind::Unavailable,
                            "embedded daemon local IPC server exited before becoming ready",
                        ),
                        Err(join_err) => PortError::new(
                            PortErrorKind::Internal,
                            format!("embedded daemon local IPC task panicked: {join_err}"),
                        ),
                    };
                    #[cfg(feature = "connected")]
                    crate::remote_automation_wiring::clear_if_some(&remote_automation);
                    ipc_shutdown.cancel();
                    if let Some(rpc) = e2ee_rpc_task {
                        rpc.abort();
                    }
                    runtime.shutdown().await;
                    return Err(err);
                }
            }
            Some(EmbeddedDaemonIpcHandle {
                shutdown: ipc_shutdown,
                task,
                e2ee_rpc_task,
                #[cfg(feature = "connected")]
                remote_automation,
            })
        } else {
            None
        };

        Ok(StartedDaemonSubsystem {
            runtime,
            sorbet_mirror_active,
            cloud_sync_active,
            ipc_handle,
            #[cfg(feature = "connected")]
            e2ee_bundle: wired_e2ee,
            #[cfg(feature = "connected")]
            convex_control: effective_convex_control,
        })
    }
}

/// Manages in-place enable/disable/status transitions of the `lody-daemon` subsystem
/// (`Run local agent` switch) without interrupting `UiClient` sync or browsing.
pub struct AgentSubsystemController {
    state: RwLock<SubsystemState>,
    factory: Option<Arc<dyn DaemonSubsystemFactory>>,
    transition_lock: AsyncMutex<()>,
    closed: AtomicBool,
    test_active_turns: AtomicU32,
}

impl AgentSubsystemController {
    /// Creates a stub controller for lightweight port-injected servers without a full `DaemonRuntime`.
    pub fn stub(initial_enabled: bool) -> Self {
        let initial_state = if initial_enabled {
            SubsystemState::Enabled(Box::new(EnabledDaemon {
                runtime: None,
                ipc_handle: None,
                sorbet_mirror_active: false,
                cloud_sync_active: Arc::new(AtomicBool::new(false)),
                machine_id: None,
                mcp_dispatcher: None,
                #[cfg(feature = "connected")]
                e2ee_bundle: None,
                #[cfg(feature = "connected")]
                convex_control: None,
            }))
        } else {
            SubsystemState::Disabled { closed: false }
        };
        Self {
            state: RwLock::new(initial_state),
            factory: None,
            transition_lock: AsyncMutex::new(()),
            closed: AtomicBool::new(false),
            test_active_turns: AtomicU32::new(0),
        }
    }

    /// Creates a controller backed by `factory` in disabled state until `enable` is invoked.
    pub fn with_factory(factory: Arc<dyn DaemonSubsystemFactory>) -> Self {
        Self {
            state: RwLock::new(SubsystemState::Disabled { closed: false }),
            factory: Some(factory),
            transition_lock: AsyncMutex::new(()),
            closed: AtomicBool::new(false),
            test_active_turns: AtomicU32::new(0),
        }
    }

    /// Sets an explicit active-turn count for deterministic shutdown/busy E2E verification.
    #[doc(hidden)]
    pub fn set_test_active_agent_turns(&self, count: u32) {
        self.test_active_turns.store(count, Ordering::SeqCst);
    }

    /// Returns the live number of running agent turns across `DaemonRuntime` and any test override.
    pub async fn active_agent_turns(&self) -> u32 {
        let runtime_turns = match self.active_runtime() {
            Some(runtime) => runtime.active_agent_turns().await,
            None => 0,
        };
        runtime_turns.saturating_add(self.test_active_turns.load(Ordering::SeqCst))
    }

    /// Returns `true` when `agentSubsystem` is currently enabled.
    pub fn is_enabled(&self) -> bool {
        matches!(&*self.state.read(), SubsystemState::Enabled(_))
    }

    /// Returns the active [`DaemonRuntime`] if enabled and backed by a live daemon factory.
    pub fn active_runtime(&self) -> Option<Arc<DaemonRuntime>> {
        match &*self.state.read() {
            SubsystemState::Enabled(entry) => entry.runtime.as_ref().map(Arc::clone),
            SubsystemState::Disabled { .. } | SubsystemState::Draining => None,
        }
    }

    fn active_machine_id(&self) -> Option<String> {
        match &*self.state.read() {
            SubsystemState::Enabled(entry) => entry.machine_id.clone(),
            SubsystemState::Disabled { .. } | SubsystemState::Draining => None,
        }
    }

    fn active_mcp_dispatcher(&self) -> Option<(Arc<lody_entry::McpDispatcher>, String)> {
        match &*self.state.read() {
            SubsystemState::Enabled(entry) => entry.mcp_dispatcher.as_ref().map(|d| {
                (
                    Arc::clone(d),
                    entry
                        .machine_id
                        .clone()
                        .unwrap_or_else(|| "local".to_string()),
                )
            }),
            SubsystemState::Disabled { .. } | SubsystemState::Draining => None,
        }
    }

    fn is_closed_under_lock(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
            || matches!(
                &*self.state.read(),
                SubsystemState::Disabled { closed: true }
            )
    }

    /// Enables the local `lody-daemon` subsystem in-place (idempotent if already enabled).
    pub async fn enable(
        &self,
        _params: AgentSubsystemEnableParams,
        epoch: u64,
    ) -> PortResult<AgentSubsystemStatusResult> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is closed for server shutdown",
            ));
        }
        let _guard = self.transition_lock.lock().await;
        if self.is_closed_under_lock() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is closed for server shutdown",
            ));
        }
        if self.is_enabled() {
            let active_turns = self.active_agent_turns().await;
            return self.status_snapshot(epoch, active_turns);
        }

        let entry = match &self.factory {
            Some(factory) => {
                let StartedDaemonSubsystem {
                    runtime,
                    sorbet_mirror_active,
                    cloud_sync_active,
                    ipc_handle,
                    #[cfg(feature = "connected")]
                    e2ee_bundle,
                    #[cfg(feature = "connected")]
                    convex_control,
                } = factory.start_daemon().await?;
                if self.is_closed_under_lock() {
                    if let Some(ipc) = ipc_handle {
                        ipc.shutdown(Duration::from_secs(3)).await;
                    }
                    runtime.shutdown().await;
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "agentSubsystem closed while starting daemon",
                    ));
                }
                let machine_id = runtime
                    .query_async(
                        &VerifiedPrincipal::LocalHost {
                            caller_pid: None,
                            account_id: None,
                        },
                        AppQuery::DaemonStatus,
                    )
                    .await
                    .ok()
                    .and_then(|resp| match resp {
                        AppResponse::DaemonStatus(view) => Some(view.machine_id.0),
                        _ => None,
                    });
                let mcp_dispatcher = Some(Arc::new(lody_entry::McpDispatcher::new(
                    Arc::clone(&runtime) as Arc<dyn ApplicationService>,
                    crate::APP_SERVER_VERSION,
                )));
                EnabledDaemon {
                    runtime: Some(runtime),
                    ipc_handle,
                    sorbet_mirror_active,
                    cloud_sync_active,
                    machine_id,
                    mcp_dispatcher,
                    #[cfg(feature = "connected")]
                    e2ee_bundle,
                    #[cfg(feature = "connected")]
                    convex_control,
                }
            }
            None => EnabledDaemon {
                runtime: None,
                ipc_handle: None,
                sorbet_mirror_active: false,
                cloud_sync_active: Arc::new(AtomicBool::new(false)),
                machine_id: None,
                mcp_dispatcher: None,
                #[cfg(feature = "connected")]
                e2ee_bundle: None,
                #[cfg(feature = "connected")]
                convex_control: None,
            },
        };

        *self.state.write() = SubsystemState::Enabled(Box::new(entry));
        let active_turns = self.active_agent_turns().await;
        self.status_snapshot(epoch, active_turns)
    }

    /// Disables and drains the local `lody-daemon` subsystem in-place without affecting `UiClient`.
    pub async fn disable(
        &self,
        _params: AgentSubsystemDisableParams,
        epoch: u64,
    ) -> PortResult<AgentSubsystemStatusResult> {
        let _guard = self.transition_lock.lock().await;
        self.disable_locked(false).await;
        let active_turns = self.active_agent_turns().await;
        self.status_snapshot(epoch, active_turns)
    }

    async fn disable_locked(&self, mark_closed: bool) {
        let previous = {
            let mut state_guard = self.state.write();
            match std::mem::replace(&mut *state_guard, SubsystemState::Draining) {
                SubsystemState::Enabled(entry) => Some(entry),
                SubsystemState::Disabled { .. } | SubsystemState::Draining => None,
            }
        };
        if let Some(entry) = previous {
            if let Some(ipc_handle) = entry.ipc_handle {
                ipc_handle.shutdown(Duration::from_secs(3)).await;
            }
            if let Some(runtime) = entry.runtime {
                runtime.shutdown().await;
            }
            #[cfg(feature = "connected")]
            sync_control_backend_credentials(entry.convex_control.as_ref(), None);
        }
        let closed_final = mark_closed || self.closed.load(Ordering::SeqCst);
        *self.state.write() = SubsystemState::Disabled {
            closed: closed_final,
        };
    }

    /// Queries the current `agentSubsystem` status.
    pub async fn status(&self, epoch: u64) -> PortResult<AgentSubsystemStatusResult> {
        let active_turns = self.active_agent_turns().await;
        self.status_snapshot(epoch, active_turns)
    }

    /// Executes a signed T10 `RemoteE2eeRpcEnvelope` (`sorbet/*` + `rpc-secret v2`) through the
    /// active `DaemonRuntime`'s `E2eeRemoteRpcGateway`.
    pub async fn execute_remote_e2ee_rpc(
        &self,
        envelope: RemoteE2eeRpcEnvelope,
    ) -> PortResult<Value> {
        let runtime = self.active_runtime().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is disabled; local daemon unavailable for remote E2EE RPC",
            )
        })?;
        runtime.execute_remote_e2ee_rpc_async(envelope).await
    }

    /// Shuts down any active `DaemonRuntime` cleanly during server teardown and marks the
    /// subsystem terminally closed so queued `enable` calls cannot start a new daemon (`C-05`).
    pub async fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let _guard = self.transition_lock.lock().await;
        self.disable_locked(true).await;
    }

    fn status_snapshot(
        &self,
        epoch: u64,
        active_agent_turns: u32,
    ) -> PortResult<AgentSubsystemStatusResult> {
        let guard = self.state.read();
        let (
            enabled,
            state,
            machine_id,
            sorbet_mirror_active,
            e2ee_gateway_active,
            cloud_sync_active,
            connected_workspaces,
        ) = match &*guard {
            SubsystemState::Enabled(entry) => {
                #[cfg(feature = "connected")]
                let connected = entry
                    .e2ee_bundle
                    .as_ref()
                    .map(|bundle| {
                        bundle
                            .controller
                            .list_unlocked_e2ee_workspace_ids()
                            .into_iter()
                            .map(|id| AgentSubsystemWorkspace {
                                name: id.clone(),
                                id,
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                #[cfg(not(feature = "connected"))]
                let connected = Vec::new();
                (
                    true,
                    "running".to_string(),
                    entry.machine_id.clone(),
                    entry.sorbet_mirror_active,
                    entry.runtime.is_some(),
                    entry.cloud_sync_active.load(Ordering::SeqCst),
                    connected,
                )
            }
            SubsystemState::Draining => (
                false,
                "draining".to_string(),
                None,
                false,
                false,
                false,
                Vec::new(),
            ),
            SubsystemState::Disabled { .. } => (
                false,
                "stopped".to_string(),
                None,
                false,
                false,
                false,
                Vec::new(),
            ),
        };
        Ok(AgentSubsystemStatusResult {
            enabled,
            state,
            connection_epoch: epoch,
            machine_id,
            sorbet_mirror_active,
            e2ee_gateway_active,
            cloud_sync_active,
            active_agent_turns,
            connected_workspaces,
        })
    }
}

/// Bridges desktop personal E2EE pairing/reset commands in [`LoroE2eeRuntimeEngine`]
/// to the live embedded daemon inside [`AgentSubsystemController`].
struct AgentSubsystemLocalE2eeControl {
    agent_subsystem: std::sync::Weak<AgentSubsystemController>,
}

impl AgentSubsystemLocalE2eeControl {
    fn upgrade(&self) -> PortResult<Arc<AgentSubsystemController>> {
        self.agent_subsystem.upgrade().ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "e2ee_local_agent_unavailable")
        })
    }
}

#[async_trait]
impl LocalAgentE2eeControlPort for AgentSubsystemLocalE2eeControl {
    async fn local_machine_id(&self) -> PortResult<String> {
        self.upgrade()?.active_machine_id().ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "e2ee_local_agent_unavailable")
        })
    }

    async fn local_e2ee_pairing(&self, payload: Value) -> PortResult<Value> {
        let runtime = self.upgrade()?.active_runtime().ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "e2ee_local_agent_unavailable")
        })?;
        tokio::task::spawn_blocking(move || runtime.local_e2ee_pairing(payload))
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
    }

    async fn local_e2ee_reset_identity(&self, payload: Value) -> PortResult<Value> {
        let runtime = self.upgrade()?.active_runtime().ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "e2ee_local_agent_unavailable")
        })?;
        tokio::task::spawn_blocking(move || runtime.local_e2ee_reset_identity(payload))
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
    }
}

/// [`AgentRunnerPort`] backed by the live [`AgentSubsystemController`] and [`DaemonRuntime`].
///
/// Fails closed with `PortErrorKind::Unavailable` (`-32005`) whenever `agentSubsystem` is disabled.
pub struct DaemonAgentRunnerPort {
    controller: Arc<AgentSubsystemController>,
    workspace_root: PathBuf,
    control_backend: SharedRunnerControl,
    preview_endpoints: Mutex<HashMap<(String, String), Vec<PreviewEndpointInfo>>>,
    next_endpoint_id: AtomicU64,
}

impl DaemonAgentRunnerPort {
    /// Creates a new [`DaemonAgentRunnerPort`] bound to `controller` and `workspace_root`.
    pub fn new(controller: Arc<AgentSubsystemController>, workspace_root: PathBuf) -> Self {
        Self {
            controller,
            workspace_root,
            control_backend: Arc::new(RwLock::new((None, false))),
            preview_endpoints: Mutex::new(HashMap::new()),
            next_endpoint_id: AtomicU64::new(1),
        }
    }

    pub(crate) fn with_shared_control_backend(
        mut self,
        control_backend: SharedRunnerControl,
    ) -> Self {
        self.control_backend = control_backend;
        self
    }

    async fn resolve_session_call_tool_account(
        &self,
        runtime: &DaemonRuntime,
    ) -> PortResult<UserId> {
        let (control, has_backend_profile) = self.control_backend.read().clone();
        if let Some(control) = control
            && let Some(uid) = control.auth_and_access().current_user_id().await?
        {
            let trimmed = uid.0.trim();
            if !trimmed.is_empty() {
                return Ok(UserId(trimmed.to_string()));
            }
        }
        if has_backend_profile || runtime.is_connected_composition() {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "Session tool requires an authenticated account",
            ));
        }
        Ok(UserId("local-host".to_string()))
    }

    fn require_runtime(&self) -> PortResult<Arc<DaemonRuntime>> {
        self.controller.active_runtime().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is disabled; AgentRunner access unavailable",
            )
        })
    }

    fn require_mcp_dispatcher(&self) -> PortResult<(Arc<lody_entry::McpDispatcher>, String)> {
        self.controller.active_mcp_dispatcher().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is disabled; AgentRunner access unavailable",
            )
        })
    }

    /// Active daemon machine id, falling back to a `DaemonStatus` probe when the controller
    /// has not cached one yet.
    async fn resolve_scoped_machine_id(
        &self,
        runtime: &DaemonRuntime,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<String> {
        if let Some(mid) = self.controller.active_machine_id()
            && !mid.trim().is_empty()
        {
            return Ok(mid);
        }
        let probe_caller = VerifiedPrincipal::AgentSession {
            workspace_id: workspace_id.clone(),
            session_id: session_id.clone(),
            machine_id: MachineId("local".to_string()),
            account_id: None,
        };
        match runtime
            .query_async(&probe_caller, AppQuery::DaemonStatus)
            .await?
        {
            AppResponse::DaemonStatus(v) => Ok(v.machine_id.0),
            _ => Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected response to DaemonStatus query",
            )),
        }
    }

    fn agent_session_caller(
        &self,
        workspace_id: WorkspaceId,
        session_id: SessionId,
    ) -> VerifiedPrincipal {
        let machine_id = self
            .controller
            .active_machine_id()
            .filter(|m| !m.trim().is_empty())
            .unwrap_or_else(|| "local".to_string());
        VerifiedPrincipal::AgentSession {
            workspace_id,
            session_id,
            machine_id: MachineId(machine_id),
            account_id: None,
        }
    }
}

#[async_trait]
impl AgentRunnerPort for DaemonAgentRunnerPort {
    async fn machine_rpc(
        &self,
        params: MachineRpcParams,
        scope: Option<&RunnerInvocationScope>,
    ) -> PortResult<MachineRpcResult> {
        let runtime = self.require_runtime()?;
        let scope = scope.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner machine/rpc requires a bound invocation_token scope",
            )
        })?;
        if params.workspace_id.as_deref() != Some(scope.workspace_id.as_str())
            || params.session_id.as_deref() != Some(scope.session_id.as_str())
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner machine/rpc scope mismatch",
            ));
        }

        let ws_id = WorkspaceId(scope.workspace_id.clone());
        let session_id = SessionId(scope.session_id.clone());
        let machine_id = self
            .resolve_scoped_machine_id(&runtime, &ws_id, &session_id)
            .await?;

        if let Some(req_mid) = params
            .machine_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && req_mid != machine_id
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine_id_mismatch",
            ));
        }

        let account_id = self.resolve_session_call_tool_account(&runtime).await?;
        let caller = VerifiedPrincipal::AgentSession {
            workspace_id: ws_id.clone(),
            session_id: session_id.clone(),
            machine_id: MachineId(machine_id.clone()),
            account_id: Some(account_id),
        };

        let data = lody_entry::dispatch_machine_rpc_value(
            runtime as Arc<dyn ApplicationService>,
            &machine_id,
            caller,
            ws_id,
            &params.method,
            Some(session_id.0.as_str()),
            &params.params,
        )
        .await?;

        Ok(MachineRpcResult { ok: true, data })
    }

    async fn mcp_list_tools(&self, _params: McpListToolsParams) -> PortResult<McpListToolsResult> {
        let (dispatcher, _) = self.require_mcp_dispatcher()?;
        let tools = dispatcher
            .tool_definitions()
            .iter()
            .filter_map(|item| {
                let name = item.get("name").and_then(Value::as_str)?.to_string();
                let description = item
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let input_schema = item
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                Some(McpToolDescriptor {
                    name,
                    description,
                    input_schema,
                })
            })
            .collect();
        Ok(McpListToolsResult { tools })
    }

    async fn mcp_call_tool(&self, params: McpCallToolParams) -> PortResult<McpCallToolResult> {
        let (dispatcher, machine_id) = self.require_mcp_dispatcher()?;
        let ws_id = WorkspaceId(
            params
                .workspace_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("local")
                .to_string(),
        );
        let session_id = SessionId(
            params
                .session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("unknown")
                .to_string(),
        );
        let ctx = lody_entry::McpRequestContext {
            session_id,
            workspace_id: ws_id,
            machine_id,
            workdir: self.workspace_root.to_string_lossy().into_owned(),
            source_turn_id: None,
        };
        let principal = VerifiedPrincipal::AgentSession {
            workspace_id: ctx.workspace_id.clone(),
            session_id: ctx.session_id.clone(),
            machine_id: MachineId(ctx.machine_id.clone()),
            account_id: None,
        };
        let result = dispatcher
            .call_tool(&ctx, &principal, &params.tool_name, &params.arguments)
            .await;
        let is_error = result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let content = result.get("content").cloned().unwrap_or(result);
        Ok(McpCallToolResult { is_error, content })
    }

    async fn session_call_tool(
        &self,
        params: SessionCallToolParams,
        scope: Option<&RunnerInvocationScope>,
    ) -> PortResult<SessionCallToolResult> {
        let runtime = self.require_runtime()?;
        let (dispatcher, _) = self.require_mcp_dispatcher()?;
        let scope = scope.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner session/call-tool requires a bound invocation_token scope",
            )
        })?;
        if params.workspace_id != scope.workspace_id || params.session_id != scope.session_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner session/call-tool scope mismatch",
            ));
        }
        if let Some(req_tid) = params.turn_id.as_deref() {
            if req_tid.trim().is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "AgentRunner turnId must not be empty",
                ));
            }
            if let Some(bound_tid) = &scope.turn_id
                && req_tid != bound_tid
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "AgentRunner invocation_token turn mismatch",
                ));
            }
        }
        let ws_id = WorkspaceId(scope.workspace_id.clone());
        let session_id = SessionId(scope.session_id.clone());
        let machine_id = self
            .resolve_scoped_machine_id(&runtime, &ws_id, &session_id)
            .await?;
        let account_id = self.resolve_session_call_tool_account(&runtime).await?;
        let caller = VerifiedPrincipal::AgentSession {
            workspace_id: ws_id.clone(),
            session_id: session_id.clone(),
            machine_id: MachineId(machine_id.clone()),
            account_id: Some(account_id),
        };
        let effective_turn_id = params.turn_id.as_deref().or(scope.turn_id.as_deref());
        let normalized_args = if params.arguments.is_null() {
            json!({})
        } else {
            params.arguments
        };
        let out = lody_entry::execute_session_call_tool(lody_entry::SessionCallToolRequest {
            service: runtime as Arc<dyn ApplicationService>,
            dispatcher: &dispatcher,
            caller: &caller,
            expected_machine_id: &machine_id,
            workspace_id: ws_id,
            session_id,
            expected_turn_id: effective_turn_id,
            tool_name: &params.tool_name,
            arguments: &normalized_args,
        })
        .await?;
        Ok(SessionCallToolResult {
            ok: !out.is_error,
            output: out.into_machine_rpc_result(),
        })
    }

    async fn file_resolve_local(
        &self,
        params: FileResolveLocalParams,
    ) -> PortResult<FileResolveLocalResult> {
        let _runtime = self.require_runtime()?;
        let rel = Path::new(&params.path);
        if rel.is_absolute()
            || rel
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "file/resolve-local rejects absolute paths and parent traversal",
            ));
        }
        let candidate = self.workspace_root.join(rel);
        let root_canon = std::fs::canonicalize(&self.workspace_root).ok();
        if let (Some(root_c), Ok(cand_c)) = (&root_canon, std::fs::canonicalize(&candidate))
            && !cand_c.starts_with(root_c)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "file/resolve-local rejects symlink escaping workspace root",
            ));
        }
        let meta = std::fs::metadata(&candidate).ok();
        Ok(FileResolveLocalResult {
            resolved_path: candidate.to_string_lossy().into_owned(),
            exists: meta.as_ref().is_some_and(std::fs::Metadata::is_file),
            size_bytes: meta.as_ref().map(std::fs::Metadata::len),
            mime_type: None,
        })
    }

    async fn preview_endpoint_report(
        &self,
        params: PreviewEndpointReportParams,
    ) -> PortResult<PreviewEndpointReportResult> {
        let runtime = self.require_runtime()?;
        if params.protocol != "http" && params.protocol != "https" {
            return Ok(PreviewEndpointReportResult {
                accepted: false,
                endpoint_id: None,
                preview_url: None,
                reason: Some("invalid_protocol".to_string()),
            });
        }
        if params.host.trim().is_empty() || !is_loopback_host(&params.host) {
            return Ok(PreviewEndpointReportResult {
                accepted: false,
                endpoint_id: None,
                preview_url: None,
                reason: Some("host_not_loopback".to_string()),
            });
        }
        if params.port == 0 {
            return Ok(PreviewEndpointReportResult {
                accepted: false,
                endpoint_id: None,
                preview_url: None,
                reason: Some("invalid_port".to_string()),
            });
        }

        let seq = self.next_endpoint_id.fetch_add(1, Ordering::SeqCst);
        let endpoint_id = format!("prev-{seq}");
        let path_suffix = params.path.clone().unwrap_or_else(|| "/".to_string());
        let preview_url = format!(
            "{}://{}:{}{}",
            params.protocol, params.host, params.port, path_suffix
        );
        let now_ms = runtime.clock().now_epoch_ms().as_u64();
        let record = PreviewCandidateRecord {
            session_id: SessionId(params.session_id.clone()),
            protocol: params.protocol.clone(),
            host: params.host.clone(),
            port: params.port,
            path: params.path.clone(),
            dev_server_type: params.dev_server_type.clone(),
            command: None,
            cwd: None,
            pid: None,
            status: None,
            reported_at_ms: now_ms as i64,
        };
        let caller = self.agent_session_caller(
            WorkspaceId(params.workspace_id.clone()),
            SessionId(params.session_id.clone()),
        );
        drop(
            runtime
                .execute_async(
                    &caller,
                    AppCommand::ReportPreviewCandidate {
                        workspace_id: WorkspaceId(params.workspace_id.clone()),
                        candidate: record,
                    },
                )
                .await?,
        );

        let info = PreviewEndpointInfo {
            endpoint_id: endpoint_id.clone(),
            protocol: params.protocol,
            host: params.host,
            port: params.port,
            path: params.path,
        };
        self.preview_endpoints
            .lock()
            .entry((params.workspace_id, params.session_id))
            .or_default()
            .push(info);
        Ok(PreviewEndpointReportResult {
            accepted: true,
            endpoint_id: Some(endpoint_id),
            preview_url: Some(preview_url),
            reason: None,
        })
    }

    async fn preview_endpoint_status(
        &self,
        params: PreviewEndpointStatusParams,
    ) -> PortResult<PreviewEndpointStatusResult> {
        let _runtime = self.require_runtime()?;
        let guard = self.preview_endpoints.lock();
        let endpoints = guard
            .get(&(params.workspace_id, params.session_id))
            .cloned()
            .unwrap_or_default();
        Ok(PreviewEndpointStatusResult {
            active: !endpoints.is_empty(),
            endpoints,
        })
    }

    async fn preview_endpoint_revoke(
        &self,
        params: PreviewEndpointRevokeParams,
    ) -> PortResult<PreviewEndpointRevokeResult> {
        let _runtime = self.require_runtime()?;
        let mut guard = self.preview_endpoints.lock();
        let key = (params.workspace_id, params.session_id);
        let revoked = match params.endpoint_id {
            Some(target_id) => {
                if let Some(list) = guard.get_mut(&key) {
                    let before = list.len();
                    list.retain(|e| e.endpoint_id != target_id);
                    list.len() < before
                } else {
                    false
                }
            }
            None => guard.remove(&key).is_some(),
        };
        Ok(PreviewEndpointRevokeResult { revoked })
    }

    #[cfg(test)]
    async fn resolve_active_runner_user_id_for_test(&self) -> PortResult<UserId> {
        let runtime = self.require_runtime()?;
        self.resolve_session_call_tool_account(&runtime).await
    }
}

struct LocalAuthAndAccess;

#[async_trait]
impl AuthAndAccessPort for LocalAuthAndAccess {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(None)
    }
}

#[path = "assembly_local_adapters.rs"]
mod assembly_local_adapters;
use assembly_local_adapters::AppServerControlBackendPortAdapter;
pub use assembly_local_adapters::LocalAppServerControlBackend;
#[cfg(test)]
pub use assembly_local_adapters::disconnected_repo_client_for_tests;

pub(super) type SharedRunnerControl = Arc<RwLock<(Option<Arc<dyn LodyControlBackend>>, bool)>>;

pub(super) fn network_policy_from_host_env(host_env: Option<&HostEnv>) -> BackendNetworkPolicy {
    let Some(env) = host_env else {
        return BackendNetworkPolicy::default();
    };
    BackendNetworkPolicy {
        custom_ca_bundle_path: env.custom_ca_bundle_path.clone(),
        https_proxy: env.https_proxy.clone(),
        no_proxy: env.no_proxy.clone(),
        connect_timeout_ms: Some(10_000),
    }
}

#[cfg(feature = "connected")]
pub(super) fn make_profile_lookup_config(
    base: &DaemonSubsystemConfig,
    server_profile: Option<ServerProfile>,
    has_isolated_backend_profile: bool,
) -> DaemonSubsystemConfig {
    DaemonSubsystemConfig {
        data_dir: base.data_dir.clone(),
        host_env: base.host_env.clone(),
        has_isolated_backend_profile,
        clock: Arc::clone(&base.clock),
        ids: Arc::clone(&base.ids),
        storage_lease_mode: base.storage_lease_mode,
        use_storage_lease: false,
        in_memory_hub: None,
        sorbet_control: None,
        e2ee_trust: None,
        e2ee_remote_control_enabled: false,
        enable_local_ipc: false,
        remote_sync: None,
        server_profile,
        host_bridge: base.host_bridge.clone(),
        desktop_host_managed: base.desktop_host_managed,
        mirror_workspaces: Vec::new(),
        backend: None,
        convex_control: None,
        engine_rooms: None,
        preacquired_storage_lease: None,
    }
}

/// Builds a [`ServerProfile`] strictly from Electron's trusted `HostEnv` overrides so
/// DesktopHost-managed mode never trusts endpoints from a persisted `server-profile.json`.
#[cfg(feature = "connected")]
pub(super) fn build_desktop_host_profile_from_env(host_env: &HostEnv) -> Option<ServerProfile> {
    if host_env.platform != lody_env::InstallationPlatform::Cloud {
        return None;
    }
    let trim_opt = |opt: &Option<String>| {
        opt.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.trim_end_matches('/').to_string())
    };
    let auth_url = trim_opt(&host_env.auth_url);
    let auth_site_url = trim_opt(&host_env.auth_site_url);
    let server_url = trim_opt(&host_env.server_url);
    let streams_env_url = trim_opt(&host_env.loro_streams_base_url);
    let desktop_selfhost_origin = trim_opt(&host_env.desktop_selfhost_origin);

    let control_api_url = auth_url
        .clone()
        .or_else(|| server_url.clone())
        .or_else(|| auth_site_url.clone())?;
    let site_origin = auth_site_url
        .clone()
        .unwrap_or_else(|| control_api_url.clone());
    let auth_issuer_url = site_origin.clone();
    let streams_sync_url = streams_env_url
        .or_else(|| server_url.clone())
        .unwrap_or_else(|| control_api_url.clone());
    let blob_service_url = server_url
        .clone()
        .unwrap_or_else(|| streams_sync_url.clone());

    // Match Electron's `serverId(selfhostOrigin)` rule: explicit selfhost origin derives a
    // selfhost ServerId, while standard cloud builds (no selfhost override) use `lody-cloud`.
    let server_origin = desktop_selfhost_origin.unwrap_or_else(|| "https://lody.ai".to_string());

    let discovery_json = serde_json::json!({
        "schemaVersion": 1,
        "instanceId": "desktop-host-env",
        "controlApiUrl": control_api_url,
        "authIssuerUrl": auth_issuer_url,
        "siteOrigin": site_origin,
        "authMethods": [
            { "kind": "personal_access_token" },
            { "kind": "browser_token_exchange" }
        ],
        "streamsSyncUrl": streams_sync_url,
        "blobServiceUrl": blob_service_url,
        "capabilities": {
            "features": {
                "capabilities": [
                    "cloudSync",
                    "cloudAccount",
                    "multiWorkspace",
                    "teamSharing",
                    "scmIntegration",
                    "notifications",
                    "billing"
                ]
            },
            "rpcSecretV2": false
        }
    });
    let network = BackendNetworkPolicy {
        custom_ca_bundle_path: ca_bundle_from_host_env(host_env),
        https_proxy: host_env.https_proxy.clone(),
        no_proxy: host_env.no_proxy.clone(),
        connect_timeout_ms: Some(10_000),
    };
    match ServerProfile::from_discovery_json(&server_origin, &discovery_json.to_string(), network) {
        Ok(profile) => Some(profile),
        Err(err) => {
            lody_telemetry::tracing::warn!(
                error = %err.message,
                "failed to synthesize DesktopHost ServerProfile from trusted env overrides"
            );
            None
        }
    }
}

/// Configuration for assembling the full 4-layer `lody-app-server` runtime
/// (`LodyClientRuntime::with_e2ee_runtime` + `DaemonRuntime` + `T10` + `agentSubsystem`).
pub struct AppServerAssemblyConfig {
    pub data_dir: PathBuf,
    pub host_secret: String,
    pub startup_runner_token: Option<String>,
    pub clock: Arc<dyn ClockPort>,
    pub ids: Arc<dyn IdGeneratorPort>,
    pub reverse_rpc_timeout: Duration,
    pub server_profile: Option<ServerProfile>,
    pub bearer_token: Option<String>,
    pub repo_client: Option<Arc<RepoClient>>,
    pub control_backend: Option<Arc<dyn LodyControlBackend>>,
    pub e2ee_store: Option<Arc<dyn E2eeStore>>,
    pub e2ee_blind_backend: Option<Arc<dyn E2eeBackend>>,
    pub e2ee_cloud_rpc: Option<Arc<dyn E2eeCloudRpcPort>>,
    pub e2ee_verifier: Option<Arc<dyn LedgerVerifier>>,
    pub initial_agent_subsystem_enabled: bool,
    pub desktop_host_managed: bool,
    pub daemon_config: DaemonSubsystemConfig,
}

impl AppServerAssemblyConfig {
    /// Creates an assembly config using `SqliteE2eeStore` in `data_dir` and local defaults.
    pub fn new(
        data_dir: PathBuf,
        host_secret: String,
        startup_runner_token: Option<String>,
        clock: Arc<dyn ClockPort>,
        ids: Arc<dyn IdGeneratorPort>,
    ) -> Self {
        let daemon_config =
            DaemonSubsystemConfig::new(data_dir.clone(), Arc::clone(&clock), Arc::clone(&ids));
        Self {
            data_dir,
            host_secret,
            startup_runner_token,
            clock,
            ids,
            reverse_rpc_timeout: Duration::from_secs(10),
            server_profile: None,
            bearer_token: None,
            repo_client: None,
            control_backend: None,
            e2ee_store: None,
            e2ee_blind_backend: None,
            e2ee_cloud_rpc: None,
            e2ee_verifier: None,
            initial_agent_subsystem_enabled: true,
            desktop_host_managed: false,
            daemon_config,
        }
    }
}

/// Bridges the desktop personal device's E2EE runtime onto the shared [`LoroEngineHub`]
/// keyring under [`KeyringOwner::Personal`], side by side with the local machine daemon.
struct PersonalHubKeyringSync {
    adapter: HubKeyringAdapter,
}

impl PersonalHubKeyringSync {
    fn new(hub: Arc<LoroEngineHub>) -> Self {
        Self {
            adapter: HubKeyringAdapter::for_owner(hub, KeyringOwner::Personal),
        }
    }

    fn provide_private_keys(&self, engine: &Arc<LoroE2eeRuntimeEngine>) {
        let keys: Arc<dyn lody_ports::PrivateRoomKeys> = Arc::clone(engine) as _;
        self.adapter
            .hub()
            .set_private_room_keys(KeyringOwner::Personal, &keys);
    }
}

#[async_trait]
impl KeyringSync for PersonalHubKeyringSync {
    async fn apply(
        &self,
        namespace: &str,
        state: &NamespaceKeyringState,
    ) -> Result<(), KeyringError> {
        let hub_state = HubKeyringState {
            genesis: state.genesis,
            content_version: state.content_version,
            admitted_writers: BTreeSet::new(),
            admitted_devices: state.admitted_devices.clone(),
            epoch_keys: state
                .epoch_keys
                .iter()
                .map(|(ep, key)| (u32::from(*ep), **key))
                .collect(),
            seal_epoch: state.seal_epoch.map(u32::from),
            local_signer: state.local_signer.as_ref().map(|s| HubKeyringSigner {
                writer: s.writer.clone(),
                device_id: s.device_id,
                signing_key: s.p384_private_key.to_vec(),
            }),
            sealing_held: state.sealing_held,
            receiving_held: state.receiving_held,
        };
        self.adapter
            .apply_state(&WorkspaceId(namespace.to_string()), &hub_state)
            .map_err(|err| KeyringError::Protocol(err.to_string()))
    }

    async fn clear(&self, namespace: &str) -> Result<(), KeyringError> {
        self.adapter
            .clear_namespace(&WorkspaceId(namespace.to_string()))
            .map_err(|err| KeyringError::Transport(err.to_string()))
    }
}

#[async_trait]
impl NamespaceWiper for PersonalHubKeyringSync {
    async fn drop_namespace(&self, namespace: &str) -> Result<(), RuntimeError> {
        self.adapter
            .drop_namespace_async(&WorkspaceId(namespace.to_string()))
            .await
            .map_err(|err| RuntimeError::Keyring(KeyringError::Transport(err.to_string())))
    }
}

/// Builds a [`LodyClientRuntime`] wired to [`LoroE2eeRuntimeEngine`] and [`RemoteDesktopHostBridge`].
///
/// Uses [`LodyClientRuntime::with_e2ee_runtime`] when no custom `blind_backend`/`verifier`
/// overrides are supplied, or configures [`LoroE2eeRuntimeEngine`] directly when overrides are present.
pub fn build_client_runtime_with_e2ee(
    repo_client: Arc<RepoClient>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    e2ee_store: Arc<dyn E2eeStore>,
    e2ee_blind_backend: Option<Arc<dyn E2eeBackend>>,
    e2ee_verifier: Option<Arc<dyn LedgerVerifier>>,
    clock: Arc<dyn ClockPort>,
) -> Arc<LodyClientRuntime> {
    build_local_client_runtime(LocalClientRuntimeConfig {
        repo_client,
        control_backend,
        host_bridge,
        e2ee_store,
        e2ee_blind_backend,
        e2ee_cloud_rpc: None,
        e2ee_verifier,
        at_rest_keys: None,
        personal_keyring: None,
        clock,
    })
    .0
}

struct LocalClientRuntimeConfig {
    repo_client: Arc<RepoClient>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    e2ee_store: Arc<dyn E2eeStore>,
    e2ee_blind_backend: Option<Arc<dyn E2eeBackend>>,
    e2ee_cloud_rpc: Option<Arc<dyn E2eeCloudRpcPort>>,
    e2ee_verifier: Option<Arc<dyn LedgerVerifier>>,
    at_rest_keys: Option<Arc<AtRestKeyRing>>,
    personal_keyring: Option<Arc<PersonalHubKeyringSync>>,
    clock: Arc<dyn ClockPort>,
}

fn build_local_client_runtime(
    cfg: LocalClientRuntimeConfig,
) -> (Arc<LodyClientRuntime>, Arc<LoroE2eeRuntimeEngine>) {
    let mut engine = LoroE2eeRuntimeEngine::new(
        Arc::clone(&cfg.repo_client),
        Arc::clone(&cfg.control_backend),
        Arc::clone(&cfg.host_bridge),
        cfg.e2ee_store,
        Arc::clone(&cfg.clock),
    );
    if let Some(blind) = cfg.e2ee_blind_backend {
        engine = engine.with_blind_backend(blind);
    }
    if let Some(cloud_rpc) = cfg.e2ee_cloud_rpc {
        engine = engine.with_cloud_rpc(cloud_rpc);
    }
    if let Some(verifier) = cfg.e2ee_verifier {
        engine = engine.with_verifier(verifier);
    }
    if let Some(ring) = cfg.at_rest_keys {
        engine = engine.with_at_rest_key_ring(ring);
    }
    let personal_keyring = cfg.personal_keyring;
    if let Some(keyring) = &personal_keyring {
        engine = engine
            .with_keyring_sync(Arc::clone(keyring) as Arc<dyn KeyringSync>)
            .with_wiper(Arc::clone(keyring) as Arc<dyn NamespaceWiper>);
    }
    let engine = Arc::new(engine);
    if let Some(keyring) = personal_keyring {
        keyring.provide_private_keys(&engine);
    }
    let runtime = Arc::new(LodyClientRuntime::new(
        cfg.repo_client,
        cfg.control_backend,
        cfg.host_bridge,
        Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>,
        cfg.clock,
    ));
    (runtime, engine)
}

/// Exposes `ring` to `RepoEngine` only for legacy namespace decryption.
fn migration_provider(ring: Arc<AtRestKeyRing>) -> Arc<dyn AtRestKeyProvider> {
    Arc::new(move |namespace: &str| Ok(ring.key_for(namespace).map(AtRestKey::from_zeroizing)))
}

#[cfg(feature = "connected")]
struct RuntimeDeviceCredentialResolver {
    engine: std::sync::Weak<LoroE2eeRuntimeEngine>,
}

#[cfg(feature = "connected")]
#[async_trait]
impl lody_backend::DeviceCredentialResolver for RuntimeDeviceCredentialResolver {
    async fn resolve_device_credential(
        &self,
        workspace_id: &str,
        genesis_hash: Option<&str>,
    ) -> Result<lody_backend::SecretString, loro_e2ee::BackendError> {
        let Some(engine) = self.engine.upgrade() else {
            return Err(loro_e2ee::BackendError::Unauthorized(
                "e2ee runtime engine is dropped".to_string(),
            ));
        };
        let ws = WorkspaceId(workspace_id.to_string());
        match engine
            .resolve_active_device_credential_hex(&ws, genesis_hash)
            .await
        {
            Ok(hex_cred) => Ok(lody_backend::SecretString::new(hex_cred.as_str())),
            Err(err) => match err.kind {
                PortErrorKind::NotFound | PortErrorKind::Unavailable => {
                    Err(loro_e2ee::BackendError::NotFound)
                }
                PortErrorKind::Unauthorized | PortErrorKind::Forbidden => {
                    Err(loro_e2ee::BackendError::Unauthorized(err.message))
                }
                PortErrorKind::InvalidInput => Err(loro_e2ee::BackendError::Protocol(err.message)),
                _ => Err(loro_e2ee::BackendError::Protocol(err.message)),
            },
        }
    }
}

#[cfg(feature = "connected")]
struct ConnectedClientRuntimeConfig {
    repo_client: Arc<RepoClient>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    e2ee_store: Arc<dyn E2eeStore>,
    e2ee_cloud_rpc: Option<Arc<dyn E2eeCloudRpcPort>>,
    e2ee_verifier: Option<Arc<dyn LedgerVerifier>>,
    at_rest_keys: Option<Arc<AtRestKeyRing>>,
    personal_keyring: Option<Arc<PersonalHubKeyringSync>>,
    profile: ServerProfile,
    bearer_token: Option<String>,
    clock: Arc<dyn ClockPort>,
}

#[cfg(feature = "connected")]
fn build_connected_client_runtime(
    cfg: ConnectedClientRuntimeConfig,
    host_rpc: Option<Arc<ProfileE2eeCloudRpc>>,
) -> (Arc<LodyClientRuntime>, Arc<LoroE2eeRuntimeEngine>) {
    let ConnectedClientRuntimeConfig {
        repo_client,
        control_backend,
        host_bridge,
        e2ee_store,
        e2ee_cloud_rpc,
        e2ee_verifier,
        at_rest_keys,
        personal_keyring,
        profile,
        bearer_token,
        clock,
    } = cfg;
    let cloud_rpc: Option<Arc<dyn E2eeCloudRpcPort>> = host_rpc
        .clone()
        .map(|rpc| rpc as Arc<dyn E2eeCloudRpcPort>)
        .or(e2ee_cloud_rpc)
        .or_else(|| {
            ProfileE2eeCloudRpc::new(
                &profile,
                bearer_token.clone(),
                Arc::clone(&host_bridge),
                Arc::clone(&clock),
            )
            .map(|rpc| Arc::new(rpc) as Arc<dyn E2eeCloudRpcPort>)
            .map_err(|err| {
                lody_telemetry::tracing::warn!(
                    error = %err,
                    "E2EE cloud RPC unavailable for this server profile"
                );
            })
            .ok()
        });
    let engine: Arc<LoroE2eeRuntimeEngine> = Arc::new_cyclic(|weak_engine| {
        let resolver: Arc<dyn lody_backend::DeviceCredentialResolver> =
            Arc::new(RuntimeDeviceCredentialResolver {
                engine: std::sync::Weak::clone(weak_engine),
            });
        let factory_profile = profile;
        let factory_bearer = bearer_token;
        let factory_clock = Arc::clone(&clock);
        let factory: BlindE2eeBackendFactory = Arc::new(move |ws_id: &WorkspaceId| {
            match lody_backend::ConvexE2eeBackend::from_profile_with_resolver(
                factory_profile.clone(),
                ws_id.0.clone(),
                factory_bearer.clone(),
                Arc::clone(&resolver),
                Arc::clone(&factory_clock),
            ) {
                Ok(backend) => {
                    let backend = match &host_rpc {
                        Some(auth) => backend.with_auth_provider(auth.clone()),
                        None => backend,
                    };
                    Some(Arc::new(backend) as Arc<dyn E2eeBackend>)
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %ws_id.0,
                        error = %err,
                        "failed to construct ConvexE2eeBackend for workspace"
                    );
                    None
                }
            }
        });
        let mut engine = LoroE2eeRuntimeEngine::new(
            Arc::clone(&repo_client),
            Arc::clone(&control_backend),
            Arc::clone(&host_bridge),
            Arc::clone(&e2ee_store),
            Arc::clone(&clock),
        )
        .with_blind_backend_factory(factory);
        if let Some(ref verifier) = e2ee_verifier {
            engine = engine.with_verifier(Arc::clone(verifier));
        }
        if let Some(ref ring) = at_rest_keys {
            engine = engine.with_at_rest_key_ring(Arc::clone(ring));
        }
        if let Some(ref keyring) = personal_keyring {
            engine = engine
                .with_keyring_sync(Arc::clone(keyring) as Arc<dyn KeyringSync>)
                .with_wiper(Arc::clone(keyring) as Arc<dyn NamespaceWiper>);
        }
        if let Some(rpc) = cloud_rpc {
            engine = engine.with_cloud_rpc(rpc);
        }
        engine
    });
    if let Some(keyring) = &personal_keyring {
        keyring.provide_private_keys(&engine);
    }
    let engine_dyn: Arc<dyn ClientE2eeEngine> = Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>;
    let runtime = Arc::new(LodyClientRuntime::new(
        repo_client,
        control_backend,
        host_bridge,
        engine_dyn,
        clock,
    ));
    (runtime, engine)
}

#[cfg(all(test, feature = "connected"))]
fn build_connected_client_runtime_with_engine(
    cfg: ConnectedClientRuntimeConfig,
) -> (Arc<LodyClientRuntime>, Arc<LoroE2eeRuntimeEngine>) {
    build_connected_client_runtime(cfg, None)
}

/// Builds the full 4-layer [`AppServerState`] integrating:
/// - `LodyClientRuntime::with_e2ee_runtime(...)` (`LoroE2eeRuntimeEngine` + `TodayManager` +
///   `LodyExternalDocBridge` + reverse RPC `RemoteDesktopHostBridge`);
/// - `AgentSubsystemController` + `LocalDaemonSubsystemFactory` (`DaemonRuntime`, `T10`
///   `E2eeRemoteRpcGateway`, `sorbet/*` bridge, `DaemonStoreMirrorSink`);
/// - `DaemonAgentRunnerPort` enforcing `-32005 UNAVAILABLE` when `agentSubsystem` is disabled.
pub async fn build_assembled_server_state(
    config: AppServerAssemblyConfig,
) -> PortResult<Arc<AppServerState>> {
    std::fs::create_dir_all(&config.data_dir).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!(
                "failed to create data dir {}: {e}",
                config.data_dir.display()
            ),
            e,
        )
    })?;

    let mut daemon_config = config.daemon_config;
    // In DesktopHost-managed mode, completely ignore any persisted `server-profile.json` on disk
    // and derive every endpoint (site, auth issuer/JWT exchange, control API, streams) strictly
    // from Electron's trusted HostEnv overrides.
    let resolved_profile = if config.desktop_host_managed {
        #[cfg(feature = "connected")]
        {
            config.server_profile.clone().or_else(|| {
                daemon_config
                    .host_env
                    .as_ref()
                    .and_then(build_desktop_host_profile_from_env)
            })
        }
        #[cfg(not(feature = "connected"))]
        {
            config.server_profile.clone()
        }
    } else {
        let saved_profile = if config.server_profile.is_none() {
            lody_core::profile::load_server_profile(&config.data_dir)
                .ok()
                .flatten()
        } else {
            None
        };
        config.server_profile.clone().or(saved_profile)
    };
    let has_backend_profile = config.control_backend.is_some() || resolved_profile.is_some();
    if let Some(ref profile) = resolved_profile {
        daemon_config.has_isolated_backend_profile = !profile.server_id.is_official_cloud();
    }

    // Acquire the process-wide storage lease before opening `LoroEngineHub`, `SqliteE2eeStore`,
    // `CasStore`, or starting the daemon subsystem, matching `lody`'s canonical lock order:
    // `app-server.lock` -> `online-host.lock` -> `storage.lock` -> `loro/files.lock` & SQLite.
    let host_ctx = lody_entry::prepare_daemon_host_context(lody_entry::DaemonHostConfig {
        effective_data_dir: config.data_dir.clone(),
        host_env: daemon_config.host_env.clone(),
        has_isolated_backend_profile: daemon_config.has_isolated_backend_profile,
        backend: None,
        storage_lease_mode: daemon_config.storage_lease_mode,
        use_storage_lease: daemon_config.use_storage_lease,
        preacquired_storage_lease: daemon_config.preacquired_storage_lease.clone(),
        clock: Arc::clone(&config.clock),
        ids: Arc::clone(&config.ids),
        default_cwd: None,
        enable_mcp_stdio_mount: false,
        launch_mode: Some("electron".to_string()),
    })?;
    let storage_lease: Option<Arc<dyn StorageLeasePort>> =
        if let Some(lease) = host_ctx.preacquired_storage_lease {
            Some(lease)
        } else if host_ctx.use_storage_lease {
            Some(Arc::new(lody_sqlite::FileStorageLease::acquire(
                &host_ctx.locks_dir,
                host_ctx.lease_mode,
                host_ctx.lease_wait_timeout,
                config.clock.as_ref(),
            )?) as Arc<dyn StorageLeasePort>)
        } else {
            None
        };
    // Share the already-held lease with `LocalDaemonSubsystemFactory` so daemon start/restart
    // cycles never re-acquire `storage.lock` (preventing self-deadlock).
    daemon_config.preacquired_storage_lease = storage_lease.clone();

    let tokens = Arc::new(TokenRegistry::new(
        config.host_secret,
        config.startup_runner_token,
    )?);
    let coordinator = Arc::new(DesktopHostCoordinator::new(config.reverse_rpc_timeout));
    let cas = Arc::new(CasStore::new(config.data_dir.join("cas"))?);
    let replays = Arc::new(ReplayRegistry::default());

    let default_target_origin = resolved_profile
        .as_ref()
        .and_then(ServerProfile::auth_target_origin)
        .or_else(|| {
            daemon_config.host_env.as_ref().and_then(|env| {
                env.auth_site_url
                    .as_deref()
                    .and_then(lody_core::profile::canonical_http_origin)
                    .or_else(|| {
                        env.auth_url
                            .as_deref()
                            .and_then(lody_core::profile::canonical_http_origin)
                    })
            })
        });

    let desktop_host_bridge = Arc::new(
        RemoteDesktopHostBridge::new(Arc::clone(&coordinator))
            .with_default_target_origin(default_target_origin),
    );
    let host_bridge: Arc<dyn ClientHostBridge> = desktop_host_bridge.clone();
    // Unlock supplies legacy decryption keys before the owned hub opens a namespace.
    let at_rest_keys = AtRestKeyRing::new();
    let (repo_client, owned_in_process_repo_client, owned_engine_hub, shared_engine_hub) =
        match config.repo_client {
            Some(client) => (client, None, None, daemon_config.in_memory_hub.clone()),
            None => {
                let (engine_hub, owned_hub) = match &daemon_config.in_memory_hub {
                    Some(hub) => (Arc::clone(hub), None),
                    None => {
                        let identity_store =
                            LocalMachineIdentityStore::new(MachineIdentityConfig {
                                data_dir: config.data_dir.clone(),
                                is_default_data_dir: host_ctx.is_default_data_dir,
                                namespace: host_ctx.host_env.platform.namespace().to_string(),
                                user_identity: host_ctx.host_env.user_identity.clone(),
                                state_anchor_dir: host_ctx.host_env.state_anchor_dir.clone(),
                                platform: HostEnv::os_platform_tag(),
                            })
                            .with_clock(Arc::clone(&config.clock));
                        let machine_id = identity_store.get_or_create_machine_id()?;
                        // One-time full VACUUM (NONE -> INCREMENTAL) must run before opening
                        // LoroEngineHub because loro-repo-storage uses a 5 s busy_timeout and
                        // does not retry SQLITE_BUSY on commits.
                        lody_runtime::sqlite_repo_maintenance::run_pre_open_sqlite_vacuum(
                            &config.data_dir,
                            &lody_runtime::sqlite_repo_maintenance::DEFAULT_SQLITE_MAINTENANCE_POLICY,
                        );
                        let hub = LoroEngineHub::open_dir_with_migration_provider(
                            &config.data_dir,
                            machine_id,
                            migration_provider(Arc::clone(&at_rest_keys)),
                        )?;
                        daemon_config.in_memory_hub = Some(Arc::clone(&hub));
                        (Arc::clone(&hub), Some(hub))
                    }
                };
                let client = engine_hub
                    .engine()
                    .connect_in_process(ClientOptions::default());
                (
                    Arc::clone(&client),
                    Some(client),
                    owned_hub,
                    Some(engine_hub),
                )
            }
        };
    #[cfg(feature = "connected")]
    let resolved_bearer_token = config.bearer_token.clone().or_else(|| {
        if config.desktop_host_managed {
            return None;
        }
        resolved_profile
            .as_ref()
            .and_then(|profile| lody_backend::load_server_bearer_token(&config.data_dir, profile))
    });
    #[cfg(feature = "connected")]
    let host_rpc = resolved_profile
        .as_ref()
        .filter(|profile| {
            resolved_bearer_token.is_none()
                && profile.supports(lody_ports::PlatformCapability::CloudSync)
        })
        .map(|profile| {
            ProfileE2eeCloudRpc::new(
                profile,
                None,
                Arc::clone(&host_bridge),
                Arc::clone(&config.clock),
            )
            .map(Arc::new)
        })
        .transpose()?;
    #[cfg(feature = "connected")]
    let mut connected_convex_control: Option<Arc<lody_backend::ConvexControlBackend>> = None;
    let default_network = network_policy_from_host_env(daemon_config.host_env.as_ref());
    let control_backend: Arc<dyn LodyControlBackend> = match config.control_backend {
        Some(backend) => backend,
        None => match resolved_profile.clone() {
            Some(profile) => {
                #[cfg(feature = "connected")]
                {
                    let backend = lody_backend::ConvexControlBackend::from_profile(
                        profile,
                        resolved_bearer_token.clone(),
                        Arc::clone(&config.clock),
                    )?;
                    let convex = Arc::new(match &host_rpc {
                        Some(auth) => backend.with_auth_provider(auth.clone()),
                        None => backend,
                    });
                    connected_convex_control = Some(Arc::clone(&convex));
                    convex
                }
                #[cfg(not(feature = "connected"))]
                {
                    Arc::new(LocalAppServerControlBackend::new(profile))
                }
            }
            None => Arc::new(LocalAppServerControlBackend::default_local()),
        },
    };
    #[cfg(feature = "connected")]
    let connected_e2ee_profile: Option<ServerProfile> = if config.e2ee_blind_backend.is_none() {
        resolved_profile
            .as_ref()
            .filter(|profile| profile.supports(lody_ports::PlatformCapability::CloudSync))
            .cloned()
    } else {
        None
    };
    #[cfg(feature = "connected")]
    if config.desktop_host_managed && daemon_config.convex_control.is_none() {
        daemon_config.convex_control = connected_convex_control.clone();
    }
    if daemon_config.backend.is_none() && has_backend_profile {
        #[cfg(feature = "connected")]
        let wired_backend = connected_convex_control
            .as_ref()
            .map(|convex| {
                let mut adapter = lody_backend::ControlBackendPortAdapter::new(Arc::clone(convex));
                if let Some(ref profile) = resolved_profile
                    && let Ok(uploader) = lody_backend::CloudAttachmentClient::from_profile(
                        profile,
                        resolved_bearer_token.clone(),
                    )
                {
                    adapter = adapter.with_cloud_attachments(Arc::new(
                        uploader.with_shared_convex(convex.shared_convex()),
                    ));
                }
                Arc::new(adapter) as Arc<dyn BackendPort>
            })
            .unwrap_or_else(|| {
                Arc::new(AppServerControlBackendPortAdapter::new(Arc::clone(
                    &control_backend,
                )))
            });
        #[cfg(not(feature = "connected"))]
        let wired_backend: Arc<dyn BackendPort> = Arc::new(
            AppServerControlBackendPortAdapter::new(Arc::clone(&control_backend)),
        );
        daemon_config.backend = Some(wired_backend);
    }
    if daemon_config.server_profile.is_none() {
        daemon_config.server_profile = resolved_profile.clone();
    }
    if daemon_config.host_bridge.is_none() {
        daemon_config.host_bridge = Some(Arc::clone(&host_bridge));
    }
    let e2ee_store: Arc<dyn E2eeStore> = match config.e2ee_store {
        Some(store) => store,
        None => {
            let db_path = config.data_dir.join("e2ee.sqlite3");
            Arc::new(SqliteE2eeStore::open(&db_path).map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!(
                        "failed to open SqliteE2eeStore at {}: {e}",
                        db_path.display()
                    ),
                )
            })?)
        }
    };

    // Only a hub opened here reads the ring; injected clients and hubs keep their own keys.
    let at_rest_keys = owned_engine_hub.as_ref().map(|_| at_rest_keys);
    let personal_keyring = shared_engine_hub.map(|hub| Arc::new(PersonalHubKeyringSync::new(hub)));
    #[cfg(feature = "connected")]
    let (client_runtime, e2ee_engine) = if let Some(cloud_profile) = connected_e2ee_profile {
        let rpc_http = match crate::desktop_rpc_http::DesktopRpcStreamsHttp::new(&cloud_profile) {
            Ok(http) => {
                Some(Arc::new(http) as Arc<dyn lody_client::streams_remote_rpc::RpcStreamsHttp>)
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    error = %err,
                    "desktop RPC Streams HTTP client unavailable for this server profile"
                );
                None
            }
        };
        let (runtime, engine) = build_connected_client_runtime(
            ConnectedClientRuntimeConfig {
                repo_client,
                control_backend: Arc::clone(&control_backend),
                host_bridge,
                e2ee_store,
                e2ee_cloud_rpc: config.e2ee_cloud_rpc,
                e2ee_verifier: config.e2ee_verifier,
                at_rest_keys,
                personal_keyring,
                profile: cloud_profile,
                bearer_token: resolved_bearer_token,
                clock: Arc::clone(&config.clock),
            },
            host_rpc,
        );
        if let Some(http) = rpc_http {
            desktop_host_bridge.set_rpc_streams_http(Some(Arc::clone(&http)));
            desktop_host_bridge.set_remote_machine_rpc(Some(Arc::new(
                lody_client::StreamsRemoteMachineRpc::new(&engine, http),
            )));
        }
        (runtime, engine)
    } else {
        build_local_client_runtime(LocalClientRuntimeConfig {
            repo_client,
            control_backend: Arc::clone(&control_backend),
            host_bridge,
            e2ee_store,
            e2ee_blind_backend: config.e2ee_blind_backend,
            e2ee_cloud_rpc: config.e2ee_cloud_rpc,
            e2ee_verifier: config.e2ee_verifier,
            at_rest_keys,
            personal_keyring,
            clock: Arc::clone(&config.clock),
        })
    };
    #[cfg(not(feature = "connected"))]
    let (client_runtime, e2ee_engine) = build_local_client_runtime(LocalClientRuntimeConfig {
        repo_client,
        control_backend: Arc::clone(&control_backend),
        host_bridge,
        e2ee_store,
        e2ee_blind_backend: config.e2ee_blind_backend,
        e2ee_cloud_rpc: config.e2ee_cloud_rpc,
        e2ee_verifier: config.e2ee_verifier,
        at_rest_keys,
        personal_keyring,
        clock: Arc::clone(&config.clock),
    });
    #[cfg(feature = "connected")]
    if let Some(hub) = daemon_config.in_memory_hub.clone() {
        daemon_config.engine_rooms = Some(Arc::new(SharedEngineRooms::new(
            &client_runtime,
            move |ws| hub.workspace_security_mode(ws),
        )));
    }
    let shared_runner_control: SharedRunnerControl = Arc::new(RwLock::new((
        Some(Arc::clone(&control_backend)),
        has_backend_profile,
    )));
    let client_port: Arc<dyn LodyClientPort> = client_runtime;
    let host_control = Arc::new(
        DefaultHostControlPort::new(config.data_dir.clone(), Arc::clone(&client_port))
            .with_profile(resolved_profile)
            .with_host_bridge(daemon_config.host_bridge.clone())
            .with_network_policy(default_network),
    );

    let daemon_factory: Arc<dyn DaemonSubsystemFactory> =
        Arc::new(LocalDaemonSubsystemFactory::new(daemon_config));
    let agent_subsystem = Arc::new(AgentSubsystemController::with_factory(daemon_factory));
    e2ee_engine.set_local_agent_control(Some(Arc::new(AgentSubsystemLocalE2eeControl {
        agent_subsystem: Arc::downgrade(&agent_subsystem),
    })));
    if config.initial_agent_subsystem_enabled
        && let Err(err) = agent_subsystem
            .enable(AgentSubsystemEnableParams::default(), 0)
            .await
    {
        agent_subsystem.shutdown().await;
        crate::router::shutdown_storage_handles(
            client_port.as_ref(),
            owned_in_process_repo_client.as_ref(),
            owned_engine_hub.as_ref(),
        )
        .await;
        return Err(err);
    }
    let agent_port: Arc<dyn AgentRunnerPort> = Arc::new(
        DaemonAgentRunnerPort::new(Arc::clone(&agent_subsystem), config.data_dir.clone())
            .with_shared_control_backend(shared_runner_control),
    );

    let started_at_ms = config.clock.now_epoch_ms().as_i64();
    let diagnostics = Arc::new(DiagnosticTracker::new(started_at_ms));

    let ports = Arc::new(AppServerPorts {
        client_port,
        host_control,
        agent_port,
        clock: config.clock,
        ids: config.ids,
    });

    Ok(Arc::new(AppServerState {
        server_name: "lody-app-server".to_string(),
        server_version: crate::APP_SERVER_VERSION.to_string(),
        data_dir: config.data_dir,
        tokens,
        coordinator,
        ports,
        agent_subsystem,
        cas,
        replays,
        diagnostics,
        outbound_config: OutboundQueueConfig::default(),
        dispatch_config: crate::router::ConnectionDispatchConfig::default(),
        cas_bypass_threshold_bytes: CAS_BYPASS_THRESHOLD_BYTES,
        shutdown: ShutdownCoordinator::default(),
        owned_in_process_repo_client,
        owned_engine_hub,
        storage_lease,
    }))
}

#[cfg(test)]
#[path = "assembly_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "assembly_e2ee_dir_tests.rs"]
mod e2ee_dir_tests;

#[cfg(test)]
#[path = "assembly_offline_owner_tests.rs"]
mod offline_owner_tests;
