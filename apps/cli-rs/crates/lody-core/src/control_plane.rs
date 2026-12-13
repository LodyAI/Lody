use crate::e2ee::{
    E2eeMachineBootstrapReply, E2eeMachineBootstrapWorkspace, E2eeMachinePairingCompleteReply,
    LocalE2eePrepareResponseV2, RemoteMachineCommandV2, RemoteMachineOfferV2,
    RemoteMachineStatusV2,
};
use crate::profile::{BackendCapabilities, ServerProfile};
use async_trait::async_trait;
use lody_ports::{
    BlobUploadRequest, EntitlementStatus, IceServerConfig, IrohRelaySet, MachineAccessCheck,
    MachineAccessDecision, MachineId, NegotiatedUploadPlan, PortError, PortResult,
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

/// Remote machine pairing cloud control port aligned with `packages/cloud-api/src/e2ee-machine-pairing.ts`.
///
/// Implementations enforce profile origin pinning, workspace/expiry binding, secret redaction,
/// and strict wire schema validation before returning statuses or bootstrap snapshots.
#[async_trait]
pub trait RemoteMachinePairingPort: Send + Sync {
    /// Initiates a signed remote machine pairing session (`e2eeMachinePairing:begin`).
    async fn begin(
        &self,
        workspace_id: &WorkspaceId,
        offer: &RemoteMachineOfferV2,
    ) -> PortResult<RemoteMachineStatusV2>;

    /// Claims an offer from a joining machine via the fixed HTTPS ingress endpoint
    /// (`POST /api/e2ee/machine-pairing/claim`) with bounded retries for transient transport/gateway errors.
    async fn claim(
        &self,
        workspace_id: &WorkspaceId,
        command: &RemoteMachineCommandV2,
        material: &LocalE2eePrepareResponseV2,
    ) -> PortResult<RemoteMachineStatusV2>;

    /// Inspects current pairing state on the approver side (`e2eeMachinePairing:inspect`).
    async fn inspect(
        &self,
        workspace_id: &WorkspaceId,
        pairing_session_id: [u8; 16],
    ) -> PortResult<RemoteMachineStatusV2>;

    /// Authorizes a claimed machine onto an existing epoch (`e2eeMachinePairing:authorizeExisting`).
    async fn authorize_existing(
        &self,
        workspace_id: &WorkspaceId,
        pairing_session_id: [u8; 16],
    ) -> PortResult<RemoteMachineStatusV2>;

    /// Cancels an active pairing session (`e2eeMachinePairing:cancel`).
    async fn cancel(
        &self,
        workspace_id: &WorkspaceId,
        pairing_session_id: [u8; 16],
    ) -> PortResult<RemoteMachineStatusV2>;

    /// Marks pairing complete and optionally returns inline bootstrap authorization (`e2eeMachinePairing:complete`).
    ///
    /// Returning `Ok` does not by itself authorize workspace activation: callers must still verify
    /// `status` is `Admitted` | `Ready`, replay ledger history from the pinned `genesis_hash`, and
    /// validate any inline or queried bootstrap with `verify_workspace_scope` /
    /// `E2eeMachinePairingCompleteReply::verify_complete_authorized`.
    async fn complete(
        &self,
        workspace_id: &WorkspaceId,
        pairing_session_id: [u8; 16],
    ) -> PortResult<E2eeMachinePairingCompleteReply>;

    /// Queries the machine's credential-scoped authorization snapshot (`e2eeMachinePairing:bootstrap`).
    ///
    /// Callers MUST validate `Authorized` replies with [`E2eeMachineBootstrapReply::verify_workspace_scope`]
    /// (exact single workspace, `user_id == expected_account_id`, matching `genesis_hash`) or call
    /// [`Self::bootstrap_verified`] before treating the machine as joined.
    async fn bootstrap(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<E2eeMachineBootstrapReply>;

    /// Queries `e2eeMachinePairing:bootstrap` and fails closed unless it authorizes the exact single
    /// `(expected_account_id, workspace_id, expected_genesis_hash)` machine scope.
    async fn bootstrap_verified(
        &self,
        workspace_id: &WorkspaceId,
        expected_account_id: &str,
        expected_genesis_hash: [u8; 32],
        machine_id: &MachineId,
    ) -> PortResult<E2eeMachineBootstrapWorkspace> {
        let reply = self.bootstrap(workspace_id, machine_id).await?;
        reply
            .verify_workspace_scope(
                Some(expected_account_id),
                &workspace_id.0,
                Some(expected_genesis_hash),
            )
            .cloned()
    }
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

    /// Optional remote machine pairing cloud port.
    fn remote_machine_pairing(&self) -> Option<&dyn RemoteMachinePairingPort> {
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
