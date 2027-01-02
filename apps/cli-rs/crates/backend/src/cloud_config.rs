use lody_core::profile::load_server_profile;
use lody_core::{ServerId, ServerProfile, normalize_server_origin};
use lody_ports::{
    BackendNetworkPolicy, CANONICAL_LODY_CLOUD_ORIGIN, PortError, PortErrorKind, PortResult,
};
use serde::Deserialize;
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone)]
pub struct CloudEnvConfig {
    pub is_cloud_platform: bool,
    pub auth_url: Option<String>,
    pub auth_site_url: Option<String>,
    pub server_url: Option<String>,
    pub loro_streams_ws_enabled: bool,
    pub https_proxy: Option<String>,
    pub no_proxy: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct CloudCredentials {
    pub token: String,
    pub user_id: Option<String>,
    pub machine_id: Option<String>,
    pub machine_name: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CloudSessionConfig {
    pub auth_base_url: String,
    pub convex_base_url: String,
    pub api_base_url: String,
    pub ws_enabled: bool,
    pub credentials: CloudCredentials,
    pub network: BackendNetworkPolicy,
}

#[derive(Debug, Deserialize)]
struct RawCredentialsUser {
    id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCredentialsMachine {
    machine_id: Option<String>,
    machine_name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCredentialsServer {
    id: Option<String>,
    server_id: Option<String>,
    origin: Option<String>,
    url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCredentialsWorkspace {
    id: Option<String>,
    workspace_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCredentialsFile {
    token: Option<String>,
    user: Option<RawCredentialsUser>,
    machine: Option<RawCredentialsMachine>,
    server: Option<RawCredentialsServer>,
    workspace: Option<RawCredentialsWorkspace>,
    server_id: Option<String>,
    server_origin: Option<String>,
    server_url: Option<String>,
    workspace_id: Option<String>,
}

/// Credentials parsed from `credentials.json` together with optional account/server/workspace
/// binding claims used to reject cross-account or cross-environment credential reuse on reload.
#[derive(Debug, Clone)]
pub struct LoadedCloudCredentials {
    pub credentials: CloudCredentials,
    pub server_id: Option<String>,
    pub server_url: Option<String>,
    pub workspace_id: Option<String>,
    pub explicit_workspace_conflict: bool,
}

/// Expected binding context that reloaded credentials must satisfy before replacing active session
/// credentials.
#[derive(Debug, Clone, Default)]
pub struct CredentialBindingExpectation {
    pub expected_user_id: Option<String>,
    pub expected_server_id: Option<ServerId>,
    pub expected_server_origins: Vec<String>,
    pub expected_workspace_id: Option<String>,
    pub bound_workspaces: BTreeSet<String>,
}

fn clean_opt(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
}

fn clean_proxy_opt(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn merge_no_proxy_entries(target: &mut Vec<String>, extra: &[String]) {
    let mut normalized = Vec::with_capacity(target.len() + extra.len());
    for entry in target.iter().chain(extra.iter()) {
        let trimmed = entry.trim();
        if trimmed.is_empty()
            || normalized
                .iter()
                .any(|existing: &String| existing.eq_ignore_ascii_case(trimmed))
        {
            continue;
        }
        normalized.push(trimmed.to_string());
    }
    *target = normalized;
}

fn normalize_endpoint_origin(raw: &str, field_name: &str) -> PortResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b.is_ascii_control()) || trimmed.contains("..")
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid discovery {field_name} '{raw}'"),
        ));
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid discovery {field_name} '{raw}': {e}"),
        )
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "invalid discovery {field_name} '{raw}': unsupported scheme '{}'",
                parsed.scheme()
            ),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("discovery {field_name} must not contain userinfo credentials"),
        ));
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid discovery {field_name} '{raw}': missing host"),
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("discovery {field_name} must not contain query parameters or fragments"),
        ));
    }
    Ok(parsed.origin().ascii_serialization())
}

pub fn read_cloud_credentials_with_binding(data_dir: &Path) -> Option<LoadedCloudCredentials> {
    let raw = fs::read_to_string(data_dir.join("credentials.json")).ok()?;
    let parsed: RawCredentialsFile = serde_json::from_str(&raw).ok()?;
    let token = parsed
        .token
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    let user_id = parsed
        .user
        .and_then(|u| u.id)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let machine_id = parsed
        .machine
        .as_ref()
        .and_then(|m| m.machine_id.clone())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let machine_name = parsed
        .machine
        .and_then(|m| m.machine_name)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let server_id = clean_opt(parsed.server_id).or_else(|| {
        parsed
            .server
            .as_ref()
            .and_then(|s| clean_opt(s.server_id.clone()).or_else(|| clean_opt(s.id.clone())))
    });
    let server_url = clean_opt(parsed.server_origin)
        .or_else(|| clean_opt(parsed.server_url))
        .or_else(|| {
            parsed
                .server
                .as_ref()
                .and_then(|s| clean_opt(s.origin.clone()).or_else(|| clean_opt(s.url.clone())))
        });
    let explicit_workspace_id = clean_opt(parsed.workspace_id).or_else(|| {
        parsed
            .workspace
            .as_ref()
            .and_then(|w| clean_opt(w.workspace_id.clone()).or_else(|| clean_opt(w.id.clone())))
    });
    let service_workspace_id = user_id
        .as_deref()
        .and_then(|uid| uid.strip_prefix("svc_ws_"))
        .map(str::trim)
        .filter(|ws| !ws.is_empty())
        .map(ToOwned::to_owned);
    let explicit_workspace_conflict = matches!(
        (&explicit_workspace_id, &service_workspace_id),
        (Some(explicit), Some(svc)) if explicit != svc
    );
    let workspace_id = explicit_workspace_id.or(service_workspace_id);
    Some(LoadedCloudCredentials {
        credentials: CloudCredentials {
            token,
            user_id,
            machine_id,
            machine_name,
        },
        server_id,
        server_url,
        workspace_id,
        explicit_workspace_conflict,
    })
}

pub fn read_cloud_credentials(data_dir: &Path) -> Option<CloudCredentials> {
    read_cloud_credentials_with_binding(data_dir).map(|loaded| loaded.credentials)
}

/// Outcome of compare-and-clearing a rejected `credentials.json` file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RejectedCredentialCleanupResult {
    /// `credentials.json` still held the rejected token and was removed.
    Cleared,
    /// `credentials.json` was already absent or rotated to a different token.
    NotCurrent,
    /// Removing `credentials.json` failed due to an I/O error.
    Failed,
}

/// Reason a credential was explicitly revoked by the server (never a plain HTTP 401).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExplicitRevocationReason {
    /// `deviceAuth:listMyWorkspacesForCliToken` returned `{ valid: false }`.
    TokenInvalid,
    /// Structured server revocation error code (`AUTH_REVOKED`, `INVALID_TOKEN`, etc.).
    ServerCode(String),
    /// Account mismatch detected when reloading credentials or refreshing the catalog.
    AccountMismatch,
}

impl std::fmt::Display for ExplicitRevocationReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TokenInvalid => f.write_str("token_invalid"),
            Self::ServerCode(code) => write!(f, "server_code:{code}"),
            Self::AccountMismatch => f.write_str("account_mismatch"),
        }
    }
}

impl std::error::Error for ExplicitRevocationReason {}

/// Compile-time proof that a credential was explicitly revoked by the server
/// (or bound to a different account). Plain HTTP 401 / `AuthExpired` errors cannot
/// construct this type, so callers cannot clear credentials or broadcast revocation
/// without explicit evidence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExplicitCredentialRevocation {
    rejected_token: String,
    reason: ExplicitRevocationReason,
}

impl ExplicitCredentialRevocation {
    /// Constructs proof ONLY when `err` carries an explicit `AuthRevoked` disposition.
    /// Returns `None` for plain HTTP 401 / `AuthExpired` and all other errors.
    pub fn from_port_error(rejected_token: impl Into<String>, err: &PortError) -> Option<Self> {
        if !err.disposition().is_auth_revoked() {
            return None;
        }
        let reason = err
            .source
            .as_deref()
            .and_then(|src| src.downcast_ref::<ExplicitRevocationReason>())
            .cloned()
            .unwrap_or_else(|| {
                ExplicitRevocationReason::ServerCode(err.code().as_str().to_string())
            });
        Some(Self {
            rejected_token: rejected_token.into(),
            reason,
        })
    }

    /// Constructs proof for an explicit account switch / mismatch.
    pub fn account_mismatch(rejected_token: impl Into<String>) -> Self {
        Self {
            rejected_token: rejected_token.into(),
            reason: ExplicitRevocationReason::AccountMismatch,
        }
    }

    pub fn rejected_token(&self) -> &str {
        &self.rejected_token
    }

    pub fn reason(&self) -> &ExplicitRevocationReason {
        &self.reason
    }
}

/// Removes `data_dir/credentials.json` only if it still holds the explicitly revoked token,
/// matching TS `clearRejectedToken` in `start-auth-recovery.ts`.
pub fn clear_rejected_cloud_credentials(
    data_dir: &Path,
    revocation: &ExplicitCredentialRevocation,
) -> RejectedCredentialCleanupResult {
    let creds_path = data_dir.join("credentials.json");
    let Some(current) = read_cloud_credentials(data_dir) else {
        return RejectedCredentialCleanupResult::NotCurrent;
    };
    if current.token != revocation.rejected_token() {
        return RejectedCredentialCleanupResult::NotCurrent;
    }
    match fs::remove_file(&creds_path) {
        Ok(()) => RejectedCredentialCleanupResult::Cleared,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            RejectedCredentialCleanupResult::NotCurrent
        }
        Err(_) => RejectedCredentialCleanupResult::Failed,
    }
}

/// Strictly verifies that `loaded` credentials match the active account, server URL/ID, and
/// workspace binding before allowing credential reload.
pub fn validate_reloaded_credentials(
    loaded: &LoadedCloudCredentials,
    data_dir: &Path,
    expectation: &CredentialBindingExpectation,
) -> PortResult<()> {
    if let Some(expected_user) = expectation
        .expected_user_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        match loaded
            .credentials
            .user_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(actual_user) if actual_user == expected_user => {}
            Some(actual_user) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "reloaded credentials account '{actual_user}' does not match active account '{expected_user}'"
                    ),
                ));
            }
            None => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "reloaded credentials missing account user_id for active account '{expected_user}'"
                    ),
                ));
            }
        }
    }

    let mut normalized_expected_origins = BTreeSet::new();
    for raw in &expectation.expected_server_origins {
        if let Ok(origin) = normalize_endpoint_origin(raw, "expected_server_origin") {
            normalized_expected_origins.insert(origin);
        }
    }
    let derived_expected_server_id = expectation.expected_server_id.clone().or_else(|| {
        expectation.expected_server_origins.iter().find_map(|raw| {
            normalize_endpoint_origin(raw, "expected_server_origin")
                .ok()
                .and_then(|origin| ServerId::from_origin(&origin).ok())
        })
    });

    if let Some(actual_server_id) = loaded
        .server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        match &derived_expected_server_id {
            Some(expected_id) if expected_id.as_str() == actual_server_id => {}
            Some(expected_id) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "reloaded credentials server_id '{actual_server_id}' does not match active server '{}'",
                        expected_id.as_str()
                    ),
                ));
            }
            None => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "reloaded credentials declare server_id '{actual_server_id}' without a verified active server binding"
                    ),
                ));
            }
        }
    }

    if let Some(actual_server_url) = loaded
        .server_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let normalized = normalize_endpoint_origin(actual_server_url, "credentials.serverUrl")
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "reloaded credentials have invalid server URL: {}",
                        e.message
                    ),
                )
            })?;
        if normalized_expected_origins.is_empty()
            || !normalized_expected_origins.contains(&normalized)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "reloaded credentials server '{normalized}' does not match active server endpoints"
                ),
            ));
        }
    }

    match load_server_profile(data_dir) {
        Ok(Some(disk_profile)) => {
            if let Some(expected_id) = &derived_expected_server_id
                && disk_profile.server_id != *expected_id
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "persisted server profile '{}' does not match active server '{}'",
                        disk_profile.server_id.as_str(),
                        expected_id.as_str()
                    ),
                ));
            }
            let disk_origin =
                normalize_server_origin(&disk_profile.server_origin).map_err(|e| {
                    PortError::new(
                        PortErrorKind::Forbidden,
                        format!("persisted server profile origin invalid: {}", e.message),
                    )
                })?;
            if !normalized_expected_origins.is_empty()
                && !normalized_expected_origins.contains(&disk_origin)
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "persisted server profile origin '{disk_origin}' does not match active server endpoints"
                    ),
                ));
            }
        }
        Ok(None) => {}
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "persisted server profile unreadable during credential reload: {}",
                    err.message
                ),
            ));
        }
    }

    if loaded.explicit_workspace_conflict {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "reloaded credentials contain conflicting workspace bindings",
        ));
    }
    if let Some(bound_ws) = loaded
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(expected_ws) = expectation
            .expected_workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if bound_ws != expected_ws {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "reloaded credentials workspace '{bound_ws}' does not match active workspace '{expected_ws}'"
                    ),
                ));
            }
        } else if !expectation.bound_workspaces.is_empty()
            && !expectation.bound_workspaces.contains(bound_ws)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "reloaded credentials workspace '{bound_ws}' is not bound to the active workspace catalog"
                ),
            ));
        }
    }

    Ok(())
}

impl CloudSessionConfig {
    /// Rejects conflicting `HostEnv` endpoint overrides against an explicit persisted [`ServerProfile`].
    pub fn check_profile_env_conflicts(
        profile: &ServerProfile,
        env: &CloudEnvConfig,
    ) -> PortResult<()> {
        let profile_origin = normalize_server_origin(&profile.server_origin)?;
        let control_origin =
            normalize_endpoint_origin(&profile.discovery.control_api_url, "control_api_url")?;
        let auth_origin =
            normalize_endpoint_origin(&profile.discovery.auth_issuer_url, "auth_issuer_url")?;
        let site_origin = profile
            .discovery
            .site_origin
            .as_deref()
            .map(normalize_server_origin)
            .transpose()?;

        if let Some(raw) = clean_opt(env.server_url.clone()) {
            let got = normalize_server_origin(&raw)?;
            if got != profile_origin && got != control_origin {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "HostEnv LODY_SERVER_URL '{got}' conflicts with persisted server profile '{}'",
                        profile.server_origin
                    ),
                ));
            }
        }
        if let Some(raw) = clean_opt(env.auth_url.clone()) {
            let got = normalize_server_origin(&raw)?;
            if got != control_origin && got != auth_origin && got != profile_origin {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "HostEnv LODY_AUTH_URL '{got}' conflicts with persisted server profile '{}'",
                        profile.discovery.control_api_url
                    ),
                ));
            }
        }
        if let Some(raw) = clean_opt(env.auth_site_url.clone()) {
            let got = normalize_server_origin(&raw)?;
            if got != auth_origin
                && site_origin.as_ref().is_none_or(|site| got != *site)
                && got != profile_origin
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "HostEnv LODY_AUTH_SITE_URL '{got}' conflicts with persisted server profile '{}'",
                        profile.discovery.auth_issuer_url
                    ),
                ));
            }
        }
        Ok(())
    }

    /// Resolves a cloud sync session strictly from an explicit [`ServerProfile`] and its scoped
    /// credentials without falling back to `HostEnv` URLs or `CANONICAL_LODY_CLOUD_ORIGIN`.
    pub fn resolve_from_profile(
        profile: &ServerProfile,
        env: &CloudEnvConfig,
        effective_data_dir: &Path,
    ) -> PortResult<Option<Self>> {
        profile.validate()?;
        Self::check_profile_env_conflicts(profile, env)?;
        if !env.is_cloud_platform {
            return Ok(None);
        }
        let Some(credentials) = read_cloud_credentials(effective_data_dir) else {
            return Ok(None);
        };
        Self::from_profile_and_credentials(profile, env, credentials).map(Some)
    }

    /// Builds a cloud sync session strictly from an explicit [`ServerProfile`] and in-memory
    /// credentials without reading or writing `credentials.json`.
    pub fn from_profile_and_credentials(
        profile: &ServerProfile,
        env: &CloudEnvConfig,
        credentials: CloudCredentials,
    ) -> PortResult<Self> {
        profile.validate()?;
        Self::check_profile_env_conflicts(profile, env)?;
        let convex_base_url = clean_opt(Some(profile.discovery.control_api_url.clone()))
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "server profile missing control_api_url",
                )
            })?;
        let auth_base_url =
            clean_opt(Some(profile.discovery.auth_issuer_url.clone())).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "server profile missing auth_issuer_url",
                )
            })?;
        let api_base_url = clean_opt(Some(profile.server_origin.clone()))
            .unwrap_or_else(|| convex_base_url.clone());
        let mut network = profile.network.clone();
        network.https_proxy = clean_proxy_opt(network.https_proxy.take())
            .or_else(|| clean_proxy_opt(env.https_proxy.clone()));
        merge_no_proxy_entries(&mut network.no_proxy, &env.no_proxy);
        if network.connect_timeout_ms.is_none() {
            network.connect_timeout_ms = Some(10_000);
        }
        Ok(Self {
            auth_base_url,
            convex_base_url,
            api_base_url,
            ws_enabled: env.loro_streams_ws_enabled,
            credentials,
            network,
        })
    }

    pub(crate) fn with_credentials(&self, credentials: CloudCredentials) -> Self {
        Self {
            auth_base_url: self.auth_base_url.clone(),
            convex_base_url: self.convex_base_url.clone(),
            api_base_url: self.api_base_url.clone(),
            ws_enabled: self.ws_enabled,
            credentials,
            network: self.network.clone(),
        }
    }

    /// Builds a [`CredentialBindingExpectation`] pinned to this session's server endpoints and
    /// optional explicit [`ServerProfile`], active user ID, and workspace scope.
    pub fn binding_expectation(
        &self,
        fixed_profile: Option<&ServerProfile>,
        active_user_id: Option<&str>,
        target_workspace_id: Option<&str>,
        bound_workspaces: BTreeSet<String>,
    ) -> CredentialBindingExpectation {
        let expected_user_id = active_user_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                self.credentials
                    .user_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            });
        let mut expected_server_origins = vec![
            self.api_base_url.clone(),
            self.convex_base_url.clone(),
            self.auth_base_url.clone(),
        ];
        let expected_server_id = fixed_profile.map(|profile| {
            expected_server_origins.push(profile.server_origin.clone());
            expected_server_origins.push(profile.discovery.control_api_url.clone());
            expected_server_origins.push(profile.discovery.auth_issuer_url.clone());
            if let Some(site) = &profile.discovery.site_origin {
                expected_server_origins.push(site.clone());
            }
            profile.server_id.clone()
        });
        CredentialBindingExpectation {
            expected_user_id,
            expected_server_id,
            expected_server_origins,
            expected_workspace_id: target_workspace_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            bound_workspaces,
        }
    }

    /// Reloads credentials from `data_dir` only when account ID, server URL/ID, and workspace
    /// bindings match the active session.
    pub fn reload_bound_credentials(
        &self,
        data_dir: &Path,
        env: Option<&CloudEnvConfig>,
        fixed_profile: Option<&ServerProfile>,
        expectation: &CredentialBindingExpectation,
    ) -> PortResult<Option<Self>> {
        if let Some(env_cfg) = env {
            if !env_cfg.is_cloud_platform {
                return Ok(None);
            }
            if let Some(profile) = fixed_profile {
                Self::check_profile_env_conflicts(profile, env_cfg)?;
            } else {
                let mut expected_origins = BTreeSet::new();
                for raw in [
                    &self.api_base_url,
                    &self.convex_base_url,
                    &self.auth_base_url,
                ] {
                    if let Ok(origin) = normalize_endpoint_origin(raw, "session_origin") {
                        expected_origins.insert(origin);
                    }
                }
                for (field, raw_opt) in [
                    ("LODY_SERVER_URL", env_cfg.server_url.as_deref()),
                    ("LODY_AUTH_URL", env_cfg.auth_url.as_deref()),
                    ("LODY_AUTH_SITE_URL", env_cfg.auth_site_url.as_deref()),
                ] {
                    if let Some(raw) = raw_opt.map(str::trim).filter(|s| !s.is_empty()) {
                        let normalized = normalize_endpoint_origin(raw, field).map_err(|e| {
                            PortError::new(
                                PortErrorKind::Forbidden,
                                format!("reload {field} invalid: {}", e.message),
                            )
                        })?;
                        if !expected_origins.contains(&normalized) {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                format!(
                                    "reload {field} '{normalized}' does not match active server endpoints"
                                ),
                            ));
                        }
                    }
                }
            }
        }
        let Some(loaded) = read_cloud_credentials_with_binding(data_dir) else {
            return Ok(None);
        };
        validate_reloaded_credentials(&loaded, data_dir, expectation)?;
        Ok(Some(self.with_credentials(loaded.credentials)))
    }

    /// Builds a cloud sync session from `HostEnv` and in-memory credentials without reading or
    /// writing `credentials.json`.
    pub fn from_env_and_credentials(
        env: &CloudEnvConfig,
        credentials: CloudCredentials,
        custom_ca_bundle_path: Option<std::path::PathBuf>,
    ) -> Option<Self> {
        if !env.is_cloud_platform {
            return None;
        }
        let auth_url = clean_opt(env.auth_url.clone());
        let auth_site_url = clean_opt(env.auth_site_url.clone());
        let server_url = clean_opt(env.server_url.clone());

        let fallback = CANONICAL_LODY_CLOUD_ORIGIN.to_string();
        let api_base_url = server_url
            .clone()
            .or_else(|| auth_url.clone())
            .or_else(|| auth_site_url.clone())
            .unwrap_or_else(|| fallback.clone());
        let convex_base_url = auth_url
            .clone()
            .or_else(|| auth_site_url.clone())
            .or_else(|| server_url.clone())
            .unwrap_or_else(|| fallback.clone());
        let auth_base_url = auth_site_url
            .unwrap_or_else(|| crate::cloud_auth::derive_convex_site_url(&convex_base_url));

        let network = BackendNetworkPolicy {
            custom_ca_bundle_path,
            https_proxy: env.https_proxy.clone(),
            no_proxy: env.no_proxy.clone(),
            connect_timeout_ms: Some(10_000),
        };

        Some(Self {
            auth_base_url,
            convex_base_url,
            api_base_url,
            ws_enabled: env.loro_streams_ws_enabled,
            credentials,
            network,
        })
    }

    pub fn resolve(env: &CloudEnvConfig, data_dir: &Path) -> Option<Self> {
        if !env.is_cloud_platform {
            return None;
        }
        let credentials = read_cloud_credentials(data_dir)?;
        Self::from_env_and_credentials(env, credentials, None)
    }
}

/// Result of [`bootstrap_credentials_from_electron_session_blocking`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ElectronSessionBootstrap {
    /// `credentials.json` already existed and was left untouched.
    AlreadyPresent,
    /// A CLI API key was minted from the Electron session and persisted with `0o600`.
    Bootstrapped { user_id: String },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CliApiKeyCreateResponse {
    api_key: String,
}

fn redact_secrets(raw: &str, secrets: &[&str]) -> String {
    secrets
        .iter()
        .filter(|s| !s.is_empty())
        .fold(raw.to_string(), |acc, s| acc.replace(s, "[redacted]"))
}

/// Mints and validates an in-memory CLI credential from a Better Auth session token supplied by
/// DesktopHost (`host/auth-token`) without writing `credentials.json` to disk.
pub fn mint_in_memory_credentials_from_electron_session_blocking(
    endpoints: &crate::cloud_auth::CloudAuthEndpoints,
    session_token: &str,
    machine_id: &str,
    machine_name: &str,
) -> PortResult<CloudCredentials> {
    let (api_key, user_id, _user) =
        exchange_and_validate_electron_session_blocking(endpoints, session_token)?;
    Ok(CloudCredentials {
        token: api_key,
        user_id: Some(user_id),
        machine_id: Some(machine_id.to_string()),
        machine_name: Some(machine_name.to_string()),
    })
}

/// Parses `raw` as an `http://` or `https://` URL and returns its canonical `scheme://host[:port]` origin.
pub fn canonical_http_origin(raw: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(raw.trim()).ok()?;
    match parsed.scheme() {
        "http" | "https" => Some(parsed.origin().ascii_serialization()),
        _ => None,
    }
}

/// Validates a DesktopHost-supplied CLI API key against the configured cloud endpoints without
/// writing `credentials.json` to disk. Rejects account mismatches or revoked keys (`Unauthorized`)
/// so the caller can trigger a single `force_refresh` retry; when the backend is transiently
/// unreachable and DesktopHost supplied a verified `expected_user_id`, allows offline bootstrap so
/// `CloudSyncBridge` can reconnect once network returns.
pub fn validate_in_memory_cli_api_key_blocking(
    endpoints: &crate::cloud_auth::CloudAuthEndpoints,
    api_key: &str,
    expected_user_id: Option<&str>,
    machine_id: &str,
    machine_name: &str,
) -> PortResult<CloudCredentials> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "empty CLI API key",
        ));
    }
    match crate::cloud_auth::validate_cli_token_blocking(endpoints, key) {
        crate::cloud_auth::ValidateCliTokenOutcome::Valid { user_id, .. } => {
            if let Some(expected) = expected_user_id.map(str::trim).filter(|s| !s.is_empty())
                && expected != user_id
            {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "CLI API key account mismatch with DesktopHost identity",
                ));
            }
            Ok(CloudCredentials {
                token: key.to_string(),
                user_id: Some(user_id),
                machine_id: Some(machine_id.to_string()),
                machine_name: Some(machine_name.to_string()),
            })
        }
        crate::cloud_auth::ValidateCliTokenOutcome::Invalid { reason } => Err(PortError::new(
            PortErrorKind::Unauthorized,
            format!(
                "DesktopHost CLI API key rejected: {}",
                redact_secrets(&reason, &[key])
            ),
        )),
        crate::cloud_auth::ValidateCliTokenOutcome::Unreachable { error_code, reason } => {
            if let Some(expected) = expected_user_id.map(str::trim).filter(|s| !s.is_empty()) {
                return Ok(CloudCredentials {
                    token: key.to_string(),
                    user_id: Some(expected.to_string()),
                    machine_id: Some(machine_id.to_string()),
                    machine_name: Some(machine_name.to_string()),
                });
            }
            Err(PortError::with_code(
                error_code,
                format!(
                    "cannot reach Lody backend to validate CLI API key: {}",
                    redact_secrets(&reason, &[key])
                ),
            ))
        }
    }
}

fn exchange_and_validate_electron_session_blocking(
    endpoints: &crate::cloud_auth::CloudAuthEndpoints,
    session_token: &str,
) -> PortResult<(String, String, crate::cloud_auth::ValidatedUser)> {
    let session = session_token.trim();
    if session.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "empty Electron session token",
        ));
    }
    let client = crate::convex_client::build_blocking_http_client(&endpoints.network)?;
    let url = format!("{}/api/cli/api-key/create", endpoints.site_url);
    let resp = client
        .post(&url)
        .bearer_auth(session)
        .json(&serde_json::json!({ "source": "auto" }))
        .send()
        .map_err(|err| {
            let mut e = crate::classify_transport_error("Electron session bootstrap request", err);
            e.message = redact_secrets(&e.message, &[session]);
            e
        })?;
    let status = resp.status();
    let body = redact_secrets(&resp.text().unwrap_or_default(), &[session]);
    if !status.is_success() {
        if matches!(status.as_u16(), 400 | 401 | 403 | 404) {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                format!("Electron session bootstrap rejected (HTTP {status})"),
            ));
        }
        return Err(crate::classify_http_status_error(
            "Electron session bootstrap",
            status,
            &body,
            None,
        ));
    }
    let api_key = serde_json::from_str::<CliApiKeyCreateResponse>(&body)
        .map(|r| r.api_key.trim().to_string())
        .ok()
        .filter(|k| !k.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "invalid CLI API key response from server",
            )
        })?;
    match crate::cloud_auth::validate_cli_token_blocking(endpoints, &api_key) {
        crate::cloud_auth::ValidateCliTokenOutcome::Valid { user_id, user } => {
            Ok((api_key, user_id, user))
        }
        crate::cloud_auth::ValidateCliTokenOutcome::Invalid { reason } => Err(PortError::new(
            PortErrorKind::Unauthorized,
            format!(
                "minted CLI credential rejected: {}",
                redact_secrets(&reason, &[session, &api_key])
            ),
        )),
        crate::cloud_auth::ValidateCliTokenOutcome::Unreachable { error_code, reason } => {
            Err(PortError::with_code(
                error_code,
                format!(
                    "cannot reach Lody backend to validate minted CLI credential: {}",
                    redact_secrets(&reason, &[session, &api_key])
                ),
            ))
        }
    }
}

/// Mints a CLI credential from the Better Auth session token Electron passes in
/// `LODY_ELECTRON_SESSION_TOKEN` when the scoped data dir has no `credentials.json` yet, matching
/// TS `AuthClient.bootstrapFromSessionToken` (`POST {site}/api/cli/api-key/create` with
/// `{ "source": "auto" }`, then `deviceAuth:validateCliToken`). Existing credentials always win, so
/// a stale desktop session can never overwrite a working CLI login. Neither the session token nor
/// the minted key appears in returned error messages.
pub fn bootstrap_credentials_from_electron_session_blocking(
    endpoints: &crate::cloud_auth::CloudAuthEndpoints,
    session_token: &str,
    machine_id: &str,
    machine_name: &str,
    clock: &dyn lody_ports::ClockPort,
) -> PortResult<ElectronSessionBootstrap> {
    if read_cloud_credentials(&endpoints.effective_data_dir).is_some() {
        return Ok(ElectronSessionBootstrap::AlreadyPresent);
    }
    let (api_key, user_id, user) =
        exchange_and_validate_electron_session_blocking(endpoints, session_token)?;
    crate::cloud_auth::write_credentials_v3(
        &endpoints.effective_data_dir,
        endpoints.server_profile.as_ref(),
        &api_key,
        &user,
        machine_id,
        machine_name,
        clock,
    )?;
    Ok(ElectronSessionBootstrap::Bootstrapped { user_id })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_env(server: Option<&str>, auth: Option<&str>, site: Option<&str>) -> CloudEnvConfig {
        CloudEnvConfig {
            is_cloud_platform: true,
            auth_url: auth.map(str::to_string),
            auth_site_url: site.map(str::to_string),
            server_url: server.map(str::to_string),
            loro_streams_ws_enabled: false,
            https_proxy: None,
            no_proxy: Vec::new(),
        }
    }

    #[test]
    fn profile_env_conflicts_allow_discovery_endpoint_paths_while_keeping_origin_isolation() {
        let official_doc = r#"{
            "schemaVersion": 1,
            "instanceId": "lody-cloud",
            "controlApiUrl": "https://api.lody.ai/api",
            "authIssuerUrl": "https://lody.ai",
            "siteOrigin": "https://lody.ai",
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        }"#;
        let official = ServerProfile::from_discovery_json(
            "https://api.lody.ai",
            official_doc,
            BackendNetworkPolicy::default(),
        )
        .unwrap();

        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("credentials.json"),
            r#"{"token":"tok_official_synthetic","user":{"id":"u_official"}}"#,
        )
        .unwrap();

        let desktop_env = test_env(
            Some("https://api.lody.ai"),
            Some("https://api.lody.ai"),
            Some("https://lody.ai"),
        );
        let session = CloudSessionConfig::resolve_from_profile(&official, &desktop_env, dir.path())
            .unwrap()
            .expect("resolved official session");
        assert_eq!(session.api_base_url, "https://api.lody.ai");
        assert_eq!(session.convex_base_url, "https://api.lody.ai/api");
        assert_eq!(session.auth_base_url, "https://lody.ai");

        // Self-hosted discovery endpoint paths (/sub/api, /auth) resolve cleanly and isolate hosts.
        let self_doc = r#"{
            "schemaVersion": 1,
            "instanceId": "inst-selfhost",
            "controlApiUrl": "https://self.example:8443/sub/api",
            "authIssuerUrl": "https://self.example:8443/auth",
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        }"#;
        let self_hosted = ServerProfile::from_discovery_json(
            "https://self.example:8443",
            self_doc,
            BackendNetworkPolicy::default(),
        )
        .unwrap();
        CloudSessionConfig::check_profile_env_conflicts(
            &self_hosted,
            &test_env(
                Some("https://self.example:8443"),
                Some("https://self.example:8443"),
                Some("https://self.example:8443"),
            ),
        )
        .unwrap();
        assert_eq!(
            CloudSessionConfig::check_profile_env_conflicts(
                &self_hosted,
                &test_env(Some("https://api.lody.ai"), None, None),
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );

        // HostEnv overrides and discovery controlApiUrl still reject invalid paths/queries.
        for bad_env in [
            test_env(Some("https://api.lody.ai/api"), None, None),
            test_env(None, Some("https://api.lody.ai/auth"), None),
            test_env(None, None, Some("https://lody.ai/site")),
        ] {
            assert_eq!(
                CloudSessionConfig::check_profile_env_conflicts(&official, &bad_env)
                    .unwrap_err()
                    .kind,
                PortErrorKind::InvalidInput
            );
        }
        for bad_control in [
            "https://api.lody.ai/api?q=1",
            "https://api.lody.ai/api#frag",
            "https://api.lody.ai/../evil",
        ] {
            let mut mutated = official.clone();
            mutated.discovery.control_api_url = bad_control.to_string();
            assert_eq!(
                CloudSessionConfig::check_profile_env_conflicts(&mutated, &desktop_env)
                    .unwrap_err()
                    .kind,
                PortErrorKind::InvalidInput
            );
        }
    }

    #[test]
    fn reload_bound_credentials_rejects_cross_account_cross_server_and_cross_workspace_creds() {
        let dir = tempfile::tempdir().unwrap();
        let active = CloudSessionConfig {
            auth_base_url: "https://lody.ai".to_string(),
            convex_base_url: "https://api.lody.ai/api".to_string(),
            api_base_url: "https://api.lody.ai".to_string(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok_old".to_string(),
                user_id: Some("user_a".to_string()),
                machine_id: Some("m_1".to_string()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let env = test_env(
            Some("https://api.lody.ai"),
            Some("https://api.lody.ai"),
            Some("https://lody.ai"),
        );
        let known_ws: BTreeSet<String> = ["ws_1".to_string()].into_iter().collect();
        let expectation = active.binding_expectation(None, Some("user_a"), Some("ws_1"), known_ws);

        // 1. Matching account + server + workspace succeeds.
        fs::write(
            dir.path().join("credentials.json"),
            r#"{"token":"tok_new","user":{"id":"user_a"},"serverOrigin":"https://api.lody.ai","workspaceId":"ws_1"}"#,
        )
        .unwrap();
        let reloaded = active
            .reload_bound_credentials(dir.path(), Some(&env), None, &expectation)
            .expect("matching credentials allowed")
            .expect("credentials present");
        assert_eq!(reloaded.credentials.token, "tok_new");

        // 2. Cross-account credentials rejected (both mismatched user_id and missing user_id).
        for payload in [
            r#"{"token":"tok_b","user":{"id":"user_b"},"serverOrigin":"https://api.lody.ai"}"#,
            r#"{"token":"tok_anon","serverOrigin":"https://api.lody.ai"}"#,
        ] {
            fs::write(dir.path().join("credentials.json"), payload).unwrap();
            let err = active
                .reload_bound_credentials(dir.path(), Some(&env), None, &expectation)
                .expect_err("cross-account reload must fail");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
        }

        // 3. Cross-server credentials rejected (serverOrigin, serverId, or HostEnv mismatch).
        for payload in [
            r#"{"token":"tok_other_srv","user":{"id":"user_a"},"serverOrigin":"https://evil.example"}"#,
            r#"{"token":"tok_other_id","user":{"id":"user_a"},"serverId":"srv-other-env"}"#,
        ] {
            fs::write(dir.path().join("credentials.json"), payload).unwrap();
            let err = active
                .reload_bound_credentials(dir.path(), Some(&env), None, &expectation)
                .expect_err("cross-server reload must fail");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
        }
        fs::write(
            dir.path().join("credentials.json"),
            r#"{"token":"tok_ok","user":{"id":"user_a"}}"#,
        )
        .unwrap();
        let wrong_env = test_env(Some("https://other.example"), None, None);
        assert_eq!(
            active
                .reload_bound_credentials(dir.path(), Some(&wrong_env), None, &expectation)
                .expect_err("cross-server env must fail")
                .kind,
            PortErrorKind::Forbidden
        );

        // 4. Cross-workspace scoped credentials rejected (both explicit workspaceId and svc_ws_*).
        fs::write(
            dir.path().join("credentials.json"),
            r#"{"token":"tok_other_ws","user":{"id":"user_a"},"workspaceId":"ws_2"}"#,
        )
        .unwrap();
        assert_eq!(
            active
                .reload_bound_credentials(dir.path(), Some(&env), None, &expectation)
                .expect_err("cross-workspace reload must fail")
                .kind,
            PortErrorKind::Forbidden
        );

        let svc_expectation = active.binding_expectation(
            None,
            Some("svc_ws_ws_2"),
            Some("ws_1"),
            ["ws_1".to_string()].into_iter().collect(),
        );
        fs::write(
            dir.path().join("credentials.json"),
            r#"{"token":"tok_svc_other","user":{"id":"svc_ws_ws_2"}}"#,
        )
        .unwrap();
        assert_eq!(
            active
                .reload_bound_credentials(dir.path(), Some(&env), None, &svc_expectation)
                .expect_err("service account bound to another workspace must fail")
                .kind,
            PortErrorKind::Forbidden
        );
    }

    #[test]
    fn resolve_from_profile_normalizes_empty_proxy_and_merges_env_no_proxy() {
        let dir = tempfile::tempdir().unwrap();
        let creds_dir = dir.path();
        fs::write(
            creds_dir.join("credentials.json"),
            r#"{"token":"tok_net","user":{"id":"user_net"}}"#,
        )
        .unwrap();

        let ca_path = dir.path().join("corp-ca.pem");
        let base_json = r#"{
            "schemaVersion": 1,
            "instanceId": "inst-net",
            "controlApiUrl": "https://selfhost.example/api",
            "authIssuerUrl": "https://selfhost.example/auth",
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        }"#;

        // 1. Blank/absent persisted proxy falls back to runtime env HTTPS_PROXY, while NO_PROXY merges without dropping either source.
        let profile = ServerProfile::from_discovery_json(
            "https://selfhost.example",
            base_json,
            BackendNetworkPolicy {
                custom_ca_bundle_path: Some(ca_path.clone()),
                https_proxy: Some("   ".to_string()),
                no_proxy: vec![".profile.corp".to_string()],
                connect_timeout_ms: None,
            },
        )
        .unwrap();
        let mut env = test_env(None, None, None);
        env.https_proxy = Some("http://live-env-proxy:8080".to_string());
        env.no_proxy = vec![".env.corp".to_string(), ".PROFILE.CORP".to_string()];

        let resolved = CloudSessionConfig::resolve_from_profile(&profile, &env, creds_dir)
            .unwrap()
            .expect("resolved config");
        assert_eq!(
            resolved.network.https_proxy.as_deref(),
            Some("http://live-env-proxy:8080")
        );
        assert_eq!(
            resolved.network.no_proxy,
            vec![".profile.corp", ".env.corp"]
        );
        assert_eq!(resolved.network.custom_ca_bundle_path, Some(ca_path));
        assert_eq!(resolved.network.connect_timeout_ms, Some(10_000));

        // 2. Explicit persisted proxy still takes precedence over env proxy, while runtime NO_PROXY still merges.
        let explicit_profile = ServerProfile::from_discovery_json(
            "https://selfhost.example",
            base_json,
            BackendNetworkPolicy {
                custom_ca_bundle_path: None,
                https_proxy: Some("http://explicit-proxy:3128".to_string()),
                no_proxy: vec!["127.0.0.1".to_string()],
                connect_timeout_ms: Some(15_000),
            },
        )
        .unwrap();
        let resolved_explicit =
            CloudSessionConfig::resolve_from_profile(&explicit_profile, &env, creds_dir)
                .unwrap()
                .expect("resolved explicit config");
        assert_eq!(
            resolved_explicit.network.https_proxy.as_deref(),
            Some("http://explicit-proxy:3128")
        );
        assert_eq!(
            resolved_explicit.network.no_proxy,
            vec!["127.0.0.1", ".env.corp", ".PROFILE.CORP"]
        );
        assert_eq!(resolved_explicit.network.connect_timeout_ms, Some(15_000));
    }

    #[test]
    fn reload_bound_credentials_mismatch_cases() {
        let dir = tempfile::tempdir().unwrap();
        let active = CloudSessionConfig {
            auth_base_url: "https://lody.ai".to_string(),
            convex_base_url: "https://api.lody.ai/api".to_string(),
            api_base_url: "https://api.lody.ai".to_string(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok_old".to_string(),
                user_id: Some("user_a".to_string()),
                machine_id: Some("m_1".to_string()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let env = test_env(
            Some("https://api.lody.ai"),
            Some("https://api.lody.ai"),
            Some("https://lody.ai"),
        );
        let known_ws: BTreeSet<String> = ["ws_1".to_string()].into_iter().collect();
        let expectation = active.binding_expectation(None, Some("user_a"), Some("ws_1"), known_ws);

        // 5. Persisted server-profile.json pointing to another server rejects reload.
        fs::write(
            dir.path().join("credentials.json"),
            r#"{"token":"tok_ok","user":{"id":"user_a"}}"#,
        )
        .unwrap();
        let other_profile = ServerProfile::from_discovery_json(
            "https://other.example:8443",
            r#"{
                "schemaVersion": 1,
                "instanceId": "inst-other",
                "controlApiUrl": "https://other.example:8443/api",
                "authIssuerUrl": "https://other.example:8443/auth",
                "capabilities": { "features": { "capabilities": ["cloudSync"] } }
            }"#,
            BackendNetworkPolicy::default(),
        )
        .unwrap();
        lody_core::profile::save_server_profile(dir.path(), &other_profile).unwrap();
        assert_eq!(
            active
                .reload_bound_credentials(dir.path(), Some(&env), None, &expectation)
                .expect_err("disk server-profile mismatch must fail")
                .kind,
            PortErrorKind::Forbidden
        );
    }

    #[test]
    fn resolve_derives_convex_site_url_when_auth_site_url_is_unset() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("credentials.json"),
            r#"{"token":"tok_site_derive","user":{"id":"user_1"}}"#,
        )
        .unwrap();

        let env = test_env(None, Some("https://happy-otter-123.convex.cloud"), None);
        let session = CloudSessionConfig::resolve(&env, dir.path()).expect("session resolved");
        assert_eq!(
            session.convex_base_url,
            "https://happy-otter-123.convex.cloud"
        );
        assert_eq!(session.auth_base_url, "https://happy-otter-123.convex.site");
        assert_eq!(session.api_base_url, "https://happy-otter-123.convex.cloud");
    }

    /// DC-P0-3: a fresh desktop login (no `credentials.json`) mints and persists a CLI key from
    /// the Electron session so the daemon comes up connected; existing credentials are never
    /// overwritten; a rejected session never echoes the session token.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn electron_session_bootstrap_mints_credentials_once_and_redacts_rejections() {
        use axum::{Json, Router, http::HeaderMap, routing::post};
        use serde_json::{Value, json};

        const SESSION: &str = "ba_session_secret_123";
        const MINTED: &str = "lody_cli_minted_secret_456";
        async fn create_key(headers: HeaderMap) -> (axum::http::StatusCode, Json<Value>) {
            let auth = headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default();
            if auth == format!("Bearer {SESSION}") {
                (
                    axum::http::StatusCode::OK,
                    Json(json!({ "apiKey": MINTED })),
                )
            } else {
                (
                    axum::http::StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": format!("bad session {auth}") })),
                )
            }
        }
        async fn query(Json(body): Json<Value>) -> Json<Value> {
            let ok = body["args"]["token"] == MINTED;
            Json(json!({ "valid": ok, "userId": "u_desktop", "user": { "id": "u_desktop" } }))
        }
        let app = Router::new()
            .route("/api/cli/api-key/create", post(create_key))
            .route("/api/query", post(query));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });

        let dir = tempfile::tempdir().unwrap();
        let env = test_env(Some(&base), Some(&base), Some(&base));
        let endpoints = crate::cloud_auth::resolve_cloud_auth_endpoints(
            dir.path(),
            &env,
            None,
            BackendNetworkPolicy::default(),
            BackendNetworkPolicy::default(),
        )
        .unwrap();
        assert!(CloudSessionConfig::resolve(&env, dir.path()).is_none());

        let run = |ep: crate::cloud_auth::CloudAuthEndpoints, token: &'static str| {
            tokio::task::spawn_blocking(move || {
                let clock = lody_ports::VirtualClock::new(1_760_000_000_000);
                bootstrap_credentials_from_electron_session_blocking(
                    &ep,
                    token,
                    "m_desktop",
                    "Desk",
                    &clock,
                )
            })
        };

        let rejected_dir = tempfile::tempdir().unwrap();
        let mut rejected_ep = endpoints.clone();
        rejected_ep.effective_data_dir = rejected_dir.path().to_path_buf();
        let err = run(rejected_ep, "ba_wrong_session_789")
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Unauthorized);
        assert!(
            !err.message.contains("ba_wrong_session_789"),
            "{}",
            err.message
        );
        assert!(!rejected_dir.path().join("credentials.json").exists());

        let outcome = run(endpoints.clone(), SESSION).await.unwrap().unwrap();
        assert_eq!(
            outcome,
            ElectronSessionBootstrap::Bootstrapped {
                user_id: "u_desktop".to_string()
            }
        );
        let session = CloudSessionConfig::resolve(&env, dir.path()).expect("connected");
        assert_eq!(session.credentials.token, MINTED);
        assert_eq!(session.credentials.machine_id.as_deref(), Some("m_desktop"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.path().join("credentials.json"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        fs::write(
            dir.path().join("credentials.json"),
            r#"{"token":"tok_existing_login"}"#,
        )
        .unwrap();
        let again = run(endpoints, SESSION).await.unwrap().unwrap();
        assert_eq!(again, ElectronSessionBootstrap::AlreadyPresent);
        assert_eq!(
            read_cloud_credentials(dir.path()).unwrap().token,
            "tok_existing_login"
        );
    }
}
