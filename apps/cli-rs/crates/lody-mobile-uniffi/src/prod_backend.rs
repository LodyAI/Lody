use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_backend::convex_client::build_async_http_client;
use lody_backend::{
    ConvexControlBackend, ConvexE2eeBackend, DeviceCredentialResolver, SecretString,
};
use lody_client::{
    BlindE2eeBackendFactory, ClientHostBridge, E2eeCloudRpcPort, LoroE2eeRuntimeEngine,
};
use lody_core::{
    AuthAndAccessPort, BlobStorePort, E2eeControlPort, EntitlementControlPort, LodyControlBackend,
    NotificationPort, PreviewTunnelPort, PushDeviceRegistration, ScmControlPort, ServerProfile,
    SessionSharePublishRequest, SessionShareRecord, SessionSharingPort, StreamsTokenPort,
};
use lody_ports::{
    BlobUploadRequest, ClockPort, EntitlementStatus, ErrorCode, ErrorDisposition, IceServerConfig,
    IrohRelaySet, MachineAccessCheck, MachineAccessDecision, MachineId, NegotiatedUploadPlan,
    PlatformCapability, PortError, PortErrorKind, PortResult, PullRequestAssociation,
    ScmProviderKind, ScmRepoCredential, StreamsSyncToken, UserId, WorkspaceId,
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
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::{Arc, RwLock, Weak};
use std::time::Duration;

const JWT_REFRESH_LEAD_MS: u64 = 60_000;
const JWT_MISSING_EXP_FALLBACK_TTL_MS: u64 = 60_000;
const JWT_EXCHANGE_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone)]
struct CachedConvexJwt {
    credential: String,
    jwt: String,
    until_ms: u64,
}

#[derive(Clone)]
struct ConvexTokenResolution {
    token: String,
    cacheable: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BetterAuthConvexTokenReply {
    token: Option<String>,
}

fn is_three_segment_jwt(token: &str) -> bool {
    let mut parts = token.split('.');
    let Some(h) = parts.next() else {
        return false;
    };
    let Some(p) = parts.next() else {
        return false;
    };
    let Some(s) = parts.next() else {
        return false;
    };
    parts.next().is_none()
        && !h.is_empty()
        && !p.is_empty()
        && !s.is_empty()
        && !token.chars().any(char::is_whitespace)
}

fn parse_jwt_sub(jwt: &str) -> Option<String> {
    if !is_three_segment_jwt(jwt) {
        return None;
    }
    let mut parts = jwt.split('.');
    let _header = parts.next()?;
    let payload_b64 = parts.next()?;
    let trimmed_b64 = payload_b64.trim_end_matches('=');
    let raw_payload = URL_SAFE_NO_PAD.decode(trimmed_b64).ok()?;
    let claims = serde_json::from_slice::<Value>(&raw_payload).ok()?;
    claims
        .get("sub")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn parse_jwt_refresh_deadline_ms(jwt: &str, now_ms: u64) -> u64 {
    let mut parts = jwt.split('.');
    let _header = parts.next();
    let Some(payload_b64) = parts.next() else {
        return now_ms.saturating_add(JWT_MISSING_EXP_FALLBACK_TTL_MS);
    };
    let Some(_sig) = parts.next() else {
        return now_ms.saturating_add(JWT_MISSING_EXP_FALLBACK_TTL_MS);
    };
    if parts.next().is_some() {
        return now_ms.saturating_add(JWT_MISSING_EXP_FALLBACK_TTL_MS);
    }

    let trimmed_b64 = payload_b64.trim_end_matches('=');
    let Ok(raw_payload) = URL_SAFE_NO_PAD.decode(trimmed_b64) else {
        return now_ms.saturating_add(JWT_MISSING_EXP_FALLBACK_TTL_MS);
    };
    let Ok(claims) = serde_json::from_slice::<Value>(&raw_payload) else {
        return now_ms.saturating_add(JWT_MISSING_EXP_FALLBACK_TTL_MS);
    };
    let exp_ms = match claims.get("exp") {
        Some(val) if val.is_u64() => val.as_u64().map(|secs| secs.saturating_mul(1_000)),
        Some(val) if val.is_f64() => val
            .as_f64()
            .filter(|secs| secs.is_finite() && *secs >= 0.0)
            .map(|secs| (secs * 1_000.0) as u64),
        _ => None,
    };
    match exp_ms {
        Some(exp) => exp.saturating_sub(JWT_REFRESH_LEAD_MS),
        None => now_ms.saturating_add(JWT_MISSING_EXP_FALLBACK_TTL_MS),
    }
}

/// Shared Better Auth -> Convex JWT broker matching iOS `ConvexCloud.swift` semantics:
/// - Caches exchanged Convex JWTs keyed by Better Auth credential until 60s before `exp`.
/// - Passes through caller tokens that are already 3-segment JWTs.
/// - Surfaces 401, 404, and all non-2xx exchange failures explicitly (never falls back to
///   sending raw Better Auth credentials as Convex JWTs).
pub(crate) struct ConvexJwtBroker {
    profile: ServerProfile,
    clock: Arc<dyn ClockPort>,
    http: reqwest::Client,
    cache: RwLock<Option<CachedConvexJwt>>,
    exchange_flight: tokio::sync::Mutex<()>,
}

impl ConvexJwtBroker {
    pub(crate) fn new(profile: ServerProfile, clock: Arc<dyn ClockPort>) -> PortResult<Self> {
        let http = build_async_http_client(&profile.network, Some(JWT_EXCHANGE_TIMEOUT))?;
        Ok(Self {
            profile,
            clock,
            http,
            cache: RwLock::new(None),
            exchange_flight: tokio::sync::Mutex::new(()),
        })
    }

    fn cached_valid_token(&self, credential: &str) -> PortResult<Option<String>> {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let guard = self
            .cache
            .read()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "jwt cache lock poisoned"))?;
        if let Some(entry) = guard.as_ref()
            && entry.credential == credential
            && entry.until_ms > now_ms
        {
            return Ok(Some(entry.jwt.clone()));
        }
        Ok(None)
    }

    fn store_cached_token(&self, credential: &str, jwt: String) -> PortResult<()> {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let until_ms = parse_jwt_refresh_deadline_ms(&jwt, now_ms);
        let mut guard = self
            .cache
            .write()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "jwt cache lock poisoned"))?;
        *guard = Some(CachedConvexJwt {
            credential: credential.to_string(),
            jwt,
            until_ms,
        });
        Ok(())
    }

    fn clear_credential_if_matches(&self, credential: &str) {
        if let Ok(mut guard) = self.cache.write()
            && guard
                .as_ref()
                .is_some_and(|entry| entry.credential == credential)
        {
            *guard = None;
        }
    }

    pub(crate) fn invalidate_if_matches(&self, failed_jwt: &str) {
        if let Ok(mut guard) = self.cache.write()
            && guard.as_ref().is_some_and(|entry| entry.jwt == failed_jwt)
        {
            *guard = None;
        }
    }

    async fn resolve_convex_token(
        &self,
        better_auth_token: &str,
    ) -> PortResult<ConvexTokenResolution> {
        let trimmed = better_auth_token.trim();
        if trimmed.is_empty() {
            return Err(PortError::auth_revoked("missing backend auth token"));
        }
        if is_three_segment_jwt(trimmed) {
            tracing::debug!(
                server_id = %self.profile.server_id.as_str(),
                "auth credential is already a 3-segment JWT; skipping /api/auth/convex/token exchange"
            );
            return Ok(ConvexTokenResolution {
                token: trimmed.to_string(),
                cacheable: false,
            });
        }
        if let Some(cached) = self.cached_valid_token(trimmed)? {
            return Ok(ConvexTokenResolution {
                token: cached,
                cacheable: true,
            });
        }

        let _flight = self.exchange_flight.lock().await;
        if let Some(cached) = self.cached_valid_token(trimmed)? {
            return Ok(ConvexTokenResolution {
                token: cached,
                cacheable: true,
            });
        }

        let issuer = self
            .profile
            .discovery
            .auth_issuer_url
            .trim()
            .trim_end_matches('/');
        let url = format!("{issuer}/api/auth/convex/token");
        let resp = self
            .http
            .get(&url)
            .bearer_auth(trimmed)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(|err| {
                tracing::warn!(
                    url = %url,
                    error = %err,
                    "better auth -> convex JWT exchange transport failure"
                );
                PortError::retryable(format!("convex token exchange failed: {err}"), None)
                    .with_source(err)
            })?;

        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();

        if status == StatusCode::UNAUTHORIZED {
            self.clear_credential_if_matches(trimmed);
            tracing::warn!(
                url = %url,
                status = 401,
                "better auth -> convex JWT exchange rejected with 401 Unauthorized"
            );
            return Err(PortError::auth_revoked(
                "convex token exchange rejected (HTTP 401)",
            ));
        }

        if status == StatusCode::NOT_FOUND {
            tracing::warn!(
                url = %url,
                status = 404,
                "auth issuer returned 404 for /api/auth/convex/token; refusing raw credential fallback"
            );
            return Err(PortError::with_code(
                ErrorCode::UpstreamUnavailable,
                format!("convex token exchange endpoint not found (HTTP 404) at {url}"),
            ));
        }

        if !status.is_success() {
            tracing::warn!(
                url = %url,
                status = status.as_u16(),
                "better auth -> convex JWT exchange failed with unexpected HTTP status"
            );
            return Err(match status.as_u16() {
                403 => PortError::with_code(
                    ErrorCode::Forbidden,
                    format!("convex token exchange forbidden (HTTP {status})"),
                ),
                429 => PortError::with_code(
                    ErrorCode::RateLimited,
                    format!("convex token exchange rate limited (HTTP {status})"),
                )
                .with_disposition(ErrorDisposition::Retryable {
                    retry_after_ms: None,
                }),
                500..=599 => PortError::retryable(
                    format!("convex token exchange server error (HTTP {status})"),
                    None,
                ),
                _ => PortError::with_code(
                    ErrorCode::UpstreamUnavailable,
                    format!("convex token exchange failed (HTTP {status})"),
                ),
            });
        }

        let parsed: BetterAuthConvexTokenReply = serde_json::from_str(&body).map_err(|err| {
            tracing::warn!(
                url = %url,
                error = %err,
                "failed to decode /api/auth/convex/token response JSON"
            );
            PortError::from_source(
                PortErrorKind::Internal,
                format!("invalid /api/auth/convex/token response: {err}"),
                err,
            )
        })?;
        let jwt = parsed
            .token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .ok_or_else(|| {
                tracing::warn!(
                    url = %url,
                    "/api/auth/convex/token returned success without non-empty token"
                );
                PortError::auth_revoked("convex token exchange returned empty token")
            })?;

        self.store_cached_token(trimmed, jwt.clone())?;
        Ok(ConvexTokenResolution {
            token: jwt,
            cacheable: true,
        })
    }
}

fn port_err_to_backend_err(err: PortError) -> BackendError {
    match err.kind {
        PortErrorKind::Unauthorized | PortErrorKind::Forbidden => {
            BackendError::Unauthorized(err.message)
        }
        PortErrorKind::NotFound => BackendError::NotFound,
        PortErrorKind::Conflict => BackendError::Conflict,
        PortErrorKind::Timeout | PortErrorKind::Unavailable => BackendError::Network(err.message),
        PortErrorKind::CapabilityUnavailable => BackendError::Unsupported("capability_unavailable"),
        PortErrorKind::InvalidInput | PortErrorKind::EntitlementReadOnly => {
            BackendError::Protocol(err.message)
        }
        PortErrorKind::Internal => BackendError::Protocol(err.message),
    }
}

#[derive(Clone)]
pub(crate) struct CachedAttachmentToken {
    pub(crate) token: String,
    pub(crate) expires_in_secs: Option<u64>,
    pub(crate) bucket_id: String,
    refresh_after_ms: u64,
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
    host_bridge: Arc<dyn ClientHostBridge>,
    clock: Arc<dyn ClockPort>,
    read_only_offline: bool,
    fallback_user_id: Option<UserId>,
    jwt_broker: Arc<ConvexJwtBroker>,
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
        let scm_provider_kind = if profile.server_id.is_official_cloud() {
            ScmProviderKind::GitHubCloud
        } else {
            ScmProviderKind::GenericGit
        };
        let jwt_broker = Arc::new(ConvexJwtBroker::new(profile.clone(), Arc::clone(&clock))?);
        Ok(Self {
            profile,
            host_bridge,
            clock,
            read_only_offline,
            fallback_user_id,
            jwt_broker,
            cached: RwLock::new(None),
            attachment_tokens: RwLock::new(BTreeMap::new()),
            scm_provider_kind,
        })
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

    async fn live_better_auth_backend(
        &self,
    ) -> PortResult<(Option<String>, Arc<ConvexControlBackend>)> {
        let token = self.current_token().await?;
        let backend = self.backend_for_token(token.clone())?;
        Ok((token, backend))
    }

    async fn call_convex_with_retry<T, F>(
        &self,
        op: impl Fn(Arc<ConvexControlBackend>) -> F,
    ) -> PortResult<T>
    where
        F: std::future::Future<Output = PortResult<T>> + Send,
    {
        let mut attempt = 0u8;
        loop {
            let raw_token = self.current_token().await?;
            let (convex_token, invalidatable_jwt) = match raw_token {
                Some(ref cred) => {
                    let res = self.jwt_broker.resolve_convex_token(cred).await?;
                    let inv = res.cacheable.then(|| res.token.clone());
                    (Some(res.token), inv)
                }
                None => (None, None),
            };
            let backend = self.backend_for_token(convex_token)?;
            match op(backend).await {
                Ok(val) => return Ok(val),
                Err(err)
                    if err.kind == PortErrorKind::Unauthorized
                        && attempt == 0
                        && invalidatable_jwt.is_some() =>
                {
                    if let Some(ref jwt) = invalidatable_jwt {
                        self.jwt_broker.invalidate_if_matches(jwt);
                    }
                    tracing::warn!(
                        error = %err,
                        "convex RPC returned 401/unauthorized; cleared cached Convex JWT and retrying once"
                    );
                    attempt = 1;
                }
                Err(err) => return Err(err),
            }
        }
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
        Ok(parse_jwt_sub(&resolved.token).map(UserId))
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
            .call_convex(
                "action",
                "e2eeContent:contentStreamsToken",
                Some(&workspace_id.0),
                serde_json::json!({"workspaceId":workspace_id.0,"credential":credential}),
            )
            .await?;
        let invalid =
            || PortError::new(PortErrorKind::Forbidden, "invalid encrypted content grant");
        if response["bucketId"].as_str() != Some("lody-ec") {
            return Err(invalid());
        }
        let now_ms = self.inner.clock.now_epoch_ms().as_u64();
        let expires_in_secs = response["expiresIn"].as_u64();
        let expires_at_epoch_ms = response["expiresAt"]
            .as_u64()
            .or_else(|| {
                expires_in_secs.map(|secs| now_ms.saturating_add(secs.saturating_mul(1_000)))
            })
            .ok_or_else(invalid)?;
        if let Some(att_tok) = response["attachmentToken"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let lead_ms = if expires_in_secs.is_some_and(|s| s > 60) {
                30_000
            } else {
                0
            };
            let refresh_after_ms = expires_at_epoch_ms.saturating_sub(lead_ms);
            if let Ok(mut guard) = self.inner.attachment_tokens.write() {
                guard.insert(
                    workspace_id.0.clone(),
                    CachedAttachmentToken {
                        token: att_tok.to_string(),
                        expires_in_secs,
                        bucket_id: "lody-ec".to_string(),
                        refresh_after_ms,
                    },
                );
            }
        }
        Ok(StreamsSyncToken {
            token: response["token"].as_str().ok_or_else(invalid)?.to_owned(),
            sync_url: response["gatewayBaseUrl"]
                .as_str()
                .ok_or_else(invalid)?
                .trim_end_matches('/')
                .to_owned(),
            expires_at_epoch_ms,
        })
    }

    fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        self.inner.profile.discovery.iroh_relays.as_ref()
    }
}

#[async_trait]
impl BlobStorePort for MobileConvexControlBackend {
    async fn negotiate_upload(&self, req: &BlobUploadRequest) -> PortResult<NegotiatedUploadPlan> {
        let (_token, backend) = self.inner.live_better_auth_backend().await?;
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConvexRpcEnvelope {
    status: String,
    value: Option<Value>,
    error_message: Option<String>,
    error_code: Option<String>,
    code: Option<String>,
    error_data: Option<Value>,
}

fn build_convex_rpc_url(profile: &ServerProfile, kind: &str) -> PortResult<String> {
    let base = profile
        .discovery
        .control_api_url
        .trim()
        .trim_end_matches('/');
    if base.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "server profile missing control_api_url",
        ));
    }
    let endpoint = match kind {
        "query" => "query",
        "mutation" => "mutation",
        "action" => "action",
        other => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported convex rpc kind '{other}'"),
            ));
        }
    };
    if let Ok(mut parsed) = reqwest::Url::parse(base) {
        let path = parsed.path().trim_end_matches('/');
        let next_path = if path == "/api" || path.ends_with("/api") {
            format!("{path}/{endpoint}")
        } else {
            format!("{path}/api/{endpoint}")
        };
        parsed.set_path(&next_path);
        return Ok(parsed.to_string());
    }
    Ok(format!("{base}/api/{endpoint}"))
}

fn classify_convex_envelope_error(
    path: &str,
    status: Option<StatusCode>,
    env: &ConvexRpcEnvelope,
) -> PortError {
    let code_str = env
        .error_code
        .as_deref()
        .or(env.code.as_deref())
        .or_else(|| {
            env.error_data
                .as_ref()
                .and_then(|d| d.get("code"))
                .and_then(Value::as_str)
        })
        .unwrap_or("");
    let msg = env
        .error_message
        .clone()
        .or_else(|| {
            env.error_data
                .as_ref()
                .and_then(|d| d.get("message"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| format!("convex E2EE RPC {path} failed"));
    let kind = match (status, code_str) {
        (Some(StatusCode::UNAUTHORIZED), _) | (_, "UNAUTHORIZED") => PortErrorKind::Unauthorized,
        (Some(StatusCode::FORBIDDEN), _) | (_, "FORBIDDEN") => PortErrorKind::Forbidden,
        (Some(StatusCode::NOT_FOUND), _) | (_, "NOT_FOUND") => PortErrorKind::NotFound,
        (Some(StatusCode::CONFLICT), _) | (_, "CONFLICT") => PortErrorKind::Conflict,
        (Some(StatusCode::GONE), _) => PortErrorKind::Unavailable,
        (Some(StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY), _)
        | (_, "INVALID_INPUT") => PortErrorKind::InvalidInput,
        (Some(StatusCode::TOO_MANY_REQUESTS), _) => {
            return PortError::retryable(msg, None);
        }
        _ if status.is_some_and(|s| s.is_server_error()) => PortErrorKind::Unavailable,
        _ => PortErrorKind::Internal,
    };
    if code_str.is_empty() {
        PortError::new(kind, msg)
    } else {
        PortError::new(kind, format!("{code_str}: {msg}"))
    }
}

fn classify_non_success_convex_response(
    path: &str,
    status: StatusCode,
    body: &str,
    retry_after_ms: Option<u64>,
) -> PortError {
    let detail = if body.trim().is_empty() {
        format!("HTTP {status} from {path}")
    } else {
        format!("HTTP {status} from {path}: {body}")
    };
    match status {
        StatusCode::UNAUTHORIZED => PortError::new(PortErrorKind::Unauthorized, detail),
        StatusCode::FORBIDDEN => PortError::new(PortErrorKind::Forbidden, detail),
        StatusCode::NOT_FOUND => PortError::new(PortErrorKind::NotFound, detail),
        StatusCode::CONFLICT => PortError::new(PortErrorKind::Conflict, detail),
        StatusCode::GONE => PortError::new(PortErrorKind::Unavailable, detail),
        StatusCode::TOO_MANY_REQUESTS => PortError::retryable(detail, retry_after_ms),
        s if s.is_server_error() => PortError::retryable(detail, retry_after_ms),
        _ => PortError::new(PortErrorKind::InvalidInput, detail),
    }
}

#[async_trait]
impl E2eeCloudRpcPort for MobileConvexControlBackend {
    async fn call_convex(
        &self,
        kind: &str,
        path: &str,
        _workspace_id: Option<&str>,
        args: Value,
    ) -> PortResult<Value> {
        if self.inner.read_only_offline {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("readOnlyOffline blocks Convex E2EE RPC {path}"),
            ));
        }
        let rpc_url = build_convex_rpc_url(&self.inner.profile, kind)?;
        let mut attempt = 0u8;
        loop {
            let raw_token = self.inner.current_token().await?;
            let (convex_token, invalidatable_jwt) = match raw_token {
                Some(ref cred) => {
                    let res = self.inner.jwt_broker.resolve_convex_token(cred).await?;
                    let inv = res.cacheable.then(|| res.token.clone());
                    (Some(res.token), inv)
                }
                None => (None, None),
            };
            let mut req = self
                .inner
                .jwt_broker
                .http
                .post(&rpc_url)
                .json(&serde_json::json!({
                    "path": path,
                    "args": args,
                    "format": "json",
                }));
            if let Some(ref bearer) = convex_token {
                req = req.bearer_auth(bearer);
            }
            let resp = req.send().await.map_err(|err| {
                PortError::retryable(format!("convex E2EE RPC {path}: {err}"), None)
                    .with_source(err)
            })?;
            let status = resp.status();
            let retry_after_ms = resp
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
                .map(|s| s.saturating_mul(1000));
            let body = resp.text().await.unwrap_or_default();

            if status == StatusCode::UNAUTHORIZED
                && attempt == 0
                && let Some(ref jwt) = invalidatable_jwt
            {
                self.inner.jwt_broker.invalidate_if_matches(jwt);
                attempt = 1;
                continue;
            }
            if !status.is_success() {
                if let Ok(env) = serde_json::from_str::<ConvexRpcEnvelope>(&body)
                    && (env.error_code.is_some()
                        || env.code.is_some()
                        || env.error_data.is_some()
                        || env.error_message.is_some())
                {
                    return Err(classify_convex_envelope_error(path, Some(status), &env));
                }
                return Err(classify_non_success_convex_response(
                    path,
                    status,
                    &body,
                    retry_after_ms,
                ));
            }
            let env: ConvexRpcEnvelope = serde_json::from_str(&body).map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("decode convex E2EE RPC {path}: {e}"),
                )
            })?;
            if env.status != "success" {
                return Err(classify_convex_envelope_error(path, None, &env));
            }
            return Ok(env.value.unwrap_or(Value::Null));
        }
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

pub(crate) struct MobileDynamicE2eeBackend {
    profile: ServerProfile,
    host_bridge: Arc<dyn ClientHostBridge>,
    jwt_broker: Arc<ConvexJwtBroker>,
    inner: ConvexE2eeBackend,
}

impl MobileDynamicE2eeBackend {
    async fn refresh_auth(&self) -> Result<Option<String>, BackendError> {
        let token = self
            .host_bridge
            .current_auth_token(&self.profile.server_id)
            .await
            .map_err(|err| BackendError::Unauthorized(err.message))?;
        let trimmed = token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        let (convex_tok, invalidatable_jwt) = match trimmed {
            Some(ref cred) => {
                let res = self
                    .jwt_broker
                    .resolve_convex_token(cred)
                    .await
                    .map_err(port_err_to_backend_err)?;
                let inv = res.cacheable.then(|| res.token.clone());
                (Some(res.token), inv)
            }
            None => (None, None),
        };
        self.inner.set_auth_token(convex_tok);
        Ok(invalidatable_jwt)
    }
}

macro_rules! e2ee_with_jwt_retry {
    ($self:expr, |$inner:ident| $call:expr) => {{
        let mut attempt = 0u8;
        loop {
            let invalidatable_jwt = $self.refresh_auth().await?;
            let $inner = &$self.inner;
            match $call.await {
                Ok(val) => break Ok(val),
                Err(err @ BackendError::Unauthorized(_)) if attempt == 0 => {
                    if let Some(ref jwt) = invalidatable_jwt {
                        $self.jwt_broker.invalidate_if_matches(jwt);
                        tracing::warn!(
                            error = %err,
                            "e2ee convex RPC returned 401 Unauthorized; cleared cached Convex JWT and retrying once"
                        );
                        attempt = 1;
                    } else {
                        break Err(err);
                    }
                }
                Err(err) => break Err(err),
            }
        }
    }};
}

#[async_trait]
impl E2eeBackend for MobileDynamicE2eeBackend {
    async fn fetch_ledger_events(
        &self,
        group: &GroupId,
        after_seq: u64,
        limit: u32,
    ) -> Result<LedgerPage, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner
            .fetch_ledger_events(group, after_seq, limit))
    }

    async fn append_ledger_event(
        &self,
        group: &GroupId,
        expected_head_seq: u64,
        signed_event_cbor: Vec<u8>,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| {
            inner.append_ledger_event(group, expected_head_seq, signed_event_cbor.clone())
        })
    }

    async fn fetch_latest_snapshot(
        &self,
        group: &GroupId,
    ) -> Result<Option<SignedSnapshotRecord>, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.fetch_latest_snapshot(group))
    }

    async fn publish_snapshot(
        &self,
        group: &GroupId,
        snapshot: SignedSnapshotRecord,
    ) -> Result<(), BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner
            .publish_snapshot(group, snapshot.clone()))
    }

    async fn fetch_envelopes(
        &self,
        group: &GroupId,
        recipient: &DeviceId,
        cursor: Option<&str>,
    ) -> Result<EnvelopePage, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner
            .fetch_envelopes(group, recipient, cursor))
    }

    async fn ack_envelopes(
        &self,
        group: &GroupId,
        recipient: &DeviceId,
        ids: &[String],
    ) -> Result<(), BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.ack_envelopes(group, recipient, ids))
    }

    async fn stage_epoch(
        &self,
        group: &GroupId,
        staged: StagedEpochBundle,
    ) -> Result<StageToken, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.stage_epoch(group, staged.clone()))
    }

    async fn commit_staged_epoch(
        &self,
        group: &GroupId,
        stage_token: &StageToken,
        signed_commit_event_cbor: Vec<u8>,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| {
            inner.commit_staged_epoch(group, stage_token, signed_commit_event_cbor.clone())
        })
    }

    async fn abort_staged_epoch(
        &self,
        group: &GroupId,
        stage_token: &StageToken,
    ) -> Result<(), BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.abort_staged_epoch(group, stage_token))
    }

    async fn stage_epoch_group(
        &self,
        group: &GroupId,
        staged: EpochStagedGroupDto,
    ) -> Result<StageToken, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.stage_epoch_group(group, staged.clone()))
    }

    async fn pairing_post(&self, channel_id: &str, msg_cbor: Vec<u8>) -> Result<(), BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner
            .pairing_post(channel_id, msg_cbor.clone()))
    }

    async fn pairing_poll(
        &self,
        channel_id: &str,
        after_seq: u64,
    ) -> Result<Vec<PairingWireMsg>, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.pairing_poll(channel_id, after_seq))
    }

    async fn pairing_submit(
        &self,
        req: AccountPairingSubmitRequest,
    ) -> Result<AccountPairingSummary, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.pairing_submit(req.clone()))
    }

    async fn pairing_list_pending(&self) -> Result<Vec<AccountPairingSummary>, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.pairing_list_pending())
    }

    async fn pairing_read(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingRequestRecord>, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.pairing_read(lookup_id))
    }

    async fn pairing_withdraw(
        &self,
        lookup_id: &str,
    ) -> Result<AccountPairingWithdrawReply, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.pairing_withdraw(lookup_id))
    }

    async fn pairing_decline(
        &self,
        request_id: &str,
    ) -> Result<AccountPairingDeclineReply, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.pairing_decline(request_id))
    }

    async fn pairing_publish(
        &self,
        req: AccountPairingPublishRequest,
    ) -> Result<AccountPairingPublishReply, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.pairing_publish(req.clone()))
    }

    async fn pairing_claim(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingClaimReply>, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.pairing_claim(lookup_id))
    }

    async fn vault_put_entry(
        &self,
        vault_id: &str,
        entry: RecoveryVaultCiphertextDto,
    ) -> Result<(), BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.vault_put_entry(vault_id, entry.clone()))
    }

    async fn vault_read_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.vault_read_entry(vault_id, entry_id))
    }

    async fn vault_read_index(
        &self,
        vault_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| inner.vault_read_index(vault_id))
    }

    async fn vault_cas_index(
        &self,
        vault_id: &str,
        expected: Option<RecoveryVaultIndexVersionDto>,
        next: RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    ) -> Result<RecoveryVaultCasOutcome, BackendError> {
        e2ee_with_jwt_retry!(self, |inner| {
            inner.vault_cas_index(
                vault_id,
                expected.clone(),
                next.clone(),
                referenced_entry_ids.clone(),
            )
        })
    }

    async fn vault_delete_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
        expected_index: RecoveryVaultIndexVersionDto,
    ) -> Result<(), BackendError> {
        e2ee_with_jwt_retry!(self, |inner| {
            inner.vault_delete_entry(vault_id, entry_id, expected_index.clone())
        })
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
        e2ee_with_jwt_retry!(self, |inner| {
            inner.vault_replace_entry(
                vault_id,
                old_entry_id,
                new_entry.clone(),
                expected.clone(),
                next_index.clone(),
                referenced_entry_ids.clone(),
            )
        })
    }
}

/// Builds the production [`LoroE2eeRuntimeEngine`] wired to [`ConvexE2eeBackend`] and dynamic
/// `MobileAuthBridge` + [`RuntimeDeviceCredentialResolver`] injection.
#[cfg(feature = "sqlite-store")]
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
) -> Arc<LoroE2eeRuntimeEngine> {
    Arc::new_cyclic(|weak_engine| {
        let resolver: Arc<dyn DeviceCredentialResolver> =
            Arc::new(RuntimeDeviceCredentialResolver {
                engine: Weak::clone(weak_engine),
            });
        let factory_profile = profile;
        let factory_bridge = Arc::clone(&host_bridge);
        let factory_clock = Arc::clone(&clock);
        let factory_broker = jwt_broker;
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
                    jwt_broker: Arc::clone(&factory_broker),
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
        let mut engine = LoroE2eeRuntimeEngine::new(
            repo_client,
            control_backend,
            host_bridge,
            e2ee_store as Arc<dyn loro_e2ee::E2eeStore>,
            clock,
        )
        .with_blind_backend_factory(factory);
        if let Some(rpc) = cloud_rpc {
            engine = engine.with_cloud_rpc(rpc);
        }
        engine
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use lody_core::{BackendCapabilities, WellKnownDiscoveryDoc};
    use lody_ports::{BackendNetworkPolicy, VirtualClock};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    fn make_jwt_with_exp(exp_secs: u64, sub: &str) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(
            json!({ "sub": sub, "aud": "convex", "exp": exp_secs })
                .to_string()
                .as_bytes(),
        );
        let sig = URL_SAFE_NO_PAD.encode(b"sig-bytes");
        format!("{header}.{payload}.{sig}")
    }

    struct StubBridge {
        token: RwLock<Option<String>>,
    }

    #[async_trait]
    impl ClientHostBridge for StubBridge {
        async fn current_auth_token(
            &self,
            _server_id: &lody_core::ServerId,
        ) -> PortResult<Option<String>> {
            Ok(self.token.read().expect("token read").clone())
        }
    }

    #[derive(Clone)]
    struct ExchangeState {
        token_calls: Arc<AtomicUsize>,
        query_bearers: Arc<std::sync::Mutex<Vec<Option<String>>>>,
        fail_first_query_401: Arc<AtomicUsize>,
        now_secs: u64,
    }

    #[tokio::test]
    async fn e2ee_backend_exchanges_better_auth_for_convex_jwt_caches_and_retries_401() {
        let now_secs = 2_000_000_000u64;
        let state = ExchangeState {
            token_calls: Arc::new(AtomicUsize::new(0)),
            query_bearers: Arc::new(std::sync::Mutex::new(Vec::new())),
            fail_first_query_401: Arc::new(AtomicUsize::new(1)),
            now_secs,
        };

        async fn handle_token(
            State(st): State<ExchangeState>,
            headers: HeaderMap,
        ) -> (StatusCode, Json<Value>) {
            let auth = headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok());
            if auth != Some("Bearer better-auth-cred-1") {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "code": "UNAUTHORIZED" })),
                );
            }
            let n = st.token_calls.fetch_add(1, Ordering::SeqCst) + 1;
            let jwt = make_jwt_with_exp(st.now_secs + 600, &format!("u-jwt-{n}"));
            (StatusCode::OK, Json(json!({ "token": jwt })))
        }

        async fn handle_query(
            State(st): State<ExchangeState>,
            headers: HeaderMap,
            Json(_body): Json<Value>,
        ) -> (StatusCode, Json<Value>) {
            let bearer = headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .map(ToOwned::to_owned);
            st.query_bearers
                .lock()
                .expect("bearers lock")
                .push(bearer.clone());
            if st
                .fail_first_query_401
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |v| v.checked_sub(1))
                .is_ok()
            {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(
                        json!({ "status": "error", "errorCode": "AUTH_EXPIRED", "errorMessage": "jwt expired" }),
                    ),
                );
            }
            (
                StatusCode::OK,
                Json(json!({ "status": "success", "value": [] })),
            )
        }

        let app = Router::new()
            .route("/api/auth/convex/token", get(handle_token))
            .route("/api/query", post(handle_query))
            .with_state(state.clone());

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_task = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let origin = format!("http://{addr}");
        let profile = ServerProfile {
            server_id: lody_core::ServerId::from_origin(&origin).expect("server_id"),
            server_origin: origin.clone(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-jwt-test".to_string(),
                control_api_url: origin.clone(),
                auth_issuer_url: origin.clone(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: Some(format!("{origin}/streams")),
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };
        let clock = Arc::new(VirtualClock::new(now_secs * 1_000));
        let bridge = Arc::new(StubBridge {
            token: RwLock::new(Some("better-auth-cred-1".to_string())),
        });
        let broker =
            Arc::new(ConvexJwtBroker::new(profile.clone(), clock.clone()).expect("broker"));
        let inner =
            ConvexE2eeBackend::from_profile(profile.clone(), "ws-jwt-1", None, None, clock.clone())
                .expect("e2ee backend");
        let dynamic = MobileDynamicE2eeBackend {
            profile,
            host_bridge: bridge.clone(),
            jwt_broker: Arc::clone(&broker),
            inner,
        };

        // 1. First query gets JWT #1, hits 401 -> clears cache -> exchanges JWT #2 -> retries -> succeeds!
        let pending = dynamic
            .pairing_list_pending()
            .await
            .expect("retry after 401 should succeed");
        assert!(pending.is_empty());
        assert_eq!(state.token_calls.load(Ordering::SeqCst), 2);

        // 2. Second query reuses cached JWT #2 (still > 60s before exp), no extra /api/auth/convex/token hit.
        let pending2 = dynamic
            .pairing_list_pending()
            .await
            .expect("cached jwt succeeds");
        assert!(pending2.is_empty());
        assert_eq!(state.token_calls.load(Ordering::SeqCst), 2);

        // 3. Advance clock within 60s of exp (now = exp - 30s) -> proactively refreshes JWT #3!
        clock.advance_ms(570_000);
        let pending3 = dynamic
            .pairing_list_pending()
            .await
            .expect("proactive refresh within 60s of exp");
        assert!(pending3.is_empty());
        assert_eq!(state.token_calls.load(Ordering::SeqCst), 3);

        // 4. Caller-provided 3-segment JWT passes through without calling /api/auth/convex/token.
        let direct_jwt = make_jwt_with_exp(now_secs + 1200, "u-direct");
        *bridge.token.write().expect("write token") = Some(direct_jwt.clone());
        let pending4 = dynamic
            .pairing_list_pending()
            .await
            .expect("direct 3-segment JWT passes through");
        assert!(pending4.is_empty());
        assert_eq!(state.token_calls.load(Ordering::SeqCst), 3);

        // 5. Invalid Better Auth token returning 401 from /api/auth/convex/token is NEVER swallowed.
        *bridge.token.write().expect("write bad token") = Some("revoked-better-auth".to_string());
        let err = dynamic
            .pairing_list_pending()
            .await
            .expect_err("401 from token exchange must not be swallowed");
        assert!(matches!(err, BackendError::Unauthorized(_)));

        let bearers = state.query_bearers.lock().expect("bearers").clone();
        assert_eq!(bearers.len(), 5);
        assert_ne!(bearers[0], bearers[1], "401 retry must use fresh JWT #2");
        assert_eq!(bearers[1], bearers[2], "cached JWT #2 must be reused");
        assert_ne!(
            bearers[2], bearers[3],
            "clock within 60s of exp must refresh JWT #3"
        );
        assert_eq!(bearers[4], Some(format!("Bearer {direct_jwt}")));

        server_task.abort();
    }
}
