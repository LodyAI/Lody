use lody_core::{ServerProfile, normalize_server_origin};
use lody_ports::{
    BackendNetworkPolicy, CANONICAL_LODY_CLOUD_ORIGIN, PortError, PortErrorKind, PortResult,
};
use serde::Deserialize;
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
struct RawCredentialsFile {
    token: Option<String>,
    user: Option<RawCredentialsUser>,
    machine: Option<RawCredentialsMachine>,
}

fn clean_opt(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
}

pub fn read_cloud_credentials(data_dir: &Path) -> Option<CloudCredentials> {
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
    Some(CloudCredentials {
        token,
        user_id,
        machine_id,
        machine_name,
    })
}

impl CloudSessionConfig {
    /// Rejects conflicting `HostEnv` endpoint overrides against an explicit persisted [`ServerProfile`].
    pub fn check_profile_env_conflicts(
        profile: &ServerProfile,
        env: &CloudEnvConfig,
    ) -> PortResult<()> {
        let profile_origin = normalize_server_origin(&profile.server_origin)?;
        let control_origin = normalize_server_origin(&profile.discovery.control_api_url)?;
        let auth_origin = normalize_server_origin(&profile.discovery.auth_issuer_url)?;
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
        if network.https_proxy.is_none() {
            network.https_proxy = env.https_proxy.clone();
        }
        if network.no_proxy.is_empty() && !env.no_proxy.is_empty() {
            network.no_proxy = env.no_proxy.clone();
        }
        if network.connect_timeout_ms.is_none() {
            network.connect_timeout_ms = Some(10_000);
        }
        Ok(Some(Self {
            auth_base_url,
            convex_base_url,
            api_base_url,
            ws_enabled: env.loro_streams_ws_enabled,
            credentials,
            network,
        }))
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

    pub fn resolve(env: &CloudEnvConfig, data_dir: &Path) -> Option<Self> {
        if !env.is_cloud_platform {
            return None;
        }
        let credentials = read_cloud_credentials(data_dir)?;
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
            .or(auth_url)
            .or(server_url)
            .unwrap_or(fallback);

        let network = BackendNetworkPolicy {
            custom_ca_bundle_path: None,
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
}
