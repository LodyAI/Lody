use crate::profile::{BackendCapabilities, ServerProfile};
use async_trait::async_trait;
use lody_ports::{
    CloudMachineWakeDecision, CloudMachineWakeRequest, EntitlementStatus, IceServerConfig,
    IrohRelaySet, MachineAccessCheck, MachineAccessDecision, MachineId, ManagedGithubToken,
    ManagedGithubTokenErrorCode, ManagedGithubTokenOutcome, PortError, PortErrorKind, PortResult,
    PullRequestAssociation, ScmProviderKind, ScmRepoCredential, SessionId, StreamsSyncToken,
    UserId, WorkspaceId,
};
use serde::{Deserialize, Serialize};

/// Request payload for publishing a read-only or interactive session share.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSharePublishRequest {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub title: Option<String>,
    pub expires_at_epoch_ms: Option<u64>,
}

/// Published session share metadata returned by the control plane.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionShareRecord {
    pub share_id: String,
    pub share_url: String,
    pub created_at_epoch_ms: u64,
}

/// Device push-notification token registration payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushDeviceRegistration {
    pub platform: String,
    pub device_token: String,
    pub machine_id: Option<MachineId>,
}

/// Authentication, user identity, and machine admission port.
#[async_trait]
pub trait AuthAndAccessPort: Send + Sync {
    /// Checks whether `check.requester_user_id` may access the workspace/machine target.
    async fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision>;

    /// Verifies delegated machine access for both the CLI token user and `check.requester_user_id`.
    async fn verify_delegated_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Err(PortError::capability_unavailable("delegatedMachineAccess"))
    }

    /// Registers a machine under `workspace_id`.
    async fn register_machine(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<()>;

    /// Returns the authenticated account user ID when signed in.
    async fn current_user_id(&self) -> PortResult<Option<UserId>>;

    /// Queries the caller's live role in an ordinary (plaintext cloud) workspace, bound to
    /// `expected_user_id` and `workspace_id`. Never returns a cached role.
    ///
    /// - `Ok(Some(role))`: verified role string from the control plane / Better Auth.
    /// - `Ok(None)`: role is unknown, malformed, or unavailable for this login type.
    /// - `Err(err)`: transient/offline/auth failure (callers must not treat as `session_delete_denied`).
    async fn fetch_ordinary_workspace_role(
        &self,
        _workspace_id: &WorkspaceId,
        _expected_user_id: &UserId,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }

    /// Returns a locally known or cached account user ID without issuing network I/O.
    /// Defaults to `None` when the adapter does not maintain a local cache.
    fn cached_user_id(&self) -> Option<UserId> {
        None
    }

    /// Reports whether a locally known login credential is present without issuing network I/O
    /// (`None` if the adapter does not track local credential presence).
    fn has_local_auth_credential(&self) -> Option<bool> {
        None
    }

    /// Ensures a target Lody Cloud Machine is awake before remote dispatch or
    /// delegated completion delivery.
    async fn ensure_cloud_machine_awake(
        &self,
        _request: &CloudMachineWakeRequest,
    ) -> PortResult<CloudMachineWakeDecision> {
        Ok(CloudMachineWakeDecision::NotCloudMachine)
    }
}

/// Sync-token minting port for Loro Streams rooms.
#[async_trait]
pub trait StreamsTokenPort: Send + Sync {
    /// Mints a short-lived sync token for `workspace_id`.
    async fn mint_streams_sync_token(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken>;

    /// Mints a short-lived workspace sync token authenticated with the caller's current host
    /// bearer token.
    ///
    /// Implementations that manage host authentication internally default to
    /// [`Self::mint_streams_sync_token`]. Implementations must never echo `host_auth_token`
    /// back as the workspace Streams Sync Token.
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        workspace_id: &WorkspaceId,
        _host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.mint_streams_sync_token(workspace_id).await
    }
}

/// Encrypted-workspace control-plane port (content tokens and Iroh relays).
#[async_trait]
pub trait E2eeControlPort: Send + Sync {
    /// Mints an encrypted-content access token backed by the caller's E2EE credential.
    async fn mint_encrypted_content_token(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
    ) -> PortResult<StreamsSyncToken>;

    /// Returns relay endpoints configured for this control plane.
    fn iroh_relays(&self) -> Option<&IrohRelaySet>;
}

/// Source-control integration port (GitHub/GitLab/Gitea/generic git).
#[async_trait]
pub trait ScmControlPort: Send + Sync {
    /// Identifies the underlying SCM provider kind.
    fn provider_kind(&self) -> &ScmProviderKind;

    /// Issues a scoped repository write token for a machine action.
    async fn issue_repo_write_token(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        requester: &UserId,
        machine_id: &MachineId,
    ) -> PortResult<ScmRepoCredential>;

    /// Issues a managed GitHub poll token with expiry, rate-limit scope, and typed error codes.
    async fn issue_managed_github_poll_token(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        requester: &UserId,
        machine_id: &MachineId,
        _invalidated_personal_token: Option<&str>,
    ) -> PortResult<ManagedGithubTokenOutcome> {
        match self
            .issue_repo_write_token(workspace_id, repo_full_name, requester, machine_id)
            .await
        {
            Ok(cred) => Ok(ManagedGithubTokenOutcome::Issued(ManagedGithubToken::new(
                cred.token,
                None,
                cred.source,
                None,
            ))),
            Err(err)
                if err.kind == PortErrorKind::Unauthorized || err.disposition.is_auth_revoked() =>
            {
                Ok(ManagedGithubTokenOutcome::Rejected {
                    code: ManagedGithubTokenErrorCode::Unauthorized,
                    message: err.message,
                })
            }
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                Ok(ManagedGithubTokenOutcome::Rejected {
                    code: ManagedGithubTokenErrorCode::RepoNotAuthorized,
                    message: err.message,
                })
            }
            Err(err) if err.kind == PortErrorKind::NotFound => {
                Ok(ManagedGithubTokenOutcome::Rejected {
                    code: ManagedGithubTokenErrorCode::RepoNotLinked,
                    message: err.message,
                })
            }
            Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => {
                Ok(ManagedGithubTokenOutcome::Rejected {
                    code: ManagedGithubTokenErrorCode::PersonalUnavailable,
                    message: err.message,
                })
            }
            Err(err) => Err(err),
        }
    }

    /// Associates a pull request with a session in the control plane.
    async fn associate_pull_request(
        &self,
        association: &PullRequestAssociation,
    ) -> PortResult<bool>;
}

/// Preview tunnel authorization and ICE server provisioning port.
#[async_trait]
pub trait PreviewTunnelPort: Send + Sync {
    /// Verifies a preview control request token and returns the authorized user ID.
    async fn verify_preview_control(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        request_token: &str,
    ) -> PortResult<UserId>;

    /// Issues ICE servers for WebRTC/Iroh peer connectivity.
    async fn issue_ice_servers(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<Vec<IceServerConfig>>;
}

/// Session-sharing publication and revocation port.
#[async_trait]
pub trait SessionSharingPort: Send + Sync {
    /// Publishes a shareable snapshot for a session.
    async fn publish_session_share(
        &self,
        req: &SessionSharePublishRequest,
    ) -> PortResult<SessionShareRecord>;

    /// Revokes an existing session share.
    async fn revoke_session_share(
        &self,
        workspace_id: &WorkspaceId,
        share_id: &str,
    ) -> PortResult<()>;
}

/// Push-notification device registration and cloud alert delivery port.
#[async_trait]
pub trait NotificationPort: Send + Sync {
    /// Registers a mobile or desktop push token with the control plane.
    async fn register_push_device(&self, req: &PushDeviceRegistration) -> PortResult<()>;

    async fn notify_session_completed(
        &self,
        _req: &lody_ports::TurnOutcomeNotificationRequest,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable(
            "notifications.notify_session_completed",
        ))
    }

    async fn notify_permission_requested(
        &self,
        _req: &lody_ports::PermissionNotificationRequest,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable(
            "notifications.notify_permission_requested",
        ))
    }

    async fn record_permission_requested(
        &self,
        _req: &lody_ports::PermissionNotificationRequest,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable(
            "notifications.record_permission_requested",
        ))
    }

    async fn resolve_permission_requested(
        &self,
        _req: &lody_ports::PermissionResolutionRequest,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable(
            "notifications.resolve_permission_requested",
        ))
    }

    async fn sync_live_activity_summary(
        &self,
        _req: &lody_ports::LiveActivitySummaryRequest,
    ) -> PortResult<lody_ports::LiveActivitySyncResult> {
        Err(PortError::capability_unavailable(
            "notifications.sync_live_activity_summary",
        ))
    }
}

/// Workspace billing and entitlement status port.
#[async_trait]
pub trait EntitlementControlPort: Send + Sync {
    /// Queries the current entitlement state for `workspace_id`.
    async fn workspace_entitlement(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<EntitlementStatus>;

    /// Returns true only when the workspace has an active, non-pending paid plan.
    async fn allows_large_file_download(&self, _workspace_id: &WorkspaceId) -> PortResult<bool> {
        Ok(false)
    }
}

/// One machine entry returned by `machines:listVisibleMachines`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisibleMachineRecord {
    pub machine_id: String,
    pub owner_user_id: String,
    #[serde(default)]
    pub shared_with_team: bool,
    #[serde(default)]
    pub updated_at: u64,
}

/// One local project entry returned by `localProjects:listVisibleLocalProjects`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisibleLocalProjectRecord {
    pub machine_id: String,
    pub local_project_id: String,
}

/// One member-scoped read grant in `machines:listSessionAccess`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberReadSharedSession {
    pub session_id: String,
    pub user_id: String,
}

/// One machine's session read grants returned by `machines:listSessionAccess`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSessionReadGrants {
    pub machine_id: String,
    #[serde(default)]
    pub read_shared_session_ids: Vec<String>,
    #[serde(default)]
    pub member_read_shared_sessions: Vec<MemberReadSharedSession>,
}

/// Plaintext cloud workspace visibility facts fetched from the control plane.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceVisibilityFacts {
    #[serde(default)]
    pub machines: Vec<VisibleMachineRecord>,
    #[serde(default)]
    pub local_projects: Vec<VisibleLocalProjectRecord>,
    #[serde(default)]
    pub session_access: Vec<MachineSessionReadGrants>,
}

/// Plaintext cloud workspace visibility query port.
#[async_trait]
pub trait WorkspaceVisibilityPort: Send + Sync {
    /// Fetches visible machines, local projects, and session read grants for `workspace_id`
    /// on behalf of the currently signed-in account.
    async fn fetch_workspace_visibility(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceVisibilityFacts>;
}

/// Vendor-neutral control-plane root port consumed by `lody-client` and `lody-daemon`.
///
/// Implementations live exclusively in L3 backend adapter crates (such as `lody-backend`)
/// and are assembled only at L3 composition roots.
pub trait LodyControlBackend: Send + Sync {
    /// Returns the resolved [`ServerProfile`] for this backend connection.
    fn profile(&self) -> &ServerProfile;

    /// Returns the server-advertised [`BackendCapabilities`].
    fn capabilities(&self) -> &BackendCapabilities {
        &self.profile().discovery.capabilities
    }

    /// Required authentication and machine-access port.
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort;

    /// Required Loro Streams sync-token port.
    fn streams_tokens(&self) -> &dyn StreamsTokenPort;

    /// Optional E2EE control-plane port.
    fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
        None
    }

    /// Optional SCM integration port.
    fn scm(&self) -> Option<&dyn ScmControlPort> {
        None
    }

    /// Optional preview tunnel and ICE provisioning port.
    fn preview_tunnel(&self) -> Option<&dyn PreviewTunnelPort> {
        None
    }

    /// Optional session-sharing port.
    fn session_sharing(&self) -> Option<&dyn SessionSharingPort> {
        None
    }

    /// Optional push-notification port.
    fn notifications(&self) -> Option<&dyn NotificationPort> {
        None
    }

    /// Optional entitlement query port.
    fn entitlement(&self) -> Option<&dyn EntitlementControlPort> {
        None
    }

    /// Optional plaintext cloud workspace visibility query port.
    fn workspace_visibility(&self) -> Option<&dyn WorkspaceVisibilityPort> {
        None
    }

    /// Reports a freshly minted Streams grant to the transport route selector (no-op unless
    /// a route-probing overlay is wired).
    fn observe_streams_grant(&self, _owner_id: &str, _grant: &StreamsSyncToken) {}

    /// Releases a previously reported Streams grant owner on eviction or shutdown.
    fn release_streams_grant(&self, _owner_id: &str) {}
}
