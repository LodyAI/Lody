use super::*;
#[cfg(feature = "connected")]
use lody_backend::E2eeWorkspaceAccessProvider;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, E2eeControlPort, OFFICIAL_CLOUD_SERVER_ID, ServerId,
    StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_engine::e2ee_keyring::{
    HubKeyringAdapter, HubKeyringSigner, HubKeyringState, KeyringOwner,
};
use lody_ports::{
    BackendProfile, CloudMachineWakeDecision, CloudMachineWakeRequest, ControlPlanePort,
    EntitlementPort, EntitlementStatus, MachineAccessCheck, MachineAccessDecision,
    StreamsSyncToken,
};
use loro_e2ee::{KeyringError, NamespaceKeyringState, RuntimeError};
use std::collections::BTreeSet;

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

struct LocalStreamsTokens;

#[async_trait]
impl StreamsTokenPort for LocalStreamsTokens {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("streams_tokens"))
    }
}

/// Default local-only [`LodyControlBackend`] used when no external connected backend is injected.
pub struct LocalAppServerControlBackend {
    profile: ServerProfile,
    auth: Box<dyn AuthAndAccessPort>,
    streams: Box<dyn StreamsTokenPort>,
    e2ee_control: Option<Box<dyn E2eeControlPort>>,
}

impl LocalAppServerControlBackend {
    /// Creates a local-only control backend for `profile`.
    pub fn new(profile: ServerProfile) -> Self {
        Self {
            profile,
            auth: Box::new(LocalAuthAndAccess),
            streams: Box::new(LocalStreamsTokens),
            e2ee_control: None,
        }
    }

    /// Creates a default local-only profile rooted at `api.lody.ai` with local capabilities.
    pub fn default_local() -> Self {
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: OFFICIAL_CLOUD_SERVER_ID.to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };
        Self::new(profile)
    }
}

impl LodyControlBackend for LocalAppServerControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self.auth.as_ref()
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self.streams.as_ref()
    }

    fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
        self.e2ee_control.as_deref()
    }
}

pub(super) struct AppServerControlBackendPortAdapter {
    control: Arc<dyn LodyControlBackend>,
    port_profile: BackendProfile,
}

impl AppServerControlBackendPortAdapter {
    pub(super) fn new(control: Arc<dyn LodyControlBackend>) -> Self {
        let port_profile = control.profile().to_port_backend_profile();
        Self {
            control,
            port_profile,
        }
    }

    fn run_sync<F, T>(fut: F) -> PortResult<T>
    where
        F: std::future::Future<Output = PortResult<T>> + Send,
        T: Send,
    {
        match tokio::runtime::Handle::try_current() {
            Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
                tokio::task::block_in_place(|| handle.block_on(fut))
            }
            Ok(_) | Err(_) => std::thread::scope(|scope| {
                scope
                    .spawn(|| {
                        let rt = tokio::runtime::Builder::new_current_thread()
                            .enable_all()
                            .build()
                            .map_err(|e| {
                                PortError::new(
                                    PortErrorKind::Internal,
                                    format!("app-server backend adapter runtime init failed: {e}"),
                                )
                            })?;
                        rt.block_on(fut)
                    })
                    .join()
                    .map_err(|_| {
                        PortError::new(
                            PortErrorKind::Internal,
                            "app-server backend adapter thread panicked",
                        )
                    })?
            }),
        }
    }
}

impl ControlPlanePort for AppServerControlBackendPortAdapter {
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Self::run_sync(self.control.auth_and_access().verify_machine_access(check))
    }

    fn register_machine(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<()> {
        Self::run_sync(
            self.control
                .auth_and_access()
                .register_machine(workspace_id, machine_id),
        )
    }

    fn mint_streams_sync_token(&self, workspace_id: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Self::run_sync(
            self.control
                .streams_tokens()
                .mint_streams_sync_token(workspace_id),
        )
    }

    fn verify_session_history_read(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        _session_id: &SessionId,
        request_token: &str,
    ) -> PortResult<bool> {
        if request_token.trim().is_empty() {
            return Ok(false);
        }
        let requester = Self::run_sync(self.control.auth_and_access().current_user_id())?;
        let Some(requester_user_id) = requester else {
            return Ok(false);
        };
        let decision = self.verify_machine_access(&MachineAccessCheck {
            workspace_id: workspace_id.clone(),
            requester_user_id,
            machine_id: Some(machine_id.clone()),
            local_project_id: None,
        })?;
        Ok(matches!(decision, MachineAccessDecision::Allowed))
    }

    fn has_authenticated_session(&self) -> Option<bool> {
        match Self::run_sync(self.control.auth_and_access().current_user_id()) {
            Ok(Some(uid)) => Some(!uid.0.trim().is_empty()),
            Ok(None) | Err(_) => Some(false),
        }
    }

    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Self::run_sync(self.control.auth_and_access().current_user_id())
    }

    fn ensure_cloud_machine_awake(
        &self,
        request: &CloudMachineWakeRequest,
    ) -> PortResult<CloudMachineWakeDecision> {
        Self::run_sync(
            self.control
                .auth_and_access()
                .ensure_cloud_machine_awake(request),
        )
    }
}

impl EntitlementPort for AppServerControlBackendPortAdapter {
    fn workspace_entitlement(&self, workspace_id: &WorkspaceId) -> PortResult<EntitlementStatus> {
        let Some(entitlement) = self.control.entitlement() else {
            return Err(PortError::capability_unavailable("billing"));
        };
        Self::run_sync(entitlement.workspace_entitlement(workspace_id))
    }
}

impl BackendPort for AppServerControlBackendPortAdapter {
    fn profile(&self) -> &BackendProfile {
        &self.port_profile
    }

    fn control_plane(&self) -> &dyn ControlPlanePort {
        self
    }

    fn entitlement(&self) -> Option<&dyn EntitlementPort> {
        self.control
            .entitlement()
            .map(|_| self as &dyn EntitlementPort)
    }

    fn notifications(&self) -> Option<&dyn lody_ports::CloudNotificationPort> {
        self.control
            .notifications()
            .map(|_| self as &dyn lody_ports::CloudNotificationPort)
    }
}

#[path = "assembly_notifications.rs"]
mod assembly_notifications;

#[cfg(feature = "connected")]
pub(super) fn ca_bundle_from_host_env(host_env: &HostEnv) -> Option<PathBuf> {
    host_env.custom_ca_bundle_path.clone()
}

#[cfg(feature = "connected")]
pub(super) fn sync_control_backend_credentials(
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
pub(super) struct DesktopHostCredentialReloader {
    pub(super) host_bridge: Arc<dyn ClientHostBridge>,
    pub(super) server_id: ServerId,
    pub(super) site_origin: String,
    pub(super) endpoints: lody_backend::CloudAuthEndpoints,
    pub(super) machine_id: String,
    pub(super) machine_name: String,
    pub(super) e2ee_controller: Option<Arc<E2eeMachineLifecycleController>>,
    pub(super) convex_control: Option<Arc<lody_backend::ConvexControlBackend>>,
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
pub(super) fn resolve_embedded_cloud_profile(
    config: &DaemonSubsystemConfig,
) -> Option<ServerProfile> {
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
#[must_use]
pub(crate) enum EmbeddedRemoteSyncOutcome {
    Attached {
        bridge: Arc<lody_backend::CloudSyncBridge>,
        authenticated_user_id: Option<String>,
    },
    Unauthenticated,
    Unavailable,
}

#[cfg(feature = "connected")]
pub(crate) async fn resolve_embedded_remote_sync(
    config: &DaemonSubsystemConfig,
    machine_id: &str,
    e2ee_controller: Option<&Arc<E2eeMachineLifecycleController>>,
    remote_automation: Option<&crate::remote_automation_wiring::EmbeddedRemoteAutomationWiring>,
) -> EmbeddedRemoteSyncOutcome {
    let host_env = config.host_env.as_ref();
    let ca_from_env = host_env.and_then(ca_bundle_from_host_env);
    let profile_with_ca = resolve_embedded_cloud_profile(config);

    let is_cloud_platform = host_env
        .is_some_and(|env| env.platform == lody_env::InstallationPlatform::Cloud)
        || profile_with_ca
            .as_ref()
            .is_some_and(|p| p.supports(lody_ports::PlatformCapability::CloudSync));
    if !is_cloud_platform {
        return EmbeddedRemoteSyncOutcome::Unauthenticated;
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
                return EmbeddedRemoteSyncOutcome::Attached {
                    bridge,
                    authenticated_user_id: None,
                };
            }
        } else if let Some(bridge) = lody_backend::CloudSyncBridge::from_env_with_ca(
            cloud_env.clone(),
            &config.data_dir,
            ca_from_env.clone(),
        ) {
            crate::remote_automation_wiring::configure_embedded_bridge(&bridge, remote_automation);
            attach_e2ee_controller_to_bridge(&bridge, e2ee_controller, None).await;
            return EmbeddedRemoteSyncOutcome::Attached {
                bridge,
                authenticated_user_id: None,
            };
        }
    }

    let Some(host_bridge) = config.host_bridge.as_ref() else {
        return EmbeddedRemoteSyncOutcome::Unauthenticated;
    };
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
                return EmbeddedRemoteSyncOutcome::Unavailable;
            }
        }
    };

    let Some(site_origin) = lody_backend::canonical_http_origin(&endpoints.site_url) else {
        return EmbeddedRemoteSyncOutcome::Unavailable;
    };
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
                return EmbeddedRemoteSyncOutcome::Unavailable;
            }
        }) else {
            sync_control_backend_credentials(config.convex_control.as_ref(), None);
            return EmbeddedRemoteSyncOutcome::Unauthenticated;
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
                    "embedded daemon DesktopHost CLI credential validation failed; continuing without cloud sync"
                );
                return EmbeddedRemoteSyncOutcome::Unavailable;
            }
            Err(join_err) => {
                lody_telemetry::tracing::warn!(
                    error = %join_err,
                    "embedded daemon CLI credential validation task panicked; continuing without cloud sync"
                );
                return EmbeddedRemoteSyncOutcome::Unavailable;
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
                return EmbeddedRemoteSyncOutcome::Unavailable;
            }
        }
    } else {
        let Some(cfg) = lody_backend::CloudSessionConfig::from_env_and_credentials(
            &cloud_env,
            creds,
            ca_from_env,
        ) else {
            return EmbeddedRemoteSyncOutcome::Unavailable;
        };
        cfg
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
            EmbeddedRemoteSyncOutcome::Attached {
                bridge,
                authenticated_user_id: confirmed_user_id,
            }
        }
        Err(err) => {
            lody_telemetry::tracing::warn!(
                error = %err.message,
                "embedded daemon failed to construct in-memory CloudSyncBridge"
            );
            EmbeddedRemoteSyncOutcome::Unavailable
        }
    }
}

#[cfg(not(feature = "connected"))]
async fn resolve_embedded_remote_sync(
    _config: &DaemonSubsystemConfig,
    _machine_id: &str,
) -> lody_entry::DeferredRemoteSyncOutcome {
    lody_entry::DeferredRemoteSyncOutcome::Unauthenticated
}

pub(super) struct EmbeddedDeferredRemoteSyncResolver {
    pub(super) data_dir: PathBuf,
    pub(super) host_env: Option<HostEnv>,
    pub(super) server_profile: Option<ServerProfile>,
    pub(super) host_bridge: Option<Arc<dyn ClientHostBridge>>,
    pub(super) desktop_host_managed: bool,
    #[cfg(feature = "connected")]
    pub(super) e2ee_controller: Option<Arc<E2eeMachineLifecycleController>>,
    #[cfg(feature = "connected")]
    pub(super) convex_control: Option<Arc<lody_backend::ConvexControlBackend>>,
    #[cfg(feature = "connected")]
    pub(super) engine_rooms: Arc<dyn lody_core::EngineRooms>,
    #[cfg(feature = "connected")]
    pub(super) remote_automation:
        Option<Arc<crate::remote_automation_wiring::EmbeddedRemoteAutomationWiring>>,
}

impl lody_entry::DeferredRemoteSyncResolver for EmbeddedDeferredRemoteSyncResolver {
    fn resolve(
        &self,
        machine_id: String,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = lody_entry::DeferredRemoteSyncOutcome> + Send + '_>,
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
                match resolve_embedded_remote_sync(
                    &cfg,
                    &machine_id,
                    self.e2ee_controller.as_ref(),
                    self.remote_automation.as_deref(),
                )
                .await
                {
                    EmbeddedRemoteSyncOutcome::Attached {
                        bridge,
                        authenticated_user_id,
                    } => lody_entry::DeferredRemoteSyncOutcome::Attached {
                        bridge: bridge.with_rooms(Arc::clone(&self.engine_rooms)),
                        authenticated_user_id,
                    },
                    EmbeddedRemoteSyncOutcome::Unauthenticated => {
                        lody_entry::DeferredRemoteSyncOutcome::Unauthenticated
                    }
                    EmbeddedRemoteSyncOutcome::Unavailable => {
                        lody_entry::DeferredRemoteSyncOutcome::Unavailable
                    }
                }
            }
            #[cfg(not(feature = "connected"))]
            {
                resolve_embedded_remote_sync(&cfg, &machine_id).await
            }
        })
    }
}

/// Bridges the desktop personal device's E2EE runtime onto the shared [`LoroEngineHub`]
/// keyring under [`KeyringOwner::Personal`], side by side with the local machine daemon.
pub(super) struct PersonalHubKeyringSync {
    adapter: HubKeyringAdapter,
}

impl PersonalHubKeyringSync {
    pub(super) fn new(hub: Arc<LoroEngineHub>) -> Self {
        Self {
            adapter: HubKeyringAdapter::for_owner(hub, KeyringOwner::Personal),
        }
    }

    pub(super) fn provide_private_keys(&self, engine: &Arc<LoroE2eeRuntimeEngine>) {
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
