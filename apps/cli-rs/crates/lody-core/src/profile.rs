use lody_ports::{
    AuthMethodDescriptor, CapabilitySet, IrohRelaySet, PlatformCapability, PortError,
    PortErrorKind, PortResult, derive_recovery_service_locator,
};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::{Path, PathBuf};

pub use lody_ports::BackendNetworkPolicy;

/// Canonical identifier reserved for the official Lody Cloud server profile.
pub const OFFICIAL_CLOUD_SERVER_ID: &str = "lody-cloud";

/// Stable server identifier used for data-directory and credential isolation.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ServerId(pub String);

impl ServerId {
    /// Returns the official Lody Cloud [`ServerId`].
    pub fn official_cloud() -> Self {
        Self(OFFICIAL_CLOUD_SERVER_ID.to_string())
    }

    /// Validates and constructs a [`ServerId`] safe for path-segment isolation.
    pub fn new(raw: impl Into<String>) -> PortResult<Self> {
        let raw = raw.into();
        let trimmed = raw.trim();
        let valid_chars = trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
        if trimmed.is_empty()
            || trimmed == "."
            || trimmed == ".."
            || trimmed.contains("..")
            || !valid_chars
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid server_id '{raw}': expected safe [A-Za-z0-9._-] identifier"),
            ));
        }
        Ok(Self(trimmed.to_string()))
    }

    /// Returns `true` when this profile targets the official Lody Cloud backend.
    pub fn is_official_cloud(&self) -> bool {
        self.0 == OFFICIAL_CLOUD_SERVER_ID
    }

    /// Returns the underlying string slice.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for ServerId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Server-advertised capabilities consumed by client and host layers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendCapabilities {
    /// Platform feature flags enabled on this server profile.
    pub features: CapabilitySet,
    /// Whether this server negotiates post-quantum `rpc-secret` v2 (X-Wing HPKE).
    #[serde(default)]
    pub rpc_secret_v2: bool,
}

impl BackendCapabilities {
    /// Local-only capability set with all remote features disabled.
    pub fn local_only() -> Self {
        Self {
            features: CapabilitySet::local_only(),
            rpc_secret_v2: false,
        }
    }

    /// Returns `true` if `capability` is advertised by the server.
    pub fn has(&self, capability: PlatformCapability) -> bool {
        self.features.has(capability)
    }
}

/// Discovery metadata parsed from `/.well-known/lody-configuration`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WellKnownDiscoveryDoc {
    pub schema_version: u32,
    pub instance_id: String,
    pub control_api_url: String,
    pub auth_issuer_url: String,
    #[serde(default)]
    pub site_origin: Option<String>,
    pub auth_methods: Vec<AuthMethodDescriptor>,
    pub streams_sync_url: Option<String>,
    pub blob_service_url: Option<String>,
    pub artifact_mirror_url: Option<String>,
    pub preview_tunnel_url: Option<String>,
    pub iroh_relays: Option<IrohRelaySet>,
    pub capabilities: BackendCapabilities,
}

/// Resolved server connection profile controlling storage, credentials, and recovery origin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProfile {
    pub server_id: ServerId,
    pub server_origin: String,
    pub discovery: WellKnownDiscoveryDoc,
    pub network: BackendNetworkPolicy,
}

impl ServerProfile {
    /// Resolves the storage root for this server profile.
    ///
    /// Official Lody Cloud reuses `base_data_dir` directly so legacy and desktop
    /// data directories share one layout; self-hosted servers isolate under
    /// `<base_data_dir>/servers/<server_id>/`.
    pub fn scoped_data_dir(&self, base_data_dir: &Path) -> PathBuf {
        if self.server_id.is_official_cloud() {
            base_data_dir.to_path_buf()
        } else {
            base_data_dir.join("servers").join(&self.server_id.0)
        }
    }

    /// Returns the credential storage namespace scoped to this server profile.
    pub fn credential_namespace(&self) -> String {
        if self.server_id.is_official_cloud() {
            OFFICIAL_CLOUD_SERVER_ID.to_string()
        } else {
            format!("server:{}", self.server_id.0)
        }
    }

    /// Derives the canonical E2EE recovery vault locator (`*.lody.ai` -> `https://lody.ai`).
    pub fn recovery_service_locator(&self) -> String {
        derive_recovery_service_locator(&self.server_origin, self.discovery.site_origin.as_deref())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_profile(
        server_id: ServerId,
        server_origin: &str,
        site_origin: Option<&str>,
    ) -> ServerProfile {
        ServerProfile {
            server_id,
            server_origin: server_origin.to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-1".to_string(),
                control_api_url: format!("{server_origin}/api"),
                auth_issuer_url: server_origin.to_string(),
                site_origin: site_origin.map(str::to_string),
                auth_methods: vec![AuthMethodDescriptor::BrowserTokenExchange],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        }
    }

    #[test]
    fn official_cloud_reuses_base_data_dir_and_self_hosted_is_isolated() {
        let base = Path::new("/tmp/lody-data");
        let cloud = sample_profile(ServerId::official_cloud(), "https://api.lody.ai", None);
        assert_eq!(cloud.scoped_data_dir(base), base);
        assert_eq!(cloud.credential_namespace(), OFFICIAL_CLOUD_SERVER_ID);
        assert_eq!(cloud.recovery_service_locator(), "https://lody.ai");

        let custom = sample_profile(
            ServerId::new("acme-corp").expect("valid server id"),
            "https://lody.acme.example:8443/",
            None,
        );
        assert_eq!(
            custom.scoped_data_dir(base),
            base.join("servers").join("acme-corp")
        );
        assert_eq!(custom.credential_namespace(), "server:acme-corp");
        assert_eq!(
            custom.recovery_service_locator(),
            "https://lody.acme.example:8443"
        );
    }
}
