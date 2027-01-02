//! Dynamic Convex authentication shared by CLI and mobile control/E2EE backends.
//!
//! A [`ConvexAuthProvider`] yields the bearer for each Convex request. Backends without a
//! provider keep their static CLI token; [`BrokeredConvexAuth`] instead exchanges the live
//! host Better Auth session for a short-lived Convex JWT through [`ConvexJwtBroker`].
//!
//! Hard invariant (`apps/cli-rs/AGENTS.md` #5): when `/api/auth/convex/token` answers
//! `401` or `404`, the raw Better Auth session token is never forwarded to Convex. A Convex
//! `401` clears the cached JWT and the request is retried at most once.

use crate::convex_client::{
    ConvexEnvelope, build_async_http_client, classify_convex_envelope_error,
    classify_non_success_convex_response,
};
use crate::{classify_transport_error, parse_retry_after_ms};
use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_core::{AuthIssuerUrl, ServerId, ServerProfile};
use lody_ports::{ClockPort, ErrorCode, ErrorDisposition, PortError, PortErrorKind, PortResult};
use lody_telemetry::tracing;
use loro_e2ee::BackendError;
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::future::Future;
use std::sync::{Arc, RwLock};
use std::time::Duration;

/// Cached Convex JWTs are refreshed this long before their `exp`.
pub const JWT_REFRESH_LEAD_MS: u64 = 60_000;
/// Cache lifetime for an exchanged JWT whose `exp` claim is missing or unreadable.
pub const JWT_MISSING_EXP_FALLBACK_TTL_MS: u64 = 60_000;
const JWT_EXCHANGE_TIMEOUT: Duration = Duration::from_secs(20);

/// Source of Convex bearer tokens for one server profile.
#[async_trait]
pub trait ConvexAuthProvider: Send + Sync {
    /// Returns the bearer for the next Convex request, or `None` when signed out.
    async fn convex_bearer(&self) -> PortResult<Option<String>>;

    /// Returns the live Better Auth host session token (never a pre-exchanged Convex JWT)
    /// when backed by an account login, or `None` when unavailable.
    async fn host_session_token(&self) -> PortResult<Option<String>> {
        Ok(None)
    }

    /// Returns a locally cached Convex bearer token without issuing network I/O.
    fn cached_convex_bearer(&self) -> Option<String> {
        None
    }

    /// Drops `rejected` from any cache after a Convex `401`; returns `true` only when a
    /// fresh [`Self::convex_bearer`] call can yield a different token worth one retry.
    fn invalidate(&self, rejected: &str) -> bool;

    /// Clears any in-memory cached Convex JWT (called on logout or account switch).
    fn clear_cache(&self) {}
}

/// Live host credential source (e.g. the mobile shell's Better Auth session).
#[async_trait]
pub trait HostAuthTokenSource: Send + Sync {
    /// Returns the current host Better Auth session token, if signed in.
    async fn host_auth_token(&self) -> PortResult<Option<String>>;
}

/// Re-reads the host credential on every request and exchanges it for a Convex JWT.
pub struct BrokeredConvexAuth {
    source: Arc<dyn HostAuthTokenSource>,
    broker: Arc<ConvexJwtBroker>,
}

impl BrokeredConvexAuth {
    /// Binds a host credential `source` to the shared JWT `broker`.
    pub fn new(source: Arc<dyn HostAuthTokenSource>, broker: Arc<ConvexJwtBroker>) -> Self {
        Self { source, broker }
    }
}

#[async_trait]
impl ConvexAuthProvider for BrokeredConvexAuth {
    async fn convex_bearer(&self) -> PortResult<Option<String>> {
        let raw = self.source.host_auth_token().await?;
        match raw.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
            Some(credential) => Ok(Some(self.broker.resolve_convex_token(&credential).await?)),
            None => Ok(None),
        }
    }

    async fn host_session_token(&self) -> PortResult<Option<String>> {
        let raw = self.source.host_auth_token().await?;
        Ok(raw
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty() && !is_three_segment_jwt(t)))
    }

    fn cached_convex_bearer(&self) -> Option<String> {
        self.broker.cached_jwt()
    }

    fn invalidate(&self, rejected: &str) -> bool {
        self.broker.invalidate_if_matches(rejected)
    }

    fn clear_cache(&self) {
        self.broker.clear();
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BetterAuthSessionUserReply {
    #[serde(default)]
    id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BetterAuthSessionMetaReply {
    #[serde(default)]
    user_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BetterAuthGetSessionReply {
    #[serde(default)]
    user: Option<BetterAuthSessionUserReply>,
    #[serde(default)]
    session: Option<BetterAuthSessionMetaReply>,
}

#[derive(Debug, Deserialize)]
struct BetterAuthActiveMemberRoleReply {
    #[serde(default)]
    role: Option<String>,
}

#[derive(Debug, Deserialize)]
struct BetterAuthErrorBody {
    #[serde(default)]
    code: Option<String>,
}

const NOT_A_MEMBER_ERROR_CODE: &str = "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION";

/// Queries the caller's live Better Auth organization role for `workspace_id`, bound to
/// `expected_user_id` and `workspace_id`. Never caches the result.
///
/// First verifies via `GET /api/auth/get-session` that `host_session_token` belongs to
/// `expected_user_id` (we must not rely on `?userId=...` on `get-active-member-role`, because
/// Better Auth's `getActiveMemberRole` allows any org member to query another member's role when
/// `userId` is passed). Then queries
/// `GET /api/auth/organization/get-active-member-role?organizationId=<workspace_id>` (without
/// `userId`) using the same verified host session token, avoiding `get-full-organization`'s
/// 100-member cap.
///
/// - Definite non-member (`HTTP 403` with `YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION`) or host
///   session belonging to a different user -> `Ok(None)`.
/// - Network errors, `401`, `429`, `5xx`, or expired/missing session -> `Err(...)` ("could not
///   verify", never "no role" and never "allowed").
pub async fn fetch_better_auth_organization_role(
    http: &reqwest::Client,
    auth_issuer_url: &AuthIssuerUrl,
    host_session_token: &str,
    workspace_id: &lody_ports::WorkspaceId,
    expected_user_id: &lody_ports::UserId,
) -> PortResult<Option<String>> {
    let token = host_session_token.trim();
    let expected_uid = expected_user_id.0.trim();
    if token.is_empty() || is_three_segment_jwt(token) || expected_uid.is_empty() {
        return Ok(None);
    }

    // Step 1: verify that `host_session_token` actually belongs to `expected_user_id`.
    let session_url = auth_issuer_url.get_session_url();
    let session_resp = http
        .get(&session_url)
        .timeout(JWT_EXCHANGE_TIMEOUT)
        .header(reqwest::header::ACCEPT, "application/json")
        .bearer_auth(token)
        .send()
        .await
        .map_err(|err| classify_transport_error("better auth session verification failed", err))?;
    let session_status = session_resp.status();
    let session_retry_after = parse_retry_after_ms(session_resp.headers());
    if session_status == StatusCode::UNAUTHORIZED {
        return Err(PortError::auth_revoked(
            "better auth session expired or invalid",
        ));
    }
    if !session_status.is_success() {
        let body = session_resp.text().await.unwrap_or_default();
        return Err(
            if session_status == StatusCode::TOO_MANY_REQUESTS || session_status.is_server_error() {
                classify_non_success_convex_response(
                    "better auth session verification",
                    session_status,
                    &body,
                    session_retry_after,
                )
            } else {
                PortError::retryable(
                    format!("better auth session verification failed (HTTP {session_status})"),
                    session_retry_after,
                )
            },
        );
    }
    let session_raw: Value = session_resp.json().await.map_err(|err| {
        PortError::retryable(
            format!("invalid better auth get-session response: {err}"),
            None,
        )
    })?;
    if session_raw.is_null() {
        return Err(PortError::auth_revoked(
            "better auth session expired or missing",
        ));
    }
    let session_val = session_raw
        .get("data")
        .filter(|v| v.is_object())
        .unwrap_or(&session_raw);
    let parsed_session: BetterAuthGetSessionReply = serde_json::from_value(session_val.clone())
        .map_err(|err| {
            PortError::retryable(
                format!("malformed better auth get-session payload: {err}"),
                None,
            )
        })?;
    let Some(session_user_id) = parsed_session
        .user
        .and_then(|u| u.id)
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
    else {
        return Err(PortError::auth_revoked(
            "better auth session missing user id",
        ));
    };
    if session_user_id != expected_uid {
        return Ok(None);
    }
    if let Some(meta_uid) = parsed_session
        .session
        .and_then(|s| s.user_id)
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        && meta_uid != expected_uid
    {
        return Ok(None);
    }

    // Step 2: query the verified session user's own role for `workspace_id`.
    let role_url = auth_issuer_url.organization_active_member_role_url(&workspace_id.0)?;
    let resp = http
        .get(&role_url)
        .timeout(JWT_EXCHANGE_TIMEOUT)
        .header(reqwest::header::ACCEPT, "application/json")
        .bearer_auth(token)
        .send()
        .await
        .map_err(|err| {
            classify_transport_error("better auth organization role query failed", err)
        })?;
    let status = resp.status();
    let retry_after = parse_retry_after_ms(resp.headers());
    if status == StatusCode::UNAUTHORIZED {
        return Err(PortError::auth_revoked(
            "better auth session expired or invalid",
        ));
    }
    if status == StatusCode::FORBIDDEN {
        let body = resp.text().await.unwrap_or_default();
        let code = serde_json::from_str::<BetterAuthErrorBody>(&body)
            .ok()
            .and_then(|b| b.code);
        if code.as_deref() == Some(NOT_A_MEMBER_ERROR_CODE) {
            return Ok(None);
        }
        return Err(PortError::retryable(
            format!("better auth organization role query returned HTTP 403 ({body})"),
            retry_after,
        ));
    }
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(
            if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
                classify_non_success_convex_response(
                    "better auth organization role query",
                    status,
                    &body,
                    retry_after,
                )
            } else {
                PortError::retryable(
                    format!("better auth organization role query failed (HTTP {status})"),
                    retry_after,
                )
            },
        );
    }
    let raw: Value = match resp.json().await {
        Ok(val) => val,
        Err(_) => return Ok(None),
    };
    let role_val = raw.get("data").filter(|v| v.is_object()).unwrap_or(&raw);
    let Ok(parsed) = serde_json::from_value::<BetterAuthActiveMemberRoleReply>(role_val.clone())
    else {
        return Ok(None);
    };
    Ok(parsed
        .role
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty()))
}

/// Runs `op` with the provider's bearer, retrying once with a fresh bearer when `op`
/// fails `Unauthorized` and the rejected bearer was a cached exchanged JWT.
pub async fn with_convex_auth_retry<T, F, Fut>(
    auth: &dyn ConvexAuthProvider,
    op: F,
) -> PortResult<T>
where
    F: Fn(Option<String>) -> Fut,
    Fut: Future<Output = PortResult<T>>,
{
    let mut retried = false;
    loop {
        let bearer = auth.convex_bearer().await?;
        match op(bearer.clone()).await {
            Err(err)
                if err.kind == PortErrorKind::Unauthorized
                    && !retried
                    && bearer.as_deref().is_some_and(|b| auth.invalidate(b)) =>
            {
                tracing::warn!(
                    error = %err,
                    "convex RPC returned 401/unauthorized; cleared cached Convex JWT and retrying once"
                );
                retried = true;
            }
            other => return other,
        }
    }
}

/// Sends one Convex `/api/{kind}` RPC with an optional bearer and classifies the reply
/// with the shared Convex envelope rules.
pub async fn post_convex_rpc(
    http: &reqwest::Client,
    rpc_url: &str,
    path: &str,
    args: &Value,
    bearer: Option<&str>,
) -> PortResult<Value> {
    let context = format!("convex {path}");
    let mut req = http.post(rpc_url).json(&json!({
        "path": path,
        "args": args,
        "format": "json",
    }));
    if let Some(bearer) = bearer {
        req = req.bearer_auth(bearer);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| classify_transport_error(&context, e))?;
    let status = resp.status();
    let retry_after_ms = parse_retry_after_ms(resp.headers());
    let mut body = resp.text().await.unwrap_or_default();
    if let Some(bearer) = bearer {
        body = body.replace(bearer, "[redacted]");
    }
    if !status.is_success() {
        return Err(classify_non_success_convex_response(
            &context,
            status,
            &body,
            retry_after_ms,
        ));
    }
    let env: ConvexEnvelope = serde_json::from_str(&body).map_err(|e| {
        PortError::from_source(PortErrorKind::Internal, format!("decode {context}: {e}"), e)
    })?;
    if env.status != "success" {
        return Err(classify_convex_envelope_error(
            &context,
            None,
            None,
            &env,
            ErrorCode::Internal,
        ));
    }
    Ok(env.value.unwrap_or(Value::Null))
}

/// Maps control-plane [`PortError`]s onto the `loro-e2ee` [`BackendError`] taxonomy.
pub fn port_err_to_backend_err(err: PortError) -> BackendError {
    match err.kind {
        PortErrorKind::Unauthorized | PortErrorKind::Forbidden => {
            BackendError::Unauthorized(err.message)
        }
        PortErrorKind::NotFound => BackendError::NotFound,
        PortErrorKind::Conflict => BackendError::Conflict,
        PortErrorKind::Timeout | PortErrorKind::Unavailable => BackendError::Network(err.message),
        PortErrorKind::CapabilityUnavailable => BackendError::Unsupported("capability_unavailable"),
        PortErrorKind::InvalidInput
        | PortErrorKind::EntitlementReadOnly
        | PortErrorKind::Internal => BackendError::Protocol(err.message),
    }
}

#[derive(Clone)]
struct CachedConvexJwt {
    credential: String,
    jwt: String,
    until_ms: u64,
}

#[derive(Deserialize)]
struct BetterAuthConvexTokenReply {
    token: Option<String>,
}

/// Returns `true` when `token` has the 3-segment dot-separated shape of a JWT.
pub fn is_three_segment_jwt(token: &str) -> bool {
    let mut parts = token.split('.');
    let (Some(h), Some(p), Some(s)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    parts.next().is_none()
        && !h.is_empty()
        && !p.is_empty()
        && !s.is_empty()
        && !token.chars().any(char::is_whitespace)
}

fn jwt_claims(jwt: &str) -> Option<Value> {
    if !is_three_segment_jwt(jwt) {
        return None;
    }
    let payload_b64 = jwt.split('.').nth(1)?;
    let raw_payload = URL_SAFE_NO_PAD
        .decode(payload_b64.trim_end_matches('='))
        .ok()?;
    serde_json::from_slice::<Value>(&raw_payload).ok()
}

/// Returns the non-empty `sub` claim of a 3-segment JWT without verifying its signature.
pub fn parse_jwt_sub(jwt: &str) -> Option<String> {
    jwt_claims(jwt)?
        .get("sub")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn parse_jwt_refresh_deadline_ms(jwt: &str, now_ms: u64) -> u64 {
    let exp_ms = jwt_claims(jwt).and_then(|claims| match claims.get("exp") {
        Some(val) if val.is_u64() => val.as_u64().map(|secs| secs.saturating_mul(1_000)),
        Some(val) if val.is_f64() => val
            .as_f64()
            .filter(|secs| secs.is_finite() && *secs >= 0.0)
            .map(|secs| (secs * 1_000.0) as u64),
        _ => None,
    });
    match exp_ms {
        Some(exp) => exp.saturating_sub(JWT_REFRESH_LEAD_MS),
        None => now_ms.saturating_add(JWT_MISSING_EXP_FALLBACK_TTL_MS),
    }
}

/// Better Auth -> Convex JWT broker matching iOS `ConvexCloud.swift` semantics:
/// - Caches exchanged Convex JWTs keyed by Better Auth credential until 60s before `exp`.
/// - Passes through caller tokens that are already 3-segment JWTs.
/// - Surfaces 401, 404, and all non-2xx exchange failures explicitly (never falls back to
///   sending raw Better Auth credentials as Convex JWTs).
pub struct ConvexJwtBroker {
    server_id: ServerId,
    auth_issuer_url: AuthIssuerUrl,
    clock: Arc<dyn ClockPort>,
    http: reqwest::Client,
    cache: RwLock<Option<CachedConvexJwt>>,
    exchange_flight: tokio::sync::Mutex<()>,
}

impl ConvexJwtBroker {
    /// Builds a broker using the profile's auth issuer and shared CA/proxy HTTP policy.
    pub fn new(profile: &ServerProfile, clock: Arc<dyn ClockPort>) -> PortResult<Self> {
        let auth_issuer_url = profile.auth_issuer_url()?;
        let http = build_async_http_client(&profile.network, Some(JWT_EXCHANGE_TIMEOUT))?;
        Ok(Self {
            server_id: profile.server_id.clone(),
            auth_issuer_url,
            clock,
            http,
            cache: RwLock::new(None),
            exchange_flight: tokio::sync::Mutex::new(()),
        })
    }

    /// HTTP client honoring the profile's CA bundle and proxy policy.
    pub fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    /// Returns any locally cached JWT without issuing network I/O.
    pub fn cached_jwt(&self) -> Option<String> {
        self.cache
            .read()
            .ok()
            .and_then(|guard| guard.as_ref().map(|entry| entry.jwt.clone()))
    }

    /// Returns the `sub` claim from any locally cached JWT without issuing network I/O.
    pub fn cached_jwt_sub(&self) -> Option<String> {
        self.cached_jwt().as_deref().and_then(parse_jwt_sub)
    }

    fn cached_valid_token(&self, credential: &str) -> PortResult<Option<String>> {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let guard = self
            .cache
            .read()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "jwt cache lock poisoned"))?;
        Ok(guard
            .as_ref()
            .filter(|entry| entry.credential == credential && entry.until_ms > now_ms)
            .map(|entry| entry.jwt.clone()))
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

    /// Clears the cached JWT unconditionally (used on logout or account switch).
    pub fn clear(&self) {
        if let Ok(mut guard) = self.cache.write() {
            *guard = None;
        }
    }

    /// Clears the cached JWT when it equals `failed_jwt`; returns whether it was cleared.
    pub fn invalidate_if_matches(&self, failed_jwt: &str) -> bool {
        if let Ok(mut guard) = self.cache.write()
            && guard.as_ref().is_some_and(|entry| entry.jwt == failed_jwt)
        {
            *guard = None;
            return true;
        }
        false
    }

    /// Resolves the Convex bearer for a Better Auth credential (cached, exchanged, or a
    /// passthrough JWT).
    pub async fn resolve_convex_token(&self, better_auth_token: &str) -> PortResult<String> {
        let trimmed = better_auth_token.trim();
        if trimmed.is_empty() {
            return Err(PortError::auth_revoked("missing backend auth token"));
        }
        if is_three_segment_jwt(trimmed) {
            tracing::debug!(
                server_id = %self.server_id.as_str(),
                "auth credential is already a 3-segment JWT; skipping /api/auth/convex/token exchange"
            );
            return Ok(trimmed.to_string());
        }
        if let Some(cached) = self.cached_valid_token(trimmed)? {
            return Ok(cached);
        }

        let _flight = self.exchange_flight.lock().await;
        if let Some(cached) = self.cached_valid_token(trimmed)? {
            return Ok(cached);
        }

        let url = self.auth_issuer_url.convex_token_exchange_url();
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
        Ok(jwt)
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use crate::ConvexE2eeBackend;
    use axum::extract::State;
    use axum::http::HeaderMap;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use lody_core::{BackendCapabilities, WellKnownDiscoveryDoc};
    use lody_ports::{BackendNetworkPolicy, VirtualClock};
    use loro_e2ee::E2eeBackend as _;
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

    struct StubSource(RwLock<Option<String>>);

    #[async_trait]
    impl HostAuthTokenSource for StubSource {
        async fn host_auth_token(&self) -> PortResult<Option<String>> {
            Ok(self.0.read().expect("token read").clone())
        }
    }

    #[derive(Clone)]
    struct ExchangeState {
        token_calls: Arc<AtomicUsize>,
        query_bearers: Arc<std::sync::Mutex<Vec<Option<String>>>>,
        fail_first_query_401: Arc<AtomicUsize>,
        now_secs: u64,
    }

    async fn handle_token(
        State(st): State<ExchangeState>,
        headers: HeaderMap,
    ) -> (axum::http::StatusCode, Json<Value>) {
        let auth = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok());
        match auth {
            Some("Bearer better-auth-cred-1") => {}
            Some("Bearer issuer-without-exchange") => {
                return (axum::http::StatusCode::NOT_FOUND, Json(json!({})));
            }
            _ => {
                return (
                    axum::http::StatusCode::UNAUTHORIZED,
                    Json(json!({ "code": "UNAUTHORIZED" })),
                );
            }
        }
        let n = st.token_calls.fetch_add(1, Ordering::SeqCst) + 1;
        let jwt = make_jwt_with_exp(st.now_secs + 600, &format!("u-jwt-{n}"));
        (axum::http::StatusCode::OK, Json(json!({ "token": jwt })))
    }

    async fn handle_query(
        State(st): State<ExchangeState>,
        headers: HeaderMap,
        Json(_body): Json<Value>,
    ) -> (axum::http::StatusCode, Json<Value>) {
        let bearer = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        st.query_bearers.lock().expect("bearers lock").push(bearer);
        let mut remaining = st.fail_first_query_401.load(Ordering::SeqCst);
        let mut fail_this_query = false;
        while remaining > 0 {
            match st.fail_first_query_401.compare_exchange(
                remaining,
                remaining - 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => {
                    fail_this_query = true;
                    break;
                }
                Err(actual) => remaining = actual,
            }
        }
        if fail_this_query {
            return (
                axum::http::StatusCode::UNAUTHORIZED,
                Json(
                    json!({ "status": "error", "errorCode": "AUTH_EXPIRED", "errorMessage": "jwt expired" }),
                ),
            );
        }
        (
            axum::http::StatusCode::OK,
            Json(json!({ "status": "success", "value": [] })),
        )
    }

    /// Invariant #5: exchanged JWTs are cached until 60s before `exp`, a Convex `401` clears
    /// the cache and retries exactly once, and exchange `401`/`404` never forward the raw
    /// Better Auth credential to Convex.
    #[tokio::test]
    async fn e2ee_backend_exchanges_better_auth_for_convex_jwt_caches_and_retries_401() {
        let now_secs = 2_000_000_000u64;
        let state = ExchangeState {
            token_calls: Arc::new(AtomicUsize::new(0)),
            query_bearers: Arc::new(std::sync::Mutex::new(Vec::new())),
            fail_first_query_401: Arc::new(AtomicUsize::new(1)),
            now_secs,
        };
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
            server_id: ServerId::from_origin(&origin).expect("server_id"),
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
        let source = Arc::new(StubSource(RwLock::new(Some(
            "better-auth-cred-1".to_string(),
        ))));
        let broker = Arc::new(ConvexJwtBroker::new(&profile, clock.clone()).expect("broker"));
        let auth = Arc::new(BrokeredConvexAuth::new(
            Arc::clone(&source) as Arc<dyn HostAuthTokenSource>,
            broker,
        ));
        let backend =
            ConvexE2eeBackend::from_profile(profile, "ws-jwt-1", None, None, clock.clone())
                .expect("e2ee backend")
                .with_auth_provider(auth);

        // 1. JWT #1 hits 401 -> cache cleared -> JWT #2 exchanged -> single retry succeeds.
        assert!(
            backend
                .pairing_list_pending()
                .await
                .expect("retry")
                .is_empty()
        );
        assert_eq!(state.token_calls.load(Ordering::SeqCst), 2);

        // 2. Cached JWT #2 (still > 60s before exp) is reused without another exchange.
        assert!(
            backend
                .pairing_list_pending()
                .await
                .expect("cached")
                .is_empty()
        );
        assert_eq!(state.token_calls.load(Ordering::SeqCst), 2);

        // 3. Within 60s of exp the broker proactively exchanges JWT #3.
        clock.advance_ms(570_000);
        assert!(
            backend
                .pairing_list_pending()
                .await
                .expect("refresh")
                .is_empty()
        );
        assert_eq!(state.token_calls.load(Ordering::SeqCst), 3);

        // 4. A caller-provided 3-segment JWT passes through without an exchange.
        let direct_jwt = make_jwt_with_exp(now_secs + 1200, "u-direct");
        *source.0.write().expect("write token") = Some(direct_jwt.clone());
        assert!(
            backend
                .pairing_list_pending()
                .await
                .expect("direct")
                .is_empty()
        );
        assert_eq!(state.token_calls.load(Ordering::SeqCst), 3);

        // 5. Exchange 401 and 404 surface as errors and never reach Convex.
        for raw in ["revoked-better-auth", "issuer-without-exchange"] {
            *source.0.write().expect("write token") = Some(raw.to_string());
            let err = backend
                .pairing_list_pending()
                .await
                .expect_err("exchange failure must not be swallowed");
            if raw == "revoked-better-auth" {
                assert!(matches!(err, BackendError::Unauthorized(_)));
            }
        }

        let bearers = state.query_bearers.lock().expect("bearers").clone();
        assert_eq!(bearers.len(), 5, "failed exchanges must not call Convex");
        assert_ne!(bearers[0], bearers[1], "401 retry must use fresh JWT #2");
        assert_eq!(bearers[1], bearers[2], "cached JWT #2 must be reused");
        assert_ne!(
            bearers[2], bearers[3],
            "within 60s of exp must refresh JWT #3"
        );
        assert_eq!(bearers[4], Some(format!("Bearer {direct_jwt}")));
        assert!(
            bearers
                .iter()
                .flatten()
                .all(|b| !b.contains("better-auth") && !b.contains("issuer-without")),
            "raw Better Auth credentials must never be sent to Convex"
        );

        server_task.abort();
    }

    #[tokio::test]
    async fn better_auth_active_member_role_handles_large_orgs_session_binding_and_errors() {
        use axum::extract::Query;
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::get;
        use axum::{Json, Router};
        use std::collections::HashMap;

        async fn handle_get_session(headers: HeaderMap) -> (StatusCode, Json<Value>) {
            let auth = headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            match auth {
                "Bearer sess-admin-101" => (
                    StatusCode::OK,
                    Json(json!({
                        "user": { "id": "u-admin-101" },
                        "session": { "userId": "u-admin-101" }
                    })),
                ),
                "Bearer sess-member-b" => (
                    StatusCode::OK,
                    Json(json!({
                        "user": { "id": "u-member-b" },
                        "session": { "userId": "u-member-b" }
                    })),
                ),
                "Bearer sess-nonmember" => (
                    StatusCode::OK,
                    Json(json!({
                        "user": { "id": "u-nonmember" },
                        "session": { "userId": "u-nonmember" }
                    })),
                ),
                "Bearer sess-expired-null" => (StatusCode::OK, Json(Value::Null)),
                "Bearer sess-401" => (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "code": "UNAUTHORIZED" })),
                ),
                "Bearer sess-429" => (
                    StatusCode::TOO_MANY_REQUESTS,
                    Json(json!({ "code": "RATE_LIMITED" })),
                ),
                "Bearer sess-500" => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "code": "INTERNAL_ERROR" })),
                ),
                _ => (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauth" }))),
            }
        }

        async fn handle_active_member_role(
            headers: HeaderMap,
            Query(q): Query<HashMap<String, String>>,
        ) -> (StatusCode, Json<Value>) {
            let auth = headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            let org_id = q.get("organizationId").map(String::as_str).unwrap_or("");
            match (auth, org_id) {
                ("Bearer sess-admin-101", "ws-large") => {
                    (StatusCode::OK, Json(json!({ "role": "member, admin" })))
                }
                // Mimics Better Auth's behavior if a caller mistakenly passes `?userId=u-admin-101`
                // with `u-member-b`'s session: Better Auth returns u-admin-101's role!
                ("Bearer sess-member-b", "ws-large")
                    if q.get("userId").map(String::as_str) == Some("u-admin-101") =>
                {
                    (StatusCode::OK, Json(json!({ "role": "admin" })))
                }
                ("Bearer sess-member-b", "ws-large") => {
                    (StatusCode::OK, Json(json!({ "role": "member" })))
                }
                ("Bearer sess-nonmember", "ws-large") => (
                    StatusCode::FORBIDDEN,
                    Json(json!({
                        "code": "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION",
                        "message": "You are not a member of this organization"
                    })),
                ),
                ("Bearer sess-admin-101", "ws-429") => (
                    StatusCode::TOO_MANY_REQUESTS,
                    Json(json!({ "code": "RATE_LIMITED" })),
                ),
                ("Bearer sess-admin-101", "ws-503") => (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "code": "UNAVAILABLE" })),
                ),
                ("Bearer sess-admin-101", "ws-401") => (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "code": "UNAUTHORIZED" })),
                ),
                _ => (
                    StatusCode::FORBIDDEN,
                    Json(json!({
                        "code": "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION"
                    })),
                ),
            }
        }

        // Legacy get-full-organization returns at most 100 members (default membershipLimit),
        // omitting u-admin-101!
        async fn handle_full_org() -> (StatusCode, Json<Value>) {
            let members: Vec<Value> = (0..100)
                .map(|i| {
                    json!({
                        "organizationId": "ws-large",
                        "userId": format!("u-member-{i:03}"),
                        "role": "member"
                    })
                })
                .collect();
            (
                StatusCode::OK,
                Json(json!({ "id": "ws-large", "members": members })),
            )
        }

        let app = Router::new()
            .route("/api/auth/get-session", get(handle_get_session))
            .route(
                "/api/auth/organization/get-active-member-role",
                get(handle_active_member_role),
            )
            .route(
                "/api/auth/organization/get-full-organization",
                get(handle_full_org),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_task = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let issuer = AuthIssuerUrl::parse(&format!("http://{addr}")).expect("issuer");
        let http = reqwest::Client::new();

        // 1. Admin #101 (outside get-full-organization's 100-member cap) MUST resolve via get-active-member-role.
        let role = fetch_better_auth_organization_role(
            &http,
            &issuer,
            "sess-admin-101",
            &lody_ports::WorkspaceId("ws-large".to_owned()),
            &lody_ports::UserId("u-admin-101".to_owned()),
        )
        .await
        .expect("admin 101 role");
        assert_eq!(role.as_deref(), Some("member, admin"));

        // 2. Host session belongs to another account (u-member-b) while expected_user_id is u-admin-101:
        //    MUST NOT return u-admin-101's role!
        let spoofed = fetch_better_auth_organization_role(
            &http,
            &issuer,
            "sess-member-b",
            &lody_ports::WorkspaceId("ws-large".to_owned()),
            &lody_ports::UserId("u-admin-101".to_owned()),
        )
        .await
        .expect("mismatched session user must return None, not admin");
        assert_eq!(spoofed, None);

        // 3. Definite non-member (403 YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION) -> Ok(None).
        let nonmember = fetch_better_auth_organization_role(
            &http,
            &issuer,
            "sess-nonmember",
            &lody_ports::WorkspaceId("ws-large".to_owned()),
            &lody_ports::UserId("u-nonmember".to_owned()),
        )
        .await
        .expect("non-member 403 must be Ok(None)");
        assert_eq!(nonmember, None);

        // 4. 401, 429, 5xx, expired null session, and network errors MUST return Err ("could not verify").
        assert!(
            fetch_better_auth_organization_role(
                &http,
                &issuer,
                "sess-admin-101",
                &lody_ports::WorkspaceId("ws-401".to_owned()),
                &lody_ports::UserId("u-admin-101".to_owned()),
            )
            .await
            .is_err()
        );
        assert!(
            fetch_better_auth_organization_role(
                &http,
                &issuer,
                "sess-expired-null",
                &lody_ports::WorkspaceId("ws-large".to_owned()),
                &lody_ports::UserId("u-admin-101".to_owned()),
            )
            .await
            .is_err()
        );
        assert!(
            fetch_better_auth_organization_role(
                &http,
                &issuer,
                "sess-admin-101",
                &lody_ports::WorkspaceId("ws-429".to_owned()),
                &lody_ports::UserId("u-admin-101".to_owned()),
            )
            .await
            .expect_err("429 must be retryable")
            .disposition
            .is_retryable()
        );
        assert!(
            fetch_better_auth_organization_role(
                &http,
                &issuer,
                "sess-admin-101",
                &lody_ports::WorkspaceId("ws-503".to_owned()),
                &lody_ports::UserId("u-admin-101".to_owned()),
            )
            .await
            .expect_err("503 must be retryable")
            .disposition
            .is_retryable()
        );

        // 5. 3-segment JWT is not sent to Better Auth -> Ok(None).
        let jwt_none = fetch_better_auth_organization_role(
            &http,
            &issuer,
            "a.b.c",
            &lody_ports::WorkspaceId("ws-large".to_owned()),
            &lody_ports::UserId("u-admin-101".to_owned()),
        )
        .await
        .expect("jwt ignored");
        assert_eq!(jwt_none, None);

        server_task.abort();

        // 6. Transport/network failure -> retryable error ("could not verify").
        let unreachable_issuer = AuthIssuerUrl::parse("http://127.0.0.1:1").expect("issuer");
        let net_err = fetch_better_auth_organization_role(
            &http,
            &unreachable_issuer,
            "sess-admin-101",
            &lody_ports::WorkspaceId("ws-large".to_owned()),
            &lody_ports::UserId("u-admin-101".to_owned()),
        )
        .await
        .expect_err("network error must fail");
        assert!(net_err.disposition.is_retryable());
    }
}
