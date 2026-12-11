#![forbid(unsafe_code)]

pub mod cloud_bridge;
pub mod cloud_config;
mod cloud_monitor;
pub mod control_backend;
pub mod convex_client;
pub mod loro_streams;
pub mod sync_fsm;

pub use cloud_bridge::CloudSyncBridge;
pub use cloud_config::CloudEnvConfig;
pub use control_backend::{ConvexControlBackend, discover_server_profile};
pub use sync_fsm::{CloudSyncEffect, CloudSyncMachine, CloudSyncPhase};

use lody_ports::{
    BackendNetworkPolicy, BackendPort, BackendProfile, ControlPlanePort, EntitlementPort,
    EntitlementStatus, MachineAccessCheck, MachineAccessDecision, MachineId, PortError,
    PortErrorKind, PortResult, ProfileId, SessionId, StreamsSyncToken, WellKnownDiscoveryDocument,
    WorkspaceId,
};
use reqwest::StatusCode;
use reqwest::blocking::Client;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 20_000;
const WELL_KNOWN_PATH: &str = "/.well-known/lody-configuration";

fn normalize_origin(raw: &str) -> PortResult<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "server origin must start with http:// or https://",
        ));
    }
    Ok(trimmed.to_string())
}

fn derive_profile_id(server_origin: &str, instance_id: &str) -> ProfileId {
    let digest = Sha256::digest(format!("{server_origin}|{instance_id}").as_bytes());
    ProfileId(format!("srv-{}", hex::encode(&digest[..8])))
}

fn build_http_client(network: &BackendNetworkPolicy) -> PortResult<Client> {
    let connect_timeout = Duration::from_millis(
        network
            .connect_timeout_ms
            .unwrap_or(DEFAULT_CONNECT_TIMEOUT_MS)
            .clamp(500, 60_000),
    );
    let mut builder = Client::builder()
        .connect_timeout(connect_timeout)
        .timeout(Duration::from_millis(DEFAULT_REQUEST_TIMEOUT_MS))
        .user_agent("lody-cli-rs");
    if let Some(proxy_raw) = network
        .https_proxy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let mut no_proxy_entries: Vec<&str> = vec!["localhost", "127.0.0.1", "::1"];
        for entry in &network.no_proxy {
            let trimmed = entry.trim();
            if !trimmed.is_empty() {
                no_proxy_entries.push(trimmed);
            }
        }
        let no_proxy_spec = no_proxy_entries.join(",");
        let proxy = reqwest::Proxy::all(proxy_raw)
            .map_err(|e| {
                PortError::new(PortErrorKind::InvalidInput, format!("invalid proxy: {e}"))
            })?
            .no_proxy(reqwest::NoProxy::from_string(&no_proxy_spec));
        builder = builder.proxy(proxy);
    }
    if let Some(ca_path) = &network.custom_ca_bundle_path {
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
        for cert in certs {
            builder = builder.add_root_certificate(cert);
        }
    }
    builder
        .build()
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("http client: {e}")))
}

pub(crate) fn parse_retry_after_ms(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let raw = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)?;
    raw.parse::<u64>()
        .ok()
        .map(|secs| secs.saturating_mul(1000))
}

pub(crate) fn classify_http_status_error(
    context: &str,
    status: StatusCode,
    body: &str,
    retry_after_ms: Option<u64>,
) -> PortError {
    let detail = if body.trim().is_empty() {
        format!("{context} HTTP {status}")
    } else {
        let bounded: String = body.trim().chars().take(240).collect();
        format!("{context} HTTP {status}: {bounded}")
    };
    if !matches!(status.as_u16(), 404 | 409) {
        lody_telemetry::tracing::warn!(
            context = context,
            status = status.as_u16(),
            retry_after_ms = ?retry_after_ms,
            detail = %detail,
            "backend http request failed"
        );
    }
    match status.as_u16() {
        400 | 422 => lody_ports::PortError::with_code(lody_ports::ErrorCode::InvalidInput, detail),
        401 => lody_ports::PortError::auth_revoked(detail),
        403 => lody_ports::PortError::with_code(lody_ports::ErrorCode::Forbidden, detail)
            .with_disposition(lody_ports::ErrorDisposition::AuthRevoked),
        404 => lody_ports::PortError::with_code(lody_ports::ErrorCode::NotFound, detail),
        409 => lody_ports::PortError::with_code(lody_ports::ErrorCode::Conflict, detail),
        408 | 504 => lody_ports::PortError::with_code(lody_ports::ErrorCode::Timeout, detail)
            .with_disposition(lody_ports::ErrorDisposition::Retryable { retry_after_ms }),
        429 => lody_ports::PortError::with_code(lody_ports::ErrorCode::RateLimited, detail)
            .with_disposition(lody_ports::ErrorDisposition::Retryable { retry_after_ms }),
        500..=599 => lody_ports::PortError::retryable(detail, retry_after_ms),
        _ => lody_ports::PortError::with_code(lody_ports::ErrorCode::UpstreamUnavailable, detail),
    }
}

pub(crate) fn classify_transport_error(context: &str, err: reqwest::Error) -> PortError {
    let detail = format!("{context}: {err}");
    lody_telemetry::tracing::warn!(
        context = context,
        is_timeout = err.is_timeout(),
        is_connect = err.is_connect(),
        error = %detail,
        "backend transport request failed"
    );
    if err.is_timeout() {
        lody_ports::PortError::with_code(lody_ports::ErrorCode::Timeout, detail)
            .with_disposition(lody_ports::ErrorDisposition::Retryable {
                retry_after_ms: None,
            })
            .with_source(err)
    } else {
        lody_ports::PortError::retryable(detail, None).with_source(err)
    }
}

fn map_http_status_error(status: StatusCode, body: &str) -> PortError {
    classify_http_status_error("control plane", status, body, None)
}

pub fn discover_backend_profile(
    server_origin: &str,
    network: BackendNetworkPolicy,
) -> PortResult<BackendProfile> {
    let normalized = normalize_origin(server_origin)?;
    let client = build_http_client(&network)?;
    let url = format!("{normalized}{WELL_KNOWN_PATH}");
    let resp = client.get(&url).send().map_err(|e| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("discovery request failed: {e}"),
        )
    })?;
    let status = resp.status();
    let body = resp.text().unwrap_or_default();
    if !status.is_success() {
        return Err(map_http_status_error(status, &body));
    }
    let discovery: WellKnownDiscoveryDocument = serde_json::from_str(&body).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid discovery document: {e}"),
        )
    })?;
    if discovery.schema_version == 0
        || discovery.instance_id.trim().is_empty()
        || discovery.control_api_url.trim().is_empty()
        || discovery.auth_issuer_url.trim().is_empty()
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "discovery document missing required fields",
        ));
    }
    let profile_id = derive_profile_id(&normalized, &discovery.instance_id);
    Ok(BackendProfile {
        profile_id,
        server_origin: normalized,
        discovery,
        network,
    })
}

pub fn backend_profile_path(base_data_dir: &Path) -> PathBuf {
    base_data_dir.join("backend-profile.json")
}

pub fn save_backend_profile(base_data_dir: &Path, profile: &BackendProfile) -> PortResult<PathBuf> {
    fs::create_dir_all(base_data_dir)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let target = backend_profile_path(base_data_dir);
    let tmp = base_data_dir.join(format!("backend-profile.json.tmp.{}", std::process::id()));
    let encoded = serde_json::to_string_pretty(profile)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    fs::write(&tmp, encoded)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)),
            "backend.chmod_profile_tmp",
        );
    }
    fs::rename(&tmp, &target)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    Ok(target)
}

pub fn clear_backend_profile(base_data_dir: &Path) -> PortResult<bool> {
    let target = backend_profile_path(base_data_dir);
    if !target.exists() {
        return Ok(false);
    }
    fs::remove_file(&target)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    Ok(true)
}

pub struct HttpControlPlaneClient {
    server_origin: String,
    bearer_token: Option<String>,
    network: BackendNetworkPolicy,
}

impl HttpControlPlaneClient {
    pub fn new(server_origin: impl Into<String>) -> Self {
        Self {
            server_origin: server_origin.into().trim_end_matches('/').to_string(),
            bearer_token: None,
            network: BackendNetworkPolicy::default(),
        }
    }

    pub fn with_network(mut self, network: BackendNetworkPolicy) -> Self {
        self.network = network;
        self
    }

    pub fn with_bearer_token(mut self, token: Option<String>) -> Self {
        self.bearer_token = token;
        self
    }

    pub fn server_origin(&self) -> &str {
        &self.server_origin
    }

    fn post_json<Req: Serialize, Resp: DeserializeOwned>(
        &self,
        path: &str,
        body: &Req,
    ) -> PortResult<Resp> {
        let client = build_http_client(&self.network)?;
        let url = format!("{}{}", self.server_origin, path);
        let mut req = client.post(&url).json(body);
        if let Some(tok) = self
            .bearer_token
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            req = req.bearer_auth(tok);
        }
        let resp = req.send().map_err(|e| {
            let kind = if e.is_timeout() {
                PortErrorKind::Timeout
            } else {
                PortErrorKind::Unavailable
            };
            PortError::new(kind, format!("control plane request failed: {e}"))
        })?;
        let status = resp.status();
        let text = resp.text().unwrap_or_default();
        if !status.is_success() {
            return Err(map_http_status_error(status, &text));
        }
        serde_json::from_str::<Resp>(&text).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("control plane response decode error: {e}"),
            )
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RegisterMachineRequest<'a> {
    workspace_id: &'a WorkspaceId,
    machine_id: &'a MachineId,
}

#[derive(Deserialize)]
struct OkAck {
    #[serde(default)]
    ok: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MintSyncTokenRequest<'a> {
    workspace_id: &'a WorkspaceId,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VerifyHistoryReadRequest<'a> {
    workspace_id: &'a WorkspaceId,
    machine_id: &'a MachineId,
    session_id: &'a SessionId,
    request_token: &'a str,
}

#[derive(Deserialize)]
struct VerifyHistoryReadResponse {
    allowed: bool,
}

impl ControlPlanePort for HttpControlPlaneClient {
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        self.post_json("/v1/machines/verify-access", check)
    }

    fn register_machine(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<()> {
        let ack: OkAck = self.post_json(
            "/v1/machines/register",
            &RegisterMachineRequest {
                workspace_id,
                machine_id,
            },
        )?;
        if ack.ok {
            Ok(())
        } else {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "machine registration rejected",
            ))
        }
    }

    fn mint_streams_sync_token(&self, workspace_id: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        self.post_json(
            "/v1/streams/sync-token",
            &MintSyncTokenRequest { workspace_id },
        )
    }

    fn verify_session_history_read(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        session_id: &SessionId,
        request_token: &str,
    ) -> PortResult<bool> {
        let resp: VerifyHistoryReadResponse = self.post_json(
            "/v1/sessions/verify-history-read",
            &VerifyHistoryReadRequest {
                workspace_id,
                machine_id,
                session_id,
                request_token,
            },
        )?;
        Ok(resp.allowed)
    }
}

pub struct ConnectedBackend {
    profile: BackendProfile,
    control_plane: HttpControlPlaneClient,
}

impl ConnectedBackend {
    pub fn new(profile: BackendProfile) -> Self {
        let control_plane = HttpControlPlaneClient::new(profile.discovery.control_api_url.clone())
            .with_network(profile.network.clone());
        Self {
            profile,
            control_plane,
        }
    }

    pub fn with_bearer_token(mut self, token: Option<String>) -> Self {
        self.control_plane = self.control_plane.with_bearer_token(token);
        self
    }
}

impl EntitlementPort for ConnectedBackend {
    fn workspace_entitlement(&self, _workspace_id: &WorkspaceId) -> PortResult<EntitlementStatus> {
        Ok(EntitlementStatus::Active)
    }
}

impl BackendPort for ConnectedBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }

    fn control_plane(&self) -> &dyn ControlPlanePort {
        &self.control_plane
    }

    fn entitlement(&self) -> Option<&dyn EntitlementPort> {
        Some(self)
    }
}
