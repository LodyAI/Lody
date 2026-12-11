use crate::cloud_config::CloudSessionConfig;
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use lody_ports::{
    BackendNetworkPolicy, ErrorCode, PortError, PortErrorKind, PortResult, RemoteCatalogBootstrap,
    RemoteCatalogWorkspace,
};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct LoroStreamsAuthToken {
    pub token: String,
    pub gateway_base_url: String,
    pub expires_in_secs: u64,
}

#[derive(Debug, Deserialize)]
struct ConvexEnvelope {
    #[serde(default)]
    status: String,
    value: Option<Value>,
    #[serde(rename = "errorMessage")]
    error_message: Option<String>,
    #[serde(rename = "errorData")]
    error_data: Option<Value>,
    #[serde(rename = "errorCode")]
    error_code: Option<String>,
    code: Option<String>,
}

fn extract_convex_error_code(env: &ConvexEnvelope) -> Option<&str> {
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

fn classify_structured_convex_code(code: &str, msg: &str) -> Option<PortError> {
    match code.to_ascii_uppercase().as_str() {
        "AUTH_EXPIRED" | "TOKEN_EXPIRED" => Some(PortError::auth_expired(msg)),
        "UNAUTHORIZED" | "INVALID_TOKEN" | "AUTH_REVOKED" => Some(PortError::auth_revoked(msg)),
        "FORBIDDEN" | "NOT_A_MEMBER" => Some(PortError::with_code(ErrorCode::Forbidden, msg)),
        "NOT_FOUND" => Some(PortError::with_code(ErrorCode::NotFound, msg)),
        "SESSION_NOT_FOUND" => Some(PortError::with_code(ErrorCode::SessionNotFound, msg)),
        "SESSION_ARCHIVED" => Some(PortError::with_code(ErrorCode::SessionArchived, msg)),
        "CONFLICT" => Some(PortError::with_code(ErrorCode::Conflict, msg)),
        "RATE_LIMITED" | "CAPACITY_EXHAUSTED" => {
            Some(PortError::with_code(ErrorCode::RateLimited, msg))
        }
        "INVALID_INPUT" => Some(PortError::with_code(ErrorCode::InvalidInput, msg)),
        "ENTITLEMENT_READ_ONLY" => Some(PortError::entitlement_read_only(msg)),
        "TIMEOUT" => Some(PortError::with_code(ErrorCode::Timeout, msg)),
        _ => None,
    }
}

fn classify_convex_envelope_error(
    context: &str,
    http_status: Option<StatusCode>,
    retry_after_ms: Option<u64>,
    env: &ConvexEnvelope,
    default_error_code: ErrorCode,
) -> PortError {
    let msg = env
        .error_message
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("{context} rejected"));
    if let Some(code) = extract_convex_error_code(env)
        && let Some(err) = classify_structured_convex_code(code, &msg)
    {
        return err;
    }
    if let Some(status_u16) = http_status
        .map(|s| s.as_u16())
        .or_else(|| extract_convex_http_status(env))
        && status_u16 != 200
        && let Ok(status) = StatusCode::from_u16(status_u16)
    {
        return classify_http_status_error(context, status, &msg, retry_after_ms);
    }
    let lower = msg.to_ascii_lowercase();
    if lower.contains("expired") && (lower.contains("token") || lower.contains("auth")) {
        return PortError::auth_expired(msg);
    }
    if lower.contains("unauthorized")
        || lower.contains("invalid token")
        || lower.contains("token is not valid")
    {
        return PortError::auth_revoked(msg);
    }
    if lower.contains("forbidden") || lower.contains("not_a_member") {
        return PortError::with_code(ErrorCode::Forbidden, msg);
    }
    PortError::with_code(default_error_code, msg)
}

fn classify_non_success_convex_response(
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
struct WorkspaceListItem {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    role: Option<String>,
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
}

fn default_expires_in() -> u64 {
    3600
}

fn build_no_proxy_spec(network: &BackendNetworkPolicy) -> String {
    let mut entries: Vec<&str> = vec!["localhost", "127.0.0.1", "::1"];
    for entry in &network.no_proxy {
        let trimmed = entry.trim();
        if !trimmed.is_empty() {
            entries.push(trimmed);
        }
    }
    entries.join(",")
}

pub fn build_async_http_client(
    network: &BackendNetworkPolicy,
    request_timeout: Option<Duration>,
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
    if let Some(t) = request_timeout {
        builder = builder.timeout(t);
    }
    if let Some(proxy_raw) = network
        .https_proxy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let proxy = reqwest::Proxy::all(proxy_raw)
            .map_err(|e| {
                PortError::new(PortErrorKind::InvalidInput, format!("invalid proxy: {e}"))
            })?
            .no_proxy(reqwest::NoProxy::from_string(&build_no_proxy_spec(network)));
        builder = builder.proxy(proxy);
    }
    if let Some(ca_path) = &network.custom_ca_bundle_path {
        let pem = std::fs::read(ca_path).map_err(|e| {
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
        for cert in certs {
            builder = builder.add_root_certificate(cert);
        }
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
    if let Some(proxy_raw) = network
        .https_proxy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let proxy = reqwest::Proxy::all(proxy_raw)
            .map_err(|e| {
                PortError::new(PortErrorKind::InvalidInput, format!("invalid proxy: {e}"))
            })?
            .no_proxy(reqwest::NoProxy::from_string(&build_no_proxy_spec(network)));
        builder = builder.proxy(proxy);
    }
    builder
        .build()
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("http client: {e}")))
}

pub fn discover_cloud_catalog_blocking(
    cfg: &CloudSessionConfig,
) -> PortResult<RemoteCatalogBootstrap> {
    let client = build_blocking_http_client(&cfg.network)?;
    let url = format!("{}/api/query", cfg.convex_base_url);
    let resp = client
        .post(&url)
        .json(&json!({
            "path": "deviceAuth:listMyWorkspacesForCliToken",
            "args": { "token": cfg.credentials.token },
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
        return Err(PortError::auth_revoked("cloud cli token is not valid"));
    }
    let user_id = parsed
        .user_id
        .or_else(|| cfg.credentials.user_id.clone())
        .unwrap_or_else(|| "cloud-user".to_string());
    let workspaces = parsed
        .workspaces
        .into_iter()
        .map(|w| RemoteCatalogWorkspace {
            slug: w.slug.unwrap_or_else(|| w.id.clone()),
            role: w.role.unwrap_or_else(|| "member".to_string()),
            name: if w.name.trim().is_empty() {
                w.id.clone()
            } else {
                w.name
            },
            workspace_id: w.id,
        })
        .collect();
    Ok(RemoteCatalogBootstrap {
        user_id,
        machine_name: cfg.credentials.machine_name.clone(),
        workspaces,
    })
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
        let url = format!("{}/api/{kind}", self.cfg.convex_base_url);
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
            let body = resp.text().await.unwrap_or_default();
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
        let url = format!("{}/api/time", self.cfg.api_base_url);
        let resp = self.http.get(&url).send().await.ok()?;
        let val: Value = resp.json().await.ok()?;
        val.get("serverTimeMs")
            .or_else(|| val.get("now"))
            .or_else(|| val.get("timestamp"))
            .and_then(Value::as_u64)
    }

    pub async fn upsert_machine_registration(
        &self,
        workspace_id: &str,
        machine_id: &str,
        machine_name: &str,
        os: &str,
        cli_version: &str,
    ) -> PortResult<()> {
        drop(
            self.call_convex(
                "mutation",
                "machines:upsertMachineRegistrationFromCliToken",
                json!({
                    "token": self.cfg.credentials.token,
                    "workspaceId": workspace_id,
                    "machineId": machine_id,
                    "machineName": machine_name,
                    "os": os,
                    "cliVersion": cli_version,
                }),
            )
            .await?,
        );
        Ok(())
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
        Ok(LoroStreamsAuthToken {
            token: parsed.token,
            gateway_base_url,
            expires_in_secs: parsed.expires_in,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
