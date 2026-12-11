use crate::cloud_config::CloudSessionConfig;
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use lody_ports::{
    BackendNetworkPolicy, PortError, PortErrorKind, PortResult, RemoteCatalogBootstrap,
    RemoteCatalogWorkspace,
};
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
    status: String,
    value: Option<Value>,
    #[serde(rename = "errorMessage")]
    error_message: Option<String>,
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
        return Err(classify_http_status_error(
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
        return Err(PortError::auth_revoked(
            env.error_message
                .unwrap_or_else(|| "convex query rejected".to_string()),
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
            return Err(classify_http_status_error(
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
            let msg = env
                .error_message
                .unwrap_or_else(|| format!("convex {kind} {path} rejected"));
            let lower = msg.to_ascii_lowercase();
            if lower.contains("unauthorized")
                || lower.contains("invalid token")
                || lower.contains("token is not valid")
            {
                return Err(PortError::auth_revoked(msg));
            }
            if lower.contains("forbidden") || lower.contains("not_a_member") {
                return Err(PortError::new(PortErrorKind::Forbidden, msg));
            }
            return Err(PortError::new(PortErrorKind::Unavailable, msg));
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
        let url = format!("{}/api/mutation", self.cfg.convex_base_url);
        let resp = self
            .http
            .post(&url)
            .json(&json!({
                "path": "machines:upsertMachineRegistrationFromCliToken",
                "args": {
                    "token": self.cfg.credentials.token,
                    "workspaceId": workspace_id,
                    "machineId": machine_id,
                    "machineName": machine_name,
                    "os": os,
                    "cliVersion": cli_version,
                },
                "format": "json",
            }))
            .send()
            .await
            .map_err(|e| classify_transport_error("convex upsert machine failed", e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let retry_after = parse_retry_after_ms(resp.headers());
            let body = resp.text().await.unwrap_or_default();
            return Err(classify_http_status_error(
                "convex upsert machine",
                status,
                &body,
                retry_after,
            ));
        }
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
            return Err(classify_http_status_error(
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
