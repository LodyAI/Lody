use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
use crate::convex_auth::{
    ConvexAuthProvider, parse_jwt_sub, post_convex_rpc, with_convex_auth_retry,
};
use crate::convex_client::{
    ConvexAsyncClient, build_async_http_client, decode_can_use_machine_reply,
};
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use async_trait::async_trait;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, E2eeControlPort, EntitlementControlPort,
    LodyControlBackend, NotificationPort, PreviewTunnelPort, PushDeviceRegistration,
    ScmControlPort, ServerId, ServerProfile, SessionSharePublishRequest, SessionShareRecord,
    SessionSharingPort, StreamsTokenPort, WELL_KNOWN_CONFIGURATION_PATH, WellKnownDiscoveryDoc,
    normalize_server_origin,
};
use lody_ports::{
    AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
    ClockPort, CloudMachineWakeDecision, CloudMachineWakeRequest, CloudScheduleAlarmDeleteRequest,
    CloudScheduleAlarmDeleteResult, CloudScheduleAlarmUpsertRequest,
    CloudScheduleAlarmUpsertResult, CloudScheduleRequesterCheck, ControlPlanePort, EntitlementPort,
    EntitlementStatus, IceServerConfig, IrohRelaySet, MachineAccessCheck, MachineAccessDecision,
    MachineId, PlatformCapability, PortError, PortErrorKind, PortResult, PullRequestAssociation,
    ScmProviderKind, ScmProviderPort, ScmRepoCredential, SessionId, SessionUsageReport,
    StreamsSyncToken, UsageReportingPort, UserId, WorkspaceId,
};
use parking_lot::RwLock;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

fn deserialize_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: Deserializer<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConvexCanRequestMachineReply {
    allowed: bool,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    requester_user_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConvexWorkspaceListReply {
    #[serde(default)]
    valid: bool,
    #[serde(default)]
    user_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConvexE2eeContentTokenReply {
    token: String,
    #[serde(default)]
    gateway_base_url: String,
    #[serde(default)]
    expires_in: Option<u64>,
    #[serde(default)]
    expires_at: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConvexGitHubOperationTokenReply {
    success: bool,
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    token_source: Option<String>,
    #[serde(default)]
    error_code: Option<String>,
    #[serde(default)]
    error_message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConvexEntitlementReply {
    #[serde(default)]
    valid: bool,
    #[serde(default)]
    checkout_pending: bool,
    #[serde(default)]
    effective_plan_tier: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerifyPreviewControlResponse {
    user_id: UserId,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind")]
enum ConvexCloudMachineWakeReply {
    #[serde(rename = "not_cloud_machine")]
    NotCloudMachine,
    #[serde(rename = "cloud_machine", rename_all = "camelCase")]
    CloudMachine {
        wakeable: bool,
        wake_scheduled: bool,
        lifecycle_state: String,
        power_state: String,
    },
}

/// Fetches and validates a [`ServerProfile`] from `/.well-known/lody-configuration`.
pub async fn discover_server_profile(
    server_origin: &str,
    network: BackendNetworkPolicy,
) -> PortResult<ServerProfile> {
    let normalized = normalize_server_origin(server_origin)?;
    let client = build_async_http_client(&network, Some(Duration::from_secs(20)))?;
    let url = format!("{normalized}{WELL_KNOWN_CONFIGURATION_PATH}");
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| classify_transport_error("discovery request failed", e))?;
    let status = resp.status();
    let retry_after = parse_retry_after_ms(resp.headers());
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(classify_http_status_error(
            "discovery",
            status,
            &body,
            retry_after,
        ));
    }
    ServerProfile::from_discovery_json(&normalized, &body, network)
}

/// Blocking variant of [`discover_server_profile`] for synchronous CLI login flows.
pub fn discover_server_profile_blocking(
    server_origin: &str,
    network: BackendNetworkPolicy,
) -> PortResult<ServerProfile> {
    let normalized = normalize_server_origin(server_origin)?;
    let client = crate::build_http_client(&network)?;
    let url = format!("{normalized}{WELL_KNOWN_CONFIGURATION_PATH}");
    let resp = client.get(&url).send().map_err(|e| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("discovery request failed: {e}"),
        )
    })?;
    let status = resp.status();
    let retry_after = parse_retry_after_ms(resp.headers());
    let body = resp.text().unwrap_or_default();
    if !status.is_success() {
        return Err(classify_http_status_error(
            "discovery",
            status,
            &body,
            retry_after,
        ));
    }
    ServerProfile::from_discovery_json(&normalized, &body, network)
}

/// Convex and control-plane HTTP adapter implementing [`LodyControlBackend`].
///
/// Wraps [`ConvexAsyncClient`] and profile-scoped service URLs without leaking
/// Convex-specific DTOs into [`lody_core`]. Optional ports return `None` or
/// [`PortErrorKind::CapabilityUnavailable`] when disabled in [`ServerProfile`].
pub struct ConvexControlBackend {
    profile: ServerProfile,
    convex: Arc<RwLock<Arc<ConvexAsyncClient>>>,
    auth_provider: Option<Arc<dyn ConvexAuthProvider>>,
    clock: Arc<dyn ClockPort>,
    auth_revoked: Option<Arc<std::sync::atomic::AtomicBool>>,
    scm_provider_kind: ScmProviderKind,
    default_machine_name: String,
    os: String,
    cli_version: String,
}

fn build_cloud_env_server_profile(session: &CloudSessionConfig) -> PortResult<ServerProfile> {
    let origin = normalize_server_origin(&session.api_base_url)?;
    let server_id = ServerId::from_origin(&origin)?;
    let discovery = WellKnownDiscoveryDoc {
        schema_version: 1,
        instance_id: server_id.0,
        control_api_url: session.convex_base_url.clone(),
        auth_issuer_url: session.auth_base_url.clone(),
        site_origin: None,
        auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
        streams_sync_url: Some(session.api_base_url.clone()),
        blob_service_url: None,
        artifact_mirror_url: None,
        preview_tunnel_url: None,
        iroh_relays: None,
        capabilities: BackendCapabilities {
            // The cloud build sells plans; without Billing its paid features read as free.
            features: CapabilitySet::new([
                PlatformCapability::CloudSync,
                PlatformCapability::Billing,
            ]),
            rpc_secret_v2: false,
        },
    };
    ServerProfile::from_discovery(&origin, discovery, session.network.clone())
}

impl ConvexControlBackend {
    /// Constructs a [`ConvexControlBackend`] from an explicit [`ServerProfile`] and [`CloudSessionConfig`].
    pub fn new(
        profile: ServerProfile,
        session: CloudSessionConfig,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
        profile.validate()?;
        let scm_provider_kind = if profile.server_id.is_official_cloud() {
            ScmProviderKind::GitHubCloud
        } else {
            ScmProviderKind::GenericGit
        };
        let convex = Arc::new(RwLock::new(Arc::new(ConvexAsyncClient::new(session)?)));
        Ok(Self {
            profile,
            convex,
            auth_provider: None,
            clock,
            auth_revoked: None,
            scm_provider_kind,
            default_machine_name: "lody-host".to_string(),
            os: std::env::consts::OS.to_string(),
            cli_version: env!("CARGO_PKG_VERSION").to_string(),
        })
    }

    /// Constructs a [`ConvexControlBackend`] sharing an explicit [`ServerProfile`], existing
    /// [`ConvexAsyncClient`] connection, and optional revocation signal.
    pub fn from_profile_and_client(
        profile: ServerProfile,
        convex: Arc<ConvexAsyncClient>,
        clock: Arc<dyn ClockPort>,
        auth_revoked: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) -> PortResult<Self> {
        Self::from_profile_and_shared_client(
            profile,
            Arc::new(RwLock::new(convex)),
            clock,
            auth_revoked,
        )
    }

    pub(crate) fn from_profile_and_shared_client(
        profile: ServerProfile,
        convex: Arc<RwLock<Arc<ConvexAsyncClient>>>,
        clock: Arc<dyn ClockPort>,
        auth_revoked: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) -> PortResult<Self> {
        profile.validate()?;
        let scm_provider_kind = if profile.server_id.is_official_cloud() {
            ScmProviderKind::GitHubCloud
        } else {
            ScmProviderKind::GenericGit
        };
        let default_machine_name = convex
            .read()
            .config()
            .credentials
            .machine_name
            .clone()
            .unwrap_or_else(|| "lody-host".to_string());
        Ok(Self {
            profile,
            convex,
            auth_provider: None,
            clock,
            auth_revoked,
            scm_provider_kind,
            default_machine_name,
            os: std::env::consts::OS.to_string(),
            cli_version: env!("CARGO_PKG_VERSION").to_string(),
        })
    }

    /// Constructs a [`ConvexControlBackend`] sharing an existing cloud session's [`ConvexAsyncClient`]
    /// connection and optional revocation signal without altering persisted-profile storage layout.
    pub fn from_cloud_client(
        session: &CloudSessionConfig,
        convex: Arc<ConvexAsyncClient>,
        clock: Arc<dyn ClockPort>,
        auth_revoked: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) -> PortResult<Self> {
        Self::from_cloud_shared_client(session, Arc::new(RwLock::new(convex)), clock, auth_revoked)
    }

    pub(crate) fn from_cloud_shared_client(
        session: &CloudSessionConfig,
        convex: Arc<RwLock<Arc<ConvexAsyncClient>>>,
        clock: Arc<dyn ClockPort>,
        auth_revoked: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) -> PortResult<Self> {
        let profile = build_cloud_env_server_profile(session)?;
        Self::from_profile_and_shared_client(profile, convex, clock, auth_revoked)
    }

    /// Constructs a [`ConvexControlBackend`] strictly from [`ServerProfile`] endpoints
    /// without falling back to official Lody Cloud origins.
    pub fn from_profile(
        profile: ServerProfile,
        bearer_token: Option<String>,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
        profile.validate()?;
        let control_api = profile
            .discovery
            .control_api_url
            .trim()
            .trim_end_matches('/')
            .to_string();
        let auth_issuer = profile
            .discovery
            .auth_issuer_url
            .trim()
            .trim_end_matches('/')
            .to_string();
        let token = bearer_token
            .map(|t| t.trim().to_string())
            .unwrap_or_default();
        let session = CloudSessionConfig {
            auth_base_url: auth_issuer,
            convex_base_url: control_api.clone(),
            api_base_url: control_api,
            ws_enabled: false,
            credentials: CloudCredentials {
                token,
                user_id: None,
                machine_id: None,
                machine_name: None,
            },
            network: profile.network.clone(),
        };
        Self::new(profile, session, clock)
    }

    /// Uses a live account JWT for identity and encrypted content grants. CLI-only
    /// operations still require their own CLI credential.
    #[must_use]
    pub fn with_auth_provider(mut self, provider: Arc<dyn ConvexAuthProvider>) -> Self {
        self.auth_provider = Some(provider);
        self
    }

    /// Overrides the advertised [`ScmProviderKind`] (e.g., GitHub Enterprise or GitLab).
    pub fn with_scm_provider(mut self, kind: ScmProviderKind) -> Self {
        self.scm_provider_kind = kind;
        self
    }

    /// Overrides host metadata sent during machine registration.
    pub fn with_machine_metadata(
        mut self,
        machine_name: impl Into<String>,
        os: impl Into<String>,
        cli_version: impl Into<String>,
    ) -> Self {
        self.default_machine_name = machine_name.into();
        self.os = os.into();
        self.cli_version = cli_version.into();
        self
    }

    fn current_convex(&self) -> Arc<ConvexAsyncClient> {
        Arc::clone(&self.convex.read())
    }

    /// Returns the shared Convex client slot so sibling adapters (such as
    /// [`crate::CloudAttachmentClient`]) follow live CLI credential updates.
    pub fn shared_convex(&self) -> Arc<RwLock<Arc<ConvexAsyncClient>>> {
        Arc::clone(&self.convex)
    }

    /// Replaces the live CLI credentials used by control-plane calls, or clears them
    /// when `creds` is `None` (sign-out, account switch, or daemon disable).
    pub fn set_cli_credentials(&self, creds: Option<CloudCredentials>) -> PortResult<()> {
        let mut next_cfg = self.current_convex().config().clone();
        let prev_user = next_cfg
            .credentials
            .user_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let next_user = creds
            .as_ref()
            .and_then(|c| c.user_id.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        if let Some(provider) = &self.auth_provider
            && (next_user.is_none() || prev_user != next_user)
        {
            provider.clear_cache();
        }
        next_cfg.credentials = creds.unwrap_or(CloudCredentials {
            token: String::new(),
            user_id: None,
            machine_id: None,
            machine_name: None,
        });
        let next_client = Arc::new(ConvexAsyncClient::new(next_cfg)?);
        *self.convex.write() = next_client;
        Ok(())
    }

    fn optional_token(&self) -> Option<String> {
        if self
            .auth_revoked
            .as_ref()
            .is_some_and(|flag| flag.load(std::sync::atomic::Ordering::SeqCst))
        {
            return None;
        }
        let convex = self.current_convex();
        let trimmed = convex.config().credentials.token.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    }

    fn require_token(&self) -> PortResult<String> {
        self.optional_token()
            .ok_or_else(|| PortError::auth_revoked("missing backend auth token"))
    }

    async fn post_service_json<Req: Serialize + Sync, Resp: DeserializeOwned>(
        &self,
        base_url: &str,
        path: &str,
        body: &Req,
        context: &str,
    ) -> PortResult<Resp> {
        let token = self.require_token()?;
        let url = format!("{}{}", base_url.trim_end_matches('/'), path);
        let convex = self.current_convex();
        let resp = convex
            .http_client()
            .post(&url)
            .bearer_auth(&token)
            .json(body)
            .send()
            .await
            .map_err(|e| classify_transport_error(context, e))?;
        let status = resp.status();
        let retry_after = parse_retry_after_ms(resp.headers());
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(classify_http_status_error(
                context,
                status,
                &text,
                retry_after,
            ));
        }
        serde_json::from_str::<Resp>(&text).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("{context} decode error: {e}"),
                e,
            )
        })
    }

    pub async fn verify_session_preview_control(&self, input: &Value) -> PortResult<Value> {
        let convex = self.current_convex();
        let auth_base = convex.config().auth_base_url.trim().to_string();
        if auth_base.is_empty() {
            return Err(PortError::capability_unavailable("remotePreview"));
        }
        let parsed: Value = self
            .post_service_json(
                &auth_base,
                "/api/session-preview/verify",
                input,
                "Preview authorization",
            )
            .await?;
        let obj = parsed.as_object().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "Preview authorization decode error: expected JSON object",
            )
        })?;
        let valid_keys = obj
            .keys()
            .all(|k| k == "requesterUserId" || k == "expiresAt");
        let valid_user = obj
            .get("requesterUserId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty() && s.len() <= 200);
        let valid_exp = obj.get("expiresAt").and_then(Value::as_u64).is_some();
        if !valid_keys || !valid_user || !valid_exp {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "Preview authorization response schema invalid",
            ));
        }
        Ok(parsed)
    }

    pub async fn verify_cloud_schedule_requester(
        &self,
        check: &CloudScheduleRequesterCheck,
    ) -> PortResult<MachineAccessDecision> {
        let token = self.require_token()?;
        let mut args = json!({
            "workspaceId": check.workspace_id.0,
            "machineId": check.machine_id.0,
            "cliToken": token,
        });
        if let Some(local_project_id) = &check.local_project_id
            && let Some(obj) = args.as_object_mut()
        {
            obj.insert(
                "localProjectId".to_string(),
                Value::String(local_project_id.0.clone()),
            );
        }
        let val = self
            .current_convex()
            .call_convex("query", "machines:canRequestMachineFromCliToken", args)
            .await?;
        let reply: ConvexCanRequestMachineReply = serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("canRequestMachineFromCliToken decode: {e}"),
                e,
            )
        })?;
        if !reply.allowed {
            return Ok(MachineAccessDecision::Denied {
                reason: reply.reason.unwrap_or_else(|| "denied".to_string()),
            });
        }
        if let Some(expected_requester) = &check.requester_user_id
            && reply.requester_user_id.as_deref() != Some(expected_requester.0.as_str())
        {
            return Ok(MachineAccessDecision::Denied {
                reason: "requester_user_mismatch".to_string(),
            });
        }
        Ok(MachineAccessDecision::Allowed)
    }

    pub async fn upsert_cloud_schedule_alarm(
        &self,
        request: &CloudScheduleAlarmUpsertRequest,
    ) -> PortResult<CloudScheduleAlarmUpsertResult> {
        let token = self.require_token()?;
        let args = json!({
            "cliToken": token,
            "workspaceId": request.workspace_id.0,
            "lodyMachineId": request.machine_id.0,
            "scheduleId": request.schedule_id,
            "enabled": request.enabled,
            "trigger": request.trigger,
            "activeFrom": request.active_from,
        });
        let val = self
            .current_convex()
            .call_convex("mutation", "cloudMachines:upsertScheduleAlarmForCli", args)
            .await?;
        serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("upsertScheduleAlarmForCli decode: {e}"),
                e,
            )
        })
    }

    pub async fn delete_cloud_schedule_alarm(
        &self,
        request: &CloudScheduleAlarmDeleteRequest,
    ) -> PortResult<CloudScheduleAlarmDeleteResult> {
        let token = self.require_token()?;
        let args = json!({
            "cliToken": token,
            "workspaceId": request.workspace_id.0,
            "lodyMachineId": request.machine_id.0,
            "scheduleId": request.schedule_id,
        });
        let val = self
            .current_convex()
            .call_convex("mutation", "cloudMachines:deleteScheduleAlarmForCli", args)
            .await?;
        serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("deleteScheduleAlarmForCli decode: {e}"),
                e,
            )
        })
    }
}

#[async_trait]
impl AuthAndAccessPort for ConvexControlBackend {
    async fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        let token = self.require_token()?;
        let Some(machine_id) = &check.machine_id else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine_id is required to verify machine access",
            ));
        };
        let mut args = json!({
            "workspaceId": check.workspace_id.0,
            "machineId": machine_id.0,
            "cliToken": token,
            "requesterUserId": check.requester_user_id.0,
        });
        if let Some(local_project_id) = &check.local_project_id
            && let Some(obj) = args.as_object_mut()
        {
            obj.insert(
                "localProjectId".to_string(),
                Value::String(local_project_id.0.clone()),
            );
        }
        let val = self
            .current_convex()
            .call_convex("query", "machines:canUseMachineFromCliToken", args)
            .await?;
        decode_can_use_machine_reply("canUseMachineFromCliToken", val)
    }

    async fn verify_delegated_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        let token = self.require_token()?;
        let Some(machine_id) = &check.machine_id else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine_id is required to verify delegated machine access",
            ));
        };
        let mut args = json!({
            "workspaceId": check.workspace_id.0,
            "machineId": machine_id.0,
            "cliToken": token,
            "requesterUserId": check.requester_user_id.0,
        });
        if let Some(local_project_id) = &check.local_project_id
            && let Some(obj) = args.as_object_mut()
        {
            obj.insert(
                "localProjectId".to_string(),
                Value::String(local_project_id.0.clone()),
            );
        }
        match self
            .current_convex()
            .call_convex("query", "machines:canDelegateMachineUseFromCliToken", args)
            .await
        {
            Ok(val) => {
                return decode_can_use_machine_reply("canDelegateMachineUseFromCliToken", val);
            }
            Err(err)
                if err.kind == PortErrorKind::NotFound
                    || err
                        .message
                        .to_ascii_lowercase()
                        .contains("could not find public function") => {}
            Err(err) => return Err(err),
        }

        // Legacy backend fallback: verify both the CLI token user and the delegated requester.
        let mut req_args = json!({
            "workspaceId": check.workspace_id.0,
            "machineId": machine_id.0,
            "cliToken": token,
        });
        if let Some(local_project_id) = &check.local_project_id
            && let Some(obj) = req_args.as_object_mut()
        {
            obj.insert(
                "localProjectId".to_string(),
                Value::String(local_project_id.0.clone()),
            );
        }
        let val = self
            .current_convex()
            .call_convex("query", "machines:canRequestMachineFromCliToken", req_args)
            .await?;
        let owner_reply: ConvexCanRequestMachineReply =
            serde_json::from_value(val).map_err(|e| {
                PortError::from_source(
                    PortErrorKind::Internal,
                    format!("canRequestMachineFromCliToken decode: {e}"),
                    e,
                )
            })?;
        if !owner_reply.allowed {
            return Ok(MachineAccessDecision::Denied {
                reason: owner_reply.reason.unwrap_or_else(|| "denied".to_string()),
            });
        }
        if owner_reply.requester_user_id.as_deref() == Some(check.requester_user_id.0.as_str()) {
            return Ok(MachineAccessDecision::Allowed);
        }
        self.verify_machine_access(check).await
    }

    async fn register_machine(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<()> {
        self.require_token()?;
        self.current_convex()
            .upsert_machine_registration(
                &workspace_id.0,
                &machine_id.0,
                &self.default_machine_name,
                &self.os,
                &self.cli_version,
            )
            .await
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        if let Some(provider) = &self.auth_provider {
            let bearer = provider.convex_bearer().await?;
            return Ok(bearer.as_deref().and_then(parse_jwt_sub).map(UserId));
        }
        let Some(token) = self.optional_token() else {
            return Ok(None);
        };
        let val = self
            .current_convex()
            .call_convex(
                "query",
                "deviceAuth:listMyWorkspacesForCliToken",
                json!({ "token": token }),
            )
            .await?;
        let reply: ConvexWorkspaceListReply = serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("listMyWorkspacesForCliToken decode: {e}"),
                e,
            )
        })?;
        if !reply.valid {
            return Ok(None);
        }
        Ok(reply
            .user_id
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
            .map(UserId))
    }

    fn cached_user_id(&self) -> Option<UserId> {
        let stored_user_id = self
            .current_convex()
            .config()
            .credentials
            .user_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        if let Some(provider) = &self.auth_provider {
            if let Some(sub) = provider
                .cached_convex_bearer()
                .as_deref()
                .and_then(parse_jwt_sub)
            {
                if let Some(stored) = &stored_user_id
                    && stored != &sub
                {
                    return Some(UserId(stored.clone()));
                }
                return Some(UserId(sub));
            }
            return stored_user_id.map(UserId);
        }
        if let Some(uid) = stored_user_id {
            return Some(UserId(uid));
        }
        self.optional_token()
            .as_deref()
            .and_then(parse_jwt_sub)
            .map(UserId)
    }

    fn has_local_auth_credential(&self) -> Option<bool> {
        self.auth_provider
            .is_none()
            .then(|| self.optional_token().is_some())
    }

    async fn ensure_cloud_machine_awake(
        &self,
        request: &CloudMachineWakeRequest,
    ) -> PortResult<CloudMachineWakeDecision> {
        let token = self.require_token()?;
        let mut args = json!({
            "cliToken": token,
            "workspaceId": request.workspace_id.0,
            "lodyMachineId": request.machine_id.0,
            "callerObservedOffline": request.caller_observed_offline,
        });
        if let Some(requester_user_id) = request
            .requester_user_id
            .as_ref()
            .map(|u| u.0.trim())
            .filter(|s| !s.is_empty())
            && let Some(obj) = args.as_object_mut()
        {
            obj.insert(
                "requesterUserId".to_string(),
                Value::String(requester_user_id.to_string()),
            );
        }
        if let Some(local_project_id) = request
            .local_project_id
            .as_ref()
            .map(|p| p.0.trim())
            .filter(|s| !s.is_empty())
            && let Some(obj) = args.as_object_mut()
        {
            obj.insert(
                "localProjectId".to_string(),
                Value::String(local_project_id.to_string()),
            );
        }

        let val = match self
            .current_convex()
            .call_convex("mutation", "cloudMachines:ensureAwakeForCli", args)
            .await
        {
            Ok(val) => val,
            Err(err)
                if err.kind == PortErrorKind::NotFound
                    || err
                        .message
                        .to_ascii_lowercase()
                        .contains("could not find public function") =>
            {
                return Ok(CloudMachineWakeDecision::NotCloudMachine);
            }
            Err(err) => return Err(err),
        };

        let reply: ConvexCloudMachineWakeReply = serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("cloudMachines:ensureAwakeForCli decode: {e}"),
                e,
            )
        })?;
        Ok(match reply {
            ConvexCloudMachineWakeReply::NotCloudMachine => {
                CloudMachineWakeDecision::NotCloudMachine
            }
            ConvexCloudMachineWakeReply::CloudMachine {
                wakeable,
                wake_scheduled,
                lifecycle_state,
                power_state,
            } => CloudMachineWakeDecision::CloudMachine {
                wakeable,
                wake_scheduled,
                lifecycle_state,
                power_state,
            },
        })
    }
}

#[async_trait]
impl StreamsTokenPort for ConvexControlBackend {
    async fn mint_streams_sync_token(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        if !self.profile.supports(PlatformCapability::CloudSync)
            && self.profile.streams_sync_url().is_none()
        {
            return Err(PortError::capability_unavailable("cloud_sync"));
        }
        self.require_token()?;
        let convex = self.current_convex();
        let machine_id = convex
            .config()
            .credentials
            .machine_id
            .as_deref()
            .unwrap_or("")
            .to_string();
        let tok = convex
            .fetch_loro_streams_token(&workspace_id.0, &machine_id)
            .await?;
        let sync_url = if tok.gateway_base_url.trim().is_empty() {
            self.profile
                .streams_sync_url()
                .ok_or_else(|| PortError::capability_unavailable("streams_sync_url"))?
                .to_string()
        } else {
            tok.gateway_base_url
        };
        let expires_at_epoch_ms = self
            .clock
            .now_epoch_ms()
            .as_u64()
            .saturating_add(tok.expires_in_secs.saturating_mul(1_000));
        Ok(StreamsSyncToken {
            token: tok.token,
            sync_url,
            expires_at_epoch_ms,
        })
    }

    async fn mint_streams_sync_token_with_host_auth(
        &self,
        workspace_id: &WorkspaceId,
        host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        let trimmed = host_auth_token.trim();
        if trimmed.is_empty() {
            return Err(PortError::auth_revoked("host auth token is empty"));
        }
        let convex = self.current_convex();
        if trimmed == convex.config().credentials.token {
            return self.mint_streams_sync_token(workspace_id).await;
        }
        if !self.profile.supports(PlatformCapability::CloudSync)
            && self.profile.streams_sync_url().is_none()
        {
            return Err(PortError::capability_unavailable("cloud_sync"));
        }
        let url = format!("{}/api/loro-streams/token", convex.config().auth_base_url);
        let resp = convex
            .http_client()
            .post(&url)
            .bearer_auth(trimmed)
            .json(&json!({ "workspaceId": workspace_id.0 }))
            .send()
            .await
            .map_err(|e| crate::classify_transport_error("loro-streams token request failed", e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let retry_after = crate::parse_retry_after_ms(resp.headers());
            let body = resp.text().await.unwrap_or_default();
            return Err(crate::classify_http_status_error(
                "loro-streams token",
                status,
                &body,
                retry_after,
            ));
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct HostAuthStreamsTokenReply {
            token: String,
            #[serde(default = "default_host_streams_expires_in")]
            expires_in: u64,
            gateway_base_url: Option<String>,
        }
        fn default_host_streams_expires_in() -> u64 {
            3600
        }
        let parsed: HostAuthStreamsTokenReply = resp.json().await.map_err(|e| {
            PortError::from_source(PortErrorKind::Internal, format!("streams token: {e}"), e)
        })?;
        let sync_url = parsed
            .gateway_base_url
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| self.profile.streams_sync_url().map(str::to_string))
            .unwrap_or_else(|| convex.config().api_base_url.clone());
        let expires_at_epoch_ms = self
            .clock
            .now_epoch_ms()
            .as_u64()
            .saturating_add(parsed.expires_in.saturating_mul(1_000));
        Ok(StreamsSyncToken {
            token: parsed.token,
            sync_url,
            expires_at_epoch_ms,
        })
    }
}

#[async_trait]
impl E2eeControlPort for ConvexControlBackend {
    async fn mint_encrypted_content_token(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
    ) -> PortResult<StreamsSyncToken> {
        if !self.profile.supports(PlatformCapability::CloudSync) {
            return Err(PortError::capability_unavailable("cloud_sync"));
        }
        let trimmed_cred = credential.trim();
        if trimmed_cred.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee device credential must not be empty",
            ));
        }
        let mut args = json!({
            "workspaceId": workspace_id.0,
            "credential": trimmed_cred,
        });
        let path = "e2eeContent:contentStreamsToken";
        let convex = self.current_convex();
        let val = if let Some(provider) = &self.auth_provider {
            let url = self.profile.control_api_url()?.convex_rpc_url("action")?;
            let (http, url, args) = (convex.http_client(), &url, &args);
            let grant = with_convex_auth_retry(provider.as_ref(), |bearer| async move {
                let token =
                    bearer.ok_or_else(|| PortError::auth_revoked("missing account token"))?;
                post_convex_rpc(http, url, path, args, Some(&token)).await
            })
            .await?;
            if grant["bucketId"] != crate::loro_streams::LORO_STREAMS_E2EE_BUCKET_ID {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "invalid encrypted content bucket",
                ));
            }
            grant
        } else {
            if let Some(tok) = self.optional_token() {
                args["cliToken"] = Value::String(tok);
            }
            convex.call_convex("action", path, args).await?
        };
        let reply: ConvexE2eeContentTokenReply = serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("e2eeContent:contentStreamsToken decode: {e}"),
                e,
            )
        })?;
        let sync_url = {
            let trimmed = reply.gateway_base_url.trim().trim_end_matches('/');
            if !trimmed.is_empty() {
                trimmed.to_string()
            } else {
                self.profile
                    .streams_sync_url()
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::Internal,
                            "e2ee content token missing gatewayBaseUrl",
                        )
                    })?
                    .to_string()
            }
        };
        let expires_at_epoch_ms = reply.expires_at.unwrap_or_else(|| {
            self.clock
                .now_epoch_ms()
                .as_u64()
                .saturating_add(reply.expires_in.unwrap_or(3600).saturating_mul(1_000))
        });
        Ok(StreamsSyncToken {
            token: reply.token,
            sync_url,
            expires_at_epoch_ms,
        })
    }

    fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        self.profile.iroh_relays()
    }
}

#[async_trait]
impl ScmControlPort for ConvexControlBackend {
    fn provider_kind(&self) -> &ScmProviderKind {
        &self.scm_provider_kind
    }

    async fn issue_repo_write_token(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        requester: &UserId,
        machine_id: &MachineId,
    ) -> PortResult<ScmRepoCredential> {
        if !self.profile.supports(PlatformCapability::ScmIntegration) {
            return Err(PortError::capability_unavailable("scm_integration"));
        }
        let token = self.require_token()?;
        let val = self
            .current_convex()
            .call_convex(
                "action",
                "github:getOperationAccessTokenByRepoNameForCli",
                json!({
                    "workspaceId": workspace_id.0,
                    "repoFullName": repo_full_name,
                    "cliToken": token,
                    "operation": "write",
                    "requesterUserId": requester.0,
                    "machineId": machine_id.0,
                }),
            )
            .await?;
        let reply: ConvexGitHubOperationTokenReply = serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("getOperationAccessTokenByRepoNameForCli decode: {e}"),
                e,
            )
        })?;
        if reply.success {
            let repo_token = reply
                .token
                .filter(|t| !t.trim().is_empty())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "scm write token response missing token",
                    )
                })?;
            return Ok(ScmRepoCredential {
                provider: self.scm_provider_kind.clone(),
                token: repo_token,
                source: reply.token_source.unwrap_or_else(|| "app".to_string()),
            });
        }
        let message = reply
            .error_message
            .unwrap_or_else(|| "scm token issuance rejected".to_string());
        let err = match reply.error_code.as_deref() {
            Some("unauthorized") => PortError::auth_revoked(message),
            Some("not_a_member" | "repo_not_authorized") => {
                PortError::new(PortErrorKind::Forbidden, message)
            }
            Some("repo_not_linked" | "installation_not_found") => {
                PortError::new(PortErrorKind::NotFound, message)
            }
            Some("personal_unavailable") => PortError::capability_unavailable("scm_personal_token"),
            _ => PortError::new(PortErrorKind::Unavailable, message),
        };
        Err(err)
    }

    async fn associate_pull_request(
        &self,
        association: &PullRequestAssociation,
    ) -> PortResult<bool> {
        if !self.profile.supports(PlatformCapability::ScmIntegration) {
            return Err(PortError::capability_unavailable("scm_integration"));
        }
        let token = self.require_token()?;
        let res = tokio::time::timeout(
            Duration::from_secs(10),
            self.current_convex().call_convex(
                "action",
                "github:associatePullRequestForCli",
                json!({
                    "workspaceId": association.workspace_id.0,
                    "sessionId": association.session_id.0,
                    "repoFullName": association.repo_full_name,
                    "prNumber": association.pr_number,
                    "prUrl": association.pr_url,
                    "branch": association.branch,
                    "status": association.status,
                    "cliToken": token,
                }),
            ),
        )
        .await
        .map_err(|_| {
            PortError::new(
                PortErrorKind::Unavailable,
                "associatePullRequestForCli timed out",
            )
        })?;
        res.map(|_| true)
    }
}

#[async_trait]
impl PreviewTunnelPort for ConvexControlBackend {
    async fn verify_preview_control(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        request_token: &str,
    ) -> PortResult<UserId> {
        if !self.profile.supports(PlatformCapability::RemotePreview) {
            return Err(PortError::capability_unavailable("remote_preview"));
        }
        let tunnel_url = self
            .profile
            .preview_tunnel_url()
            .ok_or_else(|| PortError::capability_unavailable("preview_tunnel"))?;
        let resp: VerifyPreviewControlResponse = self
            .post_service_json(
                tunnel_url,
                "/v1/preview/verify-control",
                &json!({
                    "workspaceId": workspace_id.0,
                    "machineId": machine_id.0,
                    "requestToken": request_token,
                }),
                "preview verify control",
            )
            .await?;
        Ok(resp.user_id)
    }

    async fn issue_ice_servers(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<Vec<IceServerConfig>> {
        if !self.profile.supports(PlatformCapability::RemotePreview) {
            return Err(PortError::capability_unavailable("remote_preview"));
        }
        let tunnel_url = self
            .profile
            .preview_tunnel_url()
            .ok_or_else(|| PortError::capability_unavailable("preview_tunnel"))?;
        let mut payload = json!({
            "workspaceId": check.workspace_id.0,
            "requesterUserId": check.requester_user_id.0,
            "machineId": check.machine_id.as_ref().map(|m| &m.0),
            "localProjectId": check.local_project_id.as_ref().map(|p| &p.0),
        });
        if let Some(obj) = payload.as_object_mut() {
            obj.retain(|_, v| !v.is_null());
        }
        #[derive(Deserialize)]
        struct IceServersWrapper {
            #[serde(default, deserialize_with = "deserialize_null_default")]
            ice_servers: Vec<IceServerConfig>,
        }
        let resp: IceServersWrapper = self
            .post_service_json(
                tunnel_url,
                "/v1/preview/ice-servers",
                &payload,
                "preview issue ice servers",
            )
            .await?;
        Ok(resp.ice_servers)
    }
}

#[async_trait]
impl SessionSharingPort for ConvexControlBackend {
    async fn publish_session_share(
        &self,
        _req: &SessionSharePublishRequest,
    ) -> PortResult<SessionShareRecord> {
        Err(PortError::capability_unavailable(
            "session_sharing.publish_session_share",
        ))
    }

    async fn revoke_session_share(
        &self,
        _workspace_id: &WorkspaceId,
        _share_id: &str,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable(
            "session_sharing.revoke_session_share",
        ))
    }
}

#[async_trait]
impl NotificationPort for ConvexControlBackend {
    async fn register_push_device(&self, _req: &PushDeviceRegistration) -> PortResult<()> {
        Err(PortError::capability_unavailable(
            "notifications.register_push_device",
        ))
    }

    async fn notify_session_completed(
        &self,
        req: &lody_ports::TurnOutcomeNotificationRequest,
    ) -> PortResult<()> {
        let token = self.require_token()?;
        crate::notifications::notify_session_completed(&self.current_convex(), &token, req).await
    }

    async fn notify_permission_requested(
        &self,
        req: &lody_ports::PermissionNotificationRequest,
    ) -> PortResult<()> {
        let token = self.require_token()?;
        crate::notifications::notify_permission_requested(&self.current_convex(), &token, req).await
    }

    async fn record_permission_requested(
        &self,
        req: &lody_ports::PermissionNotificationRequest,
    ) -> PortResult<()> {
        let token = self.require_token()?;
        crate::notifications::record_permission_requested(&self.current_convex(), &token, req).await
    }

    async fn resolve_permission_requested(
        &self,
        req: &lody_ports::PermissionResolutionRequest,
    ) -> PortResult<()> {
        let token = self.require_token()?;
        crate::notifications::resolve_permission_requested(&self.current_convex(), &token, req)
            .await
    }

    async fn sync_live_activity_summary(
        &self,
        req: &lody_ports::LiveActivitySummaryRequest,
    ) -> PortResult<lody_ports::LiveActivitySyncResult> {
        let token = self.require_token()?;
        crate::notifications::sync_live_activity_summary(&self.current_convex(), &token, req).await
    }
}

impl ConvexControlBackend {
    #[allow(clippy::too_many_arguments)]
    pub async fn issue_github_credential_candidate(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        requester: &UserId,
        machine_id: &MachineId,
        credential_source: &str,
        invalidated_personal_token: Option<&str>,
    ) -> PortResult<lody_ports::GithubCredentialCandidate> {
        if !self.profile.supports(PlatformCapability::ScmIntegration) {
            return Err(PortError::capability_unavailable("scm_integration"));
        }
        if credential_source != "personal" && credential_source != "app" {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid credential source",
            ));
        }
        let token = self.require_token()?;
        let mut args = json!({
            "cliToken": token,
            "workspaceId": workspace_id.0,
            "requesterUserId": requester.0,
            "machineId": machine_id.0,
            "repoFullName": repo_full_name,
            "operation": "write",
            "credentialSource": credential_source,
        });
        if let Some(invalidated) = invalidated_personal_token
            && let Some(obj) = args.as_object_mut()
        {
            obj.insert(
                "invalidatedPersonalToken".to_string(),
                Value::String(invalidated.to_string()),
            );
        }
        let val = self
            .current_convex()
            .call_convex(
                "action",
                "github:getOperationAccessTokenByRepoNameForCli",
                args,
            )
            .await?;
        let success = val.get("success").and_then(Value::as_bool).unwrap_or(false);
        if success {
            let repo_token = val
                .get("token")
                .and_then(Value::as_str)
                .filter(|t| !t.trim().is_empty() && !t.contains(['\r', '\n']))
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "scm credential response missing token",
                    )
                })?;
            let token_source = val
                .get("tokenSource")
                .and_then(Value::as_str)
                .unwrap_or("app");
            if token_source != credential_source {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected credential source",
                ));
            }
            let expires_at_ms = val.get("expiresAt").and_then(|v| {
                v.as_u64().or_else(|| {
                    v.as_str()
                        .and_then(crate::cloud_auth::parse_rfc3339_epoch_ms)
                })
            });
            return Ok(lody_ports::GithubCredentialCandidate::Available {
                token: repo_token.to_string(),
                token_source: token_source.to_string(),
                expires_at_ms,
            });
        }
        let error_code = val.get("errorCode").and_then(Value::as_str).unwrap_or("");
        let message = val
            .get("errorMessage")
            .and_then(Value::as_str)
            .unwrap_or("scm token issuance rejected")
            .to_string();
        if error_code == "repo_not_linked" {
            return Ok(lody_ports::GithubCredentialCandidate::RepoNotLinked);
        }
        if credential_source == "personal" && error_code == "personal_unavailable" {
            return Ok(lody_ports::GithubCredentialCandidate::Unavailable { reason: message });
        }
        let err = match error_code {
            "unauthorized" => PortError::auth_revoked(message),
            "not_a_member" | "repo_not_authorized" => {
                PortError::new(PortErrorKind::Forbidden, message)
            }
            "installation_not_found" => PortError::new(PortErrorKind::NotFound, message),
            _ => PortError::new(PortErrorKind::Unavailable, message),
        };
        Err(err)
    }

    pub async fn resolve_workspace_user_profile(
        &self,
        workspace_id: &WorkspaceId,
        user_id: &UserId,
    ) -> PortResult<Option<lody_ports::WorkspaceUserProfile>> {
        if !self.profile.supports(PlatformCapability::CloudSync) {
            return Ok(None);
        }
        let Some(token) = self.optional_token() else {
            return Ok(None);
        };
        let val = self
            .current_convex()
            .call_convex(
                "query",
                "auth:getWorkspaceUserProfileForCliToken",
                json!({
                    "cliToken": token,
                    "workspaceId": workspace_id.0,
                    "userId": user_id.0,
                }),
            )
            .await?;
        if val.is_null() {
            return Ok(None);
        }
        serde_json::from_value(val).map(Some).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("getWorkspaceUserProfileForCliToken decode: {e}"),
                e,
            )
        })
    }

    async fn query_entitlement_reply(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<ConvexEntitlementReply> {
        if !self.profile.supports(PlatformCapability::Billing) {
            return Err(PortError::capability_unavailable("billing"));
        }
        let token = self.require_token()?;
        let val = self
            .current_convex()
            .call_convex(
                "query",
                "deviceAuth:getWorkspaceBillingEntitlementForCliToken",
                json!({
                    "workspaceId": workspace_id.0,
                    "token": token,
                }),
            )
            .await?;
        serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("getWorkspaceBillingEntitlementForCliToken decode: {e}"),
                e,
            )
        })
    }
}

#[async_trait]
impl EntitlementControlPort for ConvexControlBackend {
    async fn workspace_entitlement(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<EntitlementStatus> {
        let reply = self.query_entitlement_reply(workspace_id).await?;
        if !reply.valid {
            return Err(PortError::auth_revoked(
                "workspace entitlement token is not valid",
            ));
        }
        if reply.checkout_pending {
            Ok(EntitlementStatus::GracePeriod {
                remaining_secs: 0,
                notice: "workspace checkout pending".to_string(),
            })
        } else {
            Ok(EntitlementStatus::Active)
        }
    }

    async fn allows_large_file_download(&self, workspace_id: &WorkspaceId) -> PortResult<bool> {
        if !self.profile.supports(PlatformCapability::Billing) {
            return Ok(false);
        }
        let reply = self.query_entitlement_reply(workspace_id).await?;
        Ok(reply.valid
            && !reply.checkout_pending
            && reply
                .effective_plan_tier
                .as_deref()
                .is_some_and(|tier| !tier.is_empty() && tier != "free"))
    }
}

impl LodyControlBackend for ConvexControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }

    fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
        (self.profile.supports(PlatformCapability::CloudSync)
            || self.profile.iroh_relays().is_some())
        .then_some(self)
    }

    fn scm(&self) -> Option<&dyn ScmControlPort> {
        self.profile
            .supports(PlatformCapability::ScmIntegration)
            .then_some(self)
    }

    fn preview_tunnel(&self) -> Option<&dyn PreviewTunnelPort> {
        (self.profile.supports(PlatformCapability::RemotePreview)
            && self.profile.preview_tunnel_url().is_some())
        .then_some(self)
    }

    fn session_sharing(&self) -> Option<&dyn SessionSharingPort> {
        self.profile
            .supports(PlatformCapability::TeamSharing)
            .then_some(self)
    }

    fn notifications(&self) -> Option<&dyn NotificationPort> {
        self.profile
            .supports(PlatformCapability::Notifications)
            .then_some(self)
    }

    fn entitlement(&self) -> Option<&dyn EntitlementControlPort> {
        self.profile
            .supports(PlatformCapability::Billing)
            .then_some(self)
    }
}

/// Adapts an async [`LodyControlBackend`] onto the synchronous [`BackendPort`] contract
/// using its [`ServerProfile`] and real entitlement checks (no hardcoded active status).
pub struct ControlBackendPortAdapter {
    control: Arc<dyn LodyControlBackend>,
    github: Option<Arc<ConvexControlBackend>>,
    convex_backend: Option<Arc<ConvexControlBackend>>,
    port_profile: BackendProfile,
    cloud_attachments: Option<Arc<dyn lody_ports::CloudAttachmentUploadPort>>,
}

impl From<Arc<dyn LodyControlBackend>> for ControlBackendPortAdapter {
    fn from(control: Arc<dyn LodyControlBackend>) -> Self {
        let port_profile = control.profile().to_port_backend_profile();
        Self {
            control,
            port_profile,
            cloud_attachments: None,
            github: None,
            convex_backend: None,
        }
    }
}

// Retain the live token/revocation source before erasing the control backend.
// LodyControlBackend does not expose a GitHub catalog.
impl<T: LodyControlBackend + 'static> From<Arc<T>> for ControlBackendPortAdapter {
    fn from(control: Arc<T>) -> Self {
        let concrete: Arc<dyn std::any::Any + Send + Sync> = control.clone();
        let mut adapter = Self::from(control as Arc<dyn LodyControlBackend>);
        if let Ok(convex_backend) = concrete.downcast::<ConvexControlBackend>() {
            if convex_backend
                .profile
                .supports(PlatformCapability::ScmIntegration)
                || convex_backend
                    .profile
                    .supports(PlatformCapability::CloudSync)
            {
                adapter.github = Some(Arc::clone(&convex_backend));
            }
            adapter.convex_backend = Some(convex_backend);
        }
        adapter
    }
}

impl ControlBackendPortAdapter {
    pub fn new(control: impl Into<Self>) -> Self {
        control.into()
    }

    pub fn with_cloud_attachments(
        mut self,
        uploader: Arc<dyn lody_ports::CloudAttachmentUploadPort>,
    ) -> Self {
        self.cloud_attachments = Some(uploader);
        self
    }

    pub fn server_profile(&self) -> &ServerProfile {
        self.control.profile()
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
                                    format!("backend bridge runtime init failed: {e}"),
                                )
                            })?;
                        rt.block_on(fut)
                    })
                    .join()
                    .map_err(|_| {
                        PortError::new(PortErrorKind::Internal, "backend bridge thread panicked")
                    })?
            }),
        }
    }
}

impl ControlPlanePort for ControlBackendPortAdapter {
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Self::run_sync(self.control.auth_and_access().verify_machine_access(check))
    }

    fn verify_delegated_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Self::run_sync(
            self.control
                .auth_and_access()
                .verify_delegated_machine_access(check),
        )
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

    fn issue_github_credential_candidate(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        requester_user_id: &UserId,
        machine_id: &MachineId,
        credential_source: &str,
        invalidated_personal_token: Option<&str>,
    ) -> PortResult<lody_ports::GithubCredentialCandidate> {
        let Some(convex_backend) = &self.convex_backend else {
            return Err(PortError::capability_unavailable("scm_integration"));
        };
        Self::run_sync(convex_backend.issue_github_credential_candidate(
            workspace_id,
            repo_full_name,
            requester_user_id,
            machine_id,
            credential_source,
            invalidated_personal_token,
        ))
    }

    fn resolve_workspace_user_profile(
        &self,
        workspace_id: &WorkspaceId,
        user_id: &UserId,
    ) -> PortResult<Option<lody_ports::WorkspaceUserProfile>> {
        let Some(convex_backend) = &self.convex_backend else {
            return Ok(None);
        };
        Self::run_sync(convex_backend.resolve_workspace_user_profile(workspace_id, user_id))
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
        self.control.auth_and_access().has_local_auth_credential()
    }

    fn cached_authenticated_user_id(&self) -> Option<UserId> {
        self.control.auth_and_access().cached_user_id()
    }

    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        if self.control.auth_and_access().has_local_auth_credential() == Some(false) {
            return Ok(None);
        }
        Self::run_sync(self.control.auth_and_access().current_user_id())
    }

    fn verify_session_preview_control(&self, input: &Value) -> PortResult<Value> {
        let Some(convex_backend) = &self.convex_backend else {
            return Err(PortError::capability_unavailable("remotePreview"));
        };
        Self::run_sync(convex_backend.verify_session_preview_control(input))
    }

    fn verify_cloud_schedule_requester(
        &self,
        check: &CloudScheduleRequesterCheck,
    ) -> PortResult<MachineAccessDecision> {
        let Some(convex_backend) = &self.convex_backend else {
            return Err(PortError::capability_unavailable("managedCloudSchedules"));
        };
        Self::run_sync(convex_backend.verify_cloud_schedule_requester(check))
    }

    fn upsert_cloud_schedule_alarm(
        &self,
        request: &CloudScheduleAlarmUpsertRequest,
    ) -> PortResult<CloudScheduleAlarmUpsertResult> {
        let Some(convex_backend) = &self.convex_backend else {
            return Err(PortError::capability_unavailable("managedCloudSchedules"));
        };
        Self::run_sync(convex_backend.upsert_cloud_schedule_alarm(request))
    }

    fn delete_cloud_schedule_alarm(
        &self,
        request: &CloudScheduleAlarmDeleteRequest,
    ) -> PortResult<CloudScheduleAlarmDeleteResult> {
        let Some(convex_backend) = &self.convex_backend else {
            return Err(PortError::capability_unavailable("managedCloudSchedules"));
        };
        Self::run_sync(convex_backend.delete_cloud_schedule_alarm(request))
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

impl EntitlementPort for ControlBackendPortAdapter {
    fn workspace_entitlement(&self, workspace_id: &WorkspaceId) -> PortResult<EntitlementStatus> {
        let Some(entitlement) = self.control.entitlement() else {
            return Err(PortError::capability_unavailable("billing"));
        };
        Self::run_sync(entitlement.workspace_entitlement(workspace_id))
    }

    fn allows_large_file_download(&self, workspace_id: &WorkspaceId) -> PortResult<bool> {
        let Some(entitlement) = self.control.entitlement() else {
            return Ok(false);
        };
        Self::run_sync(entitlement.allows_large_file_download(workspace_id))
    }
}

impl UsageReportingPort for ControlBackendPortAdapter {
    fn upsert_session_usage(&self, report: &SessionUsageReport) -> PortResult<bool> {
        let Some(convex_backend) = self.convex_backend.as_ref() else {
            return Err(PortError::capability_unavailable(
                "usage.upsertSessionUsageFromCli",
            ));
        };
        let mut args = json!({
            "workspaceId": report.workspace_id,
            "sessionId": report.session_id,
            "acpSessionId": report.acp_session_id,
            "userId": report.user_id,
            "machineId": report.machine_id,
            "cliType": report.cli_type,
            "usage": report.usage,
            "modelUsage": report.model_usage,
        });
        let path = "usage:upsertSessionUsageFromCli";
        let convex = convex_backend.current_convex();
        let val = Self::run_sync(async {
            if let Some(provider) = &convex_backend.auth_provider {
                let url = convex_backend
                    .profile
                    .control_api_url()?
                    .convex_rpc_url("mutation")?;
                let (http, url, args) = (convex.http_client(), &url, &args);
                with_convex_auth_retry(provider.as_ref(), |bearer| async move {
                    let token =
                        bearer.ok_or_else(|| PortError::auth_revoked("missing account token"))?;
                    tokio::time::timeout(
                        Duration::from_secs(10),
                        post_convex_rpc(http, url, path, args, Some(&token)),
                    )
                    .await
                    .map_err(|_| {
                        PortError::new(PortErrorKind::Timeout, "usage mutation timed out")
                    })?
                })
                .await
            } else {
                let token = convex_backend.require_token()?;
                args["cliToken"] = Value::String(token);
                tokio::time::timeout(
                    Duration::from_secs(10),
                    convex.call_convex("mutation", path, args),
                )
                .await
                .map_err(|_| PortError::new(PortErrorKind::Timeout, "usage mutation timed out"))?
            }
        })?;
        Ok(val.get("success").and_then(Value::as_bool).unwrap_or(false))
    }
}

impl ScmProviderPort for ControlBackendPortAdapter {
    fn provider_kind(&self) -> &ScmProviderKind {
        self.control
            .scm()
            .map(ScmControlPort::provider_kind)
            .unwrap_or(&ScmProviderKind::GitHubCloud)
    }

    fn issue_repo_write_token(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        requester: &UserId,
        machine_id: &MachineId,
    ) -> PortResult<ScmRepoCredential> {
        let scm = self
            .control
            .scm()
            .ok_or_else(|| PortError::capability_unavailable("scm_integration"))?;
        Self::run_sync(scm.issue_repo_write_token(
            workspace_id,
            repo_full_name,
            requester,
            machine_id,
        ))
    }

    fn associate_pull_request(&self, association: &PullRequestAssociation) -> PortResult<bool> {
        let scm = self
            .control
            .scm()
            .ok_or_else(|| PortError::capability_unavailable("scm_integration"))?;
        Self::run_sync(scm.associate_pull_request(association))
    }
}

impl BackendPort for ControlBackendPortAdapter {
    fn authorize_github_checkout(
        &self,
        workspace: &WorkspaceId,
        requester: &UserId,
        repo: &str,
    ) -> PortResult<Option<lody_ports::backend::GithubReadCredential>> {
        let control = self
            .github
            .as_ref()
            .ok_or_else(|| PortError::capability_unavailable("githubRepositoryCatalog"))?;
        let convex = control.current_convex();
        let token = control.require_token()?;
        Self::run_sync(crate::github_catalog::authorize_checkout(
            &convex, &token, workspace, requester, repo,
        ))
    }

    fn github_worktree_script(
        &self,
        workspace: &WorkspaceId,
        requester: &UserId,
        repo: &str,
        phase: &str,
    ) -> PortResult<Option<serde_json::Value>> {
        let control = self
            .github
            .as_ref()
            .ok_or_else(|| PortError::capability_unavailable("githubRepositoryCatalog"))?;
        let convex = control.current_convex();
        let token = control.require_token()?;
        Self::run_sync(crate::github_catalog::worktree_script(
            &convex, &token, workspace, requester, repo, phase,
        ))
    }

    fn list_github_repositories(
        &self,
        workspace_id: &WorkspaceId,
        requester: &UserId,
        query: Option<&str>,
        limit: Option<usize>,
    ) -> PortResult<Vec<lody_ports::backend::GithubRepository>> {
        let control = self
            .github
            .as_ref()
            .ok_or_else(|| PortError::capability_unavailable("githubRepositoryCatalog"))?;
        let convex = control.current_convex();
        let token = control.require_token()?;
        Self::run_sync(crate::github_catalog::list_github_repositories(
            &convex,
            &token,
            workspace_id,
            requester,
            query,
            limit,
        ))
    }

    fn profile(&self) -> &BackendProfile {
        &self.port_profile
    }

    fn control_plane(&self) -> &dyn ControlPlanePort {
        self
    }

    fn scm_provider(&self) -> Option<&dyn ScmProviderPort> {
        self.control.scm().map(|_| self as &dyn ScmProviderPort)
    }

    fn entitlement(&self) -> Option<&dyn EntitlementPort> {
        self.control
            .entitlement()
            .map(|_| self as &dyn EntitlementPort)
    }

    fn cloud_attachment_upload(&self) -> Option<&dyn lody_ports::CloudAttachmentUploadPort> {
        self.cloud_attachments.as_deref()
    }

    fn notifications(&self) -> Option<&dyn lody_ports::CloudNotificationPort> {
        self.control
            .notifications()
            .map(|_| self as &dyn lody_ports::CloudNotificationPort)
    }

    fn usage_reporting(&self) -> Option<&dyn UsageReportingPort> {
        self.convex_backend
            .as_ref()
            .map(|_| self as &dyn UsageReportingPort)
    }
}

impl lody_ports::CloudNotificationPort for ControlBackendPortAdapter {
    fn notify_session_completed(
        &self,
        request: &lody_ports::TurnOutcomeNotificationRequest,
    ) -> PortResult<()> {
        let Some(port) = self.control.notifications() else {
            return Err(PortError::capability_unavailable("notifications"));
        };
        Self::run_sync(port.notify_session_completed(request))
    }

    fn notify_permission_requested(
        &self,
        request: &lody_ports::PermissionNotificationRequest,
    ) -> PortResult<()> {
        let Some(port) = self.control.notifications() else {
            return Err(PortError::capability_unavailable("notifications"));
        };
        Self::run_sync(port.notify_permission_requested(request))
    }

    fn record_permission_requested(
        &self,
        request: &lody_ports::PermissionNotificationRequest,
    ) -> PortResult<()> {
        let Some(port) = self.control.notifications() else {
            return Err(PortError::capability_unavailable("notifications"));
        };
        Self::run_sync(port.record_permission_requested(request))
    }

    fn resolve_permission_requested(
        &self,
        request: &lody_ports::PermissionResolutionRequest,
    ) -> PortResult<()> {
        let Some(port) = self.control.notifications() else {
            return Err(PortError::capability_unavailable("notifications"));
        };
        Self::run_sync(port.resolve_permission_requested(request))
    }

    fn sync_live_activity_summary(
        &self,
        request: &lody_ports::LiveActivitySummaryRequest,
    ) -> PortResult<lody_ports::LiveActivitySyncResult> {
        let Some(port) = self.control.notifications() else {
            return Err(PortError::capability_unavailable("notifications"));
        };
        Self::run_sync(port.sync_live_activity_summary(request))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use lody_ports::{SessionId, VirtualClock};
    use tokio::net::TcpListener;

    #[derive(Clone)]
    struct MockConvexState {
        origin: String,
        expected_token: String,
    }

    async fn mock_well_known(State(st): State<Arc<MockConvexState>>) -> Json<Value> {
        Json(json!({
            "schemaVersion": 1,
            "instanceId": "convex-mock-1",
            "controlApiUrl": st.origin,
            "authIssuerUrl": st.origin,
            "siteOrigin": st.origin,
            "authMethods": [{ "kind": "personal_access_token" }],
            "streamsSyncUrl": format!("{}/streams", st.origin),
            "blobServiceUrl": st.origin,
            "previewTunnelUrl": st.origin,
            "irohRelays": {
                "urls": [format!("{}/relay", st.origin)],
                "bearer_token": "relay-tok"
            },
            "capabilities": {
                "features": {
                    "capabilities": [
                        "cloudSync",
                        "billing",
                        "scmIntegration",
                        "remotePreview",
                        "teamSharing",
                        "notifications"
                    ]
                },
                "rpcSecretV2": true
            }
        }))
    }

    async fn mock_convex_rpc(
        State(st): State<Arc<MockConvexState>>,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        let path = body.get("path").and_then(Value::as_str).unwrap_or("");
        let args = body.get("args").cloned().unwrap_or(Value::Null);
        let tok = args
            .get("token")
            .or_else(|| args.get("cliToken"))
            .and_then(Value::as_str)
            .unwrap_or("");

        let value = match path {
            "github:associatePullRequestForCli" => {
                if tok != st.expected_token {
                    return Json(json!({
                        "status": "error",
                        "errorMessage": "Unauthorized: invalid token"
                    }));
                }
                let repo = args
                    .get("repoFullName")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if repo == "unlinked/repo" {
                    return Json(json!({
                        "status": "error",
                        "errorCode": "NOT_FOUND",
                        "errorMessage": "repository_not_linked"
                    }));
                }
                json!({ "ok": true })
            }
            "deviceAuth:listMyWorkspacesForCliToken" => {
                if tok == st.expected_token {
                    json!({
                        "valid": true,
                        "userId": "user_convex_1",
                        "workspaces": []
                    })
                } else {
                    json!({
                        "valid": false,
                        "userId": null,
                        "workspaces": []
                    })
                }
            }
            "machines:canUseMachineFromCliToken" => {
                if tok != st.expected_token {
                    return Json(json!({
                        "status": "error",
                        "errorMessage": "Unauthorized: invalid token"
                    }));
                }
                let requester = args
                    .get("requesterUserId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if requester == "blocked_user" {
                    json!({ "allowed": false, "reason": "not_visible" })
                } else {
                    json!({ "allowed": true })
                }
            }
            "machines:canDelegateMachineUseFromCliToken" => {
                if tok != st.expected_token {
                    return Json(json!({
                        "status": "error",
                        "errorMessage": "Unauthorized: invalid token"
                    }));
                }
                let machine = args.get("machineId").and_then(Value::as_str).unwrap_or("");
                let requester = args
                    .get("requesterUserId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let project = args.get("localProjectId").and_then(Value::as_str);
                if machine == "legacy_backend_machine" {
                    return Json(json!({
                        "status": "error",
                        "errorMessage": "Could not find public function for 'machines:canDelegateMachineUseFromCliToken'"
                    }));
                }
                if machine == "backend_500_machine" {
                    return Json(json!({
                        "status": "error",
                        "errorCode": "INTERNAL_ERROR",
                        "errorMessage": "backend outage"
                    }));
                }
                if requester == "blocked_user" || project == Some("unshared_proj") {
                    json!({ "allowed": false, "reason": "project_not_shared" })
                } else {
                    json!({ "allowed": true })
                }
            }
            "machines:canRequestMachineFromCliToken" => {
                if tok != st.expected_token {
                    return Json(json!({
                        "status": "error",
                        "errorMessage": "Unauthorized: invalid token"
                    }));
                }
                let machine = args.get("machineId").and_then(Value::as_str).unwrap_or("");
                let project = args.get("localProjectId").and_then(Value::as_str);
                if machine == "cloud_denied" || project == Some("unshared_proj") {
                    json!({ "allowed": false, "reason": "not_authorized" })
                } else {
                    json!({ "allowed": true, "requesterUserId": "user_convex_1" })
                }
            }
            "cloudMachines:upsertScheduleAlarmForCli" => {
                if tok != st.expected_token {
                    return Json(json!({
                        "status": "error",
                        "errorMessage": "Unauthorized: invalid token"
                    }));
                }
                let schedule_id = args.get("scheduleId").and_then(Value::as_str).unwrap_or("");
                if schedule_id == "sched_unsynced" {
                    json!({ "synced": false, "reason": "alarm_sync_rejected" })
                } else {
                    let active_from = args.get("activeFrom").and_then(Value::as_i64).unwrap_or(0);
                    json!({ "synced": true, "nextWakeAt": active_from + 60_000 })
                }
            }
            "cloudMachines:deleteScheduleAlarmForCli" => {
                if tok != st.expected_token {
                    return Json(json!({
                        "status": "error",
                        "errorMessage": "Unauthorized: invalid token"
                    }));
                }
                let schedule_id = args.get("scheduleId").and_then(Value::as_str).unwrap_or("");
                json!({ "deleted": schedule_id != "sched_missing_alarm" })
            }
            "machines:upsertMachineRegistrationFromCliToken" => {
                json!({ "success": true, "existing": false, "sharedWithTeam": false })
            }
            "e2eeContent:contentStreamsToken" => {
                json!({
                    "token": "e2ee_stream_tok",
                    "bucketId": "bucket_1",
                    "gatewayBaseUrl": format!("{}/e2ee-streams", st.origin),
                    "expiresIn": 1200,
                    "expiresAt": 1_760_001_200_000u64
                })
            }
            "github:getOperationAccessTokenByRepoNameForCli" => {
                let repo = args
                    .get("repoFullName")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if repo == "missing/repo" {
                    json!({
                        "success": false,
                        "errorCode": "repo_not_linked",
                        "errorMessage": "repository is not linked"
                    })
                } else {
                    json!({
                        "success": true,
                        "token": "ghs_write_secret",
                        "tokenSource": "app"
                    })
                }
            }
            "auth:getWorkspaceUserProfileForCliToken" => {
                let uid = args.get("userId").and_then(Value::as_str).unwrap_or("");
                if uid == "user_alice" {
                    json!({
                        "id": "user_alice",
                        "name": "Alice",
                        "email": "alice@example.com",
                        "githubLogin": "alice-gh",
                        "githubAccountId": "12345"
                    })
                } else {
                    Value::Null
                }
            }
            "deviceAuth:getWorkspaceBillingEntitlementForCliToken" => {
                let ws = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if tok != st.expected_token {
                    json!({ "valid": false })
                } else if ws == "ws_grace" {
                    json!({
                        "valid": true,
                        "effectivePlanTier": "plus",
                        "checkoutPending": true
                    })
                } else if ws == "ws_free" {
                    json!({
                        "valid": true,
                        "effectivePlanTier": "free",
                        "checkoutPending": false
                    })
                } else {
                    json!({
                        "valid": true,
                        "effectivePlanTier": "plus",
                        "checkoutPending": false
                    })
                }
            }
            _ => Value::Null,
        };

        Json(json!({
            "status": "success",
            "value": value
        }))
    }

    async fn mock_streams_token(
        State(st): State<Arc<MockConvexState>>,
        headers: HeaderMap,
    ) -> Result<Json<Value>, StatusCode> {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if auth != format!("Bearer {}", st.expected_token) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        Ok(Json(json!({
            "token": "streams_sync_tok",
            "expiresIn": 900,
            "gatewayBaseUrl": format!("{}/streams", st.origin),
        })))
    }

    async fn mock_preview_verify(
        State(st): State<Arc<MockConvexState>>,
        headers: HeaderMap,
    ) -> Result<Json<Value>, StatusCode> {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if auth != format!("Bearer {}", st.expected_token) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        Ok(Json(json!({ "userId": "preview_user_1" })))
    }

    async fn mock_session_preview_verify(
        State(st): State<Arc<MockConvexState>>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if auth != format!("Bearer {}", st.expected_token) {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Unauthorized CLI token" })),
            ));
        }
        match body.get("requestToken").and_then(Value::as_str) {
            Some("valid-proof") => {
                let requester = body
                    .pointer("/intent/requesterUserId")
                    .and_then(Value::as_str)
                    .unwrap_or("user_convex_1");
                Ok(Json(json!({
                    "requesterUserId": requester,
                    "expiresAt": 1_800_000_120_000u64,
                })))
            }
            Some("malformed-response") => Ok(Json(json!({ "requesterUserId": "user_convex_1" }))),
            _ => Err((
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "Preview proof rejected by control plane" })),
            )),
        }
    }

    async fn mock_preview_ice(
        State(st): State<Arc<MockConvexState>>,
        headers: HeaderMap,
    ) -> Result<Json<Value>, StatusCode> {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if auth != format!("Bearer {}", st.expected_token) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        Ok(Json(json!({
            "ice_servers": [{ "urls": ["stun:stun.example.test:3478"], "username": null, "credential": null }]
        })))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn convex_control_backend_adapts_supported_ports_and_gates_missing_capabilities() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");

        let state = Arc::new(MockConvexState {
            origin: origin.clone(),
            expected_token: "cli_tok_valid".to_string(),
        });
        let app = Router::new()
            .route("/.well-known/lody-configuration", get(mock_well_known))
            .route("/api/query", post(mock_convex_rpc))
            .route("/api/mutation", post(mock_convex_rpc))
            .route("/api/action", post(mock_convex_rpc))
            .route("/api/loro-streams/token", post(mock_streams_token))
            .route("/v1/preview/verify-control", post(mock_preview_verify))
            .route(
                "/api/session-preview/verify",
                post(mock_session_preview_verify),
            )
            .route("/v1/preview/ice-servers", post(mock_preview_ice))
            .with_state(state);

        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
            .await
            .expect("discover profile");
        assert!(!profile.server_id.is_official_cloud());
        assert!(profile.discovery.capabilities.rpc_secret_v2);

        let backend = ConvexControlBackend::from_profile(
            profile.clone(),
            Some("cli_tok_valid".to_string()),
            clock.clone(),
        )
        .expect("construct backend");

        // AuthAndAccessPort
        let user = backend
            .auth_and_access()
            .current_user_id()
            .await
            .expect("current_user_id");
        assert_eq!(user, Some(UserId("user_convex_1".to_string())));

        let allowed = backend
            .auth_and_access()
            .verify_machine_access(&MachineAccessCheck {
                workspace_id: WorkspaceId("ws_1".to_string()),
                requester_user_id: UserId("user_convex_1".to_string()),
                machine_id: Some(MachineId("m_1".to_string())),
                local_project_id: None,
            })
            .await
            .expect("verify access allowed");
        assert_eq!(allowed, MachineAccessDecision::Allowed);

        let denied = backend
            .auth_and_access()
            .verify_machine_access(&MachineAccessCheck {
                workspace_id: WorkspaceId("ws_1".to_string()),
                requester_user_id: UserId("blocked_user".to_string()),
                machine_id: Some(MachineId("m_1".to_string())),
                local_project_id: None,
            })
            .await
            .expect("verify access denied");
        assert_eq!(
            denied,
            MachineAccessDecision::Denied {
                reason: "not_visible".to_string()
            }
        );

        backend
            .auth_and_access()
            .register_machine(
                &WorkspaceId("ws_1".to_string()),
                &MachineId("m_1".to_string()),
            )
            .await
            .expect("register machine");

        // StreamsTokenPort (deterministic clock)
        let stream_tok = backend
            .streams_tokens()
            .mint_streams_sync_token(&WorkspaceId("ws_1".to_string()))
            .await
            .expect("mint streams sync token");
        assert_eq!(stream_tok.token, "streams_sync_tok");
        assert_eq!(stream_tok.sync_url, format!("{origin}/streams"));
        assert_eq!(stream_tok.expires_at_epoch_ms, 1_760_000_900_000);

        // E2eeControlPort
        let e2ee = backend.e2ee_control().expect("e2ee port enabled");
        assert_eq!(
            e2ee.iroh_relays().expect("relays").urls,
            vec![format!("{origin}/relay")]
        );
        let e2ee_tok = e2ee
            .mint_encrypted_content_token(&WorkspaceId("ws_1".to_string()), "dev-cred")
            .await
            .expect("mint e2ee content token");
        assert_eq!(e2ee_tok.token, "e2ee_stream_tok");
        assert_eq!(e2ee_tok.sync_url, format!("{origin}/e2ee-streams"));

        // ScmControlPort
        let scm = backend.scm().expect("scm port enabled");
        let cred = scm
            .issue_repo_write_token(
                &WorkspaceId("ws_1".to_string()),
                "lodyai/lody",
                &UserId("user_convex_1".to_string()),
                &MachineId("m_1".to_string()),
            )
            .await
            .expect("issue repo write token");
        assert_eq!(cred.token, "ghs_write_secret");
        assert_eq!(
            scm.issue_repo_write_token(
                &WorkspaceId("ws_1".to_string()),
                "missing/repo",
                &UserId("user_convex_1".to_string()),
                &MachineId("m_1".to_string()),
            )
            .await
            .unwrap_err()
            .kind,
            PortErrorKind::NotFound
        );
        assert!(
            scm.associate_pull_request(&PullRequestAssociation {
                workspace_id: WorkspaceId("ws_1".to_string()),
                session_id: SessionId("sess_1".to_string()),
                repo_full_name: "lodyai/lody".to_string(),
                pr_number: 1,
                pr_url: "https://example.test/pr/1".to_string(),
                branch: "main".to_string(),
                status: "open".to_string(),
            })
            .await
            .expect("associate pull request")
        );
        assert!(
            scm.associate_pull_request(&PullRequestAssociation {
                workspace_id: WorkspaceId("ws_1".to_string()),
                session_id: SessionId("sess_1".to_string()),
                repo_full_name: "unlinked/repo".to_string(),
                pr_number: 2,
                pr_url: "https://example.test/pr/2".to_string(),
                branch: "feat/x".to_string(),
                status: "open".to_string(),
            })
            .await
            .is_err()
        );

        // PreviewTunnelPort
        let preview = backend.preview_tunnel().expect("preview port enabled");
        let preview_user = preview
            .verify_preview_control(
                &WorkspaceId("ws_1".to_string()),
                &MachineId("m_1".to_string()),
                "req_tok",
            )
            .await
            .expect("verify preview");
        assert_eq!(preview_user, UserId("preview_user_1".to_string()));
        let ice = preview
            .issue_ice_servers(&MachineAccessCheck {
                workspace_id: WorkspaceId("ws_1".to_string()),
                requester_user_id: UserId("user_convex_1".to_string()),
                machine_id: Some(MachineId("m_1".to_string())),
                local_project_id: None,
            })
            .await
            .expect("issue ice servers");
        assert_eq!(ice.len(), 1);

        // SessionSharingPort & NotificationPort return explicit CapabilityUnavailable (no fake success)
        assert_eq!(
            backend
                .session_sharing()
                .expect("session sharing enabled")
                .publish_session_share(&SessionSharePublishRequest {
                    workspace_id: WorkspaceId("ws_1".to_string()),
                    session_id: SessionId("sess_1".to_string()),
                    title: None,
                    expires_at_epoch_ms: None,
                })
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::CapabilityUnavailable
        );
        assert_eq!(
            backend
                .notifications()
                .expect("notifications enabled")
                .register_push_device(&PushDeviceRegistration {
                    platform: "ios".to_string(),
                    device_token: "apns-tok".to_string(),
                    machine_id: None,
                })
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::CapabilityUnavailable
        );

        // EntitlementControlPort
        let ent = backend.entitlement().expect("entitlement enabled");
        assert_eq!(
            ent.workspace_entitlement(&WorkspaceId("ws_1".to_string()))
                .await
                .expect("active entitlement"),
            EntitlementStatus::Active
        );
        assert!(matches!(
            ent.workspace_entitlement(&WorkspaceId("ws_grace".to_string()))
                .await
                .expect("grace entitlement"),
            EntitlementStatus::GracePeriod { .. }
        ));
        assert!(
            ent.allows_large_file_download(&WorkspaceId("ws_1".to_string()))
                .await
                .expect("paid active entitlement allows large file download")
        );
        assert!(
            !ent.allows_large_file_download(&WorkspaceId("ws_grace".to_string()))
                .await
                .expect("checkout pending blocks large file download")
        );
        assert!(
            !ent.allows_large_file_download(&WorkspaceId("ws_free".to_string()))
                .await
                .expect("free plan blocks large file download")
        );

        // The official cloud is usually composed from the environment, with no
        // discovery document to list its features.
        let session = CloudSessionConfig {
            auth_base_url: origin.clone(),
            convex_base_url: profile.discovery.control_api_url.clone(),
            api_base_url: origin.clone(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "cli_tok_valid".to_string(),
                user_id: None,
                machine_id: None,
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let composed = ConvexControlBackend::from_cloud_client(
            &session,
            Arc::new(ConvexAsyncClient::new(session.clone()).expect("client")),
            clock.clone(),
            None,
        )
        .expect("compose from the environment");
        assert!(
            composed
                .entitlement()
                .expect("an env-composed cloud daemon reads plans")
                .allows_large_file_download(&WorkspaceId("ws_1".to_string()))
                .await
                .expect("plan read"),
            "a paid plan downloads large files"
        );

        // Self-hosted profile with missing capabilities gates optional ports to None and rejects sync token.
        let minimal_profile = ServerProfile::from_discovery_json(
            "https://minimal.corp.internal",
            r#"{
                "schemaVersion": 1,
                "instanceId": "min-1",
                "controlApiUrl": "https://minimal.corp.internal/api",
                "authIssuerUrl": "https://minimal.corp.internal/auth"
            }"#,
            BackendNetworkPolicy::default(),
        )
        .unwrap();
        let minimal_backend = ConvexControlBackend::from_profile(
            minimal_profile,
            Some("cli_tok_valid".to_string()),
            clock,
        )
        .unwrap();
        assert!(minimal_backend.e2ee_control().is_none());
        assert!(minimal_backend.scm().is_none());
        assert!(minimal_backend.preview_tunnel().is_none());
        assert!(minimal_backend.session_sharing().is_none());
        assert!(minimal_backend.notifications().is_none());
        assert!(minimal_backend.entitlement().is_none());
        assert_eq!(
            minimal_backend
                .streams_tokens()
                .mint_streams_sync_token(&WorkspaceId("ws_1".to_string()))
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::CapabilityUnavailable
        );

        // Unauthenticated backend returns Ok(None) for current_user_id and Unauthorized for mutations.
        let unauth = ConvexControlBackend::from_profile(
            profile,
            None,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        )
        .unwrap();
        assert_eq!(
            unauth.auth_and_access().current_user_id().await.unwrap(),
            None
        );
        assert_eq!(
            unauth
                .auth_and_access()
                .register_machine(
                    &WorkspaceId("ws_1".to_string()),
                    &MachineId("m_1".to_string())
                )
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::Unauthorized
        );

        // Delegated machine access check (`canDelegateMachineUseFromCliToken` + legacy fallback + error propagation)
        let allowed_delegated = backend
            .auth_and_access()
            .verify_delegated_machine_access(&MachineAccessCheck {
                workspace_id: WorkspaceId("ws_1".to_string()),
                requester_user_id: UserId("user_convex_1".to_string()),
                machine_id: Some(MachineId("remote_m_1".to_string())),
                local_project_id: Some(lody_ports::LocalProjectId("shared_proj".to_string())),
            })
            .await
            .expect("delegated allowed");
        assert_eq!(allowed_delegated, MachineAccessDecision::Allowed);

        let denied_delegated = backend
            .auth_and_access()
            .verify_delegated_machine_access(&MachineAccessCheck {
                workspace_id: WorkspaceId("ws_1".to_string()),
                requester_user_id: UserId("user_convex_1".to_string()),
                machine_id: Some(MachineId("remote_m_1".to_string())),
                local_project_id: Some(lody_ports::LocalProjectId("unshared_proj".to_string())),
            })
            .await
            .expect("delegated denied");
        assert!(matches!(
            denied_delegated,
            MachineAccessDecision::Denied { .. }
        ));

        let legacy_fallback = backend
            .auth_and_access()
            .verify_delegated_machine_access(&MachineAccessCheck {
                workspace_id: WorkspaceId("ws_1".to_string()),
                requester_user_id: UserId("user_convex_1".to_string()),
                machine_id: Some(MachineId("legacy_backend_machine".to_string())),
                local_project_id: None,
            })
            .await
            .expect("legacy fallback allowed");
        assert_eq!(legacy_fallback, MachineAccessDecision::Allowed);

        assert!(
            backend
                .auth_and_access()
                .verify_delegated_machine_access(&MachineAccessCheck {
                    workspace_id: WorkspaceId("ws_1".to_string()),
                    requester_user_id: UserId("user_convex_1".to_string()),
                    machine_id: Some(MachineId("backend_500_machine".to_string())),
                    local_project_id: None,
                })
                .await
                .is_err()
        );

        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verify_session_preview_control_calls_auth_endpoint_and_validates_response() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let state = Arc::new(MockConvexState {
            origin: origin.clone(),
            expected_token: "cli_tok_valid".to_string(),
        });
        let app = Router::new()
            .route("/.well-known/lody-configuration", get(mock_well_known))
            .route(
                "/api/session-preview/verify",
                post(mock_session_preview_verify),
            )
            .with_state(state);
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
            .await
            .expect("discover profile");
        let convex = Arc::new(
            ConvexControlBackend::from_profile(profile, Some("cli_tok_valid".to_string()), clock)
                .expect("construct backend"),
        );

        let valid = convex
            .verify_session_preview_control(&json!({
                "intent": {
                    "workspaceId": "ws_1",
                    "machineId": "m_1",
                    "sessionId": "sess_1",
                    "requesterUserId": "user_teammate",
                    "operation": { "action": "revoke", "stopProcess": true },
                    "runtimeNonce": "nonce-1",
                    "requestId": "req-1"
                },
                "requestToken": "valid-proof",
                "localProjectId": "proj_1"
            }))
            .await
            .expect("valid verify response");
        assert_eq!(valid["requesterUserId"], "user_teammate");
        assert_eq!(valid["expiresAt"], 1_800_000_120_000u64);

        let rejected = convex
            .verify_session_preview_control(&json!({
                "intent": { "requesterUserId": "user_teammate" },
                "requestToken": "bad-proof"
            }))
            .await
            .expect_err("403 rejected");
        assert_eq!(rejected.kind, PortErrorKind::Forbidden);
        assert!(rejected.message.contains("Preview proof rejected"));

        let malformed = convex
            .verify_session_preview_control(&json!({
                "intent": { "requesterUserId": "user_teammate" },
                "requestToken": "malformed-response"
            }))
            .await
            .expect_err("malformed payload rejected");
        assert_eq!(malformed.kind, PortErrorKind::Internal);

        server.abort();
    }

    #[tokio::test]
    async fn cloud_schedule_alarm_and_requester_rpcs_work_over_convex() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let state = Arc::new(MockConvexState {
            origin: origin.clone(),
            expected_token: "cli_tok_valid".to_string(),
        });
        let app = Router::new()
            .route("/.well-known/lody-configuration", get(mock_well_known))
            .route("/api/query", post(mock_convex_rpc))
            .route("/api/mutation", post(mock_convex_rpc))
            .with_state(state);
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
            .await
            .expect("discover profile");
        let convex = Arc::new(
            ConvexControlBackend::from_profile(profile, Some("cli_tok_valid".to_string()), clock)
                .expect("construct backend"),
        );

        let allowed = convex
            .verify_cloud_schedule_requester(&CloudScheduleRequesterCheck {
                workspace_id: WorkspaceId("ws_1".to_string()),
                machine_id: MachineId("m_cloud".to_string()),
                requester_user_id: Some(UserId("user_convex_1".to_string())),
                local_project_id: None,
            })
            .await
            .expect("requester check");
        assert_eq!(allowed, MachineAccessDecision::Allowed);

        let denied_user = convex
            .verify_cloud_schedule_requester(&CloudScheduleRequesterCheck {
                workspace_id: WorkspaceId("ws_1".to_string()),
                machine_id: MachineId("m_cloud".to_string()),
                requester_user_id: Some(UserId("user_other".to_string())),
                local_project_id: None,
            })
            .await
            .expect("requester mismatch check");
        assert!(matches!(denied_user, MachineAccessDecision::Denied { .. }));

        let denied_proj = convex
            .verify_cloud_schedule_requester(&CloudScheduleRequesterCheck {
                workspace_id: WorkspaceId("ws_1".to_string()),
                machine_id: MachineId("m_cloud".to_string()),
                requester_user_id: Some(UserId("user_convex_1".to_string())),
                local_project_id: Some(lody_ports::LocalProjectId("unshared_proj".to_string())),
            })
            .await
            .expect("project access denied");
        assert!(matches!(denied_proj, MachineAccessDecision::Denied { .. }));

        let upserted = convex
            .upsert_cloud_schedule_alarm(&CloudScheduleAlarmUpsertRequest {
                workspace_id: WorkspaceId("ws_1".to_string()),
                machine_id: MachineId("m_cloud".to_string()),
                schedule_id: "sched_1".to_string(),
                enabled: true,
                trigger: json!({ "kind": "minutes", "every": 5 }),
                active_from: 1_760_000_000_000,
            })
            .await
            .expect("upsert alarm");
        assert!(upserted.synced);
        assert_eq!(upserted.next_wake_at, Some(1_760_000_060_000));

        let unsynced = convex
            .upsert_cloud_schedule_alarm(&CloudScheduleAlarmUpsertRequest {
                workspace_id: WorkspaceId("ws_1".to_string()),
                machine_id: MachineId("m_cloud".to_string()),
                schedule_id: "sched_unsynced".to_string(),
                enabled: true,
                trigger: json!({ "kind": "minutes", "every": 5 }),
                active_from: 1_760_000_000_000,
            })
            .await
            .expect("unsynced response");
        assert!(!unsynced.synced);
        assert_eq!(unsynced.reason.as_deref(), Some("alarm_sync_rejected"));

        let deleted = convex
            .delete_cloud_schedule_alarm(&CloudScheduleAlarmDeleteRequest {
                workspace_id: WorkspaceId("ws_1".to_string()),
                machine_id: MachineId("m_cloud".to_string()),
                schedule_id: "sched_1".to_string(),
            })
            .await
            .expect("delete alarm");
        assert!(deleted.deleted);

        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ensure_cloud_machine_awake_contract_and_error_classification() {
        let recorded_requests: Arc<std::sync::Mutex<Vec<Value>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded_for_handler = Arc::clone(&recorded_requests);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");

        async fn mock_wake_mutation(
            State(recorded): State<Arc<std::sync::Mutex<Vec<Value>>>>,
            Json(body): Json<Value>,
        ) -> Json<Value> {
            recorded.lock().unwrap().push(body.clone());
            let path = body.get("path").and_then(Value::as_str).unwrap_or("");
            assert_eq!(path, "cloudMachines:ensureAwakeForCli");
            let args = body.get("args").cloned().unwrap_or(Value::Null);
            let machine = args
                .get("lodyMachineId")
                .and_then(Value::as_str)
                .unwrap_or("");
            match machine {
                "cm_wakeable" => Json(json!({
                    "status": "success",
                    "value": {
                        "kind": "cloud_machine",
                        "wakeable": true,
                        "wakeScheduled": true,
                        "lifecycleState": "waking",
                        "powerState": "starting"
                    }
                })),
                "personal_machine" => Json(json!({
                    "status": "success",
                    "value": {
                        "kind": "not_cloud_machine",
                        "wakeScheduled": false
                    }
                })),
                "legacy_missing_fn" => Json(json!({
                    "status": "error",
                    "errorMessage": "Could not find public function for 'cloudMachines:ensureAwakeForCli'"
                })),
                "not_found_code" => Json(json!({
                    "status": "error",
                    "errorData": { "code": "NOT_FOUND" },
                    "errorMessage": "function missing"
                })),
                "forbidden_not_authorized" => Json(json!({
                    "status": "error",
                    "errorData": { "code": "not_authorized" },
                    "errorMessage": "caller is not authorized to wake machine"
                })),
                _ => Json(json!({
                    "status": "error",
                    "errorData": { "code": "INTERNAL_ERROR" },
                    "errorMessage": "unexpected machine"
                })),
            }
        }

        let state_origin = Arc::new(MockConvexState {
            origin: origin.clone(),
            expected_token: "cli_tok_wake".to_string(),
        });
        let app = Router::new()
            .route("/.well-known/lody-configuration", get(mock_well_known))
            .with_state(state_origin)
            .route("/api/mutation", post(mock_wake_mutation))
            .with_state(recorded_for_handler);

        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
            .await
            .expect("discover profile");
        let backend = Arc::new(
            ConvexControlBackend::from_profile(profile, Some("cli_tok_wake".to_string()), clock)
                .expect("construct backend"),
        );

        // 1. Full request with optional fields + `cloud_machine` response.
        let decision = backend
            .auth_and_access()
            .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
                workspace_id: WorkspaceId("ws_wake".to_string()),
                machine_id: MachineId("cm_wakeable".to_string()),
                requester_user_id: Some(UserId("usr_req".to_string())),
                local_project_id: Some(lody_ports::LocalProjectId("proj_1".to_string())),
                caller_observed_offline: true,
            })
            .await
            .expect("wakeable cloud machine");
        assert_eq!(
            decision,
            CloudMachineWakeDecision::CloudMachine {
                wakeable: true,
                wake_scheduled: true,
                lifecycle_state: "waking".to_string(),
                power_state: "starting".to_string(),
            }
        );

        // 2. Minimal request omitting optional fields + `not_cloud_machine` response.
        let not_cloud = backend
            .auth_and_access()
            .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
                workspace_id: WorkspaceId("ws_wake".to_string()),
                machine_id: MachineId("personal_machine".to_string()),
                requester_user_id: None,
                local_project_id: None,
                caller_observed_offline: false,
            })
            .await
            .expect("personal machine");
        assert_eq!(not_cloud, CloudMachineWakeDecision::NotCloudMachine);

        // 3. Legacy missing-function and NotFound map to NotCloudMachine.
        let legacy_missing = backend
            .auth_and_access()
            .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
                workspace_id: WorkspaceId("ws_wake".to_string()),
                machine_id: MachineId("legacy_missing_fn".to_string()),
                requester_user_id: None,
                local_project_id: None,
                caller_observed_offline: true,
            })
            .await
            .expect("legacy missing fn maps to NotCloudMachine");
        assert_eq!(legacy_missing, CloudMachineWakeDecision::NotCloudMachine);

        let not_found = backend
            .auth_and_access()
            .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
                workspace_id: WorkspaceId("ws_wake".to_string()),
                machine_id: MachineId("not_found_code".to_string()),
                requester_user_id: None,
                local_project_id: None,
                caller_observed_offline: true,
            })
            .await
            .expect("NOT_FOUND maps to NotCloudMachine");
        assert_eq!(not_found, CloudMachineWakeDecision::NotCloudMachine);

        // 4. `not_authorized` maps to PortErrorKind::Forbidden.
        let forbidden_err = backend
            .auth_and_access()
            .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
                workspace_id: WorkspaceId("ws_wake".to_string()),
                machine_id: MachineId("forbidden_not_authorized".to_string()),
                requester_user_id: Some(UserId("usr_req".to_string())),
                local_project_id: None,
                caller_observed_offline: true,
            })
            .await
            .expect_err("not_authorized must fail with Forbidden");
        assert_eq!(forbidden_err.kind, PortErrorKind::Forbidden);

        // 5. Synchronous adapter delegation through ControlBackendPortAdapter.
        let sync_adapter = ControlBackendPortAdapter::new(Arc::clone(&backend));
        let adapter_decision = tokio::task::spawn_blocking(move || {
            sync_adapter
                .control_plane()
                .ensure_cloud_machine_awake(&CloudMachineWakeRequest {
                    workspace_id: WorkspaceId("ws_wake".to_string()),
                    machine_id: MachineId("cm_wakeable".to_string()),
                    requester_user_id: None,
                    local_project_id: None,
                    caller_observed_offline: false,
                })
        })
        .await
        .unwrap()
        .expect("sync adapter wake");
        assert!(matches!(
            adapter_decision,
            CloudMachineWakeDecision::CloudMachine { wakeable: true, .. }
        ));

        let sent = recorded_requests.lock().unwrap().clone();
        assert_eq!(
            sent[0]["args"],
            json!({
                "cliToken": "cli_tok_wake",
                "workspaceId": "ws_wake",
                "lodyMachineId": "cm_wakeable",
                "requesterUserId": "usr_req",
                "localProjectId": "proj_1",
                "callerObservedOffline": true,
            })
        );
        assert_eq!(
            sent[1]["args"],
            json!({
                "cliToken": "cli_tok_wake",
                "workspaceId": "ws_wake",
                "lodyMachineId": "personal_machine",
                "callerObservedOffline": false,
            })
        );
        assert!(sent[1]["args"].get("requesterUserId").is_none());
        assert!(sent[1]["args"].get("localProjectId").is_none());

        server.abort();
    }

    #[tokio::test]
    async fn resolves_workspace_user_profile_and_returns_none_for_unknown_user() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let st = Arc::new(MockConvexState {
            origin: origin.clone(),
            expected_token: "cli_tok_profile".to_string(),
        });
        let app = Router::new()
            .route("/.well-known/lody-configuration", get(mock_well_known))
            .route("/api/query", post(mock_convex_rpc))
            .with_state(st);
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = discover_server_profile(&origin, BackendNetworkPolicy::default())
            .await
            .expect("discover profile");
        let backend = Arc::new(
            ConvexControlBackend::from_profile(profile, Some("cli_tok_profile".to_string()), clock)
                .expect("construct backend"),
        );
        let found = backend
            .resolve_workspace_user_profile(
                &WorkspaceId("ws_1".to_string()),
                &UserId("user_alice".to_string()),
            )
            .await
            .unwrap()
            .expect("alice profile");
        assert_eq!(found.id, "user_alice");
        assert_eq!(found.name.as_deref(), Some("Alice"));
        assert_eq!(found.email.as_deref(), Some("alice@example.com"));
        assert_eq!(found.github_login.as_deref(), Some("alice-gh"));
        assert_eq!(found.github_account_id.as_deref(), Some("12345"));

        let missing = backend
            .resolve_workspace_user_profile(
                &WorkspaceId("ws_1".to_string()),
                &UserId("user_missing".to_string()),
            )
            .await
            .unwrap();
        assert!(missing.is_none());

        server.abort();
    }

    #[test]
    fn cached_user_id_returns_stored_account_id_for_opaque_cli_token_without_network() {
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let session = CloudSessionConfig {
            auth_base_url: "http://127.0.0.1:1".to_string(),
            convex_base_url: "http://127.0.0.1:1".to_string(),
            api_base_url: "http://127.0.0.1:1".to_string(),
            ws_enabled: false,
            credentials: crate::cloud_config::CloudCredentials {
                token: "opaque-non-jwt-cli-token".to_string(),
                user_id: Some("user_stored_owner".to_string()),
                machine_id: None,
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let profile = build_cloud_env_server_profile(&session).unwrap();
        let backend = Arc::new(ConvexControlBackend::new(profile, session, clock).unwrap());
        let adapter = ControlBackendPortAdapter::new(backend);
        assert_eq!(
            adapter.control_plane().cached_authenticated_user_id(),
            Some(UserId("user_stored_owner".to_string()))
        );
    }
}
