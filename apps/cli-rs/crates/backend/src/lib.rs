#![forbid(unsafe_code)]

pub mod cloud_attachments;
pub mod cloud_auth;
pub mod cloud_bridge;
pub mod cloud_config;
pub mod cloud_link;
mod cloud_monitor;
pub mod control_backend;
pub mod convex_auth;
pub mod convex_client;
pub mod e2ee_backend;
mod e2ee_ledger_read;
pub mod e2ee_machine_backend;
pub mod e2ee_machine_controller;
pub mod e2ee_mount_fsm;
pub mod e2ee_streams_rpc;
#[cfg(test)]
#[path = "../tests/support/fake_rooms.rs"]
mod fake_rooms;
mod github_catalog;
pub mod identity_restore;
pub mod loro_streams;
mod notifications;
pub mod roost_watchers;
pub mod rpc_streams_http;
pub mod server_clock;
pub mod sync_fsm;

pub use cloud_attachments::{
    CloudAttachmentClient, attach_cloud_uploader, is_text_previewable, resolve_file_mime_type,
};
pub use cloud_auth::{
    CloudAuthEndpoints, DaemonStartAuthPreflight, LogoutOutcome, MACHINE_PAIRING_TOKEN_PREFIX,
    StandaloneAuthOutcome, ValidateCliTokenOutcome, ValidatedUser,
    check_daemon_start_auth_preflight, exchange_machine_pairing_token_blocking,
    is_machine_pairing_credential, login_with_credential_blocking, logout_credentials,
    resolve_cloud_auth_endpoints, validate_cli_token_blocking, write_credentials_v3,
};
pub use cloud_bridge::{
    AuthRevokedHook, CloudSyncBridge, InMemoryCredentialReloader, PrepareManagedUpgradeHook,
    PreparedManagedUpgrade, ReadDaemonUpdateStatusHook, RecordUpgradePhaseHook,
    RemoteAutomationControlHook, WorkspaceOnlineHook, current_rust_daemon_platform,
};
pub use cloud_config::{
    CloudCredentials, CloudEnvConfig, CloudSessionConfig, ElectronSessionBootstrap,
    ExplicitCredentialRevocation, ExplicitRevocationReason, RejectedCredentialCleanupResult,
    bootstrap_credentials_from_electron_session_blocking, canonical_http_origin,
    clear_rejected_cloud_credentials, mint_in_memory_credentials_from_electron_session_blocking,
    read_cloud_credentials, validate_in_memory_cli_api_key_blocking,
};
pub use cloud_link::{
    AuthCell, AuthState, E2eeWorkspaceAccessProvider, SecretString, StreamBackoff, TokenSnapshot,
    WorkspaceCloudLink, WorkspaceStreamMode,
};
pub use control_backend::{
    ControlBackendPortAdapter, ConvexControlBackend, discover_server_profile,
    discover_server_profile_blocking, discover_server_profile_blocking_no_redirect,
};
pub use convex_auth::{
    BrokeredConvexAuth, ConvexAuthProvider, ConvexJwtBroker, HostAuthTokenSource,
    port_err_to_backend_err, with_convex_auth_retry,
};
pub use convex_client::{
    CloudCatalogDiscovery, E2eeDowngradeConflict, RemoteCatalogE2eeWorkspace,
    discover_cloud_catalog_with_e2ee_blocking,
};
pub use e2ee_backend::{ConvexE2eeBackend, ConvexE2eeBackendConfig, DeviceCredentialResolver};
pub use e2ee_machine_backend::{
    E2eeContentTokenReply, E2eeDeviceAccessArgs, E2eeMachineBackend, E2eeMachineBackendConfig,
    E2eeWorkspaceEntitlementReply, EncryptedAttachmentUploadReceipt, MachineSharingCommitReply,
    MachineSharingCommitRequest, MachineSharingReadResult, MachineSharingVersionHint,
};
pub use e2ee_machine_controller::{
    ControllerCustodyMode, E2eeKeyringBridgePort, E2eeMachineControllerConfig,
    E2eeMachineLifecycleController, E2eePendingWipeRecord, E2eePluginCustodyHook,
    E2eeRemovedTombstone, E2eeWipeFencePort, LocalFsE2eeWipeFence, NoopE2eeKeyringBridge,
    PairingConfirmation, PairingEvent, VerifiedWorkspaceLedgerSnapshot, is_loopback_http_url_str,
    validate_discovered_pairing_profile_transport, validate_offer_endpoints_against_profile,
    validate_pairing_origin_transport,
};
pub use e2ee_mount_fsm::{
    E2eeMountEffect, E2eeMountEvent, E2eeWorkspaceMountState, transition as transition_e2ee_mount,
};
pub use e2ee_streams_rpc::{
    E2eeInboundRpcFrame, E2eeOutboundRpcResponse, E2eeRpcEnvelope, E2eeRpcLiveMode,
    E2eeRpcRequestHandler, E2eeRpcTokenSource, E2eeStreamsRpcTransport, MonotonicStreamCursor,
    WorkspaceAccessRpcTokenSource, e2ee_rpc_req_stream_id, e2ee_rpc_req_stream_url,
    e2ee_rpc_res_stream_id, e2ee_rpc_res_stream_url, validate_e2ee_rpc_stream_url,
};
pub use identity_restore::{
    CLI_EXIT_CODE_AUTH_FAILURE, CLI_EXIT_CODE_RETRYABLE_STARTUP,
    MACHINE_IDENTITY_RESTORE_INTENT_FILE, MachineIdentityRestoreError,
    MachineIdentityRestoreIntent, apply_pending_machine_identity_restore,
    cancel_prepared_machine_identity_restore, prepare_machine_identity_restore,
};
pub use lody_core::ServerProfile;
pub use lody_core::profile::{
    clear_server_profile, load_server_bearer_token, load_server_bearer_token_for_flat_layout,
    load_server_profile, save_server_profile,
};
pub use rpc_streams_http::ReqwestRpcStreamsHttp;
pub use sync_fsm::{CloudSyncEffect, CloudSyncMachine, CloudSyncPhase};

use lody_ports::{BackendNetworkPolicy, PortError, PortErrorKind, PortResult};
use reqwest::StatusCode;
use reqwest::blocking::Client;
use std::time::Duration;

const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 20_000;

pub(crate) fn build_http_client(network: &BackendNetworkPolicy) -> PortResult<Client> {
    build_http_client_with_redirect(network, true)
}

pub(crate) fn build_http_client_with_redirect(
    network: &BackendNetworkPolicy,
    follow_redirects: bool,
) -> PortResult<Client> {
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
    if !follow_redirects {
        builder = builder.redirect(reqwest::redirect::Policy::none());
    }
    builder = builder.proxy(convex_client::build_http_proxy(network)?);
    for cert in convex_client::load_custom_ca_certificates(network)? {
        builder = builder.add_root_certificate(cert);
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
