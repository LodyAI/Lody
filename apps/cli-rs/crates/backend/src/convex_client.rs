use crate::cloud_config::CloudSessionConfig;
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_core::e2ee::retained_binding::{
    RetainedModeVerdict, classify_retained_e2ee_mode, validate_workspace_id_component,
};
use lody_ports::{
    BackendNetworkPolicy, ErrorCode, ErrorDisposition, MachineAccessDecision, PortError,
    PortErrorKind, PortResult, RemoteCatalogBootstrap, RemoteCatalogWorkspace,
};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs;
use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct LoroStreamsAuthToken {
    pub token: String,
    pub gateway_base_url: String,
    pub expires_in_secs: u64,
    pub shard_host_suffix: Option<String>,
    pub route_candidates: Vec<String>,
}

/// Convex has one JSON number type and emits integral floats even for timestamps
/// and ledger positions. Restore the representation a JS client would re-encode
/// before handing them to strict integer decoders. Never round a fractional value.
fn deserialize_convex_value<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Value>, D::Error> {
    fn visit(value: &mut Value) {
        match value {
            Value::Number(n) if n.is_f64() => {
                if let Some(f) = n.as_f64()
                    && f.abs() <= 9_007_199_254_740_991.0
                    && f.fract() == 0.0
                {
                    *n = (f as i64).into();
                }
            }
            Value::Array(values) => values.iter_mut().for_each(visit),
            Value::Object(fields) => fields.values_mut().for_each(visit),
            _ => {}
        }
    }

    let mut value = Option::<Value>::deserialize(deserializer)?;
    if let Some(v) = &mut value {
        visit(v);
    }
    Ok(value)
}

/// Convex HTTP API response envelope shared by every Convex RPC caller in this crate.
#[derive(Debug, Deserialize)]
pub(crate) struct ConvexEnvelope {
    #[serde(default)]
    pub(crate) status: String,
    #[serde(default, deserialize_with = "deserialize_convex_value")]
    pub(crate) value: Option<Value>,
    #[serde(rename = "errorMessage")]
    pub(crate) error_message: Option<String>,
    #[serde(rename = "errorData")]
    pub(crate) error_data: Option<Value>,
    #[serde(rename = "errorCode")]
    pub(crate) error_code: Option<String>,
    pub(crate) code: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConvexCanUseMachineReply {
    pub(crate) allowed: bool,
    #[serde(default)]
    pub(crate) reason: Option<String>,
}

impl ConvexCanUseMachineReply {
    pub(crate) fn into_decision(self) -> MachineAccessDecision {
        if self.allowed {
            MachineAccessDecision::Allowed
        } else {
            MachineAccessDecision::Denied {
                reason: self.reason.unwrap_or_else(|| "denied".to_string()),
            }
        }
    }
}

pub(crate) fn decode_can_use_machine_reply(
    context: &str,
    val: Value,
) -> PortResult<MachineAccessDecision> {
    let reply: ConvexCanUseMachineReply = serde_json::from_value(val).map_err(|e| {
        PortError::from_source(PortErrorKind::Internal, format!("{context} decode: {e}"), e)
    })?;
    Ok(reply.into_decision())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineRegistrationResponse {
    success: bool,
    existing: bool,
    shared_with_team: bool,
}

pub(crate) fn extract_convex_error_code(env: &ConvexEnvelope) -> Option<&str> {
    env.error_code
        .as_deref()
        .or(env.code.as_deref())
        .or_else(|| {
            env.error_data.as_ref().and_then(|d| {
                d.as_str().or_else(|| {
                    d.get("errorCode")
                        .or_else(|| d.get("code"))
                        .or_else(|| d.get("kind"))
                        .or_else(|| d.get("type"))
                        .and_then(Value::as_str)
                })
            })
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn extract_convex_http_status(env: &ConvexEnvelope) -> Option<u16> {
    env.error_data
        .as_ref()
        .and_then(|d| {
            d.get("status")
                .or_else(|| d.get("statusCode"))
                .or_else(|| d.get("httpStatus"))
                .and_then(Value::as_u64)
        })
        .and_then(|code| u16::try_from(code).ok())
}

fn classify_structured_convex_code(
    code: &str,
    msg: &str,
    retry_after_ms: Option<u64>,
) -> Option<PortError> {
    match code.to_ascii_uppercase().as_str() {
        "AUTH_EXPIRED" | "TOKEN_EXPIRED" => Some(PortError::auth_expired(msg)),
        "UNAUTHORIZED" | "INVALID_TOKEN" | "AUTH_REVOKED" => {
            Some(PortError::auth_revoked(msg).with_source(
                crate::cloud_config::ExplicitRevocationReason::ServerCode(
                    code.to_ascii_uppercase(),
                ),
            ))
        }
        "FORBIDDEN" | "NOT_A_MEMBER" | "NOT_AUTHORIZED" => {
            Some(PortError::with_code(ErrorCode::Forbidden, msg))
        }
        "NOT_FOUND" => Some(PortError::with_code(ErrorCode::NotFound, msg)),
        "SESSION_NOT_FOUND" => Some(PortError::with_code(ErrorCode::SessionNotFound, msg)),
        "SESSION_ARCHIVED" => Some(PortError::with_code(ErrorCode::SessionArchived, msg)),
        "CONFLICT" => Some(PortError::with_code(ErrorCode::Conflict, msg)),
        "RATE_LIMITED" | "CAPACITY_EXHAUSTED" => Some(
            PortError::with_code(ErrorCode::RateLimited, msg)
                .with_disposition(ErrorDisposition::Retryable { retry_after_ms }),
        ),
        "INVALID_INPUT" => Some(PortError::with_code(ErrorCode::InvalidInput, msg)),
        "ENTITLEMENT_READ_ONLY" => Some(PortError::entitlement_read_only(msg)),
        "TIMEOUT" => Some(
            PortError::with_code(ErrorCode::Timeout, msg)
                .with_disposition(ErrorDisposition::Retryable { retry_after_ms }),
        ),
        _ => classify_e2ee_structured_code(code, msg, retry_after_ms),
    }
}

fn classify_e2ee_structured_code(
    code: &str,
    msg: &str,
    retry_after_ms: Option<u64>,
) -> Option<PortError> {
    match code {
        "e2ee_device_revoked"
        | "e2ee_device_unauthorized"
        | "e2ee_member_removed"
        | "e2ee_unauthorized"
        | "e2ee_account_mismatch"
        | "e2ee_not_authenticated"
        | "e2ee_invalid_credential"
        | "e2ee_pairing_key_revoked"
        | "e2ee_pairing_mac_invalid" => Some(PortError::auth_revoked(msg).with_source(
            crate::cloud_config::ExplicitRevocationReason::ServerCode(code.to_string()),
        )),
        "e2ee_pairing_forbidden" | "e2ee_pairing_unavailable" => {
            Some(PortError::with_code(ErrorCode::Forbidden, msg))
        }
        _ if lody_core::e2ee::is_e2ee_domain_authorization_refusal(code) => {
            Some(PortError::with_code(ErrorCode::Forbidden, msg))
        }
        "e2ee_conflict"
        | "e2ee_pairing_claimed_by_another_machine"
        | "e2ee_pairing_conflict_create_new_command" => {
            Some(PortError::with_code(ErrorCode::Conflict, msg))
        }
        "e2ee_pairing_expired_create_new_command" => {
            let message = if msg.contains(code) { msg } else { code };
            Some(PortError::from_source(
                PortErrorKind::InvalidInput,
                message,
                RemotePairingExpired,
            ))
        }
        "e2ee_pairing_cancelled_create_new_command"
        | "e2ee_pairing_superseded_create_new_command"
        | "e2ee_pairing_invalid_command"
        | "e2ee_invalid_input" => Some(PortError::with_code(ErrorCode::InvalidInput, msg)),
        "e2ee_self_service_rate_limited" | "e2ee_account_pairing_rate_limited" => Some(
            PortError::with_code(ErrorCode::RateLimited, msg)
                .with_disposition(ErrorDisposition::Retryable { retry_after_ms }),
        ),
        "e2ee_not_found" | "e2ee_workspace_missing" | "e2ee_missing_group" => {
            Some(PortError::with_code(ErrorCode::NotFound, msg))
        }
        "e2ee_account_pairing_disabled" | "e2ee_recovery_vault_disabled" => {
            Some(PortError::capability_unavailable(code))
        }
        _ if code.ends_with("_conflict") => Some(PortError::with_code(ErrorCode::Conflict, msg)),
        _ => None,
    }
}

/// Typed marker distinguishing explicit server pairing expiry from transport
/// timeouts or generic `InvalidInput` errors without matching error prose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RemotePairingExpired;

impl std::fmt::Display for RemotePairingExpired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("e2ee_pairing_expired_create_new_command")
    }
}

impl std::error::Error for RemotePairingExpired {}

impl RemotePairingExpired {
    pub(crate) fn is_error(err: &PortError) -> bool {
        err.source
            .as_deref()
            .is_some_and(|source| source.is::<Self>())
    }
}

// Registration is the only mutation allowed to retry without the optional
// discovery snapshot. Preserve the typed refusal before normal HTTP 560
// classification discards its Convex errorData.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RegistrationCompatibility {
    UnclassifiedWorkspace,
    OlderValidator,
}

impl std::fmt::Display for RegistrationCompatibility {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for RegistrationCompatibility {}

impl RegistrationCompatibility {
    pub(crate) fn from_error(err: &PortError) -> Option<Self> {
        err.source.as_deref()?.downcast_ref::<Self>().copied()
    }

    fn classify(env: &ConvexEnvelope, status: Option<u16>, reason: &str) -> Option<Self> {
        if env.status != "error"
            || !matches!(status, None | Some(200 | 400 | 422 | 560))
            || extract_convex_http_status(env).is_some_and(|s| !matches!(s, 200 | 400 | 422 | 560))
        {
            return None;
        }
        match extract_convex_error_code(env) {
            // The legacy route still checks the token, member and machine
            // binding and rejects encrypted workspaces or residual E2EE data.
            Some("workspace_mode_unclassified") if matches!(status, None | Some(200 | 560)) => {
                Some(Self::UnclassifiedWorkspace)
            }
            None | Some("INVALID_INPUT")
                if reason.contains("ArgumentValidationError")
                    && (reason.contains("codeCollabV3StreamsContext")
                        || reason.contains("codeCollabV3StreamsSave")) =>
            {
                Some(Self::OlderValidator)
            }
            _ => None,
        }
    }
}

pub(crate) fn classify_convex_envelope_error(
    context: &str,
    http_status: Option<StatusCode>,
    retry_after_ms: Option<u64>,
    env: &ConvexEnvelope,
    default_error_code: ErrorCode,
) -> PortError {
    let reason = env
        .error_message
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| "request rejected".to_string());
    let status = http_status
        .map(|status| status.as_u16())
        .or_else(|| extract_convex_http_status(env));
    let mut msg = status
        .filter(|status| *status != 200)
        .map(|status| format!("{context} HTTP {status}: {reason}"))
        .unwrap_or_else(|| {
            if env.error_message.is_some() {
                reason.clone()
            } else {
                format!("{context} rejected")
            }
        });
    if context == "convex mutation machines:upsertMachineRegistrationFromCliToken"
        && let Some(refusal) = RegistrationCompatibility::classify(env, status, &reason)
    {
        return PortError::from_source(PortErrorKind::InvalidInput, msg, refusal);
    }
    // Production redacts `errorMessage`, so an unlisted code survives only if every
    // message below still names it. Classification keeps reading `reason`.
    let mut status_detail = reason.clone();
    if let Some(code) = extract_convex_error_code(env) {
        if !msg.contains(code) {
            msg = format!("{msg} ({code})");
            // Leads the detail, which the status classifier truncates.
            status_detail = format!("({code}) {reason}");
        }
        if let Some(err) = classify_structured_convex_code(code, &msg, retry_after_ms) {
            return err;
        }
    }
    if let Some(status_u16) = status
        && status_u16 != 200
        && let Ok(status) = StatusCode::from_u16(status_u16)
    {
        return classify_http_status_error(context, status, &status_detail, retry_after_ms);
    }
    let lower = reason.to_ascii_lowercase();
    if lower.contains("expired") && (lower.contains("token") || lower.contains("auth")) {
        return PortError::auth_expired(msg);
    }
    if lower.contains("unauthorized")
        || lower.contains("invalid token")
        || lower.contains("token is not valid")
    {
        return PortError::with_code(ErrorCode::Unauthorized, msg);
    }
    if lower.contains("forbidden")
        || lower.contains("not_a_member")
        || lower.contains("not_authorized")
    {
        return PortError::with_code(ErrorCode::Forbidden, msg);
    }
    PortError::with_code(default_error_code, msg)
}

pub(crate) fn classify_non_success_convex_response(
    context: &str,
    status: StatusCode,
    body: &str,
    retry_after_ms: Option<u64>,
) -> PortError {
    if let Ok(env) = serde_json::from_str::<ConvexEnvelope>(body)
        && (extract_convex_error_code(&env).is_some()
            || extract_convex_http_status(&env).is_some()
            || env.error_message.is_some())
    {
        return classify_convex_envelope_error(
            context,
            Some(status),
            retry_after_ms,
            &env,
            ErrorCode::UpstreamUnavailable,
        );
    }
    classify_http_status_error(context, status, body, retry_after_ms)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceListItem {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    role: Option<String>,
    // The legacy CLI directory omits mode entirely. Preserve explicit nulls
    // and partial descriptors so they cannot enter the legacy path.
    #[serde(flatten)]
    metadata: serde_json::Map<String, Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceListResponse {
    #[serde(default)]
    valid: bool,
    user_id: Option<String>,
    #[serde(default)]
    workspaces: Vec<WorkspaceListItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StreamsTokenResponse {
    token: String,
    #[serde(default = "default_expires_in")]
    expires_in: u64,
    gateway_base_url: Option<String>,
    #[serde(default)]
    shard_host_suffix: Option<String>,
    #[serde(default)]
    route_candidates: Option<Vec<String>>,
}

fn default_expires_in() -> u64 {
    3600
}

fn build_no_proxy_spec(network: &BackendNetworkPolicy) -> String {
    let mut entries: Vec<&str> = vec!["localhost", ".localhost", "127.0.0.1", "127.0.0.0/8", "::1"];
    for entry in &network.no_proxy {
        let trimmed = entry.trim();
        if !trimmed.is_empty() {
            entries.push(trimmed);
        }
    }
    entries.join(",")
}

fn is_loopback_target(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let normalized = host
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host);
    if normalized.eq_ignore_ascii_case("localhost")
        || normalized.to_ascii_lowercase().ends_with(".localhost")
    {
        return true;
    }
    let Ok(ip) = normalized.parse::<IpAddr>() else {
        return false;
    };
    ip.is_loopback()
        || matches!(
            ip,
            IpAddr::V6(v6) if v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        )
}

fn resolve_system_proxy_url(
    url: &reqwest::Url,
    system_matcher: &hyper_util::client::proxy::matcher::Matcher,
    no_proxy_matcher: &hyper_util::client::proxy::matcher::Matcher,
) -> Option<reqwest::Url> {
    if is_loopback_target(url) {
        return None;
    }
    let uri = url.as_str().parse::<http::Uri>().ok()?;
    // `Matcher::intercept` checks the configured `.no(...)` exclusion rules first and returns
    // `None` when the destination host matches any bypass rule.
    no_proxy_matcher.intercept(&uri)?;
    let intercepted = system_matcher.intercept(&uri)?;
    let mut proxy_url = intercepted.uri().to_string().parse::<reqwest::Url>().ok()?;
    if let Some((user, pass)) = intercepted.raw_auth() {
        if proxy_url.set_username(user).is_err() {
            return None;
        }
        if !pass.is_empty() && proxy_url.set_password(Some(pass)).is_err() {
            return None;
        }
    } else if let Some(encoded) = intercepted
        .basic_auth()
        .and_then(|hv| hv.to_str().ok())
        .and_then(|s| s.strip_prefix("Basic "))
        && let Ok(decoded) = STANDARD.decode(encoded.trim())
        && let Ok(creds) = String::from_utf8(decoded)
    {
        let (user, pass) = match creds.split_once(':') {
            Some((u, p)) => (u, Some(p)),
            None => (creds.as_str(), None),
        };
        if proxy_url.set_username(user).is_err() {
            return None;
        }
        if let Some(p) = pass
            && !p.is_empty()
            && proxy_url.set_password(Some(p)).is_err()
        {
            return None;
        }
    }
    Some(proxy_url)
}

fn build_proxy_with_system_matcher(
    network: &BackendNetworkPolicy,
    system_matcher: hyper_util::client::proxy::matcher::Matcher,
) -> PortResult<reqwest::Proxy> {
    let no_proxy_spec = build_no_proxy_spec(network);
    if let Some(proxy_raw) = network
        .https_proxy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(reqwest::Proxy::all(proxy_raw)
            .map_err(|e| {
                PortError::new(PortErrorKind::InvalidInput, format!("invalid proxy: {e}"))
            })?
            .no_proxy(reqwest::NoProxy::from_string(&no_proxy_spec)));
    }

    // Even when `network.https_proxy` is unset, reqwest's default `system()` matcher reads OS
    // and env proxy settings (on macOS without applying bypass exceptions for loopback/no_proxy),
    // which routes `http://127.0.0.1:<port>` through a local HTTP proxy that returns 502.
    let system_matcher = Arc::new(system_matcher);
    let no_proxy_matcher = Arc::new(
        hyper_util::client::proxy::matcher::Matcher::builder()
            .all("http://proxy-bypass-sentinel.invalid")
            .no(&no_proxy_spec)
            .build(),
    );
    Ok(reqwest::Proxy::custom(move |url| {
        resolve_system_proxy_url(url, &system_matcher, &no_proxy_matcher)
    }))
}

pub(crate) fn build_http_proxy(network: &BackendNetworkPolicy) -> PortResult<reqwest::Proxy> {
    build_proxy_with_system_matcher(
        network,
        hyper_util::client::proxy::matcher::Matcher::from_system(),
    )
}

/// Loads and parses all PEM certificates from `network.custom_ca_bundle_path`.
///
/// Shared by async and blocking HTTP client builders so custom enterprise CA bundles
/// behave identically across catalog discovery, auth checks, and streaming sync.
pub(crate) fn load_custom_ca_certificates(
    network: &BackendNetworkPolicy,
) -> PortResult<Vec<reqwest::Certificate>> {
    let Some(ca_path) = &network.custom_ca_bundle_path else {
        return Ok(Vec::new());
    };
    let pem = fs::read(ca_path).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("failed to read custom CA bundle {:?}: {e}", ca_path),
        )
    })?;
    let certs = reqwest::Certificate::from_pem_bundle(&pem).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid custom CA bundle {:?}: {e}", ca_path),
        )
    })?;
    if certs.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "custom CA bundle {:?} contains no PEM certificates",
                ca_path
            ),
        ));
    }
    Ok(certs)
}

pub fn build_async_http_client(
    network: &BackendNetworkPolicy,
    request_timeout: Option<Duration>,
) -> PortResult<reqwest::Client> {
    build_async_http_client_with_redirect(network, request_timeout, true)
}

/// Read the signed-in user's Better Auth organizations. The issuer comes from
/// the trusted deployment, never from a workspace, redirect or UI request.
pub struct HostOrganizations {
    issuer: lody_core::AuthIssuerUrl,
    http: reqwest::Client,
}

impl HostOrganizations {
    pub fn new(profile: &lody_core::ServerProfile) -> PortResult<Self> {
        if !profile.supports(lody_ports::PlatformCapability::CloudSync) {
            return Err(PortError::capability_unavailable("cloudSync"));
        }
        Ok(Self {
            issuer: profile.auth_issuer_url()?,
            http: build_async_http_client_with_redirect(
                &profile.network,
                Some(Duration::from_secs(10)),
                false,
            )?,
        })
    }

    /// The catalog is a discovery hint. The role and workspace security mode
    /// are independently rechecked before admitting the selected workspace.
    pub async fn list(&self, session: &str) -> PortResult<Value> {
        const MAX_BYTES: usize = 4 * 1024 * 1024;
        if session.trim().is_empty() || crate::convex_auth::is_three_segment_jwt(session) {
            return Err(PortError::auth_revoked("expected a host session"));
        }
        let unavailable = || PortError::retryable("organization list unavailable", None);
        let mut response = self
            .http
            .get(format!("{}/api/auth/organization/list", self.issuer))
            .bearer_auth(session)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(|_| unavailable())?;
        if response.status() == StatusCode::UNAUTHORIZED {
            return Err(PortError::auth_revoked("organization session expired"));
        }
        if !response.status().is_success() {
            return Err(unavailable());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
            if bytes.len().saturating_add(chunk.len()) > MAX_BYTES {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "organization list too large",
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| unavailable())
    }

    /// Reads the authenticated Better Auth session profile without following
    /// redirects so the host session bearer can never leave the issuer origin.
    pub async fn session(&self, session: &str, max_bytes: usize) -> PortResult<Value> {
        if session.trim().is_empty() || crate::convex_auth::is_three_segment_jwt(session) {
            return Err(PortError::auth_revoked("expected a host session"));
        }
        let unavailable = || PortError::retryable("profile session unavailable", None);
        let mut response = self
            .http
            .get(self.issuer.get_session_url())
            .bearer_auth(session)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(|_| unavailable())?;
        if response.status() == StatusCode::UNAUTHORIZED {
            return Err(PortError::auth_revoked("profile session expired"));
        }
        if !response.status().is_success() {
            return Err(unavailable());
        }
        if response
            .content_length()
            .is_some_and(|len| len > max_bytes as u64)
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "profile session too large",
            ));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
            if bytes.len().saturating_add(chunk.len()) > max_bytes {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "profile session too large",
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
        if value.is_null() {
            return Err(PortError::auth_revoked("profile session expired"));
        }
        Ok(value)
    }

    /// Use the same non-redirecting issuer and verify the session principal
    /// before asking for the selected organization's role.
    pub async fn role(
        &self,
        session: &str,
        workspace: &lody_ports::WorkspaceId,
        user: &lody_ports::UserId,
    ) -> PortResult<Option<String>> {
        crate::convex_auth::fetch_better_auth_organization_role(
            &self.http,
            &self.issuer,
            session,
            workspace,
            user,
        )
        .await
    }
}

pub(crate) fn build_async_http_client_with_redirect(
    network: &BackendNetworkPolicy,
    request_timeout: Option<Duration>,
    follow_redirects: bool,
) -> PortResult<reqwest::Client> {
    let connect_timeout = Duration::from_millis(
        network
            .connect_timeout_ms
            .unwrap_or(10_000)
            .clamp(500, 60_000),
    );
    let mut builder = reqwest::Client::builder()
        .connect_timeout(connect_timeout)
        .user_agent("lody-cli-rs");
    if !follow_redirects {
        builder = builder.redirect(reqwest::redirect::Policy::none());
    }
    if let Some(t) = request_timeout {
        builder = builder.timeout(t);
    }
    builder = builder.proxy(build_http_proxy(network)?);
    for cert in load_custom_ca_certificates(network)? {
        builder = builder.add_root_certificate(cert);
    }
    builder.build().map_err(|e| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("async http client: {e}"),
        )
    })
}

pub fn build_blocking_http_client(
    network: &BackendNetworkPolicy,
) -> PortResult<reqwest::blocking::Client> {
    let connect_timeout = Duration::from_millis(
        network
            .connect_timeout_ms
            .unwrap_or(10_000)
            .clamp(500, 60_000),
    );
    let mut builder = reqwest::blocking::Client::builder()
        .connect_timeout(connect_timeout)
        .timeout(Duration::from_secs(15))
        .user_agent("lody-cli-rs");
    builder = builder.proxy(build_http_proxy(network)?);
    for cert in load_custom_ca_certificates(network)? {
        builder = builder.add_root_certificate(cert);
    }
    builder
        .build()
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("http client: {e}")))
}

/// E2EE workspace metadata discovered in the cloud catalog after anti-downgrade validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteCatalogE2eeWorkspace {
    pub workspace_id: String,
    pub slug: String,
    pub name: String,
    pub role: String,
    pub genesis_hash: [u8; 32],
    pub content_mode_version: Option<u64>,
    pub has_retained_binding: bool,
}

/// Fail-closed conflict emitted when local retained `binding.json` contradicts or cannot be
/// verified against the cloud catalog listing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct E2eeDowngradeConflict {
    pub workspace_id: String,
    pub reason: String,
}

/// Classified cloud catalog discovery splitting plaintext-safe workspaces from verified E2EE
/// workspaces and fail-closed anti-downgrade conflicts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloudCatalogDiscovery {
    pub bootstrap: RemoteCatalogBootstrap,
    pub e2ee_workspaces: Vec<RemoteCatalogE2eeWorkspace>,
    pub downgrade_conflicts: Vec<E2eeDowngradeConflict>,
}

fn decode_lowercase_genesis_hex(raw: &str) -> Option<[u8; 32]> {
    if raw.len() != 64
        || !raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return None;
    }
    let decoded = hex::decode(raw).ok()?;
    decoded.try_into().ok()
}

pub fn discover_cloud_catalog_blocking(
    cfg: &CloudSessionConfig,
) -> PortResult<RemoteCatalogBootstrap> {
    Ok(discover_cloud_catalog_with_e2ee_blocking(cfg, None)?.bootstrap)
}

pub(crate) fn build_convex_rpc_url(base_url: &str, kind: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    let kind = kind.trim_start_matches('/');
    if let Ok(mut parsed) = reqwest::Url::parse(trimmed) {
        let path = parsed.path().trim_end_matches('/');
        let next_path = if path == "/api" || path.ends_with("/api") {
            format!("{path}/{kind}")
        } else {
            format!("{path}/api/{kind}")
        };
        parsed.set_path(&next_path);
        return parsed.to_string();
    }
    format!("{trimmed}/api/{kind}")
}

/// Discovers the user's cloud workspace catalog, classifying plaintext-safe workspaces into
/// `bootstrap.workspaces`, validated E2EE workspaces into `e2ee_workspaces`, and any
/// `binding.json` conflict/unreadable cases into `downgrade_conflicts` (fail-closed).
pub fn discover_cloud_catalog_with_e2ee_blocking(
    cfg: &CloudSessionConfig,
    local_context: Option<(&Path, &str)>,
) -> PortResult<CloudCatalogDiscovery> {
    let client = build_blocking_http_client(&cfg.network)?;
    let url = build_convex_rpc_url(&cfg.convex_base_url, "query");
    let resp = client
        .post(&url)
        .json(&json!({
            "path": "deviceAuth:listMyWorkspacesForCliToken",
            "args": { "token": cfg.credentials.token, "includeEncrypted": true },
            "format": "json",
        }))
        .send()
        .map_err(|e| classify_transport_error("convex workspace query failed", e))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let retry_after = parse_retry_after_ms(resp.headers());
        let body = resp.text().unwrap_or_default();
        return Err(classify_non_success_convex_response(
            "convex workspace query",
            status,
            &body,
            retry_after,
        ));
    }
    let env: ConvexEnvelope = resp.json().map_err(|e| {
        PortError::from_source(PortErrorKind::Internal, format!("convex json: {e}"), e)
    })?;
    if env.status != "success" {
        return Err(classify_convex_envelope_error(
            "convex workspace query",
            None,
            None,
            &env,
            ErrorCode::Unauthorized,
        ));
    }
    let parsed: WorkspaceListResponse = serde_json::from_value(env.value.unwrap_or(Value::Null))
        .map_err(|e| {
            PortError::from_source(PortErrorKind::Internal, format!("workspace list: {e}"), e)
        })?;
    if !parsed.valid {
        return Err(PortError::auth_revoked("cloud cli token is not valid")
            .with_source(crate::cloud_config::ExplicitRevocationReason::TokenInvalid));
    }
    let user_id = parsed
        .user_id
        .or_else(|| cfg.credentials.user_id.clone())
        .unwrap_or_else(|| "cloud-user".to_string());
    let local_e2ee_ids = if let Some((data_dir, machine_id)) = local_context {
        let (ids, unavailable) = local_e2ee_workspace_ids(data_dir, &user_id, machine_id);
        if unavailable {
            return Err(PortError::retryable(
                "local encrypted workspace catalog is unavailable; keeping cached workspaces",
                None,
            ));
        }
        ids
    } else {
        BTreeSet::new()
    };

    let mut workspaces = Vec::new();
    let mut e2ee_workspaces = Vec::new();
    let mut downgrade_conflicts = Vec::new();

    for workspace in parsed.workspaces {
        let fields = &workspace.metadata;
        let mode = fields.get("contentMode");
        let mode_str = mode.and_then(Value::as_str);
        let version = fields.get("contentModeVersion");
        let genesis_str = fields.get("genesisHash").and_then(Value::as_str);
        let valid_ws_id = validate_workspace_id_component(&workspace.id).is_ok();

        let verdict = match local_context {
            Some((data_dir, _)) => classify_retained_e2ee_mode(
                data_dir,
                &user_id,
                &workspace.id,
                mode_str,
                genesis_str,
            ),
            None => RetainedModeVerdict::NoBinding,
        };

        match verdict {
            RetainedModeVerdict::Conflict {
                retained_genesis,
                listed_mode,
                listed_genesis,
            } => {
                let reason = format!(
                    "retained binding genesis {retained_genesis} conflicts with cloud listing (mode={listed_mode:?}, genesis={listed_genesis:?})"
                );
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace.id,
                    retained_genesis = %retained_genesis,
                    listed_mode = ?listed_mode,
                    listed_genesis = ?listed_genesis,
                    "e2ee workspace downgrade conflict detected; failing closed"
                );
                downgrade_conflicts.push(E2eeDowngradeConflict {
                    workspace_id: workspace.id,
                    reason,
                });
                continue;
            }
            RetainedModeVerdict::Unreadable { reason } => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace.id,
                    reason = %reason,
                    "retained e2ee binding.json is unreadable; failing closed"
                );
                downgrade_conflicts.push(E2eeDowngradeConflict {
                    workspace_id: workspace.id,
                    reason,
                });
                continue;
            }
            RetainedModeVerdict::Consistent | RetainedModeVerdict::NoBinding => {}
        }

        let slug = workspace.slug.unwrap_or_else(|| workspace.id.clone());
        let role = workspace.role.unwrap_or_else(|| "member".to_string());
        let name = if workspace.name.trim().is_empty() {
            workspace.id.clone()
        } else {
            workspace.name
        };

        if mode_str == Some("e2ee") {
            let parsed_version = match version {
                None => Some(None),
                Some(v) if v.is_null() => Some(None),
                Some(v) => v.as_u64().map(Some),
            };
            if valid_ws_id
                && let (Some(genesis_hash), Some(content_mode_version)) = (
                    genesis_str.and_then(decode_lowercase_genesis_hex),
                    parsed_version,
                )
            {
                if local_context.is_some() && matches!(verdict, RetainedModeVerdict::NoBinding) {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace.id,
                        "encrypted workspace is not paired on this machine; create a machine command in the desktop app and run `lody pair --offer <TOKEN>` here"
                    );
                }
                e2ee_workspaces.push(RemoteCatalogE2eeWorkspace {
                    workspace_id: workspace.id,
                    slug,
                    name,
                    role,
                    genesis_hash,
                    content_mode_version,
                    has_retained_binding: matches!(verdict, RetainedModeVerdict::Consistent),
                });
            } else {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace.id,
                    has_valid_workspace_id = valid_ws_id,
                    has_valid_genesis_hash = genesis_str.and_then(decode_lowercase_genesis_hex).is_some(),
                    "skipping malformed e2ee workspace listing fail-closed"
                );
            }
            continue;
        }

        let ordinary = match mode {
            None => local_context.is_some() && version.is_none(),
            Some(value) => value == "plaintext" && version.is_none_or(|v| v == 1),
        };
        let has_genesis_binding = fields.contains_key("genesisHash");
        let has_local_e2ee_binding = local_e2ee_ids.contains(&workspace.id) || !valid_ws_id;
        let supports_plaintext_mount = ordinary
            && !has_genesis_binding
            && !fields.contains_key("cryptoOrgId")
            && !fields.contains_key("activation")
            && !has_local_e2ee_binding;
        if !supports_plaintext_mount {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace.id,
                content_mode = mode_str.unwrap_or("missing"),
                has_genesis_hash = has_genesis_binding,
                has_local_e2ee_binding,
                "skipping workspace that is not safe for plaintext cloud mount"
            );
            continue;
        }
        workspaces.push(RemoteCatalogWorkspace {
            workspace_id: workspace.id,
            name,
            slug,
            role,
        });
    }

    Ok(CloudCatalogDiscovery {
        bootstrap: RemoteCatalogBootstrap {
            user_id,
            machine_name: cfg.credentials.machine_name.clone(),
            workspaces,
        },
        e2ee_workspaces,
        downgrade_conflicts,
    })
}

fn local_e2ee_workspace_ids(
    data_dir: &Path,
    user_id: &str,
    machine_id: &str,
) -> (BTreeSet<String>, bool) {
    let ordinary_path = data_dir.join("workspace-catalog.json");
    let ordinary = fs::read_to_string(&ordinary_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    let expected_identity_matches = ordinary.as_ref().is_some_and(|catalog| {
        catalog.pointer("/identity/userId").and_then(Value::as_str) == Some(user_id)
            && catalog
                .pointer("/machine/machineId")
                .and_then(Value::as_str)
                == Some(machine_id)
    });

    let encrypted_path = data_dir.join("workspace-catalog.json.e2ee");
    let invalid_path = data_dir.join("workspace-catalog.json.e2ee-invalid");
    let mut ids = BTreeSet::new();
    let mut unavailable = false;
    match fs::read_to_string(&encrypted_path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(catalog)
                if catalog.pointer("/identity/userId").and_then(Value::as_str) == Some(user_id)
                    && catalog
                        .pointer("/machine/machineId")
                        .and_then(Value::as_str)
                        == Some(machine_id) =>
            {
                ids.extend(
                    catalog
                        .get("workspaces")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter(|workspace| {
                            workspace.get("contentMode").and_then(Value::as_str) == Some("e2ee")
                                || workspace
                                    .get("genesisHash")
                                    .and_then(Value::as_str)
                                    .is_some_and(|hash| !hash.trim().is_empty())
                        })
                        .filter_map(|workspace| {
                            workspace
                                .get("workspaceId")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                        }),
                );
            }
            Ok(_) => {}
            Err(error) if expected_identity_matches => {
                lody_telemetry::tracing::warn!(
                    error = %error,
                    "bound encrypted workspace catalog is malformed; retaining cached catalog"
                );
                unavailable = true;
            }
            Err(error) => {
                lody_telemetry::tracing::debug!(
                    error = %error,
                    "ignoring encrypted workspace catalog without matching account and machine identity"
                );
            }
        },
        Err(err) if err.kind() != std::io::ErrorKind::NotFound && expected_identity_matches => {
            lody_telemetry::tracing::warn!(
                error = %err,
                "bound encrypted workspace catalog cannot be read; retaining cached catalog"
            );
            unavailable = true;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            lody_telemetry::tracing::debug!(
                error = %err,
                "ignoring unreadable encrypted workspace catalog without matching account and machine identity"
            );
        }
    }
    match fs::read_to_string(&invalid_path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(marker)
                if marker.pointer("/identity/userId").and_then(Value::as_str) == Some(user_id)
                    && marker.pointer("/machine/machineId").and_then(Value::as_str)
                        == Some(machine_id) =>
            {
                unavailable = true;
            }
            Ok(_) => {}
            Err(error) if expected_identity_matches => {
                lody_telemetry::tracing::warn!(
                    error = %error,
                    "bound encrypted workspace invalid marker is malformed; retaining cached catalog"
                );
                unavailable = true;
            }
            Err(error) => {
                lody_telemetry::tracing::debug!(
                    error = %error,
                    "ignoring encrypted workspace invalid marker without matching account and machine identity"
                );
            }
        },
        Err(err) if err.kind() != std::io::ErrorKind::NotFound && expected_identity_matches => {
            lody_telemetry::tracing::warn!(
                error = %err,
                "bound encrypted workspace invalid marker cannot be read; retaining cached catalog"
            );
            unavailable = true;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            lody_telemetry::tracing::debug!(
                error = %err,
                "ignoring unreadable encrypted workspace invalid marker without matching account and machine identity"
            );
        }
    }
    (ids, unavailable)
}

pub struct ConvexAsyncClient {
    http: reqwest::Client,
    cfg: CloudSessionConfig,
}

impl ConvexAsyncClient {
    pub fn new(cfg: CloudSessionConfig) -> PortResult<Self> {
        let http = build_async_http_client(&cfg.network, Some(Duration::from_secs(20)))?;
        Ok(Self { http, cfg })
    }

    pub(crate) fn config(&self) -> &CloudSessionConfig {
        &self.cfg
    }

    pub(crate) fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    pub(crate) async fn call_convex(
        &self,
        kind: &str,
        path: &str,
        args: Value,
    ) -> PortResult<Value> {
        let url = build_convex_rpc_url(&self.cfg.convex_base_url, kind);
        let context = format!("convex {kind} {path}");
        let resp = self
            .http
            .post(&url)
            .json(&json!({
                "path": path,
                "args": args,
                "format": "json",
            }))
            .send()
            .await
            .map_err(|e| classify_transport_error(&context, e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let retry_after = parse_retry_after_ms(resp.headers());
            let mut body = resp.text().await.unwrap_or_default();
            let token = &self.cfg.credentials.token;
            if !token.is_empty() {
                body = body.replace(token, "[redacted]");
            }
            return Err(classify_non_success_convex_response(
                &context,
                status,
                &body,
                retry_after,
            ));
        }
        let env: ConvexEnvelope = resp.json().await.map_err(|e| {
            PortError::from_source(PortErrorKind::Internal, format!("convex json: {e}"), e)
        })?;
        if env.status != "success" {
            return Err(classify_convex_envelope_error(
                &context,
                None,
                None,
                &env,
                ErrorCode::UpstreamUnavailable,
            ));
        }
        Ok(env.value.unwrap_or(Value::Null))
    }

    pub async fn fetch_server_time_ms(&self) -> Option<u64> {
        let http = crate::server_clock::clock_http_client(&self.cfg.network).ok()?;
        crate::server_clock::probe_server_time_ms(&http, &self.cfg.api_base_url).await
    }

    pub async fn upsert_machine_registration(
        &self,
        workspace_id: &str,
        machine_id: &str,
        _machine_name: &str,
        _os: &str,
        _cli_version: &str,
    ) -> PortResult<()> {
        self.register_machine(workspace_id, machine_id, None).await
    }

    pub(crate) async fn register_machine(
        &self,
        workspace_id: &str,
        machine_id: &str,
        context: Option<&lody_ports::CodeCollabV3StreamsContextSnapshot>,
    ) -> PortResult<()> {
        let mut args = json!({
            "cliToken": self.cfg.credentials.token,
            "workspaceId": workspace_id,
            "machineId": machine_id,
        });
        if let Some(snapshot) = context {
            args["codeCollabV3StreamsContext"] = json!(snapshot);
        }
        let value = self
            .call_convex(
                "mutation",
                "machines:upsertMachineRegistrationFromCliToken",
                args,
            )
            .await?;
        let response: MachineRegistrationResponse = serde_json::from_value(value).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                "convex machine registration returned an invalid response".to_string(),
                e,
            )
        })?;
        let MachineRegistrationResponse {
            success,
            existing: _existing,
            shared_with_team: _shared_with_team,
        } = response;
        if !success {
            return Err(PortError::with_code(
                ErrorCode::UpstreamUnavailable,
                "convex machine registration returned success=false",
            ));
        }
        Ok(())
    }

    pub async fn can_use_machine(
        &self,
        workspace_id: &str,
        machine_id: &str,
        requester_user_id: &str,
    ) -> PortResult<MachineAccessDecision> {
        let val = self
            .call_convex(
                "query",
                "machines:canUseMachineFromCliToken",
                json!({
                    "workspaceId": workspace_id,
                    "machineId": machine_id,
                    "cliToken": self.cfg.credentials.token,
                    "requesterUserId": requester_user_id,
                }),
            )
            .await?;
        decode_can_use_machine_reply("canUseMachineFromCliToken", val)
    }

    pub async fn fetch_loro_streams_token(
        &self,
        workspace_id: &str,
        _machine_id: &str,
    ) -> PortResult<LoroStreamsAuthToken> {
        let url = format!("{}/api/loro-streams/token", self.cfg.auth_base_url);
        let resp = self
            .http
            .post(&url)
            .bearer_auth(&self.cfg.credentials.token)
            .json(&json!({
                "workspaceId": workspace_id,
            }))
            .send()
            .await
            .map_err(|e| classify_transport_error("loro-streams token request failed", e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let retry_after = parse_retry_after_ms(resp.headers());
            let body = resp.text().await.unwrap_or_default();
            return Err(classify_non_success_convex_response(
                "loro-streams token",
                status,
                &body,
                retry_after,
            ));
        }
        let parsed: StreamsTokenResponse = resp.json().await.map_err(|e| {
            PortError::from_source(PortErrorKind::Internal, format!("streams token: {e}"), e)
        })?;
        let gateway_base_url = parsed
            .gateway_base_url
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| self.cfg.api_base_url.clone());
        let shard_host_suffix = parsed
            .shard_host_suffix
            .as_deref()
            .and_then(lody_ports::normalize_streams_shard_host_suffix);
        let route_candidates =
            lody_ports::sanitize_streams_route_candidates(parsed.route_candidates);
        Ok(LoroStreamsAuthToken {
            token: parsed.token,
            gateway_base_url,
            expires_in_secs: parsed.expires_in,
            shard_host_suffix,
            route_candidates,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn convex_machine_status_accepts_integral_timestamps_only() {
        use lody_core::e2ee::machine_pairing::RemoteMachineStatusV2;

        for (timestamp, accepted) in [
            ("1798056033406.0", true),
            ("1798056033406", true),
            ("1798056033406.5", false),
            ("9007199254740992.0", false),
            ("-1.0", false),
            ("0.0", false),
        ] {
            let raw = format!(
                r#"{{"status":"success","value":{{"pairingSessionId":"00000000000000000000000000000001","status":"pending","expiresAt":{timestamp},"material":null,"location":null}}}}"#
            );
            let env: ConvexEnvelope = serde_json::from_str(&raw).expect("Convex envelope");
            let result = serde_json::from_value::<RemoteMachineStatusV2>(env.value.unwrap());
            assert_eq!(result.is_ok(), accepted, "{timestamp}: {result:?}");
        }
    }

    #[test]
    fn convex_error_classification_prefers_structured_code_and_http_status() {
        let expired = classify_non_success_convex_response(
            "convex query test",
            StatusCode::UNAUTHORIZED,
            r#"{"status":"error","errorCode":"AUTH_EXPIRED","errorMessage":"token expired"}"#,
            None,
        );
        assert_eq!(expired.code, ErrorCode::AuthExpired);

        let revoked = classify_non_success_convex_response(
            "convex query test",
            StatusCode::UNAUTHORIZED,
            r#"{"status":"error","errorMessage":"bad token"}"#,
            None,
        );
        assert_eq!(revoked.code, ErrorCode::Unauthorized);

        let forbidden_env = ConvexEnvelope {
            status: "error".to_string(),
            value: None,
            error_message: Some("not allowed".to_string()),
            error_data: Some(json!({ "code": "NOT_A_MEMBER" })),
            error_code: None,
            code: None,
        };
        let forbidden = classify_convex_envelope_error(
            "convex mutation test",
            None,
            None,
            &forbidden_env,
            ErrorCode::UpstreamUnavailable,
        );
        assert_eq!(forbidden.code, ErrorCode::Forbidden);

        let status_only_env = ConvexEnvelope {
            status: "error".to_string(),
            value: None,
            error_message: Some("please sign in".to_string()),
            error_data: Some(json!({ "status": 401 })),
            error_code: None,
            code: None,
        };
        let status_only = classify_convex_envelope_error(
            "convex query test",
            None,
            None,
            &status_only_env,
            ErrorCode::UpstreamUnavailable,
        );
        assert_eq!(status_only.code, ErrorCode::Unauthorized);

        let fallback_expired_env = ConvexEnvelope {
            status: "error".to_string(),
            value: None,
            error_message: Some("auth token expired".to_string()),
            error_data: None,
            error_code: None,
            code: None,
        };
        let fallback_expired = classify_convex_envelope_error(
            "convex query test",
            None,
            None,
            &fallback_expired_env,
            ErrorCode::UpstreamUnavailable,
        );
        assert_eq!(fallback_expired.code, ErrorCode::AuthExpired);
    }

    #[test]
    fn refusal_codes_survive_a_redacted_production_error() {
        // Production Convex redacts `errorMessage`; only `errorData` names the refusal, and
        // the desktop UI reads that name out of the error message.
        for code in ["already_member", "e2ee_member_invitation_request_pending"] {
            let body = json!({
                "status": "error",
                "errorMessage": "[Request ID: abc] Server Error",
                "errorData": { "code": code }
            })
            .to_string();
            let answered_ok = classify_convex_envelope_error(
                "convex e2eeMembers:submit",
                None,
                None,
                &serde_json::from_str::<ConvexEnvelope>(&body).expect("envelope"),
                ErrorCode::Internal,
            );
            assert_eq!(answered_ok.code, ErrorCode::Internal);
            assert!(answered_ok.message.contains(code), "{answered_ok:?}");

            let udf_failed = classify_non_success_convex_response(
                "convex e2eeMembers:submit",
                StatusCode::from_u16(560).expect("status"),
                &body,
                None,
            );
            assert!(udf_failed.message.contains(code), "{udf_failed:?}");
        }
    }

    #[test]
    fn local_encrypted_catalog_binding_is_account_and_machine_scoped() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(
            dir.path().join("workspace-catalog.json"),
            json!({
                "identity": {"userId": "user-1"},
                "machine": {"machineId": "machine-1"}
            })
            .to_string(),
        )
        .expect("write ordinary catalog");
        fs::write(
            dir.path().join("workspace-catalog.json.e2ee"),
            json!({
                "identity": {"userId": "user-1"},
                "machine": {"machineId": "machine-1"},
                "workspaces": [{"workspaceId": "ws-e2ee", "contentMode": "e2ee"}]
            })
            .to_string(),
        )
        .expect("write encrypted catalog");

        let (same_binding, unavailable) =
            local_e2ee_workspace_ids(dir.path(), "user-1", "machine-1");
        assert!(!unavailable);
        assert!(same_binding.contains("ws-e2ee"));
        let (other_account, _) = local_e2ee_workspace_ids(dir.path(), "user-2", "machine-1");
        assert!(other_account.is_empty());
        let (other_machine, _) = local_e2ee_workspace_ids(dir.path(), "user-1", "machine-2");
        assert!(other_machine.is_empty());

        fs::write(
            dir.path().join("workspace-catalog.json.e2ee-invalid"),
            json!({
                "identity": {"userId": "user-1"},
                "machine": {"machineId": "machine-1"},
                "workspaces": []
            })
            .to_string(),
        )
        .expect("write invalid marker");
        let (_, unavailable) = local_e2ee_workspace_ids(dir.path(), "user-1", "machine-1");
        assert!(unavailable);
    }

    #[test]
    fn build_convex_rpc_url_handles_api_suffix_without_truncating_prefixes_or_hosts() {
        assert_eq!(
            build_convex_rpc_url("https://api.lody.ai/api", "query"),
            "https://api.lody.ai/api/query"
        );
        assert_eq!(
            build_convex_rpc_url("https://api.lody.ai/api/", "mutation"),
            "https://api.lody.ai/api/mutation"
        );
        assert_eq!(
            build_convex_rpc_url("https://api.lody.ai", "action"),
            "https://api.lody.ai/api/action"
        );
        assert_eq!(
            build_convex_rpc_url("http://127.0.0.1:46666/", "query"),
            "http://127.0.0.1:46666/api/query"
        );
        assert_eq!(
            build_convex_rpc_url("https://self.example:8443/sub/api", "mutation"),
            "https://self.example:8443/sub/api/mutation"
        );
        assert_eq!(
            build_convex_rpc_url("https://self.example:8443/api-proxy/api", "action"),
            "https://self.example:8443/api-proxy/api/action"
        );
        assert_eq!(
            build_convex_rpc_url("https://self.example:8443/sub", "query"),
            "https://self.example:8443/sub/api/query"
        );
        assert_eq!(
            build_convex_rpc_url("https://self.example:8443/my-api", "query"),
            "https://self.example:8443/my-api/api/query"
        );
        assert_eq!(
            build_convex_rpc_url("https://self.example:8443/api-v2", "query"),
            "https://self.example:8443/api-v2/api/query"
        );
        assert_eq!(
            build_convex_rpc_url("https://self.example:8443/apis", "query"),
            "https://self.example:8443/apis/api/query"
        );
        assert_eq!(
            build_convex_rpc_url("https://self.example:8443/api/v2", "query"),
            "https://self.example:8443/api/v2/api/query"
        );
        assert_eq!(
            build_convex_rpc_url("https://api.lody.ai", "time"),
            "https://api.lody.ai/api/time"
        );
        assert_eq!(
            build_convex_rpc_url("https://api.lody.ai/api", "time"),
            "https://api.lody.ai/api/time"
        );
    }

    #[tokio::test]
    async fn control_api_url_paths_route_without_double_api_over_loopback_http() {
        use crate::{
            CloudEnvConfig, CloudSyncBridge, ConvexControlBackend, E2eeMachineBackend,
            E2eeMachineBackendConfig,
        };
        use axum::extract::State;
        use axum::http::Uri;
        use axum::routing::post;
        use axum::{Json, Router};
        use lody_core::{LodyControlBackend as _, ServerProfile};
        use lody_ports::{MachineId, VirtualClock, WorkspaceId};
        use std::sync::Arc;
        use tokio::net::TcpListener;

        async fn rpc_capture(
            State(seen): State<Arc<parking_lot::Mutex<Vec<String>>>>,
            uri: Uri,
            Json(body): Json<Value>,
        ) -> Json<Value> {
            seen.lock().push(uri.path().to_string());
            let rpc_path = body.get("path").and_then(Value::as_str).unwrap_or("");
            let value = match rpc_path {
                "deviceAuth:listMyWorkspacesForCliToken" => json!({
                    "valid": true,
                    "userId": "u_loopback",
                    "workspaces": []
                }),
                "machines:upsertMachineRegistrationFromCliToken" => json!({
                    "success": true,
                    "existing": false,
                    "sharedWithTeam": false
                }),
                "machines:canUseMachineFromCliToken" => json!({
                    "allowed": true
                }),
                _ => Value::Null,
            };
            Json(json!({ "status": "success", "value": value }))
        }

        let seen = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
        let app = Router::new()
            .route(
                "/api/time",
                axum::routing::get(|| async { Json(json!({"serverTime": 1_760_000_000_123_u64})) }),
            )
            .route(
                "/sub/api/time",
                axum::routing::get(|| async {
                    (StatusCode::NOT_FOUND, Json(json!({"serverTimeMs": 123})))
                }),
            )
            .route(
                "/redirect/api/time",
                axum::routing::get(|| async { axum::response::Redirect::temporary("/api/time") }),
            )
            .route("/api/query", post(rpc_capture))
            .route("/api/mutation", post(rpc_capture))
            .route("/sub/api/query", post(rpc_capture))
            .route("/sub/api/mutation", post(rpc_capture))
            .route("/my-api/api/query", post(rpc_capture))
            .route("/my-api/api/mutation", post(rpc_capture))
            .with_state(Arc::clone(&seen));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ws = WorkspaceId("ws_loopback".to_string());
        let mid = MachineId("m_loopback".to_string());
        let uid = lody_ports::UserId("u_loopback".to_string());

        for (control_suffix, expected_q, expected_m) in [
            ("", "/api/query", "/api/mutation"),
            ("/api", "/api/query", "/api/mutation"),
            ("/sub/api", "/sub/api/query", "/sub/api/mutation"),
            ("/my-api", "/my-api/api/query", "/my-api/api/mutation"),
        ] {
            seen.lock().clear();
            let control_url = format!("{origin}{control_suffix}");
            let doc = json!({
                "schemaVersion": 1,
                "instanceId": "inst-loopback",
                "controlApiUrl": control_url,
                "authIssuerUrl": origin,
                "capabilities": { "features": { "capabilities": ["cloudSync"] } }
            })
            .to_string();
            let profile =
                ServerProfile::from_discovery_json(&origin, &doc, BackendNetworkPolicy::default())
                    .unwrap();

            let dir = tempfile::tempdir().unwrap();
            let scoped_dir = profile.scoped_data_dir(dir.path());
            fs::create_dir_all(&scoped_dir).unwrap();
            fs::write(
                scoped_dir.join("credentials.json"),
                r#"{"token":"tok_loopback_synthetic","user":{"id":"u_loopback"}}"#,
            )
            .unwrap();

            let env = CloudEnvConfig {
                is_cloud_platform: true,
                auth_url: Some(origin.clone()),
                auth_site_url: Some(origin.clone()),
                server_url: Some(origin.clone()),
                loro_streams_ws_enabled: false,
                https_proxy: None,
                no_proxy: Vec::new(),
            };
            let bridge = CloudSyncBridge::from_profile_and_env(&profile, &env, &scoped_dir)
                .unwrap()
                .expect("bridge present");
            assert_eq!(bridge.convex_base_url(), control_url);

            // Clock reads stay on the Worker even when the control API is mounted elsewhere.
            let cfg = CloudSessionConfig::resolve_from_profile(&profile, &env, &scoped_dir)
                .unwrap()
                .unwrap();
            let ordinary = ConvexAsyncClient::new(cfg.clone()).unwrap();
            let machine = E2eeMachineBackend::new(E2eeMachineBackendConfig {
                profile: profile.clone(),
                auth_token: None,
                cli_token: None,
                request_timeout: None,
            })
            .unwrap();
            let expected = Some(1_760_000_000_123);
            assert_eq!(ordinary.fetch_server_time_ms().await, expected);
            assert_eq!(machine.fetch_server_time_ms().await, expected);
            if control_suffix == "/sub/api" {
                for api_base_url in [
                    String::new(),
                    control_url.clone(),
                    format!("{origin}/redirect"),
                ] {
                    let client = ConvexAsyncClient::new(CloudSessionConfig {
                        api_base_url,
                        ..cfg.clone()
                    })
                    .unwrap();
                    assert_eq!(client.fetch_server_time_ms().await, None);
                }
            }

            let boot = tokio::task::spawn_blocking({
                let b = Arc::clone(&bridge);
                let d = scoped_dir.clone();
                let m = mid.0.clone();
                move || b.bootstrap_catalog(&d, &m).unwrap().unwrap()
            })
            .await
            .unwrap();
            assert_eq!(boot.user_id, "u_loopback");

            let backend_port = bridge.backend_port(clock.clone()).unwrap();
            tokio::task::spawn_blocking({
                let bp = Arc::clone(&backend_port);
                let w = ws.clone();
                let m = mid.clone();
                move || bp.control_plane().register_machine(&w, &m).unwrap()
            })
            .await
            .unwrap();

            let direct_backend = ConvexControlBackend::from_profile(
                profile,
                Some("tok_loopback_synthetic".to_string()),
                clock.clone(),
            )
            .unwrap();
            let dec = direct_backend
                .auth_and_access()
                .verify_machine_access(&lody_ports::MachineAccessCheck {
                    workspace_id: ws.clone(),
                    requester_user_id: uid.clone(),
                    machine_id: Some(mid.clone()),
                    local_project_id: None,
                })
                .await
                .unwrap();
            assert_eq!(dec, lody_ports::MachineAccessDecision::Allowed);
            direct_backend
                .auth_and_access()
                .register_machine(&ws, &mid)
                .await
                .unwrap();

            assert_eq!(
                seen.lock().as_slice(),
                [expected_q, expected_m, expected_q, expected_m]
            );
        }

        server.abort();
    }

    #[test]
    fn blocking_and_async_http_clients_handle_custom_ca_bundle_identically() {
        const SYNTHETIC_CA_PEM: &str = "\
-----BEGIN CERTIFICATE-----
MIIBlzCCAT2gAwIBAgIUaNpG+mUgja51xZCx8ghWjz0GII0wCgYIKoZIzj0EAwIw
ITEfMB0GA1UEAwwWbG9keS1zeW50aGV0aWMtdGVzdC1jYTAeFw0yNjEyMTQwODMx
NTFaFw0zNjEyMTEwODMxNTFaMCExHzAdBgNVBAMMFmxvZHktc3ludGhldGljLXRl
c3QtY2EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARwuqU0GHmafBIw3j0935Ps
cieE8JrgywZJxenNJAYxajOoytW4QmBxBmA+9SjM1VWbQ4q1HXETvWKZTAF2DOmj
o1MwUTAdBgNVHQ4EFgQUzzm1kM89XMXXNHVfVhaFMgv9nk4wHwYDVR0jBBgwFoAU
zzm1kM89XMXXNHVfVhaFMgv9nk4wDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQD
AgNIADBFAiEA7Gh+otrKAgykpKDG3AS1t8MXNmgUPAuMu4etkWgV4Z0CIAQL1Ej+
7BhCWz3ERdvPv/L8lSVuchCFZzANp/IT5KYl
-----END CERTIFICATE-----
";

        let dir = tempfile::tempdir().unwrap();

        // Valid multi-cert PEM bundle succeeds on both builders and parses both certificates.
        let valid_ca = dir.path().join("valid-ca.pem");
        fs::write(&valid_ca, format!("{SYNTHETIC_CA_PEM}\n{SYNTHETIC_CA_PEM}")).unwrap();
        let valid_policy = BackendNetworkPolicy {
            custom_ca_bundle_path: Some(valid_ca),
            ..BackendNetworkPolicy::default()
        };
        assert_eq!(load_custom_ca_certificates(&valid_policy).unwrap().len(), 2);
        assert!(build_async_http_client(&valid_policy, None).is_ok());
        assert!(build_blocking_http_client(&valid_policy).is_ok());

        // Missing file fails with InvalidInput on both builders.
        let missing_policy = BackendNetworkPolicy {
            custom_ca_bundle_path: Some(dir.path().join("does-not-exist.pem")),
            ..BackendNetworkPolicy::default()
        };
        let async_missing = build_async_http_client(&missing_policy, None).unwrap_err();
        let blocking_missing = build_blocking_http_client(&missing_policy).unwrap_err();
        assert_eq!(async_missing.kind, PortErrorKind::InvalidInput);
        assert_eq!(blocking_missing.kind, PortErrorKind::InvalidInput);
        assert_eq!(async_missing.message, blocking_missing.message);

        // Malformed PEM body fails with InvalidInput on both builders.
        let bad_pem = dir.path().join("bad-ca.pem");
        fs::write(
            &bad_pem,
            "-----BEGIN CERTIFICATE-----\n@@@not-base64@@@\n-----END CERTIFICATE-----\n",
        )
        .unwrap();
        let bad_policy = BackendNetworkPolicy {
            custom_ca_bundle_path: Some(bad_pem),
            ..BackendNetworkPolicy::default()
        };
        let async_bad = build_async_http_client(&bad_policy, None).unwrap_err();
        let blocking_bad = build_blocking_http_client(&bad_policy).unwrap_err();
        assert_eq!(async_bad.kind, PortErrorKind::InvalidInput);
        assert_eq!(blocking_bad.kind, PortErrorKind::InvalidInput);
        assert_eq!(async_bad.message, blocking_bad.message);

        // File containing no PEM certificates fails with InvalidInput on both builders.
        let empty_pem = dir.path().join("empty-ca.pem");
        fs::write(&empty_pem, "not a pem certificate bundle").unwrap();
        let empty_policy = BackendNetworkPolicy {
            custom_ca_bundle_path: Some(empty_pem),
            ..BackendNetworkPolicy::default()
        };
        let async_empty = build_async_http_client(&empty_policy, None).unwrap_err();
        let blocking_empty = build_blocking_http_client(&empty_policy).unwrap_err();
        assert_eq!(async_empty.kind, PortErrorKind::InvalidInput);
        assert_eq!(blocking_empty.kind, PortErrorKind::InvalidInput);
        assert_eq!(async_empty.message, blocking_empty.message);
    }

    #[test]
    fn system_proxy_bypass_exempts_loopback_and_no_proxy_while_proxying_public_hosts() {
        let policy = BackendNetworkPolicy {
            https_proxy: None,
            no_proxy: vec![".corp.local".to_string(), "10.20.0.0/16".to_string()],
            ..BackendNetworkPolicy::default()
        };
        let system_matcher = hyper_util::client::proxy::matcher::Matcher::builder()
            .all("http://alice:s3cr3t@127.0.0.1:17890")
            .build();
        let no_proxy_matcher = hyper_util::client::proxy::matcher::Matcher::builder()
            .all("http://proxy-bypass-sentinel.invalid")
            .no(build_no_proxy_spec(&policy))
            .build();

        for bypass_url in [
            "http://127.0.0.1:4312/health",
            "http://127.0.0.42:4312/health",
            "http://localhost:4312/health",
            "http://sub.localhost:4312/health",
            "http://[::1]:4312/health",
            "https://api.corp.local/v1",
            "http://10.20.1.5:8080/status",
        ] {
            let url = reqwest::Url::parse(bypass_url).unwrap();
            assert_eq!(
                resolve_system_proxy_url(&url, &system_matcher, &no_proxy_matcher),
                None,
                "expected direct connection for {bypass_url}"
            );
        }

        let public_url = reqwest::Url::parse("https://cloud.lody.ai/api").unwrap();
        let resolved = resolve_system_proxy_url(&public_url, &system_matcher, &no_proxy_matcher)
            .expect("expected public URL to still use system proxy");
        assert_eq!(resolved.as_str(), "http://alice:s3cr3t@127.0.0.1:17890/");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn http_clients_connect_directly_to_loopback_while_non_exempt_uses_system_proxy() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let target_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let target_task = tokio::spawn(async move {
            loop {
                let (mut stream, _) = target_listener.accept().await.unwrap();
                let mut buf = [0u8; 1024];
                if stream.read(&mut buf).await.is_ok() {
                    stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                        )
                        .await
                        .expect("write mock loopback response");
                }
            }
        });

        // Fake system proxy returning 502 Bad Gateway whenever any request is routed through it.
        let proxy_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        let proxy_task = tokio::spawn(async move {
            loop {
                let (mut stream, _) = proxy_listener.accept().await.unwrap();
                let mut buf = [0u8; 1024];
                if stream.read(&mut buf).await.is_ok() {
                    stream
                        .write_all(
                            b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await
                        .expect("write mock proxy response");
                }
            }
        });

        let policy = BackendNetworkPolicy {
            https_proxy: None,
            no_proxy: vec!["bypass.invalid".to_string()],
            ..BackendNetworkPolicy::default()
        };
        let system_matcher = hyper_util::client::proxy::matcher::Matcher::builder()
            .all(format!("http://{proxy_addr}"))
            .build();

        let async_client = reqwest::Client::builder()
            .proxy(build_proxy_with_system_matcher(&policy, system_matcher).unwrap())
            .build()
            .unwrap();
        let loopback_url = format!("http://{target_addr}/ping");
        let loopback_resp = async_client.get(&loopback_url).send().await.unwrap();
        assert_eq!(loopback_resp.status(), StatusCode::OK);
        assert_eq!(loopback_resp.text().await.unwrap(), "ok");

        let proxied_resp = async_client
            .get("http://public.invalid/test")
            .send()
            .await
            .unwrap();
        assert_eq!(proxied_resp.status(), StatusCode::BAD_GATEWAY);

        // Also confirm the public builders (`build_http_client`, `build_async_http_client`,
        // `build_blocking_http_client`) succeed against loopback directly.
        let async_pub = build_async_http_client(&policy, Some(Duration::from_secs(5))).unwrap();
        assert_eq!(
            async_pub.get(&loopback_url).send().await.unwrap().status(),
            StatusCode::OK
        );

        let blocking_addr = target_addr;
        let policy_blocking = policy.clone();
        let blocking_status = tokio::task::spawn_blocking(move || {
            let client = build_blocking_http_client(&policy_blocking).unwrap();
            client
                .get(format!("http://{blocking_addr}/ping"))
                .send()
                .unwrap()
                .status()
        })
        .await
        .unwrap();
        assert_eq!(blocking_status, StatusCode::OK);

        let policy_lib = policy.clone();
        let lib_status = tokio::task::spawn_blocking(move || {
            let client = crate::build_http_client(&policy_lib).unwrap();
            client
                .get(format!("http://{blocking_addr}/ping"))
                .send()
                .unwrap()
                .status()
        })
        .await
        .unwrap();
        assert_eq!(lib_status, StatusCode::OK);

        target_task.abort();
        proxy_task.abort();
    }

    #[test]
    fn pairing_expiry_is_classified_as_non_retryable_invalid_input_with_code() {
        let err = classify_e2ee_structured_code(
            "e2ee_pairing_expired_create_new_command",
            "offer expired",
            None,
        )
        .expect("expiry code should classify");
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert_eq!(err.disposition(), ErrorDisposition::ClientInvalid);
        assert_eq!(err.message(), "e2ee_pairing_expired_create_new_command");
        assert!(RemotePairingExpired::is_error(&err));
    }

    #[test]
    fn staging_and_transition_unauthorized_classify_as_forbidden() {
        for code in ["e2ee_staging_unauthorized", "e2ee_unauthorized_transition"] {
            let err = classify_e2ee_structured_code(code, "refused", None)
                .expect("unauthorized code should classify");
            assert_eq!(err.code, ErrorCode::Forbidden, "{code}");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "{code}");
            assert_ne!(err.code, ErrorCode::Unauthorized, "{code}");
            assert!(!err.disposition.is_retryable(), "{code}");
        }
    }

    #[test]
    fn e2ee_device_unauthorized_classifies_as_auth_revoked() {
        let err = classify_e2ee_structured_code("e2ee_device_unauthorized", "device kicked", None)
            .expect("e2ee_device_unauthorized should classify");
        assert_eq!(err.code, ErrorCode::Unauthorized);
        assert_eq!(err.disposition(), ErrorDisposition::AuthRevoked);
    }
}
