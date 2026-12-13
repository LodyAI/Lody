#![forbid(unsafe_code)]

pub mod cloud_bridge;
pub mod cloud_config;
pub mod cloud_link;
mod cloud_monitor;
pub mod control_backend;
pub mod convex_client;
pub mod e2ee_backend;
pub mod loro_streams;
pub mod machine_pairing;
pub mod roost_transport;
pub mod sync_fsm;

pub use cloud_bridge::CloudSyncBridge;
pub use cloud_config::CloudEnvConfig;
pub use cloud_link::{
    AuthCell, AuthState, SecretString, SharedBearerToken, StreamBackoff, TokenSnapshot,
    WorkspaceCloudLink, shared_bearer_token,
};
pub use control_backend::{
    ControlBackendPortAdapter, ConvexControlBackend, discover_server_profile,
    discover_server_profile_blocking,
};
pub use convex_client::{CatalogModeConflict, CloudCatalogDiscovery, DiscoveredEncryptedWorkspace};
pub use e2ee_backend::{ConvexE2eeBackend, ConvexE2eeBackendConfig, DeviceCredentialResolver};
pub use lody_core::ServerProfile;
pub use lody_core::profile::{
    clear_server_profile, load_server_bearer_token, load_server_profile, save_server_profile,
};
pub use machine_pairing::{
    MachinePairingError, MachinePairingFatalKind, check_terminal_pairing_status,
};
pub use sync_fsm::{CloudSyncEffect, CloudSyncMachine, CloudSyncPhase};

use lody_ports::{BackendNetworkPolicy, PortError, PortErrorKind, PortResult};
use reqwest::StatusCode;
use reqwest::blocking::Client;
use std::fs;
use std::time::Duration;

const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 20_000;

pub(crate) fn build_http_client(network: &BackendNetworkPolicy) -> PortResult<Client> {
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

pub const MAX_RETRY_AFTER_MS: u64 = 300_000;

pub(crate) fn parse_retry_after_ms(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let raw = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)?;
    raw.parse::<u64>()
        .ok()
        .map(|secs| secs.saturating_mul(1000).min(MAX_RETRY_AFTER_MS))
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
        401 => lody_ports::PortError::with_code(lody_ports::ErrorCode::Unauthorized, detail),
        403 => lody_ports::PortError::with_code(lody_ports::ErrorCode::Forbidden, detail),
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
