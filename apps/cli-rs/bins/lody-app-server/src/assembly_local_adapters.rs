use super::*;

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

#[cfg(test)]
struct DisconnectedRepoTransport;

#[cfg(test)]
#[async_trait]
impl RepoTransport for DisconnectedRepoTransport {
    async fn send_request(&self, _env: &ClientEnvelope) -> Result<(), ClientError> {
        Err(ClientError::Rejected(
            "loro-repo engine transport is not connected".to_string(),
        ))
    }

    async fn send_keyring_secret(
        &self,
        _env: &KeyringSecretEnvelope,
        _secret: &[u8],
    ) -> Result<(), ClientError> {
        Err(ClientError::Rejected(
            "loro-repo engine transport is not connected".to_string(),
        ))
    }

    async fn recv(&self) -> Result<Option<ServerMessage>, ClientError> {
        Ok(None)
    }

    async fn close(&self) -> Result<(), ClientError> {
        Ok(())
    }
}

/// Constructs a disconnected in-memory [`RepoClient`] strictly for `#[cfg(test)]` suites.
#[cfg(test)]
pub fn disconnected_repo_client_for_tests() -> Arc<RepoClient> {
    RepoClient::new(
        Box::new(DisconnectedRepoTransport),
        ClientOptions::default(),
    )
}
