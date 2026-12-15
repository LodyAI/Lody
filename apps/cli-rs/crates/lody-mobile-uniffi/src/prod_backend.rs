use async_trait::async_trait;
use lody_backend::{
    ConvexControlBackend, ConvexE2eeBackend, DeviceCredentialResolver, SecretString,
};
use lody_client::{BlindE2eeBackendFactory, ClientHostBridge, LoroE2eeRuntimeEngine};
use lody_core::{
    AuthAndAccessPort, BlobStorePort, E2eeControlPort, EntitlementControlPort, LodyControlBackend,
    NotificationPort, PreviewTunnelPort, PushDeviceRegistration, ScmControlPort, ServerProfile,
    SessionSharePublishRequest, SessionShareRecord, SessionSharingPort, StreamsTokenPort,
};
use lody_ports::{
    BlobUploadRequest, ClockPort, EntitlementStatus, IceServerConfig, IrohRelaySet,
    MachineAccessCheck, MachineAccessDecision, MachineId, NegotiatedUploadPlan, PlatformCapability,
    PortError, PortErrorKind, PortResult, PullRequestAssociation, ScmProviderKind,
    ScmRepoCredential, StreamsSyncToken, UserId, WorkspaceId,
};
use loro_e2ee::loro_e2ee_core::{DeviceId, GroupId};
use loro_e2ee::{
    AccountPairingClaimReply, AccountPairingDeclineReply, AccountPairingPublishReply,
    AccountPairingPublishRequest, AccountPairingRequestRecord, AccountPairingSubmitRequest,
    AccountPairingSummary, AccountPairingWithdrawReply, AppendLedgerReceipt, BackendError,
    E2eeBackend, EnvelopePage, EpochStagedGroupDto, LedgerPage, PairingWireMsg,
    RecoveryVaultCasOutcome, RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto,
    SignedSnapshotRecord, StageToken, StagedEpochBundle,
};
use std::sync::{Arc, RwLock, Weak};

/// Dynamic `lody-backend` adapter for mobile production clients.
///
/// Queries [`ClientHostBridge::current_auth_token`] on every request so bearer
/// tokens refreshed or rotated by the Swift/Kotlin host shell take effect
/// immediately without rebuilding the client runtime.
pub(crate) struct MobileConvexControlBackend {
    inner: Arc<MobileConvexBackendState>,
}

struct MobileConvexBackendState {
    profile: ServerProfile,
    host_bridge: Arc<dyn ClientHostBridge>,
    clock: Arc<dyn ClockPort>,
    read_only_offline: bool,
    fallback_user_id: Option<UserId>,
    cached: RwLock<Option<(Option<String>, Arc<ConvexControlBackend>)>>,
    scm_provider_kind: ScmProviderKind,
}

impl MobileConvexBackendState {
    fn new(
        profile: ServerProfile,
        host_bridge: Arc<dyn ClientHostBridge>,
        clock: Arc<dyn ClockPort>,
        read_only_offline: bool,
        fallback_user_id: Option<UserId>,
    ) -> Self {
        let scm_provider_kind = if profile.server_id.is_official_cloud() {
            ScmProviderKind::GitHubCloud
        } else {
            ScmProviderKind::GenericGit
        };
        Self {
            profile,
            host_bridge,
            clock,
            read_only_offline,
            fallback_user_id,
            cached: RwLock::new(None),
            scm_provider_kind,
        }
    }

    async fn current_token(&self) -> PortResult<Option<String>> {
        if self.read_only_offline {
            return Ok(None);
        }
        let raw = self
            .host_bridge
            .current_auth_token(&self.profile.server_id)
            .await?;
        Ok(raw.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()))
    }

    fn backend_for_token(&self, token: Option<String>) -> PortResult<Arc<ConvexControlBackend>> {
        {
            let guard = self.cached.read().map_err(|_| {
                PortError::new(PortErrorKind::Internal, "backend cache lock poisoned")
            })?;
            if let Some((cached_tok, backend)) = guard.as_ref()
                && *cached_tok == token
            {
                return Ok(Arc::clone(backend));
            }
        }
        let built = Arc::new(ConvexControlBackend::from_profile(
            self.profile.clone(),
            token.clone(),
            Arc::clone(&self.clock),
        )?);
        let mut guard = self
            .cached
            .write()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "backend cache lock poisoned"))?;
        *guard = Some((token, Arc::clone(&built)));
        Ok(built)
    }

    async fn live_backend(&self) -> PortResult<(Option<String>, Arc<ConvexControlBackend>)> {
        let token = self.current_token().await?;
        let backend = self.backend_for_token(token.clone())?;
        Ok((token, backend))
    }
}

impl MobileConvexControlBackend {
    pub(crate) fn new(
        profile: ServerProfile,
        host_bridge: Arc<dyn ClientHostBridge>,
        clock: Arc<dyn ClockPort>,
        read_only_offline: bool,
        fallback_user_id: Option<UserId>,
    ) -> Self {
        Self {
            inner: Arc::new(MobileConvexBackendState::new(
                profile,
                host_bridge,
                clock,
                read_only_offline,
                fallback_user_id,
            )),
        }
    }
}

impl LodyControlBackend for MobileConvexControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.inner.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }

    fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
        (self.inner.profile.supports(PlatformCapability::CloudSync)
            && self.inner.profile.discovery.streams_sync_url.is_some())
        .then_some(self as &dyn E2eeControlPort)
    }

    fn blobs(&self) -> Option<&dyn BlobStorePort> {
        self.inner
            .profile
            .supports(PlatformCapability::CloudSync)
            .then_some(self as &dyn BlobStorePort)
    }

    fn scm(&self) -> Option<&dyn ScmControlPort> {
        self.inner
            .profile
            .supports(PlatformCapability::ScmIntegration)
            .then_some(self as &dyn ScmControlPort)
    }

    fn preview_tunnel(&self) -> Option<&dyn PreviewTunnelPort> {
        self.inner
            .profile
            .supports(PlatformCapability::RemotePreview)
            .then_some(self as &dyn PreviewTunnelPort)
    }

    fn session_sharing(&self) -> Option<&dyn SessionSharingPort> {
        self.inner
            .profile
            .supports(PlatformCapability::TeamSharing)
            .then_some(self as &dyn SessionSharingPort)
    }

    fn notifications(&self) -> Option<&dyn NotificationPort> {
        self.inner
            .profile
            .supports(PlatformCapability::Notifications)
            .then_some(self as &dyn NotificationPort)
    }

    fn entitlement(&self) -> Option<&dyn EntitlementControlPort> {
        self.inner
            .profile
            .supports(PlatformCapability::Billing)
            .then_some(self as &dyn EntitlementControlPort)
    }
}

#[async_trait]
impl AuthAndAccessPort for MobileConvexControlBackend {
    async fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        let (_token, backend) = self.inner.live_backend().await?;
        backend.auth_and_access().verify_machine_access(check).await
    }

    async fn verify_delegated_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        let (_token, backend) = self.inner.live_backend().await?;
        backend
            .auth_and_access()
            .verify_delegated_machine_access(check)
            .await
    }

    async fn register_machine(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<()> {
        let (_token, backend) = self.inner.live_backend().await?;
        backend
            .auth_and_access()
            .register_machine(workspace_id, machine_id)
            .await
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        if self.inner.read_only_offline {
            return Ok(self.inner.fallback_user_id.clone());
        }
        let (token, backend) = self.inner.live_backend().await?;
        if token.is_none() {
            return Ok(self.inner.fallback_user_id.clone());
        }
        match backend.auth_and_access().current_user_id().await {
            Ok(Some(uid)) => Ok(Some(uid)),
            Ok(None) => Ok(self.inner.fallback_user_id.clone()),
            Err(err) => Err(err),
        }
    }
}

#[async_trait]
impl StreamsTokenPort for MobileConvexControlBackend {
    async fn mint_streams_sync_token(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        if self.inner.read_only_offline {
            return Err(PortError::capability_unavailable("cloud_sync"));
        }
        let (token, backend) = self.inner.live_backend().await?;
        let Some(host_token) = token else {
            return Err(PortError::auth_revoked("missing backend auth token"));
        };
        backend
            .streams_tokens()
            .mint_streams_sync_token_with_host_auth(workspace_id, &host_token)
            .await
    }

    async fn mint_streams_sync_token_with_host_auth(
        &self,
        workspace_id: &WorkspaceId,
        host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        if self.inner.read_only_offline {
            return Err(PortError::capability_unavailable("cloud_sync"));
        }
        let trimmed = host_auth_token.trim();
        let backend = self.inner.backend_for_token(Some(trimmed.to_string()))?;
        backend
            .streams_tokens()
            .mint_streams_sync_token_with_host_auth(workspace_id, trimmed)
            .await
    }
}

#[async_trait]
impl E2eeControlPort for MobileConvexControlBackend {
    async fn mint_encrypted_content_token(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
    ) -> PortResult<StreamsSyncToken> {
        let (_token, backend) = self.inner.live_backend().await?;
        let port = backend
            .e2ee_control()
            .ok_or_else(|| PortError::capability_unavailable("e2ee_control"))?;
        port.mint_encrypted_content_token(workspace_id, credential)
            .await
    }

    fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        self.inner.profile.discovery.iroh_relays.as_ref()
    }
}

#[async_trait]
impl BlobStorePort for MobileConvexControlBackend {
    async fn negotiate_upload(&self, req: &BlobUploadRequest) -> PortResult<NegotiatedUploadPlan> {
        let (_token, backend) = self.inner.live_backend().await?;
        let port = backend
            .blobs()
            .ok_or_else(|| PortError::capability_unavailable("cloud_sync"))?;
        port.negotiate_upload(req).await
    }
}

#[async_trait]
impl ScmControlPort for MobileConvexControlBackend {
    fn provider_kind(&self) -> &ScmProviderKind {
        &self.inner.scm_provider_kind
    }

    async fn issue_repo_write_token(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        requester: &UserId,
        machine_id: &MachineId,
    ) -> PortResult<ScmRepoCredential> {
        let (_token, backend) = self.inner.live_backend().await?;
        let port = backend
            .scm()
            .ok_or_else(|| PortError::capability_unavailable("scm"))?;
        port.issue_repo_write_token(workspace_id, repo_full_name, requester, machine_id)
            .await
    }

    async fn associate_pull_request(
        &self,
        association: &PullRequestAssociation,
    ) -> PortResult<bool> {
        let (_token, backend) = self.inner.live_backend().await?;
        let port = backend
            .scm()
            .ok_or_else(|| PortError::capability_unavailable("scm"))?;
        port.associate_pull_request(association).await
    }
}

#[async_trait]
impl PreviewTunnelPort for MobileConvexControlBackend {
    async fn verify_preview_control(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        request_token: &str,
    ) -> PortResult<UserId> {
        let (_token, backend) = self.inner.live_backend().await?;
        let port = backend
            .preview_tunnel()
            .ok_or_else(|| PortError::capability_unavailable("preview_tunnel"))?;
        port.verify_preview_control(workspace_id, machine_id, request_token)
            .await
    }

    async fn issue_ice_servers(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<Vec<IceServerConfig>> {
        let (_token, backend) = self.inner.live_backend().await?;
        let port = backend
            .preview_tunnel()
            .ok_or_else(|| PortError::capability_unavailable("preview_tunnel"))?;
        port.issue_ice_servers(check).await
    }
}

#[async_trait]
impl SessionSharingPort for MobileConvexControlBackend {
    async fn publish_session_share(
        &self,
        req: &SessionSharePublishRequest,
    ) -> PortResult<SessionShareRecord> {
        let (_token, backend) = self.inner.live_backend().await?;
        let port = backend
            .session_sharing()
            .ok_or_else(|| PortError::capability_unavailable("session_sharing"))?;
        port.publish_session_share(req).await
    }

    async fn revoke_session_share(
        &self,
        workspace_id: &WorkspaceId,
        share_id: &str,
    ) -> PortResult<()> {
        let (_token, backend) = self.inner.live_backend().await?;
        let port = backend
            .session_sharing()
            .ok_or_else(|| PortError::capability_unavailable("session_sharing"))?;
        port.revoke_session_share(workspace_id, share_id).await
    }
}

#[async_trait]
impl NotificationPort for MobileConvexControlBackend {
    async fn register_push_device(&self, req: &PushDeviceRegistration) -> PortResult<()> {
        let (_token, backend) = self.inner.live_backend().await?;
        let port = backend
            .notifications()
            .ok_or_else(|| PortError::capability_unavailable("notifications"))?;
        port.register_push_device(req).await
    }
}

#[async_trait]
impl EntitlementControlPort for MobileConvexControlBackend {
    async fn workspace_entitlement(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<EntitlementStatus> {
        let (_token, backend) = self.inner.live_backend().await?;
        let port = backend
            .entitlement()
            .ok_or_else(|| PortError::capability_unavailable("billing"))?;
        port.workspace_entitlement(workspace_id).await
    }
}

struct RuntimeDeviceCredentialResolver {
    engine: Weak<LoroE2eeRuntimeEngine>,
}

#[async_trait]
impl DeviceCredentialResolver for RuntimeDeviceCredentialResolver {
    async fn resolve_device_credential(
        &self,
        workspace_id: &str,
        genesis_hash: Option<&str>,
    ) -> Result<SecretString, BackendError> {
        let Some(engine) = self.engine.upgrade() else {
            return Err(BackendError::Unauthorized(
                "e2ee runtime engine is dropped".to_string(),
            ));
        };
        let ws = WorkspaceId(workspace_id.to_string());
        match engine
            .resolve_active_device_credential_hex(&ws, genesis_hash)
            .await
        {
            Ok(hex_cred) => Ok(SecretString::new(hex_cred.as_str())),
            Err(err) => match err.kind {
                PortErrorKind::NotFound | PortErrorKind::Unavailable => Err(BackendError::NotFound),
                PortErrorKind::Unauthorized | PortErrorKind::Forbidden => {
                    Err(BackendError::Unauthorized(err.message))
                }
                _ => Err(BackendError::Protocol(err.message)),
            },
        }
    }
}

struct MobileDynamicE2eeBackend {
    profile: ServerProfile,
    host_bridge: Arc<dyn ClientHostBridge>,
    inner: ConvexE2eeBackend,
}

impl MobileDynamicE2eeBackend {
    async fn refresh_auth(&self) -> Result<(), BackendError> {
        let token = self
            .host_bridge
            .current_auth_token(&self.profile.server_id)
            .await
            .map_err(|err| BackendError::Unauthorized(err.message))?;
        self.inner.set_auth_token(token);
        Ok(())
    }
}

#[async_trait]
impl E2eeBackend for MobileDynamicE2eeBackend {
    async fn fetch_ledger_events(
        &self,
        group: &GroupId,
        after_seq: u64,
        limit: u32,
    ) -> Result<LedgerPage, BackendError> {
        self.refresh_auth().await?;
        self.inner
            .fetch_ledger_events(group, after_seq, limit)
            .await
    }

    async fn append_ledger_event(
        &self,
        group: &GroupId,
        expected_head_seq: u64,
        signed_event_cbor: Vec<u8>,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        self.refresh_auth().await?;
        self.inner
            .append_ledger_event(group, expected_head_seq, signed_event_cbor)
            .await
    }

    async fn fetch_latest_snapshot(
        &self,
        group: &GroupId,
    ) -> Result<Option<SignedSnapshotRecord>, BackendError> {
        self.refresh_auth().await?;
        self.inner.fetch_latest_snapshot(group).await
    }

    async fn publish_snapshot(
        &self,
        group: &GroupId,
        snapshot: SignedSnapshotRecord,
    ) -> Result<(), BackendError> {
        self.refresh_auth().await?;
        self.inner.publish_snapshot(group, snapshot).await
    }

    async fn fetch_envelopes(
        &self,
        group: &GroupId,
        recipient: &DeviceId,
        cursor: Option<&str>,
    ) -> Result<EnvelopePage, BackendError> {
        self.refresh_auth().await?;
        self.inner.fetch_envelopes(group, recipient, cursor).await
    }

    async fn ack_envelopes(
        &self,
        group: &GroupId,
        recipient: &DeviceId,
        ids: &[String],
    ) -> Result<(), BackendError> {
        self.refresh_auth().await?;
        self.inner.ack_envelopes(group, recipient, ids).await
    }

    async fn stage_epoch(
        &self,
        group: &GroupId,
        staged: StagedEpochBundle,
    ) -> Result<StageToken, BackendError> {
        self.refresh_auth().await?;
        self.inner.stage_epoch(group, staged).await
    }

    async fn commit_staged_epoch(
        &self,
        group: &GroupId,
        stage_token: &StageToken,
        signed_commit_event_cbor: Vec<u8>,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        self.refresh_auth().await?;
        self.inner
            .commit_staged_epoch(group, stage_token, signed_commit_event_cbor)
            .await
    }

    async fn abort_staged_epoch(
        &self,
        group: &GroupId,
        stage_token: &StageToken,
    ) -> Result<(), BackendError> {
        self.refresh_auth().await?;
        self.inner.abort_staged_epoch(group, stage_token).await
    }

    async fn stage_epoch_group(
        &self,
        group: &GroupId,
        staged: EpochStagedGroupDto,
    ) -> Result<StageToken, BackendError> {
        self.refresh_auth().await?;
        self.inner.stage_epoch_group(group, staged).await
    }

    async fn pairing_post(&self, channel_id: &str, msg_cbor: Vec<u8>) -> Result<(), BackendError> {
        self.refresh_auth().await?;
        self.inner.pairing_post(channel_id, msg_cbor).await
    }

    async fn pairing_poll(
        &self,
        channel_id: &str,
        after_seq: u64,
    ) -> Result<Vec<PairingWireMsg>, BackendError> {
        self.refresh_auth().await?;
        self.inner.pairing_poll(channel_id, after_seq).await
    }

    async fn pairing_submit(
        &self,
        req: AccountPairingSubmitRequest,
    ) -> Result<AccountPairingSummary, BackendError> {
        self.refresh_auth().await?;
        self.inner.pairing_submit(req).await
    }

    async fn pairing_list_pending(&self) -> Result<Vec<AccountPairingSummary>, BackendError> {
        self.refresh_auth().await?;
        self.inner.pairing_list_pending().await
    }

    async fn pairing_read(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingRequestRecord>, BackendError> {
        self.refresh_auth().await?;
        self.inner.pairing_read(lookup_id).await
    }

    async fn pairing_withdraw(
        &self,
        lookup_id: &str,
    ) -> Result<AccountPairingWithdrawReply, BackendError> {
        self.refresh_auth().await?;
        self.inner.pairing_withdraw(lookup_id).await
    }

    async fn pairing_decline(
        &self,
        request_id: &str,
    ) -> Result<AccountPairingDeclineReply, BackendError> {
        self.refresh_auth().await?;
        self.inner.pairing_decline(request_id).await
    }

    async fn pairing_publish(
        &self,
        req: AccountPairingPublishRequest,
    ) -> Result<AccountPairingPublishReply, BackendError> {
        self.refresh_auth().await?;
        self.inner.pairing_publish(req).await
    }

    async fn pairing_claim(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingClaimReply>, BackendError> {
        self.refresh_auth().await?;
        self.inner.pairing_claim(lookup_id).await
    }

    async fn vault_put_entry(
        &self,
        vault_id: &str,
        entry: RecoveryVaultCiphertextDto,
    ) -> Result<(), BackendError> {
        self.refresh_auth().await?;
        self.inner.vault_put_entry(vault_id, entry).await
    }

    async fn vault_read_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        self.refresh_auth().await?;
        self.inner.vault_read_entry(vault_id, entry_id).await
    }

    async fn vault_read_index(
        &self,
        vault_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        self.refresh_auth().await?;
        self.inner.vault_read_index(vault_id).await
    }

    async fn vault_cas_index(
        &self,
        vault_id: &str,
        expected: Option<RecoveryVaultIndexVersionDto>,
        next: RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    ) -> Result<RecoveryVaultCasOutcome, BackendError> {
        self.refresh_auth().await?;
        self.inner
            .vault_cas_index(vault_id, expected, next, referenced_entry_ids)
            .await
    }

    async fn vault_delete_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
        expected_index: RecoveryVaultIndexVersionDto,
    ) -> Result<(), BackendError> {
        self.refresh_auth().await?;
        self.inner
            .vault_delete_entry(vault_id, entry_id, expected_index)
            .await
    }

    async fn vault_replace_entry(
        &self,
        vault_id: &str,
        old_entry_id: Option<&str>,
        new_entry: RecoveryVaultCiphertextDto,
        expected: Option<RecoveryVaultIndexVersionDto>,
        next_index: RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    ) -> Result<RecoveryVaultCasOutcome, BackendError> {
        self.refresh_auth().await?;
        self.inner
            .vault_replace_entry(
                vault_id,
                old_entry_id,
                new_entry,
                expected,
                next_index,
                referenced_entry_ids,
            )
            .await
    }
}

/// Builds the production [`LoroE2eeRuntimeEngine`] wired to [`ConvexE2eeBackend`] and dynamic
/// `MobileAuthBridge` + [`RuntimeDeviceCredentialResolver`] injection.
#[cfg(feature = "sqlite-store")]
pub(crate) fn build_production_e2ee_engine(
    repo_client: Arc<loro_repo_client::RepoClient>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    e2ee_store: Arc<loro_e2ee::SqliteE2eeStore>,
    profile: ServerProfile,
    read_only_offline: bool,
    clock: Arc<dyn ClockPort>,
) -> Arc<LoroE2eeRuntimeEngine> {
    Arc::new_cyclic(|weak_engine| {
        let resolver: Arc<dyn DeviceCredentialResolver> =
            Arc::new(RuntimeDeviceCredentialResolver {
                engine: Weak::clone(weak_engine),
            });
        let factory_profile = profile;
        let factory_bridge = Arc::clone(&host_bridge);
        let factory_clock = Arc::clone(&clock);
        let factory: BlindE2eeBackendFactory = Arc::new(move |ws_id: &WorkspaceId| {
            if read_only_offline {
                return None;
            }
            match ConvexE2eeBackend::from_profile_with_resolver(
                factory_profile.clone(),
                ws_id.0.clone(),
                None,
                Arc::clone(&resolver),
                Arc::clone(&factory_clock),
            ) {
                Ok(inner) => Some(Arc::new(MobileDynamicE2eeBackend {
                    profile: factory_profile.clone(),
                    host_bridge: Arc::clone(&factory_bridge),
                    inner,
                }) as Arc<dyn E2eeBackend>),
                Err(err) => {
                    tracing::warn!(
                        workspace_id = %ws_id.0,
                        error = %err,
                        "failed to construct ConvexE2eeBackend for mobile workspace"
                    );
                    None
                }
            }
        });
        LoroE2eeRuntimeEngine::new(
            repo_client,
            control_backend,
            host_bridge,
            e2ee_store as Arc<dyn loro_e2ee::E2eeStore>,
            clock,
        )
        .with_blind_backend_factory(factory)
    })
}
