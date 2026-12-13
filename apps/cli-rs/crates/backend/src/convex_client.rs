use crate::cloud_config::CloudSessionConfig;
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use lody_core::{E2eeDiscoveredWorkspace, E2eeWorkspaceAdmissionDescriptor};
use lody_ports::{
    BackendNetworkPolicy, ErrorCode, PortError, PortErrorKind, PortResult, RemoteCatalogBootstrap,
    RemoteCatalogWorkspace, WorkspaceId,
};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineRegistrationResponse {
    success: bool,
    existing: bool,
    shared_with_team: bool,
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
    let msg = status
        .filter(|status| *status != 200)
        .map(|status| format!("{context} HTTP {status}: {reason}"))
        .unwrap_or_else(|| {
            if env.error_message.is_some() {
                reason.clone()
            } else {
                format!("{context} rejected")
            }
        });
    if let Some(code) = extract_convex_error_code(env)
        && let Some(err) = classify_structured_convex_code(code, &msg)
    {
        return err;
    }
    if let Some(status_u16) = status
        && status_u16 != 200
        && let Ok(status) = StatusCode::from_u16(status_u16)
    {
        return classify_http_status_error(context, status, &reason, retry_after_ms);
    }
    let lower = reason.to_ascii_lowercase();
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
    build_async_http_client_with_redirect(network, request_timeout, true)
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

/// Unverified encrypted workspace candidate returned by cloud catalog discovery.
///
/// Advisory discovery metadata only: never grants ledger admission, trust, read access,
/// or execution authority.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredEncryptedWorkspace {
    pub workspace_id: String,
    pub name: String,
    pub slug: String,
    pub role: String,
    pub genesis_hash: String,
    pub crypto_org_id: String,
    pub activation: Option<String>,
    pub has_local_binding: bool,
}

/// Conflict detected between a server workspace listing and retained local records.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogModeConflict {
    pub workspace_id: String,
    pub reason: String,
}

/// Complete cloud catalog discovery result separating safe plaintext mounts from
/// unverified E2EE pairing candidates and local-vs-server mode conflicts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloudCatalogDiscovery {
    pub bootstrap: RemoteCatalogBootstrap,
    pub encrypted_workspaces: Vec<DiscoveredEncryptedWorkspace>,
    pub conflicts: Vec<CatalogModeConflict>,
}

pub(crate) fn is_lower_hex_exact(raw: &str, byte_len: usize) -> bool {
    raw.len() == byte_len * 2
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Parses and validates `e2eeWorkspaces:describe` strictly according to `cloud-e2ee-workspaces.ts`.
pub(crate) fn parse_workspace_admission_descriptor(
    expected_workspace_id: &str,
    val: Value,
) -> PortResult<E2eeWorkspaceAdmissionDescriptor> {
    let Some(obj) = val.as_object() else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_mode_unavailable: describe payload must be an object",
        ));
    };
    if obj.get("workspaceId").and_then(Value::as_str) != Some(expected_workspace_id) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_mode_unavailable: workspaceId mismatch",
        ));
    }
    if let Some(admission) = obj.get("admission") {
        let forbidden_present = [
            "contentMode",
            "contentModeVersion",
            "genesisHash",
            "cryptoOrgId",
            "activation",
        ]
        .iter()
        .any(|key| obj.contains_key(*key));
        if admission.as_str() == Some("legacy-unclassified") && !forbidden_present {
            return Ok(E2eeWorkspaceAdmissionDescriptor::LegacyUnclassified {
                workspace_id: WorkspaceId(expected_workspace_id.to_string()),
            });
        }
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_mode_unavailable: invalid legacy admission descriptor",
        ));
    }

    let version_val = obj.get("contentModeVersion");
    if let Some(ver) = version_val.and_then(Value::as_u64)
        && ver > 1
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_client_upgrade_required: unsupported contentModeVersion",
        ));
    }
    if version_val.and_then(Value::as_u64) != Some(1) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_mode_unavailable: invalid contentModeVersion",
        ));
    }

    let Some(mode) = obj.get("contentMode").and_then(Value::as_str) else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_mode_unavailable: missing contentMode",
        ));
    };
    match mode {
        "plaintext" => {
            if obj.contains_key("genesisHash")
                || obj.contains_key("cryptoOrgId")
                || obj.contains_key("activation")
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_workspace_mode_unavailable: plaintext descriptor must not carry crypto fields",
                ));
            }
            Ok(E2eeWorkspaceAdmissionDescriptor::Plaintext {
                workspace_id: WorkspaceId(expected_workspace_id.to_string()),
            })
        }
        "e2ee" => {
            if let Some(activation) = obj.get("activation").and_then(Value::as_str)
                && activation != "control-only"
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_client_upgrade_required: unsupported e2ee activation",
                ));
            }
            if obj.get("activation").and_then(Value::as_str) != Some("control-only") {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_workspace_mode_unavailable: missing control-only activation",
                ));
            }
            let Some(genesis_hash) = obj.get("genesisHash").and_then(Value::as_str) else {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_workspace_mode_unavailable: missing genesisHash",
                ));
            };
            if !is_lower_hex_exact(genesis_hash, 32) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_workspace_mode_unavailable: invalid genesisHash",
                ));
            }
            let Some(crypto_org_id) = obj.get("cryptoOrgId").and_then(Value::as_str) else {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_workspace_mode_unavailable: missing cryptoOrgId",
                ));
            };
            if crypto_org_id != genesis_hash {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_workspace_mode_unavailable: cryptoOrgId mismatch",
                ));
            }
            Ok(E2eeWorkspaceAdmissionDescriptor::Encrypted {
                workspace_id: WorkspaceId(expected_workspace_id.to_string()),
                crypto_org_id: crypto_org_id.to_string(),
                genesis_hash: genesis_hash.to_string(),
                activation: "control-only".to_string(),
            })
        }
        _ => Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_mode_unavailable: unknown contentMode",
        )),
    }
}

/// Parses and validates `e2eeMembers:workspaces` matching `cloud-api/src/e2ee-members.ts`.
pub(crate) fn parse_e2ee_member_workspaces(val: Value) -> PortResult<Vec<E2eeDiscoveredWorkspace>> {
    let Some(items) = val.as_array() else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "e2eeMembers:workspaces returned non-array response",
        ));
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(obj) = item.as_object() else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "e2eeMembers:workspaces item must be an object",
            ));
        };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "e2eeMembers:workspaces item missing id",
                )
            })?
            .to_string();
        let mode = obj.get("contentMode").and_then(Value::as_str).unwrap_or("");
        let version = obj.get("contentModeVersion").and_then(Value::as_u64);
        if version.is_some_and(|v| v > 1) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_client_upgrade_required: unsupported e2eeMembers contentModeVersion",
            ));
        }
        if mode != "e2ee" || version != Some(1) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("e2eeMembers:workspaces item '{id}' has invalid encrypted descriptor"),
            ));
        }
        let genesis_hash = obj
            .get("genesisHash")
            .and_then(Value::as_str)
            .filter(|s| is_lower_hex_exact(s, 32))
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Forbidden,
                    format!("e2eeMembers:workspaces item '{id}' has invalid genesisHash"),
                )
            })?
            .to_string();
        let crypto_org_id = obj
            .get("cryptoOrgId")
            .and_then(Value::as_str)
            .filter(|s| *s == genesis_hash)
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Forbidden,
                    format!("e2eeMembers:workspaces item '{id}' has mismatched cryptoOrgId"),
                )
            })?
            .to_string();
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id.as_str())
            .to_string();
        let slug = obj
            .get("slug")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id.as_str())
            .to_string();
        let role = obj
            .get("role")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("member")
            .to_string();
        let membership_id = obj
            .get("membershipId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| is_lower_hex_exact(s, 16))
            .map(ToOwned::to_owned);
        out.push(E2eeDiscoveredWorkspace {
            workspace_id: WorkspaceId(id),
            name,
            slug,
            content_mode: "e2ee".to_string(),
            content_mode_version: 1,
            crypto_org_id,
            genesis_hash,
            membership_id,
            role,
        });
    }
    Ok(out)
}

pub fn discover_cloud_catalog_blocking(
    cfg: &CloudSessionConfig,
) -> PortResult<RemoteCatalogBootstrap> {
    discover_cloud_catalog_with_e2ee_blocking(cfg).map(|discovery| discovery.bootstrap)
}

pub(crate) fn discover_cloud_catalog_blocking_for_data_dir(
    cfg: &CloudSessionConfig,
    data_dir: &Path,
    machine_id: &str,
) -> PortResult<RemoteCatalogBootstrap> {
    discover_cloud_catalog_with_e2ee_blocking_for_data_dir(cfg, data_dir, machine_id)
        .map(|discovery| discovery.bootstrap)
}

/// Discovers both plaintext workspace mounts and unverified E2EE workspace candidates
/// (including when local `binding.json` is absent) while keeping plaintext mounts strictly isolated.
pub fn discover_cloud_catalog_with_e2ee_blocking(
    cfg: &CloudSessionConfig,
) -> PortResult<CloudCatalogDiscovery> {
    discover_cloud_catalog_blocking_with_local_e2ee(cfg, None)
}

/// Data-directory-aware variant of [`discover_cloud_catalog_with_e2ee_blocking`] that
/// cross-checks retained local `binding.json` and workspace catalogs for conflicts.
pub fn discover_cloud_catalog_with_e2ee_blocking_for_data_dir(
    cfg: &CloudSessionConfig,
    data_dir: &Path,
    machine_id: &str,
) -> PortResult<CloudCatalogDiscovery> {
    discover_cloud_catalog_blocking_with_local_e2ee(cfg, Some((data_dir, machine_id)))
}

fn build_convex_rpc_url(base_url: &str, kind: &str) -> String {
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

enum LocalBindingStatus {
    Missing,
    InvalidId,
    Unreadable(String),
    Bound { genesis_hash: String },
}

fn inspect_local_binding(retained_root: Option<&Path>, workspace_id: &str) -> LocalBindingStatus {
    let Some(root) = retained_root else {
        return LocalBindingStatus::Missing;
    };
    if !(1..=128).contains(&workspace_id.len())
        || !workspace_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return LocalBindingStatus::InvalidId;
    }
    let path = root.join(workspace_id).join("binding.json");
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return LocalBindingStatus::Missing;
        }
        Err(err) => {
            return LocalBindingStatus::Unreadable(format!("binding.json metadata error: {err}"));
        }
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 18_000 {
        return LocalBindingStatus::Unreadable(
            "binding.json is not a valid bounded regular file".to_string(),
        );
    }
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) => {
            return LocalBindingStatus::Unreadable(format!("binding.json read error: {err}"));
        }
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return LocalBindingStatus::Unreadable("binding.json is not valid JSON".to_string());
    };
    let Some(genesis) = val
        .get("genesisHash")
        .and_then(Value::as_str)
        .filter(|g| is_lower_hex_exact(g, 32))
    else {
        return LocalBindingStatus::Unreadable(
            "binding.json missing valid 64-hex genesisHash".to_string(),
        );
    };
    LocalBindingStatus::Bound {
        genesis_hash: genesis.to_string(),
    }
}

struct ParsedServerE2eeCandidate {
    genesis_hash: String,
    crypto_org_id: String,
    activation: Option<String>,
}

fn parse_server_e2ee_candidate(
    workspace: &WorkspaceListItem,
) -> Result<Option<ParsedServerE2eeCandidate>, String> {
    let fields = &workspace.metadata;
    let Some(mode) = fields.get("contentMode").and_then(Value::as_str) else {
        return Ok(None);
    };
    if mode != "e2ee" {
        return Ok(None);
    }
    if let Some(version_val) = fields.get("contentModeVersion") {
        let Some(ver) = version_val.as_u64() else {
            return Err("invalid e2ee contentModeVersion".to_string());
        };
        if ver > 1 {
            return Err("unsupported e2ee contentModeVersion > 1".to_string());
        }
        if ver != 1 {
            return Err("invalid e2ee contentModeVersion".to_string());
        }
    }
    let Some(genesis_hash) = fields.get("genesisHash").and_then(Value::as_str) else {
        return Err("e2ee workspace listing missing genesisHash".to_string());
    };
    if !is_lower_hex_exact(genesis_hash, 32) {
        return Err("e2ee workspace listing has invalid genesisHash".to_string());
    }
    let crypto_org_id = match fields.get("cryptoOrgId") {
        None | Some(Value::Null) => genesis_hash.to_string(),
        Some(Value::String(id)) if id == genesis_hash => id.clone(),
        Some(_) => return Err("e2ee workspace listing cryptoOrgId mismatch".to_string()),
    };
    let activation = match fields.get("activation") {
        None | Some(Value::Null) => None,
        Some(Value::String(act)) if act == "control-only" => Some(act.clone()),
        Some(_) => return Err("unsupported e2ee workspace activation".to_string()),
    };
    Ok(Some(ParsedServerE2eeCandidate {
        genesis_hash: genesis_hash.to_string(),
        crypto_org_id,
        activation,
    }))
}

fn discover_cloud_catalog_blocking_with_local_e2ee(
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
        return Err(PortError::auth_revoked("cloud cli token is not valid"));
    }
    let user_id = parsed
        .user_id
        .or_else(|| cfg.credentials.user_id.clone())
        .unwrap_or_else(|| "cloud-user".to_string());
    let local_catalog_state = if let Some((data_dir, machine_id)) = local_context {
        let state = local_e2ee_catalog_state(data_dir, &user_id, machine_id);
        if state.unavailable {
            return Err(PortError::retryable(
                "local encrypted workspace catalog is unavailable; keeping cached workspaces",
                None,
            ));
        }
        state
    } else {
        LocalCatalogState::default()
    };
    let retained_dir = local_context.map(|(data_dir, _)| {
        use sha2::{Digest, Sha256};
        data_dir
            .join("e2ee")
            .join(hex::encode(Sha256::digest(user_id.as_bytes())))
    });

    let mut plaintext_workspaces = Vec::new();
    let mut encrypted_workspaces = Vec::new();
    let mut conflicts = Vec::new();

    for workspace in parsed.workspaces {
        let binding_status = inspect_local_binding(retained_dir.as_deref(), &workspace.id);
        let e2ee_catalog_entry = local_catalog_state.e2ee_entries.get(&workspace.id);
        let in_ordinary_plaintext = local_catalog_state
            .ordinary_plaintext_ids
            .contains(&workspace.id);
        let has_local_e2ee_binding =
            e2ee_catalog_entry.is_some() || !matches!(binding_status, LocalBindingStatus::Missing);

        let fields = &workspace.metadata;
        let mode = fields.get("contentMode");
        let version = fields.get("contentModeVersion");
        let ordinary = match mode {
            None => retained_dir.is_some() && version.is_none(),
            Some(value) => value == "plaintext" && version.is_none_or(|v| v == 1),
        };
        let has_genesis_binding = fields.contains_key("genesisHash");
        let supports_plaintext_mount = ordinary
            && !has_genesis_binding
            && !fields.contains_key("cryptoOrgId")
            && !fields.contains_key("activation")
            && !has_local_e2ee_binding;

        if supports_plaintext_mount {
            plaintext_workspaces.push(RemoteCatalogWorkspace {
                slug: workspace.slug.unwrap_or_else(|| workspace.id.clone()),
                role: workspace.role.unwrap_or_else(|| "member".to_string()),
                name: if workspace.name.trim().is_empty() {
                    workspace.id.clone()
                } else {
                    workspace.name
                },
                workspace_id: workspace.id,
            });
            continue;
        }

        lody_telemetry::tracing::warn!(
            workspace_id = %workspace.id,
            content_mode = mode.and_then(|v| v.as_str()).unwrap_or("missing"),
            has_genesis_hash = has_genesis_binding,
            has_local_e2ee_binding,
            "skipping workspace that is not safe for plaintext cloud mount"
        );

        let parsed_e2ee = parse_server_e2ee_candidate(&workspace);
        if let Some(conflict_reason) = detect_catalog_conflict(
            &binding_status,
            e2ee_catalog_entry,
            in_ordinary_plaintext,
            &parsed_e2ee,
        ) {
            conflicts.push(CatalogModeConflict {
                workspace_id: workspace.id,
                reason: conflict_reason,
            });
            continue;
        }

        if let Ok(Some(cand)) = parsed_e2ee {
            encrypted_workspaces.push(DiscoveredEncryptedWorkspace {
                slug: workspace.slug.unwrap_or_else(|| workspace.id.clone()),
                role: workspace.role.unwrap_or_else(|| "member".to_string()),
                name: if workspace.name.trim().is_empty() {
                    workspace.id.clone()
                } else {
                    workspace.name
                },
                workspace_id: workspace.id,
                genesis_hash: cand.genesis_hash,
                crypto_org_id: cand.crypto_org_id,
                activation: cand.activation,
                has_local_binding: matches!(binding_status, LocalBindingStatus::Bound { .. }),
            });
        }
    }

    Ok(CloudCatalogDiscovery {
        bootstrap: RemoteCatalogBootstrap {
            user_id,
            machine_name: cfg.credentials.machine_name.clone(),
            workspaces: plaintext_workspaces,
        },
        encrypted_workspaces,
        conflicts,
    })
}

fn detect_catalog_conflict(
    binding_status: &LocalBindingStatus,
    e2ee_catalog_entry: Option<&Option<String>>,
    in_ordinary_plaintext: bool,
    parsed_e2ee: &Result<Option<ParsedServerE2eeCandidate>, String>,
) -> Option<String> {
    match binding_status {
        LocalBindingStatus::Bound { genesis_hash } => match parsed_e2ee {
            Ok(Some(cand)) if cand.genesis_hash == *genesis_hash => {}
            Ok(Some(cand)) => {
                return Some(format!(
                    "local binding.json genesisHash ({genesis_hash}) disagrees with server genesisHash ({})",
                    cand.genesis_hash
                ));
            }
            Ok(None) => {
                return Some(
                    "local binding.json marks workspace encrypted, but server listing omitted encrypted descriptor"
                        .to_string(),
                );
            }
            Err(err) => {
                return Some(format!(
                    "local binding.json active while server descriptor invalid: {err}"
                ));
            }
        },
        LocalBindingStatus::Unreadable(reason) => {
            if !matches!(parsed_e2ee, Ok(Some(_))) {
                return Some(format!(
                    "local binding.json unreadable ({reason}) and server listing is not encrypted"
                ));
            }
        }
        LocalBindingStatus::Missing | LocalBindingStatus::InvalidId => {}
    }

    if let Some(opt_catalog_genesis) = e2ee_catalog_entry {
        match parsed_e2ee {
            Ok(Some(cand)) => {
                if let Some(cat_gid) = opt_catalog_genesis
                    && *cat_gid != cand.genesis_hash
                {
                    return Some(format!(
                        "workspace-catalog.json.e2ee genesisHash ({cat_gid}) disagrees with server genesisHash ({})",
                        cand.genesis_hash
                    ));
                }
            }
            Ok(None) => {
                return Some(
                    "workspace-catalog.json.e2ee marks workspace encrypted, but server listing is not encrypted"
                        .to_string(),
                );
            }
            Err(err) => {
                return Some(format!(
                    "workspace-catalog.json.e2ee present while server descriptor invalid: {err}"
                ));
            }
        }
    }

    if in_ordinary_plaintext && matches!(parsed_e2ee, Ok(Some(_)) | Err(_)) {
        return Some(
            "workspace-catalog.json caches workspace as plaintext while server advertises encrypted state"
                .to_string(),
        );
    }

    if let Err(err) = parsed_e2ee {
        return Some(err.clone());
    }

    None
}

#[derive(Default)]
struct LocalCatalogState {
    e2ee_entries: BTreeMap<String, Option<String>>,
    ordinary_plaintext_ids: BTreeSet<String>,
    unavailable: bool,
}

fn local_e2ee_catalog_state(data_dir: &Path, user_id: &str, machine_id: &str) -> LocalCatalogState {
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

    let mut state = LocalCatalogState::default();
    if expected_identity_matches
        && let Some(workspaces) = ordinary
            .as_ref()
            .and_then(|cat| cat.get("workspaces"))
            .and_then(Value::as_array)
    {
        for workspace in workspaces {
            let Some(ws_id) = workspace.get("workspaceId").and_then(Value::as_str) else {
                continue;
            };
            let is_missing =
                workspace.get("state").and_then(Value::as_str) == Some("remote_missing");
            let is_plaintext =
                workspace.get("contentMode").and_then(Value::as_str) == Some("plaintext");
            let has_crypto = workspace.get("genesisHash").is_some_and(|v| !v.is_null())
                || ["e2eeBinding", "e2ee", "encryption"]
                    .iter()
                    .any(|key| workspace.get(*key).is_some_and(|v| !v.is_null()));
            if !is_missing && is_plaintext && !has_crypto {
                state.ordinary_plaintext_ids.insert(ws_id.to_string());
            }
        }
    }

    let encrypted_path = data_dir.join("workspace-catalog.json.e2ee");
    let invalid_path = data_dir.join("workspace-catalog.json.e2ee-invalid");
    match fs::read_to_string(&encrypted_path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(catalog)
                if catalog.pointer("/identity/userId").and_then(Value::as_str) == Some(user_id)
                    && catalog
                        .pointer("/machine/machineId")
                        .and_then(Value::as_str)
                        == Some(machine_id) =>
            {
                for workspace in catalog
                    .get("workspaces")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let is_e2ee = workspace.get("contentMode").and_then(Value::as_str)
                        == Some("e2ee")
                        || workspace
                            .get("genesisHash")
                            .and_then(Value::as_str)
                            .is_some_and(|hash| !hash.trim().is_empty());
                    if !is_e2ee {
                        continue;
                    }
                    if let Some(id) = workspace.get("workspaceId").and_then(Value::as_str) {
                        let genesis = workspace
                            .get("genesisHash")
                            .and_then(Value::as_str)
                            .filter(|g| is_lower_hex_exact(g, 32))
                            .map(ToOwned::to_owned);
                        state.e2ee_entries.insert(id.to_string(), genesis);
                    }
                }
            }
            Ok(_) => {}
            Err(error) if expected_identity_matches => {
                lody_telemetry::tracing::warn!(
                    error = %error,
                    "bound encrypted workspace catalog is malformed; retaining cached catalog"
                );
                state.unavailable = true;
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
            state.unavailable = true;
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
                state.unavailable = true;
            }
            Ok(_) => {}
            Err(error) if expected_identity_matches => {
                lody_telemetry::tracing::warn!(
                    error = %error,
                    "bound encrypted workspace invalid marker is malformed; retaining cached catalog"
                );
                state.unavailable = true;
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
            state.unavailable = true;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            lody_telemetry::tracing::debug!(
                error = %err,
                "ignoring unreadable encrypted workspace invalid marker without matching account and machine identity"
            );
        }
    }
    state
}

#[cfg(test)]
fn local_e2ee_workspace_ids(
    data_dir: &Path,
    user_id: &str,
    machine_id: &str,
) -> (BTreeSet<String>, bool) {
    let state = local_e2ee_catalog_state(data_dir, user_id, machine_id);
    (state.e2ee_entries.into_keys().collect(), state.unavailable)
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

    async fn call_convex_inner(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        bearer: Option<&str>,
    ) -> PortResult<Value> {
        let url = build_convex_rpc_url(&self.cfg.convex_base_url, kind);
        let context = format!("convex {kind} {path}");
        let trimmed_bearer = bearer.map(str::trim).filter(|s| !s.is_empty());
        let mut req = self.http.post(&url).json(&json!({
            "path": path,
            "args": args,
            "format": "json",
        }));
        if let Some(tok) = trimmed_bearer {
            req = req.bearer_auth(tok);
        }
        let resp = req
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
            if let Some(btok) = trimmed_bearer {
                body = body.replace(btok, "[redacted]");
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

    pub(crate) async fn call_convex(
        &self,
        kind: &str,
        path: &str,
        args: Value,
    ) -> PortResult<Value> {
        self.call_convex_inner(kind, path, args, None).await
    }

    pub(crate) async fn call_convex_with_bearer(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        bearer: Option<&str>,
    ) -> PortResult<Value> {
        self.call_convex_inner(kind, path, args, bearer).await
    }

    pub(crate) async fn list_e2ee_workspaces_with_bearer(
        &self,
        bearer_token: &str,
    ) -> PortResult<Vec<E2eeDiscoveredWorkspace>> {
        let val = self
            .call_convex_with_bearer(
                "query",
                "e2eeMembers:workspaces",
                json!({}),
                Some(bearer_token),
            )
            .await?;
        parse_e2ee_member_workspaces(val)
    }

    pub(crate) async fn describe_workspace_admission_with_bearer(
        &self,
        bearer_token: &str,
        workspace_id: &str,
    ) -> PortResult<E2eeWorkspaceAdmissionDescriptor> {
        let val = self
            .call_convex_with_bearer(
                "query",
                "e2eeWorkspaces:describe",
                json!({ "workspaceId": workspace_id }),
                Some(bearer_token),
            )
            .await?;
        parse_workspace_admission_descriptor(workspace_id, val)
    }

    pub async fn fetch_server_time_ms(&self) -> Option<u64> {
        let url = build_convex_rpc_url(&self.cfg.api_base_url, "time");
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
        _machine_name: &str,
        _os: &str,
        _cli_version: &str,
    ) -> PortResult<()> {
        let value = self
            .call_convex(
                "mutation",
                "machines:upsertMachineRegistrationFromCliToken",
                json!({
                    "cliToken": self.cfg.credentials.token,
                    "workspaceId": workspace_id,
                    "machineId": machine_id,
                }),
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

    pub async fn fetch_loro_streams_token(
        &self,
        workspace_id: &str,
        machine_id: &str,
    ) -> PortResult<LoroStreamsAuthToken> {
        self.fetch_loro_streams_token_with_bearer(workspace_id, machine_id, None)
            .await
    }

    pub async fn fetch_loro_streams_token_with_bearer(
        &self,
        workspace_id: &str,
        _machine_id: &str,
        bearer: Option<&str>,
    ) -> PortResult<LoroStreamsAuthToken> {
        let token = bearer
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| self.cfg.credentials.token.trim());
        let url = format!("{}/api/loro-streams/token", self.cfg.auth_base_url);
        let resp = self
            .http
            .post(&url)
            .bearer_auth(token)
            .json(&json!({
                "workspaceId": workspace_id,
            }))
            .send()
            .await
            .map_err(|e| classify_transport_error("loro-streams token request failed", e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let retry_after = parse_retry_after_ms(resp.headers());
            let mut body = resp.text().await.unwrap_or_default();
            if !token.is_empty() {
                body = body.replace(token, "[redacted]");
            }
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
        use crate::{CloudEnvConfig, CloudSyncBridge, ConvexControlBackend};
        use axum::extract::State;
        use axum::http::Uri;
        use axum::routing::post;
        use axum::{Json, Router};
        use lody_core::{LodyControlBackend as _, ServerProfile};
        use lody_ports::{
            BackendPort as _, ControlPlanePort as _, MachineId, RemoteSyncBridge as _,
            VirtualClock, WorkspaceId,
        };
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
    fn parse_describe_and_member_workspaces_enforce_v1_invariants() {
        let gid = "ab".repeat(32);
        let mid = "cd".repeat(16);

        let desc = parse_workspace_admission_descriptor(
            "ws-1",
            json!({
                "workspaceId": "ws-1",
                "contentMode": "e2ee",
                "contentModeVersion": 1,
                "cryptoOrgId": gid,
                "genesisHash": gid,
                "activation": "control-only"
            }),
        )
        .expect("valid encrypted describe");
        assert!(matches!(
            desc,
            E2eeWorkspaceAdmissionDescriptor::Encrypted { .. }
        ));

        let plain = parse_workspace_admission_descriptor(
            "ws-2",
            json!({
                "workspaceId": "ws-2",
                "contentMode": "plaintext",
                "contentModeVersion": 1
            }),
        )
        .expect("valid plaintext describe");
        assert!(matches!(
            plain,
            E2eeWorkspaceAdmissionDescriptor::Plaintext { .. }
        ));

        let legacy = parse_workspace_admission_descriptor(
            "ws-3",
            json!({
                "workspaceId": "ws-3",
                "admission": "legacy-unclassified"
            }),
        )
        .expect("valid legacy describe");
        assert!(matches!(
            legacy,
            E2eeWorkspaceAdmissionDescriptor::LegacyUnclassified { .. }
        ));

        for bad in [
            json!({ "workspaceId": "other", "contentMode": "plaintext", "contentModeVersion": 1 }),
            json!({ "workspaceId": "ws-1", "contentMode": "e2ee", "contentModeVersion": 2, "cryptoOrgId": gid, "genesisHash": gid, "activation": "control-only" }),
            json!({ "workspaceId": "ws-1", "contentMode": "e2ee", "contentModeVersion": 1, "cryptoOrgId": "00".repeat(32), "genesisHash": gid, "activation": "control-only" }),
            json!({ "workspaceId": "ws-1", "contentMode": "plaintext", "contentModeVersion": 1, "genesisHash": gid }),
            json!({ "workspaceId": "ws-1", "admission": "legacy-unclassified", "contentMode": "plaintext" }),
        ] {
            assert!(
                parse_workspace_admission_descriptor("ws-1", bad).is_err(),
                "invalid describe payload must fail closed"
            );
        }

        let members = parse_e2ee_member_workspaces(json!([
            {
                "id": "ws-e2ee-1",
                "name": "Alpha",
                "slug": "alpha",
                "contentMode": "e2ee",
                "contentModeVersion": 1,
                "cryptoOrgId": gid,
                "genesisHash": gid,
                "membershipId": mid,
                "role": "owner"
            },
            {
                "id": "ws-e2ee-bad-mid",
                "name": "Beta",
                "slug": "beta",
                "contentMode": "e2ee",
                "contentModeVersion": 1,
                "cryptoOrgId": gid,
                "genesisHash": gid,
                "membershipId": "not-hex",
                "role": "member"
            }
        ]))
        .expect("parse valid member workspaces");
        assert_eq!(members.len(), 2);
        assert_eq!(members[0].membership_id.as_deref(), Some(mid.as_str()));
        assert_eq!(members[1].membership_id, None);
    }

    #[test]
    fn discover_cloud_catalog_with_e2ee_discovers_missing_binding_and_flags_conflicts() {
        use sha2::{Digest, Sha256};
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let gid_unpaired = "11".repeat(32);
        let gid_matched = "22".repeat(32);
        let gid_mismatch = "33".repeat(32);
        let gid_mismatch_local = "44".repeat(32);
        let gid_plain_conflict = "55".repeat(32);
        let gid_cat_conflict = "66".repeat(32);
        let gid_cat_local = "77".repeat(32);

        let payload = json!({
            "status": "success",
            "value": {
                "valid": true,
                "userId": "user_pair_1",
                "workspaces": [
                    {
                        "id": "ws_plain",
                        "name": "Plain",
                        "slug": "plain",
                        "role": "owner",
                        "contentMode": "plaintext",
                        "contentModeVersion": 1
                    },
                    {
                        "id": "ws_unpaired_e2ee",
                        "name": "Unpaired E2EE",
                        "slug": "unpaired-e2ee",
                        "role": "owner",
                        "contentMode": "e2ee",
                        "contentModeVersion": 1,
                        "cryptoOrgId": gid_unpaired,
                        "genesisHash": gid_unpaired,
                        "activation": "control-only"
                    },
                    {
                        "id": "ws_bound_match",
                        "name": "Matched E2EE",
                        "slug": "bound-match",
                        "role": "member",
                        "contentMode": "e2ee",
                        "contentModeVersion": 1,
                        "cryptoOrgId": gid_matched,
                        "genesisHash": gid_matched,
                        "activation": "control-only"
                    },
                    {
                        "id": "ws_binding_mismatch",
                        "name": "Binding Mismatch",
                        "slug": "binding-mismatch",
                        "role": "owner",
                        "contentMode": "e2ee",
                        "contentModeVersion": 1,
                        "cryptoOrgId": gid_mismatch,
                        "genesisHash": gid_mismatch
                    },
                    {
                        "id": "ws_plain_local_conflict",
                        "name": "Local Plain Conflict",
                        "slug": "local-plain-conflict",
                        "role": "owner",
                        "contentMode": "e2ee",
                        "contentModeVersion": 1,
                        "cryptoOrgId": gid_plain_conflict,
                        "genesisHash": gid_plain_conflict
                    },
                    {
                        "id": "ws_cat_mismatch",
                        "name": "Catalog Mismatch",
                        "slug": "cat-mismatch",
                        "role": "owner",
                        "contentMode": "e2ee",
                        "contentModeVersion": 1,
                        "cryptoOrgId": gid_cat_conflict,
                        "genesisHash": gid_cat_conflict
                    },
                    {
                        "id": "ws_downgraded_on_server",
                        "name": "Downgraded",
                        "slug": "downgraded",
                        "role": "owner",
                        "contentMode": "plaintext",
                        "contentModeVersion": 1
                    }
                ]
            }
        })
        .to_string();

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                drop(stream.read(&mut buf));
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    payload.len(),
                    payload
                );
                drop(stream.write_all(resp.as_bytes()));
            }
        });

        let temp = tempfile::tempdir().expect("tempdir");
        let e2ee_dir = temp
            .path()
            .join("e2ee")
            .join(hex::encode(Sha256::digest(b"user_pair_1")));
        fs::create_dir_all(e2ee_dir.join("ws_bound_match")).unwrap();
        fs::write(
            e2ee_dir.join("ws_bound_match/binding.json"),
            json!({ "workspaceId": "ws_bound_match", "genesisHash": gid_matched }).to_string(),
        )
        .unwrap();
        fs::create_dir_all(e2ee_dir.join("ws_binding_mismatch")).unwrap();
        fs::write(
            e2ee_dir.join("ws_binding_mismatch/binding.json"),
            json!({ "workspaceId": "ws_binding_mismatch", "genesisHash": gid_mismatch_local })
                .to_string(),
        )
        .unwrap();
        fs::create_dir_all(e2ee_dir.join("ws_downgraded_on_server")).unwrap();
        fs::write(
            e2ee_dir.join("ws_downgraded_on_server/binding.json"),
            json!({ "workspaceId": "ws_downgraded_on_server", "genesisHash": gid_matched })
                .to_string(),
        )
        .unwrap();

        fs::write(
            temp.path().join("workspace-catalog.json"),
            json!({
                "version": 1,
                "identity": { "userId": "user_pair_1" },
                "machine": { "machineId": "m-1" },
                "workspaces": [{
                    "workspaceId": "ws_plain_local_conflict",
                    "name": "Local Plain Conflict",
                    "slug": "local-plain-conflict",
                    "role": "owner",
                    "contentMode": "plaintext",
                    "state": "active"
                }]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            temp.path().join("workspace-catalog.json.e2ee"),
            json!({
                "version": 1,
                "identity": { "userId": "user_pair_1" },
                "machine": { "machineId": "m-1" },
                "workspaces": [{
                    "workspaceId": "ws_cat_mismatch",
                    "name": "Catalog Mismatch",
                    "slug": "cat-mismatch",
                    "role": "owner",
                    "contentMode": "e2ee",
                    "genesisHash": gid_cat_local,
                    "state": "active"
                }]
            })
            .to_string(),
        )
        .unwrap();

        let cfg = CloudSessionConfig {
            auth_base_url: format!("http://{addr}"),
            convex_base_url: format!("http://{addr}"),
            api_base_url: format!("http://{addr}"),
            ws_enabled: false,
            credentials: crate::cloud_config::CloudCredentials {
                token: "cli-tok".to_string(),
                user_id: Some("user_pair_1".to_string()),
                machine_id: Some("m-1".to_string()),
                machine_name: Some("Laptop".to_string()),
            },
            network: BackendNetworkPolicy::default(),
        };

        let discovery =
            discover_cloud_catalog_with_e2ee_blocking_for_data_dir(&cfg, temp.path(), "m-1")
                .expect("discovery");
        drop(server.join());

        // Plaintext mount list contains ONLY ws_plain (never encrypted or conflicted rows).
        assert_eq!(
            discovery
                .bootstrap
                .workspaces
                .iter()
                .map(|w| w.workspace_id.as_str())
                .collect::<Vec<_>>(),
            vec!["ws_plain"]
        );

        // Unpaired E2EE (missing binding) AND consistent bound E2EE are surfaced as candidates.
        let enc_ids: Vec<(&str, bool)> = discovery
            .encrypted_workspaces
            .iter()
            .map(|w| (w.workspace_id.as_str(), w.has_local_binding))
            .collect();
        assert_eq!(
            enc_ids,
            vec![("ws_unpaired_e2ee", false), ("ws_bound_match", true)]
        );

        // All local/server mismatches are flagged in conflicts and kept out of candidates & plaintext.
        let conflict_ids: BTreeSet<&str> = discovery
            .conflicts
            .iter()
            .map(|c| c.workspace_id.as_str())
            .collect();
        assert!(conflict_ids.contains("ws_binding_mismatch"));
        assert!(conflict_ids.contains("ws_plain_local_conflict"));
        assert!(conflict_ids.contains("ws_cat_mismatch"));
        assert!(conflict_ids.contains("ws_downgraded_on_server"));
    }
}
