use crate::profile::{BackendCapabilities, ServerProfile};
use async_trait::async_trait;
use lody_ports::{
    BlobUploadRequest, EntitlementStatus, IceServerConfig, IrohRelaySet, MachineAccessCheck,
    MachineAccessDecision, MachineId, NegotiatedUploadPlan, PortResult, PullRequestAssociation,
    ScmProviderKind, ScmRepoCredential, SessionId, StreamsSyncToken, UserId, WorkspaceId,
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

    /// Registers a machine under `workspace_id`.
    async fn register_machine(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<()>;

    /// Returns the authenticated account user ID when signed in.
    async fn current_user_id(&self) -> PortResult<Option<UserId>>;

    /// Reports whether a locally known login credential is present without issuing network I/O
    /// (`None` if the adapter does not track local credential presence).
    fn has_local_auth_credential(&self) -> Option<bool> {
        None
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
}

/// Encrypted Loro Streams content grant returned by [`E2eeControlPort::mint_encrypted_content_grant`].
#[derive(Clone, PartialEq, Eq)]
pub struct EncryptedContentTokenGrant {
    pub token: String,
    pub gateway_base_url: String,
    pub bucket_id: Option<String>,
    pub expires_at_epoch_ms: u64,
}

impl std::fmt::Debug for EncryptedContentTokenGrant {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EncryptedContentTokenGrant")
            .field("token", &"[REDACTED]")
            .field("gateway_base_url", &self.gateway_base_url)
            .field("bucket_id", &self.bucket_id)
            .field("expires_at_epoch_ms", &self.expires_at_epoch_ms)
            .finish()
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

    /// Mints an encrypted-content access grant carrying gateway URL and optional isolated bucket ID,
    /// optionally forwarding a rejected token so retries avoid reusing invalidated credentials.
    async fn mint_encrypted_content_grant(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
        _rejected_token: Option<&str>,
    ) -> PortResult<EncryptedContentTokenGrant> {
        let tok = self
            .mint_encrypted_content_token(workspace_id, credential)
            .await?;
        Ok(EncryptedContentTokenGrant {
            token: tok.token,
            gateway_base_url: tok.sync_url,
            bucket_id: None,
            expires_at_epoch_ms: tok.expires_at_epoch_ms,
        })
    }

    /// Returns relay endpoints configured for this control plane.
    fn iroh_relays(&self) -> Option<&IrohRelaySet>;
}

/// Blob storage negotiation port for large attachments and snapshots.
#[async_trait]
pub trait BlobStorePort: Send + Sync {
    /// Negotiates direct or staged upload parameters for a content-addressed blob.
    async fn negotiate_upload(&self, req: &BlobUploadRequest) -> PortResult<NegotiatedUploadPlan>;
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

/// Push-notification device registration port.
#[async_trait]
pub trait NotificationPort: Send + Sync {
    /// Registers a mobile or desktop push token with the control plane.
    async fn register_push_device(&self, req: &PushDeviceRegistration) -> PortResult<()>;
}

/// Workspace billing and entitlement status port.
#[async_trait]
pub trait EntitlementControlPort: Send + Sync {
    /// Queries the current entitlement state for `workspace_id`.
    async fn workspace_entitlement(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<EntitlementStatus>;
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

    /// Optional blob storage negotiation port.
    fn blobs(&self) -> Option<&dyn BlobStorePort> {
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
}
