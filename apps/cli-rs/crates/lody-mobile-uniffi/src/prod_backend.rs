//! Production Convex control/E2EE backend adapter for mobile FFI.
//!
//! Hard invariants (`apps/cli-rs/AGENTS.md`):
//! - JWT exchange never falls back to raw Better Auth tokens on `401`/`404` (`401` clears cache & retries once);
//!   enforced by [`ConvexJwtBroker`] and [`with_convex_auth_retry`] in `lody-backend::convex_auth`.
//! - Streams bearer tokens never equal 32B raw device credentials; typed origin newtypes prevent URL mix-ups.
//! - `DeviceCredentialResolver` callbacks must never `await` internal `E2eeRuntime` locks (deadlock-free order).

use async_trait::async_trait;
use lody_backend::convex_auth::{parse_jwt_sub, post_convex_rpc};
use lody_backend::{
    BrokeredConvexAuth, ConvexAuthProvider, ConvexControlBackend, ConvexE2eeBackend,
    ConvexJwtBroker, DeviceCredentialResolver, HostAuthTokenSource, SecretString,
    with_convex_auth_retry,
};
use lody_client::{
    BlindE2eeBackendFactory, ClientHostBridge, E2eeCloudRpcPort, E2eeConvexEndpoint,
    LoroE2eeRuntimeEngine,
};
use lody_core::{
    AuthAndAccessPort, ControlApiUrl, E2eeControlPort, EntitlementControlPort, LodyControlBackend,
    NotificationPort, PreviewTunnelPort, PushDeviceRegistration, ScmControlPort, ServerId,
    ServerProfile, SessionSharePublishRequest, SessionShareRecord, SessionSharingPort,
    StreamsSyncUrl, StreamsTokenPort, WorkspaceVisibilityFacts, WorkspaceVisibilityPort,
};
use lody_ports::{
    ClockPort, EntitlementStatus, IceServerConfig, IrohRelaySet, MachineAccessCheck,
    MachineAccessDecision, MachineId, PlatformCapability, PortError, PortErrorKind, PortResult,
    PullRequestAssociation, ScmProviderKind, ScmRepoCredential, StreamsSyncToken, UserId,
    WorkspaceId,
};
use loro_e2ee::{BackendError, E2eeBackend};
use serde_json::Value;
use std::collections::BTreeMap;
use std::future::Future;
use std::sync::{Arc, RwLock, Weak};

#[derive(Clone)]
pub(crate) struct CachedAttachmentToken {
    pub(crate) token: String,
    refresh_after_ms: u64,
}

/// Host shell Better Auth session, read fresh on every request (`None` while `readOnlyOffline`).
struct HostBridgeAuthSource {
    server_id: ServerId,
    host_bridge: Arc<dyn ClientHostBridge>,
    read_only_offline: bool,
}

#[async_trait]
impl HostAuthTokenSource for HostBridgeAuthSource {
    async fn host_auth_token(&self) -> PortResult<Option<String>> {
        if self.read_only_offline {
            return Ok(None);
        }
        let raw = self.host_bridge.current_auth_token(&self.server_id).await?;
        Ok(raw.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()))
    }
}

/// Dynamic `lody-backend` adapter for mobile production clients.
///
/// Queries [`ClientHostBridge::current_auth_token`] on every request so bearer
/// tokens refreshed or rotated by the Swift/Kotlin host shell take effect
/// immediately without rebuilding the client runtime.
///
/// Routes `/api/loro-streams/token` with the raw Better Auth credential, and
/// routes Convex `/api/query`, `/api/mutation`, `/api/action` calls with a
/// short-lived Convex JWT exchanged via `GET /api/auth/convex/token` (with
/// 60s-early expiry caching and 401 single retry).
pub(crate) struct MobileConvexControlBackend {
    inner: Arc<MobileConvexBackendState>,
}

struct MobileConvexBackendState {
    profile: ServerProfile,
    control_api_url: ControlApiUrl,
    streams_sync_url: Option<StreamsSyncUrl>,
    clock: Arc<dyn ClockPort>,
    read_only_offline: bool,
    fallback_user_id: Option<UserId>,
    auth_source: Arc<HostBridgeAuthSource>,
    jwt_broker: Arc<ConvexJwtBroker>,
    auth: BrokeredConvexAuth,
    cached: RwLock<Option<(Option<String>, Arc<ConvexControlBackend>)>>,
    attachment_tokens: RwLock<BTreeMap<String, CachedAttachmentToken>>,
    scm_provider_kind: ScmProviderKind,
}

impl MobileConvexBackendState {
    fn new(
        profile: ServerProfile,
        host_bridge: Arc<dyn ClientHostBridge>,
        clock: Arc<dyn ClockPort>,
        read_only_offline: bool,
        fallback_user_id: Option<UserId>,
    ) -> PortResult<Self> {
        let control_api_url = profile.control_api_url()?;
        let streams_sync_url = profile.typed_streams_sync_url()?;
        let scm_provider_kind = if profile.server_id.is_official_cloud() {
            ScmProviderKind::GitHubCloud
        } else {
            ScmProviderKind::GenericGit
        };
        let jwt_broker = Arc::new(ConvexJwtBroker::new(&profile, Arc::clone(&clock))?);
        let auth_source = Arc::new(HostBridgeAuthSource {
            server_id: profile.server_id.clone(),
            host_bridge,
            read_only_offline,
        });
        let auth = BrokeredConvexAuth::new(
            Arc::clone(&auth_source) as Arc<dyn HostAuthTokenSource>,
            Arc::clone(&jwt_broker),
        );
        Ok(Self {
            profile,
            control_api_url,
            streams_sync_url,
            clock,
            read_only_offline,
            fallback_user_id,
            auth_source,
            jwt_broker,
            auth,
            cached: RwLock::new(None),
            attachment_tokens: RwLock::new(BTreeMap::new()),
            scm_provider_kind,
        })
    }

    async fn current_token(&self) -> PortResult<Option<String>> {
        self.auth_source.host_auth_token().await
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

    async fn live_better_auth_backend(
        &self,
    ) -> PortResult<(Option<String>, Arc<ConvexControlBackend>)> {
        let token = self.current_token().await?;
        let backend = self.backend_for_token(token.clone())?;
        Ok((token, backend))
    }

    async fn call_convex_with_retry<T, F, Fut>(&self, op: F) -> PortResult<T>
    where
        F: Fn(Arc<ConvexControlBackend>) -> Fut,
        Fut: Future<Output = PortResult<T>>,
    {
        let op = &op;
        with_convex_auth_retry(&self.auth, |convex_token| {
            let backend = self.backend_for_token(convex_token);
            async move { op(backend?).await }
        })
        .await
    }
}

impl MobileConvexControlBackend {
    pub(crate) fn new(
        profile: ServerProfile,
        host_bridge: Arc<dyn ClientHostBridge>,
        clock: Arc<dyn ClockPort>,
        read_only_offline: bool,
        fallback_user_id: Option<UserId>,
    ) -> PortResult<Self> {
        Ok(Self {
            inner: Arc::new(MobileConvexBackendState::new(
                profile,
                host_bridge,
                clock,
                read_only_offline,
                fallback_user_id,
            )?),
        })
    }

    pub(crate) fn jwt_broker(&self) -> Arc<ConvexJwtBroker> {
        Arc::clone(&self.inner.jwt_broker)
    }

    pub(crate) fn cached_attachment_token(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<CachedAttachmentToken>> {
        let now_ms = self.inner.clock.now_epoch_ms().as_u64();
        let guard = self.inner.attachment_tokens.read().map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "attachment token cache lock poisoned",
            )
        })?;
        Ok(guard
            .get(&workspace_id.0)
            .filter(|entry| entry.refresh_after_ms > now_ms)
            .cloned())
    }

    pub(crate) fn evict_attachment_token(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let mut guard = self.inner.attachment_tokens.write().map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "attachment token cache lock poisoned",
            )
        })?;
        guard.remove(&workspace_id.0);
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn seed_cached_attachment_token_for_test(
        &self,
        workspace_id: &WorkspaceId,
        token: String,
    ) {
        let future_ms = self
            .inner
            .clock
            .now_epoch_ms()
            .as_u64()
            .saturating_add(600_000);
        if let Ok(mut guard) = self.inner.attachment_tokens.write() {
            guard.insert(
                workspace_id.0.clone(),
                CachedAttachmentToken {
                    token,
                    refresh_after_ms: future_ms,
                },
            );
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
            && self.inner.streams_sync_url.is_some())
        .then_some(self as &dyn E2eeControlPort)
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

    fn workspace_visibility(&self) -> Option<&dyn WorkspaceVisibilityPort> {
        self.inner
            .profile
            .supports(PlatformCapability::CloudSync)
            .then_some(self as &dyn WorkspaceVisibilityPort)
    }
}

#[async_trait]
impl WorkspaceVisibilityPort for MobileConvexControlBackend {
    async fn fetch_workspace_visibility(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceVisibilityFacts> {
        if self.inner.read_only_offline {
            return Err(PortError::capability_unavailable("cloud_sync"));
        }
        self.inner
            .call_convex_with_retry(|backend| async move {
                let port = backend
                    .workspace_visibility()
                    .ok_or_else(|| PortError::capability_unavailable("workspace_visibility"))?;
                port.fetch_workspace_visibility(workspace_id).await
            })
            .await
    }
}

#[async_trait]
impl AuthAndAccessPort for MobileConvexControlBackend {
    async fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        self.inner
            .call_convex_with_retry(|backend| async move {
                backend.auth_and_access().verify_machine_access(check).await
            })
            .await
    }

    async fn verify_delegated_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        self.inner
            .call_convex_with_retry(|backend| async move {
                backend
                    .auth_and_access()
                    .verify_delegated_machine_access(check)
                    .await
            })
            .await
    }

    async fn register_machine(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<()> {
        self.inner
            .call_convex_with_retry(|backend| async move {
                backend
                    .auth_and_access()
                    .register_machine(workspace_id, machine_id)
                    .await
            })
            .await
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        if self.inner.read_only_offline {
            return Ok(self.inner.fallback_user_id.clone());
        }
        let Some(raw_token) = self.inner.current_token().await? else {
            return Ok(self.inner.fallback_user_id.clone());
        };
        if let Some(sub) = parse_jwt_sub(&raw_token) {
            return Ok(Some(UserId(sub)));
        }
        if let Some(ref uid) = self.inner.fallback_user_id {
            return Ok(Some(uid.clone()));
        }
        let resolved = self
            .inner
            .jwt_broker
            .resolve_convex_token(&raw_token)
            .await?;
        Ok(parse_jwt_sub(&resolved).map(UserId))
    }

    async fn fetch_ordinary_workspace_role(
        &self,
        workspace_id: &WorkspaceId,
        expected_user_id: &UserId,
    ) -> PortResult<Option<String>> {
        if self.inner.read_only_offline {
            return Err(PortError::retryable("client is offline", None));
        }
        let (host_token, backend) = self.inner.live_better_auth_backend().await?;
        let Some(host_token) = host_token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty() && !lody_backend::convex_auth::is_three_segment_jwt(t))
        else {
            return Ok(None);
        };
        backend
            .fetch_ordinary_workspace_role_with_host_session(
                &host_token,
                workspace_id,
                expected_user_id,
            )
            .await
    }

    fn cached_user_id(&self) -> Option<UserId> {
        if let Some(ref uid) = self.inner.fallback_user_id {
            let trimmed = uid.0.trim();
            if !trimmed.is_empty() {
                return Some(UserId(trimmed.to_string()));
            }
        }
        if let Some(sub) = self.inner.jwt_broker.cached_jwt_sub() {
            return Some(UserId(sub));
        }
        if let Ok(guard) = self.inner.cached.read()
            && let Some((Some(tok), _)) = guard.as_ref()
            && let Some(sub) = parse_jwt_sub(tok)
        {
            return Some(UserId(sub));
        }
        None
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
        let (token, backend) = self.inner.live_better_auth_backend().await?;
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

fn parse_encrypted_content_token_reply(
    response: &Value,
    now_ms: u64,
) -> PortResult<(StreamsSyncToken, Option<CachedAttachmentToken>)> {
    lody_backend::loro_streams::validate_e2ee_content_bucket_value(response)?;
    let invalid = || PortError::new(PortErrorKind::Forbidden, "invalid encrypted content grant");
    let expires_in_secs = response["expiresIn"].as_u64();
    let expires_at_epoch_ms = response["expiresAt"]
        .as_u64()
        .or_else(|| expires_in_secs.map(|secs| now_ms.saturating_add(secs.saturating_mul(1_000))))
        .ok_or_else(invalid)?;
    let attachment_token = response["attachmentToken"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|att_tok| {
            let lead_ms = if expires_in_secs.is_some_and(|s| s > 60) {
                30_000
            } else {
                0
            };
            CachedAttachmentToken {
                token: att_tok.to_string(),
                refresh_after_ms: expires_at_epoch_ms.saturating_sub(lead_ms),
            }
        });
    let route_candidates = response
        .get("routeCandidates")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect::<Vec<_>>()
        });
    let sync_token = StreamsSyncToken {
        token: response["token"].as_str().ok_or_else(invalid)?.to_owned(),
        sync_url: response["gatewayBaseUrl"]
            .as_str()
            .ok_or_else(invalid)?
            .trim_end_matches('/')
            .to_owned(),
        shard_host_suffix: response
            .get("shardHostSuffix")
            .and_then(Value::as_str)
            .and_then(lody_ports::normalize_streams_shard_host_suffix),
        route_candidates: lody_ports::sanitize_streams_route_candidates(route_candidates),
        expires_at_epoch_ms,
    };
    Ok((sync_token, attachment_token))
}

#[async_trait]
impl E2eeControlPort for MobileConvexControlBackend {
    async fn mint_encrypted_content_token(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
    ) -> PortResult<StreamsSyncToken> {
        // Mobile authenticates Convex with a bearer JWT. Only a CLI session
        // may supply cliToken in the request body.
        let response = self
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeContentStreamsToken {
                workspace_id: workspace_id.0.clone(),
                credential: zeroize::Zeroizing::new(credential.to_string()),
                rejected_token: None,
                rpc_only: None,
            })
            .await?;
        let now_ms = self.inner.clock.now_epoch_ms().as_u64();
        let (sync_token, attachment_token) =
            parse_encrypted_content_token_reply(&response, now_ms)?;
        if let Some(cached) = attachment_token
            && let Ok(mut guard) = self.inner.attachment_tokens.write()
        {
            guard.insert(workspace_id.0.clone(), cached);
        }
        Ok(sync_token)
    }

    fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        self.inner.profile.discovery.iroh_relays.as_ref()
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
        self.inner
            .call_convex_with_retry(|backend| async move {
                let port = backend
                    .scm()
                    .ok_or_else(|| PortError::capability_unavailable("scm"))?;
                port.issue_repo_write_token(workspace_id, repo_full_name, requester, machine_id)
                    .await
            })
            .await
    }

    async fn associate_pull_request(
        &self,
        association: &PullRequestAssociation,
    ) -> PortResult<bool> {
        self.inner
            .call_convex_with_retry(|backend| async move {
                let port = backend
                    .scm()
                    .ok_or_else(|| PortError::capability_unavailable("scm"))?;
                port.associate_pull_request(association).await
            })
            .await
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
        self.inner
            .call_convex_with_retry(|backend| async move {
                let port = backend
                    .preview_tunnel()
                    .ok_or_else(|| PortError::capability_unavailable("preview_tunnel"))?;
                port.verify_preview_control(workspace_id, machine_id, request_token)
                    .await
            })
            .await
    }

    async fn issue_ice_servers(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<Vec<IceServerConfig>> {
        self.inner
            .call_convex_with_retry(|backend| async move {
                let port = backend
                    .preview_tunnel()
                    .ok_or_else(|| PortError::capability_unavailable("preview_tunnel"))?;
                port.issue_ice_servers(check).await
            })
            .await
    }
}

#[async_trait]
impl SessionSharingPort for MobileConvexControlBackend {
    async fn publish_session_share(
        &self,
        req: &SessionSharePublishRequest,
    ) -> PortResult<SessionShareRecord> {
        self.inner
            .call_convex_with_retry(|backend| async move {
                let port = backend
                    .session_sharing()
                    .ok_or_else(|| PortError::capability_unavailable("session_sharing"))?;
                port.publish_session_share(req).await
            })
            .await
    }

    async fn revoke_session_share(
        &self,
        workspace_id: &WorkspaceId,
        share_id: &str,
    ) -> PortResult<()> {
        self.inner
            .call_convex_with_retry(|backend| async move {
                let port = backend
                    .session_sharing()
                    .ok_or_else(|| PortError::capability_unavailable("session_sharing"))?;
                port.revoke_session_share(workspace_id, share_id).await
            })
            .await
    }
}

#[async_trait]
impl NotificationPort for MobileConvexControlBackend {
    async fn register_push_device(&self, req: &PushDeviceRegistration) -> PortResult<()> {
        self.inner
            .call_convex_with_retry(|backend| async move {
                let port = backend
                    .notifications()
                    .ok_or_else(|| PortError::capability_unavailable("notifications"))?;
                port.register_push_device(req).await
            })
            .await
    }
}

#[async_trait]
impl EntitlementControlPort for MobileConvexControlBackend {
    async fn workspace_entitlement(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<EntitlementStatus> {
        self.inner
            .call_convex_with_retry(|backend| async move {
                let port = backend
                    .entitlement()
                    .ok_or_else(|| PortError::capability_unavailable("billing"))?;
                port.workspace_entitlement(workspace_id).await
            })
            .await
    }
}

#[async_trait]
impl E2eeCloudRpcPort for MobileConvexControlBackend {
    async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
        let kind = endpoint.kind();
        let path = endpoint.path();
        if self.inner.read_only_offline {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("readOnlyOffline blocks Convex E2EE RPC {path}"),
            ));
        }
        let args = endpoint.into_args()?;
        let rpc_url = self.inner.control_api_url.convex_rpc_url(kind.as_str())?;
        let http = self.inner.jwt_broker.http_client();
        let (rpc_url, args) = (&rpc_url, &args);
        with_convex_auth_retry(&self.inner.auth, |bearer| async move {
            post_convex_rpc(http, rpc_url, path, args, bearer.as_deref()).await
        })
        .await
    }
}

fn runtime_device_credential_resolver(
    engine: Weak<LoroE2eeRuntimeEngine>,
) -> Arc<dyn DeviceCredentialResolver> {
    Arc::new(lody_backend::e2ee_backend::FnDeviceCredentialResolver::new(
        move |workspace_id: String, genesis_hash: Option<String>| {
            let engine = Weak::clone(&engine);
            async move {
                let Some(engine) = engine.upgrade() else {
                    return Err(BackendError::Unauthorized(
                        "e2ee runtime engine is dropped".to_string(),
                    ));
                };
                let ws = WorkspaceId(workspace_id);
                match engine
                    .resolve_active_device_credential_hex(&ws, genesis_hash.as_deref())
                    .await
                {
                    Ok(hex_cred) => Ok(SecretString::new(hex_cred.as_str())),
                    Err(err) => Err(
                        lody_backend::e2ee_backend::device_credential_port_error_to_backend_error(
                            err,
                        ),
                    ),
                }
            }
        },
    ))
}

/// Builds the production [`LoroE2eeRuntimeEngine`] wired to [`ConvexE2eeBackend`] with a
/// dynamic host-session [`ConvexAuthProvider`] and [`FnDeviceCredentialResolver`] injection.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_production_e2ee_engine(
    repo_client: Arc<loro_repo_client::RepoClient>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    e2ee_store: Arc<loro_e2ee::SqliteE2eeStore>,
    profile: ServerProfile,
    read_only_offline: bool,
    clock: Arc<dyn ClockPort>,
    jwt_broker: Arc<ConvexJwtBroker>,
    cloud_rpc: Option<Arc<dyn E2eeCloudRpcPort>>,
    at_rest_keys: Arc<lody_client::AtRestKeyRing>,
) -> Arc<LoroE2eeRuntimeEngine> {
    let auth: Arc<dyn ConvexAuthProvider> = Arc::new(BrokeredConvexAuth::new(
        Arc::new(HostBridgeAuthSource {
            server_id: profile.server_id.clone(),
            host_bridge: Arc::clone(&host_bridge),
            read_only_offline,
        }),
        jwt_broker,
    ));
    Arc::new_cyclic(|weak_engine| {
        let resolver = runtime_device_credential_resolver(Weak::clone(weak_engine));
        let factory_clock = Arc::clone(&clock);
        let factory: BlindE2eeBackendFactory =
            Arc::new(move |ws_id: &WorkspaceId| {
                if read_only_offline {
                    return None;
                }
                match ConvexE2eeBackend::from_profile_with_resolver(
                    profile.clone(),
                    ws_id.0.clone(),
                    None,
                    Arc::clone(&resolver),
                    Arc::clone(&factory_clock),
                ) {
                    Ok(backend) => Some(Arc::new(backend.with_auth_provider(Arc::clone(&auth)))
                        as Arc<dyn E2eeBackend>),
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
        let mut engine = LoroE2eeRuntimeEngine::new(
            repo_client,
            control_backend,
            host_bridge,
            e2ee_store as Arc<dyn loro_e2ee::E2eeStore>,
            clock,
        )
        .with_blind_backend_factory(factory)
        .with_at_rest_key_ring(at_rest_keys);
        if let Some(rpc) = cloud_rpc {
            engine = engine.with_cloud_rpc(rpc);
        }
        engine
    })
}

/// Shares the no-redirect, no-retry HTTP client with native Streams.
pub(crate) struct NativeReadControl {
    pub(crate) backend: Arc<MobileConvexControlBackend>,
    pub(crate) http: Arc<lody_backend::ReqwestRpcStreamsHttp>,
}

#[async_trait]
impl lody_client::streams_remote_rpc::plain_reads::PlainReadControl for NativeReadControl {
    async fn session_access(&self, workspace: &WorkspaceId, user: &str) -> PortResult<Value> {
        let inner = &self.backend.inner;
        let url = inner.control_api_url.convex_rpc_url("query")?;
        if !url.starts_with("https://") {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "insecure_session_directory",
            ));
        }
        let url = &url;
        with_convex_auth_retry(&inner.auth, |bearer| async move {
            let jwt = bearer
                .filter(|s| parse_jwt_sub(s).as_deref() == Some(user))
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Forbidden,
                        "session_directory_account_mismatch",
                    )
                })?;
            post_convex_rpc(
                self.http.client(),
                url,
                "machines:listSessionAccess",
                &serde_json::json!({"workspaceId":workspace.0}),
                Some(&jwt),
            )
            .await
        })
        .await
    }

    async fn issue_identity(
        &self,
        login: &str,
        workspace: &WorkspaceId,
        device: &str,
        public_key: &str,
    ) -> PortResult<zeroize::Zeroizing<Vec<u8>>> {
        let failed = || {
            PortError::new(
                PortErrorKind::Unavailable,
                "mobile_read_identity_unavailable",
            )
        };
        let mut url = self.backend.inner.profile.auth_issuer_url()?.to_url()?;
        if url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(failed());
        }
        url.set_path("/api/rpc/identity");
        let mut response = self
            .http
            .client()
            .post(url.as_str())
            .bearer_auth(login)
            .json(&serde_json::json!({
                "workspaceId":workspace.0,"callerDeviceId":device,"popPublicKey":public_key,
            }))
            .send()
            .await
            .map_err(|_| failed())?;
        if response.status() != reqwest::StatusCode::OK {
            return Err(failed());
        }
        let mut bytes = zeroize::Zeroizing::new(Vec::new());
        while let Some(chunk) = response.chunk().await.map_err(|_| failed())? {
            if bytes.len().saturating_add(chunk.len()) > 16384 {
                return Err(failed());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_encrypted_content_token_reply_enforces_lody_ec_bucket() {
        let base_ok = json!({
            "token": "streams-tok-1",
            "bucketId": "lody-ec",
            "gatewayBaseUrl": "https://streams.example/",
            "expiresIn": 300,
            "expiresAt": 1_760_000_300_000u64,
            "attachmentToken": "att-tok-1"
        });
        let (sync_tok, att_tok) = parse_encrypted_content_token_reply(&base_ok, 1_760_000_000_000)
            .expect("lody-ec must succeed");
        assert_eq!(sync_tok.token, "streams-tok-1");
        assert_eq!(sync_tok.sync_url, "https://streams.example");
        assert_eq!(sync_tok.expires_at_epoch_ms, 1_760_000_300_000);
        let att_tok = att_tok.expect("attachment token should be parsed");
        assert_eq!(att_tok.token, "att-tok-1");
        assert_eq!(att_tok.refresh_after_ms, 1_760_000_270_000);

        let invalid_cases = vec![
            ("legacy", json!("lody-e2ee-content")),
            ("plaintext", json!("lody")),
            ("empty", json!("")),
            ("null", Value::Null),
            ("number", json!(123)),
        ];
        for (case, bad_bucket) in invalid_cases {
            let mut bad = base_ok.clone();
            bad["bucketId"] = bad_bucket;
            let err = parse_encrypted_content_token_reply(&bad, 1_760_000_000_000)
                .err()
                .expect("invalid bucketId must fail closed");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "{case}");
            assert_eq!(err.message, "invalid encrypted content bucket", "{case}");
        }

        let mut missing = base_ok;
        missing.as_object_mut().unwrap().remove("bucketId");
        let err = parse_encrypted_content_token_reply(&missing, 1_760_000_000_000)
            .err()
            .expect("missing bucketId must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden, "missing");
        assert_eq!(err.message, "invalid encrypted content bucket", "missing");
    }
}
