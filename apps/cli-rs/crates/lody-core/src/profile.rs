use lody_ports::{
    AuthMethodDescriptor, CapabilitySet, IrohRelaySet, PlatformCapability, PortError,
    PortErrorKind, PortResult,
};
use serde::de::Deserializer;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;
use std::path::{Path, PathBuf};
use url::Url;

pub use lody_ports::BackendNetworkPolicy;

/// Canonical identifier reserved for the official Lody Cloud server profile.
pub const OFFICIAL_CLOUD_SERVER_ID: &str = "lody-cloud";

/// Maximum permitted byte length of a [`ServerId`] path segment.
pub const MAX_SERVER_ID_LENGTH: usize = 128;

/// Standard well-known path for Lody server discovery documents.
pub const WELL_KNOWN_CONFIGURATION_PATH: &str = "/.well-known/lody-configuration";

const SUPPORTED_DISCOVERY_SCHEMA_VERSION: u32 = 1;
const MAX_INSTANCE_ID_LENGTH: usize = 256;
const MAX_SLUG_PREFIX_LEN: usize = 32;

/// Stable server identifier used for data-directory and credential isolation.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct ServerId(pub String);

impl<'de> Deserialize<'de> for ServerId {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(serde::de::Error::custom)
    }
}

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
            || trimmed.len() > MAX_SERVER_ID_LENGTH
            || trimmed == "."
            || trimmed == ".."
            || trimmed.contains("..")
            || !valid_chars
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "invalid server_id '{raw}': expected 1-{MAX_SERVER_ID_LENGTH} safe [A-Za-z0-9._-] characters"
                ),
            ));
        }
        Ok(Self(trimmed.to_string()))
    }

    /// Derives a deterministic [`ServerId`] from a server origin URL.
    ///
    /// Official `https://lody.ai` and `https://*.lody.ai` origins resolve to
    /// [`OFFICIAL_CLOUD_SERVER_ID`]. Self-hosted origins normalize to a safe
    /// host slug paired with a short SHA-256 digest of the canonical origin.
    pub fn from_origin(origin: &str) -> PortResult<Self> {
        let normalized = normalize_server_origin(origin)?;
        let parsed = Url::parse(&normalized).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid normalized origin '{origin}': {e}"),
            )
        })?;
        if is_official_cloud_url(&parsed) {
            return Ok(Self::official_cloud());
        }

        let host = parsed.host_str().unwrap_or("server");
        let slug_source = match parsed.port() {
            Some(port) => format!("{host}-{port}"),
            None => host.to_string(),
        };
        let slug = sanitize_slug(&slug_source);
        let digest = Sha256::digest(normalized.as_bytes());
        let short_hash = hex::encode(&digest[..6]);
        let candidate = if slug.is_empty() {
            format!("srv-{short_hash}")
        } else {
            format!("{slug}-{short_hash}")
        };
        Self::new(candidate)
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

fn is_official_cloud_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "lody.ai" || lower.ends_with(".lody.ai")
}

fn is_official_cloud_url(parsed: &Url) -> bool {
    parsed.scheme() == "https"
        && parsed.port().is_none()
        && parsed.host_str().is_some_and(is_official_cloud_host)
}

fn sanitize_slug(input: &str) -> String {
    let mut out = String::with_capacity(input.len().min(MAX_SLUG_PREFIX_LEN));
    let mut prev_dash = true;
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() {
            out.push((b as char).to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= MAX_SLUG_PREFIX_LEN {
            break;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

/// Validates and normalizes a server origin (`http://` or `https://`, host/port only).
pub fn normalize_server_origin(raw: &str) -> PortResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b.is_ascii_control()) || trimmed.contains("..")
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid server origin '{raw}'"),
        ));
    }
    let parsed = Url::parse(trimmed).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid server origin '{raw}': {e}"),
        )
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid server origin '{raw}': expected http:// or https:// scheme"),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "server origin must not contain userinfo credentials",
        ));
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid server origin '{raw}': missing host"),
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "server origin must not contain query parameters or fragments",
        ));
    }
    if !matches!(parsed.path(), "" | "/") {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "invalid server origin '{raw}': unexpected path '{}'",
                parsed.path()
            ),
        ));
    }
    Ok(parsed.origin().ascii_serialization())
}

fn validate_endpoint_url(
    raw: &str,
    allowed_schemes: &[&str],
    field_name: &str,
) -> PortResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b.is_ascii_control()) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("discovery {field_name} must not be empty or contain control characters"),
        ));
    }
    let parsed = Url::parse(trimmed).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid discovery {field_name} '{raw}': {e}"),
        )
    })?;
    if !allowed_schemes.contains(&parsed.scheme()) {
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
    Ok(trimmed.trim_end_matches('/').to_string())
}

macro_rules! define_origin_newtype {
    (
        $(#[$meta:meta])*
        pub struct $Name:ident {
            parse_fn: $parse_fn:expr,
        }
    ) => {
        $(#[$meta])*
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
        #[serde(transparent)]
        pub struct $Name(String);

        impl $Name {
            /// Parses and normalizes a validated URL/origin value.
            pub fn parse(raw: &str) -> PortResult<Self> {
                ($parse_fn)(raw).map(Self)
            }

            /// Returns the normalized URL/origin string without a trailing slash.
            pub fn as_str(&self) -> &str {
                &self.0
            }

            /// Parses the inner normalized value as a [`Url`].
            pub fn to_url(&self) -> PortResult<Url> {
                Url::parse(&self.0).map_err(|e| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid {} '{}': {e}", stringify!($Name), self.0),
                    )
                })
            }
        }

        impl fmt::Display for $Name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl AsRef<str> for $Name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }

        impl TryFrom<&str> for $Name {
            type Error = PortError;

            fn try_from(value: &str) -> Result<Self, Self::Error> {
                Self::parse(value)
            }
        }

        impl std::str::FromStr for $Name {
            type Err = PortError;

            fn from_str(s: &str) -> Result<Self, Self::Err> {
                Self::parse(s)
            }
        }

        impl<'de> Deserialize<'de> for $Name {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: Deserializer<'de>,
            {
                let raw = String::deserialize(deserializer)?;
                Self::parse(&raw).map_err(serde::de::Error::custom)
            }
        }
    };
}

define_origin_newtype! {
    /// Validated Convex / control-plane HTTP API origin (`control_api_url`, `R04`).
    pub struct ControlApiUrl {
        parse_fn: |raw: &str| validate_endpoint_url(raw, &["http", "https"], "control_api_url"),
    }
}

impl ControlApiUrl {
    /// Builds the Convex `/api/{endpoint}` (`query` / `mutation` / `action`) URL.
    pub fn convex_rpc_url(&self, endpoint: &str) -> PortResult<String> {
        let mut parsed = self.to_url()?;
        let path = parsed.path().trim_end_matches('/');
        let next_path = if path == "/api" || path.ends_with("/api") {
            format!("{path}/{endpoint}")
        } else {
            format!("{path}/api/{endpoint}")
        };
        parsed.set_path(&next_path);
        Ok(parsed.to_string())
    }
}

define_origin_newtype! {
    /// Validated Better Auth issuer URL (`auth_issuer_url`, `R04`).
    pub struct AuthIssuerUrl {
        parse_fn: |raw: &str| validate_endpoint_url(raw, &["http", "https"], "auth_issuer_url"),
    }
}

impl AuthIssuerUrl {
    /// Returns the Better Auth -> Convex JWT exchange URL (`/api/auth/convex/token`).
    pub fn convex_token_exchange_url(&self) -> String {
        format!("{}/api/auth/convex/token", self.0)
    }

    /// Returns the Better Auth session lookup URL (`/api/auth/get-session`).
    pub fn get_session_url(&self) -> String {
        format!("{}/api/auth/get-session", self.0)
    }

    /// Returns the Better Auth active member role URL for one workspace
    /// (`/api/auth/organization/get-active-member-role?organizationId=<workspace_id>`).
    pub fn organization_active_member_role_url(&self, workspace_id: &str) -> PortResult<String> {
        let mut parsed = Url::parse(&format!(
            "{}/api/auth/organization/get-active-member-role",
            self.0
        ))
        .map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid auth_issuer_url '{}': {e}", self.0),
            )
        })?;
        parsed
            .query_pairs_mut()
            .append_pair("organizationId", workspace_id);
        Ok(parsed.to_string())
    }
}

define_origin_newtype! {
    /// Validated Loro Streams sync gateway URL (`streams_sync_url`, `R04`).
    pub struct StreamsSyncUrl {
        parse_fn: |raw: &str| validate_endpoint_url(raw, &["http", "https", "ws", "wss"], "streams_sync_url"),
    }
}

define_origin_newtype! {
    /// Validated canonical HTTP(S) site/server origin (`site_origin` / `server_origin`, `R04`).
    pub struct SiteOrigin {
        parse_fn: normalize_server_origin,
    }
}

impl SiteOrigin {
    /// Returns `true` when this origin belongs to `https://*.lody.ai` without a custom port.
    pub fn is_official_cloud_origin(&self) -> bool {
        Url::parse(&self.0)
            .ok()
            .is_some_and(|parsed| is_official_cloud_url(&parsed))
    }
}

/// Server-advertised capabilities consumed by client and host layers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendCapabilities {
    /// Platform feature flags enabled on this server profile.
    pub features: CapabilitySet,
    /// Whether this server negotiates post-quantum `rpc-secret` v2 (X-Wing HPKE).
    pub rpc_secret_v2: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawBackendCapabilities {
    #[serde(default)]
    features: Option<CapabilitySet>,
    #[serde(default, alias = "rpc_secret_v2")]
    rpc_secret_v2: bool,
    #[serde(default)]
    capabilities: Option<Vec<PlatformCapability>>,
}

impl<'de> Deserialize<'de> for BackendCapabilities {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawBackendCapabilities::deserialize(deserializer)?;
        let features = match (raw.features, raw.capabilities) {
            (Some(f), _) => f,
            (None, Some(caps)) => CapabilitySet::new(caps),
            (None, None) => CapabilitySet::local_only(),
        };
        Ok(Self {
            features,
            rpc_secret_v2: raw.rpc_secret_v2,
        })
    }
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
    #[serde(alias = "schema_version")]
    pub schema_version: u32,
    #[serde(alias = "instance_id")]
    pub instance_id: String,
    #[serde(alias = "control_api_url")]
    pub control_api_url: String,
    #[serde(alias = "auth_issuer_url")]
    pub auth_issuer_url: String,
    #[serde(default, alias = "site_origin")]
    pub site_origin: Option<String>,
    #[serde(default, alias = "auth_methods")]
    pub auth_methods: Vec<AuthMethodDescriptor>,
    #[serde(default, alias = "streams_sync_url")]
    pub streams_sync_url: Option<String>,
    #[serde(default, alias = "blob_service_url")]
    pub blob_service_url: Option<String>,
    #[serde(default, alias = "artifact_mirror_url")]
    pub artifact_mirror_url: Option<String>,
    #[serde(default, alias = "preview_tunnel_url")]
    pub preview_tunnel_url: Option<String>,
    #[serde(default, alias = "iroh_relays")]
    pub iroh_relays: Option<IrohRelaySet>,
    #[serde(default)]
    pub capabilities: BackendCapabilities,
}

impl WellKnownDiscoveryDoc {
    /// Parses and strictly validates a discovery JSON payload.
    ///
    /// Missing optional fields default to disabled/empty (`None` URLs,
    /// [`BackendCapabilities::local_only`]) and never fall back to official cloud origins.
    pub fn parse_json(raw: &str) -> PortResult<Self> {
        let doc: Self = serde_json::from_str(raw).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid discovery document: {e}"),
            )
        })?;
        doc.validate()?;
        Ok(doc)
    }

    /// Validates required fields, schema version, and endpoint URL formats.
    pub fn validate(&self) -> PortResult<()> {
        if self.schema_version != SUPPORTED_DISCOVERY_SCHEMA_VERSION {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "unsupported discovery schema_version {}, expected {SUPPORTED_DISCOVERY_SCHEMA_VERSION}",
                    self.schema_version
                ),
            ));
        }

        let instance_id = self.instance_id.trim();
        if instance_id.is_empty()
            || instance_id.len() > MAX_INSTANCE_ID_LENGTH
            || instance_id.bytes().any(|b| b.is_ascii_control())
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "discovery instance_id must be a non-empty identifier",
            ));
        }

        ControlApiUrl::parse(&self.control_api_url)?;
        AuthIssuerUrl::parse(&self.auth_issuer_url)?;

        if let Some(site_origin) = &self.site_origin {
            SiteOrigin::parse(site_origin)?;
        }
        if let Some(url) = &self.streams_sync_url {
            StreamsSyncUrl::parse(url)?;
        }
        if let Some(url) = &self.blob_service_url {
            validate_endpoint_url(url, &["http", "https"], "blob_service_url")?;
        }
        if let Some(url) = &self.artifact_mirror_url {
            validate_endpoint_url(url, &["http", "https"], "artifact_mirror_url")?;
        }
        if let Some(url) = &self.preview_tunnel_url {
            validate_endpoint_url(url, &["http", "https", "ws", "wss"], "preview_tunnel_url")?;
        }
        if let Some(relays) = &self.iroh_relays {
            if relays.urls.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "discovery iroh_relays.urls must not be empty when specified",
                ));
            }
            for relay_url in &relays.urls {
                validate_endpoint_url(relay_url, &["http", "https"], "iroh_relays.urls")?;
            }
        }
        Ok(())
    }

    /// Returns the validated strongly-typed [`ControlApiUrl`].
    pub fn control_api_url(&self) -> PortResult<ControlApiUrl> {
        ControlApiUrl::parse(&self.control_api_url)
    }

    /// Returns the validated strongly-typed [`AuthIssuerUrl`].
    pub fn auth_issuer_url(&self) -> PortResult<AuthIssuerUrl> {
        AuthIssuerUrl::parse(&self.auth_issuer_url)
    }

    /// Returns the validated strongly-typed [`SiteOrigin`], if configured.
    pub fn typed_site_origin(&self) -> PortResult<Option<SiteOrigin>> {
        self.site_origin
            .as_deref()
            .map(SiteOrigin::parse)
            .transpose()
    }

    /// Returns the validated strongly-typed [`StreamsSyncUrl`], if configured.
    pub fn typed_streams_sync_url(&self) -> PortResult<Option<StreamsSyncUrl>> {
        self.streams_sync_url
            .as_deref()
            .map(StreamsSyncUrl::parse)
            .transpose()
    }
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
    /// Builds and validates a [`ServerProfile`] from a server origin and discovery document.
    pub fn from_discovery(
        server_origin: &str,
        discovery: WellKnownDiscoveryDoc,
        network: BackendNetworkPolicy,
    ) -> PortResult<Self> {
        let normalized_origin = normalize_server_origin(server_origin)?;
        let server_id = ServerId::from_origin(&normalized_origin)?;
        discovery.validate()?;
        let profile = Self {
            server_id,
            server_origin: normalized_origin,
            discovery,
            network,
        };
        profile.validate_cross_field_policy()?;
        Ok(profile)
    }

    /// Parses a discovery JSON document and builds a validated [`ServerProfile`].
    pub fn from_discovery_json(
        server_origin: &str,
        raw_json: &str,
        network: BackendNetworkPolicy,
    ) -> PortResult<Self> {
        let discovery = WellKnownDiscoveryDoc::parse_json(raw_json)?;
        Self::from_discovery(server_origin, discovery, network)
    }

    /// Validates this [`ServerProfile`] including `server_id`, origin, and discovery invariants.
    pub fn validate(&self) -> PortResult<()> {
        ServerId::new(self.server_id.as_str())?;
        let normalized = normalize_server_origin(&self.server_origin)?;
        self.discovery.validate()?;
        if self.server_id.is_official_cloud()
            && !ServerId::from_origin(&normalized)?.is_official_cloud()
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "official cloud server_id requires an https://*.lody.ai server_origin",
            ));
        }
        self.validate_cross_field_policy()
    }

    fn validate_cross_field_policy(&self) -> PortResult<()> {
        // Prevent self-hosted discovery payloads from hijacking recovery custody toward official cloud.
        if !self.server_id.is_official_cloud()
            && let Some(site_origin) = &self.discovery.site_origin
        {
            let normalized_site = normalize_server_origin(site_origin)?;
            if let Ok(parsed) = Url::parse(&normalized_site)
                && parsed.host_str().is_some_and(is_official_cloud_host)
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "self-hosted discovery site_origin must not claim *.lody.ai",
                ));
            }
        }
        Ok(())
    }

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

    /// Derives the canonical E2EE recovery vault locator (`*.lody.ai` -> `https://lody.ai`),
    /// stripping default `:443`/`:80` ports and handling IPv6 literals via [`Url`].
    pub fn recovery_service_locator(&self) -> String {
        derive_recovery_service_locator(&self.server_origin, self.discovery.site_origin.as_deref())
    }

    /// Converts this resolved [`ServerProfile`] into a [`lody_ports::BackendProfile`].
    pub fn to_port_backend_profile(&self) -> lody_ports::BackendProfile {
        lody_ports::BackendProfile {
            profile_id: lody_ports::ProfileId(self.server_id.0.clone()),
            server_origin: self.server_origin.clone(),
            discovery: lody_ports::WellKnownDiscoveryDocument {
                schema_version: self.discovery.schema_version,
                instance_id: self.discovery.instance_id.clone(),
                control_api_url: self.discovery.control_api_url.clone(),
                auth_issuer_url: self.discovery.auth_issuer_url.clone(),
                site_origin: self.discovery.site_origin.clone(),
                auth_methods: self.discovery.auth_methods.clone(),
                streams_sync_url: self.discovery.streams_sync_url.clone(),
                blob_service_url: self.discovery.blob_service_url.clone(),
                artifact_mirror_url: self.discovery.artifact_mirror_url.clone(),
                preview_tunnel_url: self.discovery.preview_tunnel_url.clone(),
                iroh_relays: self.discovery.iroh_relays.clone(),
                capabilities: self.discovery.capabilities.features.clone(),
            },
            network: self.network.clone(),
        }
    }

    /// Verifies that `vault_locator` matches this profile's canonical recovery locator.
    pub fn verify_recovery_vault_locator(&self, vault_locator: &str) -> PortResult<()> {
        let expected = self.recovery_service_locator();
        let Ok(actual) = normalize_server_origin(vault_locator) else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "e2ee_recovery_authentication: locator-mismatch (expected {expected}, got invalid '{vault_locator}')"
                ),
            ));
        };
        if actual != expected {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "e2ee_recovery_authentication: locator-mismatch (expected {expected}, got {actual})"
                ),
            ));
        }
        Ok(())
    }

    /// Returns `true` when `capability` is advertised by this profile.
    pub fn supports(&self, capability: PlatformCapability) -> bool {
        self.discovery.capabilities.has(capability)
    }

    /// Returns the discovered Loro Streams URL if configured (never falls back to official cloud).
    pub fn streams_sync_url(&self) -> Option<&str> {
        self.discovery.streams_sync_url.as_deref()
    }

    /// Returns the discovered blob service URL if configured (never falls back to official cloud).
    pub fn blob_service_url(&self) -> Option<&str> {
        self.discovery.blob_service_url.as_deref()
    }

    /// Returns the discovered artifact mirror URL if configured (never falls back to official cloud).
    pub fn artifact_mirror_url(&self) -> Option<&str> {
        self.discovery.artifact_mirror_url.as_deref()
    }

    /// Returns the discovered preview tunnel URL if configured (never falls back to official cloud).
    pub fn preview_tunnel_url(&self) -> Option<&str> {
        self.discovery.preview_tunnel_url.as_deref()
    }

    /// Returns the discovered Iroh relay set if configured (never falls back to official cloud).
    pub fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        self.discovery.iroh_relays.as_ref()
    }

    /// Returns the validated strongly-typed [`ControlApiUrl`].
    pub fn control_api_url(&self) -> PortResult<ControlApiUrl> {
        self.discovery.control_api_url()
    }

    /// Returns the validated strongly-typed [`AuthIssuerUrl`].
    pub fn auth_issuer_url(&self) -> PortResult<AuthIssuerUrl> {
        self.discovery.auth_issuer_url()
    }

    /// Returns the validated strongly-typed [`SiteOrigin`] from `discovery.site_origin`, if present.
    pub fn typed_site_origin(&self) -> PortResult<Option<SiteOrigin>> {
        self.discovery.typed_site_origin()
    }

    /// Returns the validated strongly-typed [`StreamsSyncUrl`], if configured.
    pub fn typed_streams_sync_url(&self) -> PortResult<Option<StreamsSyncUrl>> {
        self.discovery.typed_streams_sync_url()
    }

    /// Returns the validated strongly-typed [`SiteOrigin`] for `server_origin`.
    pub fn server_origin_typed(&self) -> PortResult<SiteOrigin> {
        SiteOrigin::parse(&self.server_origin)
    }

    /// Returns the canonical HTTP(S) origin that receives host authentication tokens
    /// (`host/auth-token` `targetOrigin`) for this profile.
    ///
    /// Prefers `discovery.auth_issuer_url` (where Better Auth session exchange and
    /// CLI API key endpoints live), falling back to `discovery.control_api_url` and
    /// finally `discovery.site_origin` (which may serve the web UI on a distinct origin
    /// in split-origin self-host deployments).
    pub fn auth_target_origin(&self) -> Option<String> {
        canonical_http_origin(&self.discovery.auth_issuer_url)
            .or_else(|| canonical_http_origin(&self.discovery.control_api_url))
            .or_else(|| {
                self.discovery
                    .site_origin
                    .as_deref()
                    .and_then(canonical_http_origin)
            })
    }
}

/// Parses `raw` as an `http://` or `https://` URL and returns its canonical `scheme://host[:port]` origin.
pub fn canonical_http_origin(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw.trim()).ok()?;
    match parsed.scheme() {
        "http" | "https" => Some(parsed.origin().ascii_serialization()),
        _ => None,
    }
}

/// Derives the canonical E2EE recovery vault locator (`*.lody.ai` -> `https://lody.ai`),
/// normalizing default `:443`/`:80` ports and IPv6 literals via [`Url`].
pub fn derive_recovery_service_locator(server_origin: &str, site_origin: Option<&str>) -> String {
    let candidate = site_origin
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(server_origin)
        .trim();
    if let Ok(parsed) = Url::parse(candidate)
        && matches!(parsed.scheme(), "http" | "https")
        && parsed.host_str().is_some_and(|h| !h.is_empty())
    {
        if parsed.scheme() == "https"
            && parsed.port().is_none()
            && parsed.host_str().is_some_and(is_official_cloud_host)
        {
            return lody_ports::CANONICAL_LODY_CLOUD_ORIGIN.to_string();
        }
        return parsed.origin().ascii_serialization();
    }
    lody_ports::derive_recovery_service_locator(server_origin, site_origin)
}

/// Canonical persistence path for the active [`ServerProfile`] under `base_data_dir`.
pub fn server_profile_path(base_data_dir: &Path) -> PathBuf {
    base_data_dir.join("server-profile.json")
}

/// Atomically writes and validates `profile` under [`server_profile_path`].
pub fn save_server_profile(base_data_dir: &Path, profile: &ServerProfile) -> PortResult<PathBuf> {
    profile.validate()?;
    std::fs::create_dir_all(base_data_dir)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let target = server_profile_path(base_data_dir);
    let encoded = serde_json::to_string_pretty(profile)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    crate::fs_util::write_atomic_0600(&target, encoded.as_bytes())
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    Ok(target)
}

/// Loads and validates the persisted [`ServerProfile`] under `base_data_dir`, if present.
pub fn load_server_profile(base_data_dir: &Path) -> PortResult<Option<ServerProfile>> {
    let target = server_profile_path(base_data_dir);
    if !target.exists() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&target)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let profile: ServerProfile = serde_json::from_str(&raw).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid server profile: {e}"),
        )
    })?;
    profile.validate()?;
    Ok(Some(profile))
}

/// Deletes the persisted [`ServerProfile`] under `base_data_dir`, returning `true` if removed.
pub fn clear_server_profile(base_data_dir: &Path) -> PortResult<bool> {
    let target = server_profile_path(base_data_dir);
    if !target.exists() {
        return Ok(false);
    }
    std::fs::remove_file(&target)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    Ok(true)
}

fn normalize_credential_origin(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b.is_ascii_control()) || trimmed.contains("..")
    {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.host_str().is_none_or(str::is_empty)
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    Some(parsed.origin().ascii_serialization())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CredentialServerBinding {
    ExplicitMatch,
    Unbound,
    Mismatch,
}

fn classify_credential_server_binding(
    val: &serde_json::Value,
    profile: &ServerProfile,
) -> CredentialServerBinding {
    let Some(obj) = val.as_object() else {
        return CredentialServerBinding::Mismatch;
    };
    let (server_obj, has_server_obj) = match obj.get("server") {
        None | Some(serde_json::Value::Null) => (None, false),
        Some(serde_json::Value::Object(map)) => (Some(map), true),
        Some(_) => return CredentialServerBinding::Mismatch,
    };

    let mut saw_claim = false;
    let check_id = |value: &serde_json::Value| -> bool {
        value
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some_and(|id| id == profile.server_id.as_str())
    };
    for key in ["serverId", "server_id"] {
        if let Some(v) = obj.get(key).filter(|v| !v.is_null()) {
            if !check_id(v) {
                return CredentialServerBinding::Mismatch;
            }
            saw_claim = true;
        }
    }
    if let Some(server) = server_obj {
        for key in ["serverId", "server_id", "id"] {
            if let Some(v) = server.get(key).filter(|v| !v.is_null()) {
                if !check_id(v) {
                    return CredentialServerBinding::Mismatch;
                }
                saw_claim = true;
            }
        }
    }

    // Match origin claims exclusively against the profile's own `server_origin`
    // (never discovery-supplied `control_api_url`, `auth_issuer_url`, or `site_origin`).
    let canonical_server_origin = normalize_credential_origin(&profile.server_origin);
    let check_origin = |value: &serde_json::Value| -> bool {
        let Some(raw) = value.as_str() else {
            return false;
        };
        let Some(origin) = normalize_credential_origin(raw) else {
            return false;
        };
        if canonical_server_origin.as_deref() == Some(origin.as_str()) {
            return true;
        }
        profile.server_id.is_official_cloud()
            && Url::parse(&origin)
                .ok()
                .is_some_and(|u| is_official_cloud_url(&u))
    };
    for key in [
        "serverOrigin",
        "server_origin",
        "serverUrl",
        "server_url",
        "authUrl",
        "auth_url",
        "authSiteUrl",
        "auth_site_url",
        "authIssuerUrl",
        "auth_issuer_url",
        "issuer",
    ] {
        if let Some(v) = obj.get(key).filter(|v| !v.is_null()) {
            if !check_origin(v) {
                return CredentialServerBinding::Mismatch;
            }
            saw_claim = true;
        }
    }
    if let Some(server) = server_obj {
        for key in [
            "origin",
            "url",
            "serverOrigin",
            "server_origin",
            "serverUrl",
            "server_url",
            "authUrl",
            "auth_url",
            "authSiteUrl",
            "auth_site_url",
            "authIssuerUrl",
            "auth_issuer_url",
        ] {
            if let Some(v) = server.get(key).filter(|v| !v.is_null()) {
                if !check_origin(v) {
                    return CredentialServerBinding::Mismatch;
                }
                saw_claim = true;
            }
        }
    }

    if has_server_obj && !saw_claim {
        return CredentialServerBinding::Mismatch;
    }
    if saw_claim {
        CredentialServerBinding::ExplicitMatch
    } else {
        CredentialServerBinding::Unbound
    }
}

fn extract_bearer_token(val: &serde_json::Value) -> Option<String> {
    val.get("token")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn load_server_bearer_token_inner(
    base_data_dir: &Path,
    profile: &ServerProfile,
    allow_flat_fallback: bool,
) -> Option<String> {
    let scoped_path = profile
        .scoped_data_dir(base_data_dir)
        .join("credentials.json");
    match std::fs::read_to_string(&scoped_path) {
        Ok(raw) => {
            let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
            if classify_credential_server_binding(&val, profile)
                == CredentialServerBinding::Mismatch
            {
                return None;
            }
            extract_bearer_token(&val)
        }
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => None,
        Err(_) => {
            if !allow_flat_fallback || profile.server_id.is_official_cloud() {
                return None;
            }
            let flat_raw = std::fs::read_to_string(base_data_dir.join("credentials.json")).ok()?;
            let val: serde_json::Value = serde_json::from_str(&flat_raw).ok()?;
            if classify_credential_server_binding(&val, profile)
                == CredentialServerBinding::Mismatch
            {
                return None;
            }
            extract_bearer_token(&val)
        }
    }
}

/// Loads the bearer token for `profile` from its [`ServerProfile::scoped_data_dir`]
/// `credentials.json`. On self-hosted profiles this never falls back to the flat
/// `<base_data_dir>/credentials.json`. A corrupt, empty, or mismatched-server file
/// returns `None`. Origin claims are matched only against `profile.server_origin`
/// (and `*.lody.ai` for official cloud), never discovery-supplied URLs.
pub fn load_server_bearer_token(base_data_dir: &Path, profile: &ServerProfile) -> Option<String> {
    load_server_bearer_token_inner(base_data_dir, profile, false)
}

/// Like [`load_server_bearer_token`], except that when no scoped file exists on a
/// non-official-cloud profile it also reads flat `<base_data_dir>/credentials.json`
/// (accepting untagged legacy TS V3 files or files whose `server_id` / `server_origin`
/// claims match `profile`). Scoped files still take strict precedence, and any
/// mismatching claim (including discovery-only origins distinct from `server_origin`)
/// is rejected. Call this only for unisolated flat-layout cloud sessions where no
/// `server-profile.json` is persisted and `effective_data_dir == base_data_dir`.
/// Because an untagged legacy file carries no origin metadata, its issuing server
/// cannot be proven from the file alone; this path relies on the configured cloud
/// environment being the one that issued it.
pub fn load_server_bearer_token_for_flat_layout(
    base_data_dir: &Path,
    profile: &ServerProfile,
) -> Option<String> {
    load_server_bearer_token_inner(base_data_dir, profile, true)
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
                control_api_url: format!("{}/api", server_origin.trim_end_matches('/')),
                auth_issuer_url: server_origin.trim_end_matches('/').to_string(),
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
        assert!(
            cloud
                .verify_recovery_vault_locator("https://lody.ai/")
                .is_ok()
        );
        assert_eq!(
            cloud
                .verify_recovery_vault_locator("https://evil.example")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );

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

    #[test]
    fn server_id_from_origin_normalizes_official_cloud_and_hashes_self_hosted_deterministically() {
        assert_eq!(
            ServerId::from_origin("https://lody.ai").unwrap(),
            ServerId::official_cloud()
        );
        assert_eq!(
            ServerId::from_origin("HTTPS://API.LODY.AI:443/").unwrap(),
            ServerId::official_cloud()
        );
        assert_eq!(
            ServerId::from_origin("https://app.lody.ai/").unwrap(),
            ServerId::official_cloud()
        );

        // Lookalike or non-HTTPS origins must never map to official cloud.
        for non_cloud in [
            "https://evil-lody.ai",
            "https://lody.ai.attacker.example",
            "http://api.lody.ai",
            "https://api.lody.ai:8443",
        ] {
            let sid = ServerId::from_origin(non_cloud).expect("valid non-cloud origin");
            assert!(
                !sid.is_official_cloud(),
                "{non_cloud} must not resolve to official cloud"
            );
        }

        let a = ServerId::from_origin("HTTPS://Lody.Acme.Example:8443/").unwrap();
        let b = ServerId::from_origin("https://lody.acme.example:8443").unwrap();
        assert_eq!(a, b);
        assert!(a.as_str().starts_with("lody-acme-example-8443-"));

        let c = ServerId::from_origin("https://lody.acme.example:9443").unwrap();
        assert_ne!(a, c);

        let ipv6 = ServerId::from_origin("http://[::1]:8787").unwrap();
        assert!(!ipv6.is_official_cloud());
        assert!(ServerId::new(ipv6.as_str()).is_ok());
    }

    #[test]
    fn multi_instance_profiles_remain_strictly_isolated() {
        let base = Path::new("/var/lib/lody");
        let min_doc = |origin: &str| {
            format!(
                r#"{{
                    "schemaVersion": 1,
                    "instanceId": "inst-{origin}",
                    "controlApiUrl": "{origin}/api",
                    "authIssuerUrl": "{origin}/auth"
                }}"#
            )
        };

        let cloud = ServerProfile::from_discovery_json(
            "https://api.lody.ai",
            &min_doc("https://api.lody.ai"),
            BackendNetworkPolicy::default(),
        )
        .unwrap();
        let corp_a = ServerProfile::from_discovery_json(
            "https://corp-a.internal:8443",
            &min_doc("https://corp-a.internal:8443"),
            BackendNetworkPolicy::default(),
        )
        .unwrap();
        let corp_b = ServerProfile::from_discovery_json(
            "https://corp-b.internal:8443",
            &min_doc("https://corp-b.internal:8443"),
            BackendNetworkPolicy::default(),
        )
        .unwrap();

        assert_eq!(cloud.scoped_data_dir(base), base);
        assert_ne!(corp_a.scoped_data_dir(base), base);
        assert_ne!(corp_b.scoped_data_dir(base), base);
        assert_ne!(corp_a.scoped_data_dir(base), corp_b.scoped_data_dir(base));

        assert_eq!(cloud.credential_namespace(), OFFICIAL_CLOUD_SERVER_ID);
        assert_ne!(corp_a.credential_namespace(), OFFICIAL_CLOUD_SERVER_ID);
        assert_ne!(corp_a.credential_namespace(), corp_b.credential_namespace());
        assert!(corp_a.credential_namespace().starts_with("server:"));
        assert!(corp_b.credential_namespace().starts_with("server:"));

        assert_eq!(cloud.recovery_service_locator(), "https://lody.ai");
        assert_eq!(
            corp_a.recovery_service_locator(),
            "https://corp-a.internal:8443"
        );
        assert_eq!(
            corp_b.recovery_service_locator(),
            "https://corp-b.internal:8443"
        );
    }

    #[test]
    fn rejects_invalid_origins_and_path_traversal_server_ids() {
        for bad_origin in [
            "",
            "   ",
            "lody.ai",
            "ftp://lody.ai",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "https://",
            "https://:443",
            "https://user:pass@lody.ai",
            "https://lody.ai/subpath",
            "https://lody.ai/../../etc/passwd",
            "https://lody.ai?token=abc",
            "https://lody.ai#frag",
            "https://bad host.example",
        ] {
            assert_eq!(
                ServerId::from_origin(bad_origin).unwrap_err().kind,
                PortErrorKind::InvalidInput,
                "expected invalid origin rejection for {bad_origin:?}"
            );
        }

        let long_id = "a".repeat(MAX_SERVER_ID_LENGTH + 1);
        for bad_id in [
            "",
            "   ",
            ".",
            "..",
            "../etc",
            "foo/../bar",
            "foo..bar",
            "foo/bar",
            "foo\\bar",
            "bad id",
            &long_id,
        ] {
            assert_eq!(
                ServerId::new(bad_id).unwrap_err().kind,
                PortErrorKind::InvalidInput,
                "expected invalid server_id rejection for {bad_id:?}"
            );
            let encoded = serde_json::json!(bad_id).to_string();
            assert!(
                serde_json::from_str::<ServerId>(&encoded).is_err(),
                "serde deserialize must also reject path traversal server_id {bad_id:?}"
            );
        }
    }

    #[test]
    fn discovery_doc_defaults_missing_capabilities_without_official_cloud_fallback() {
        let minimal_json = r#"{
            "schemaVersion": 1,
            "instanceId": "self-hosted-min",
            "controlApiUrl": "https://git.corp.internal/api",
            "authIssuerUrl": "https://git.corp.internal/auth"
        }"#;
        let profile = ServerProfile::from_discovery_json(
            "https://git.corp.internal",
            minimal_json,
            BackendNetworkPolicy::default(),
        )
        .expect("minimal discovery should parse with safe defaults");

        assert!(!profile.server_id.is_official_cloud());
        assert!(!profile.supports(PlatformCapability::CloudSync));
        assert!(!profile.supports(PlatformCapability::Billing));
        assert!(!profile.supports(PlatformCapability::ScmIntegration));
        assert!(!profile.supports(PlatformCapability::RemotePreview));
        assert!(!profile.supports(PlatformCapability::TeamSharing));
        assert!(!profile.supports(PlatformCapability::Notifications));
        assert!(!profile.discovery.capabilities.rpc_secret_v2);
        assert!(profile.streams_sync_url().is_none());
        assert!(profile.blob_service_url().is_none());
        assert!(profile.artifact_mirror_url().is_none());
        assert!(profile.preview_tunnel_url().is_none());
        assert!(profile.iroh_relays().is_none());
        assert!(profile.discovery.auth_methods.is_empty());
        assert_eq!(
            profile.recovery_service_locator(),
            "https://git.corp.internal"
        );
    }

    #[test]
    fn discovery_doc_rejects_invalid_schemas_urls_and_cloud_impersonation() {
        for bad_json in [
            // schemaVersion 0
            r#"{"schemaVersion":0,"instanceId":"i1","controlApiUrl":"https://a.test","authIssuerUrl":"https://a.test"}"#,
            // unsupported schemaVersion 2
            r#"{"schemaVersion":2,"instanceId":"i1","controlApiUrl":"https://a.test","authIssuerUrl":"https://a.test"}"#,
            // empty instanceId
            r#"{"schemaVersion":1,"instanceId":"   ","controlApiUrl":"https://a.test","authIssuerUrl":"https://a.test"}"#,
            // non-http controlApiUrl
            r#"{"schemaVersion":1,"instanceId":"i1","controlApiUrl":"ftp://a.test","authIssuerUrl":"https://a.test"}"#,
            // userinfo in authIssuerUrl
            r#"{"schemaVersion":1,"instanceId":"i1","controlApiUrl":"https://a.test","authIssuerUrl":"https://user:pw@a.test"}"#,
            // empty irohRelays
            r#"{"schemaVersion":1,"instanceId":"i1","controlApiUrl":"https://a.test","authIssuerUrl":"https://a.test","irohRelays":{"urls":[],"bearer_token":null}}"#,
        ] {
            assert!(
                WellKnownDiscoveryDoc::parse_json(bad_json).is_err(),
                "expected discovery validation failure for {bad_json}"
            );
        }

        // Self-hosted server cannot claim *.lody.ai as its siteOrigin.
        let impersonation_json = r#"{
            "schemaVersion": 1,
            "instanceId": "evil-self-hosted",
            "controlApiUrl": "https://evil.example/api",
            "authIssuerUrl": "https://evil.example/auth",
            "siteOrigin": "https://lody.ai"
        }"#;
        assert_eq!(
            ServerProfile::from_discovery_json(
                "https://evil.example",
                impersonation_json,
                BackendNetworkPolicy::default(),
            )
            .unwrap_err()
            .kind,
            PortErrorKind::InvalidInput
        );
    }

    #[test]
    fn recovery_service_locator_handles_default_ports_and_ipv6() {
        assert_eq!(
            derive_recovery_service_locator("https://api.lody.ai:443", None),
            "https://lody.ai"
        );
        assert_eq!(
            derive_recovery_service_locator("https://lody.ai:443", Some("https://app.lody.ai:443")),
            "https://lody.ai"
        );
        assert_eq!(
            derive_recovery_service_locator("https://self.example:443", None),
            "https://self.example"
        );
        assert_eq!(
            derive_recovery_service_locator("http://self.example:80", None),
            "http://self.example"
        );
        assert_eq!(
            derive_recovery_service_locator("https://[::1]:443", None),
            "https://[::1]"
        );
        assert_eq!(
            derive_recovery_service_locator("https://[2001:db8::1]:8443", None),
            "https://[2001:db8::1]:8443"
        );
    }

    #[test]
    fn typed_origin_newtypes_normalize_and_reject_invalid_schemes() {
        let api = ControlApiUrl::parse("https://api.example.test/api/").expect("control api");
        assert_eq!(api.as_str(), "https://api.example.test/api");
        assert_eq!(
            api.convex_rpc_url("query").expect("rpc url"),
            "https://api.example.test/api/query"
        );

        let issuer = AuthIssuerUrl::parse("https://auth.example.test/").expect("auth issuer");
        assert_eq!(
            issuer.convex_token_exchange_url(),
            "https://auth.example.test/api/auth/convex/token"
        );

        let streams = StreamsSyncUrl::parse("wss://streams.example.test/").expect("streams ws");
        assert_eq!(streams.as_str(), "wss://streams.example.test");
        assert!(ControlApiUrl::parse("wss://api.example.test").is_err());

        let site = SiteOrigin::parse("https://APP.LODY.AI:443/").expect("site origin");
        assert_eq!(site.as_str(), "https://app.lody.ai");
        assert!(site.is_official_cloud_origin());
    }

    #[test]
    fn auth_target_origin_prefers_auth_issuer_over_split_site_origin() {
        let profile = ServerProfile::from_discovery_json(
            "https://127.0.0.1:9830",
            r#"{
                "schemaVersion": 1,
                "instanceId": "split-selfhost",
                "controlApiUrl": "https://127.0.0.1:9831/api",
                "authIssuerUrl": "https://127.0.0.1:9830/auth",
                "siteOrigin": "https://127.0.0.1:9832"
            }"#,
            BackendNetworkPolicy::default(),
        )
        .expect("valid split-origin profile");
        assert_eq!(
            profile.auth_target_origin().as_deref(),
            Some("https://127.0.0.1:9830")
        );
        assert_eq!(
            canonical_http_origin("https://127.0.0.1:9830/api/auth?x=1").as_deref(),
            Some("https://127.0.0.1:9830")
        );
        assert_eq!(canonical_http_origin("ftp://example.com"), None);
    }

    struct TestTempDir {
        path: PathBuf,
    }

    impl TestTempDir {
        fn new(prefix: &str) -> Self {
            let mut rnd = [0u8; 8];
            getrandom::fill(&mut rnd).expect("random bytes");
            let path = std::env::temp_dir()
                .join(format!("lody-profile-test-{prefix}-{}", hex::encode(rnd)));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            drop(std::fs::remove_dir_all(&self.path));
        }
    }

    fn selfhost_profile(
        origin: &str,
        control: &str,
        auth: &str,
        site: Option<&str>,
    ) -> ServerProfile {
        let doc = serde_json::json!({
            "schemaVersion": 1,
            "instanceId": "inst-selfhost",
            "controlApiUrl": control,
            "authIssuerUrl": auth,
            "siteOrigin": site,
        });
        ServerProfile::from_discovery_json(
            origin,
            &doc.to_string(),
            BackendNetworkPolicy::default(),
        )
        .expect("valid selfhost profile")
    }

    #[test]
    fn bearer_token_stays_scoped_only_for_selfhost_and_flat_layout_accepts_legacy_or_matching_server_origin()
     {
        let profile = selfhost_profile(
            "https://selfhost.example:8443",
            "https://convex.selfhost.example:443/api",
            "https://auth.selfhost.example/auth",
            Some("https://app.selfhost.example"),
        );

        let matching_payloads = [
            serde_json::json!({
                "version": 3,
                "token": "tok-server-obj",
                "server": {
                    "serverId": profile.server_id.as_str(),
                    "origin": "HTTPS://SELFHOST.EXAMPLE:8443/"
                }
            }),
            serde_json::json!({
                "version": 3,
                "token": "tok-server-origin",
                "serverOrigin": "https://selfhost.example:8443"
            }),
            serde_json::json!({
                "version": 3,
                "token": "tok-server-id",
                "serverId": profile.server_id.as_str()
            }),
            serde_json::json!({
                "version": 3,
                "token": "tok-legacy-ts",
                "user": { "id": "u_1" },
                "machine": { "machineId": "m_1" }
            }),
        ];
        for payload in matching_payloads {
            let dir = TestTempDir::new("flat-match");
            let expected = payload["token"].as_str().unwrap();
            std::fs::write(dir.path.join("credentials.json"), payload.to_string()).unwrap();
            assert_eq!(
                load_server_bearer_token(&dir.path, &profile),
                None,
                "load_server_bearer_token must never read flat credentials on selfhost: {payload}"
            );
            assert_eq!(
                load_server_bearer_token_for_flat_layout(&dir.path, &profile).as_deref(),
                Some(expected),
                "flat-layout loader must accept untagged or server_id/server_origin-matching flat credentials: {payload}"
            );
        }

        // Default :80 HTTP normalization works for selfhost origin matching in flat layout only.
        let http_profile = selfhost_profile(
            "http://intranet.local:80",
            "http://intranet.local/api",
            "http://intranet.local/auth",
            None,
        );
        let http_dir = TestTempDir::new("flat-http-80");
        std::fs::write(
            http_dir.path.join("credentials.json"),
            serde_json::json!({
                "token": "tok-http",
                "serverOrigin": "http://intranet.local"
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            load_server_bearer_token(&http_dir.path, &http_profile),
            None
        );
        assert_eq!(
            load_server_bearer_token_for_flat_layout(&http_dir.path, &http_profile).as_deref(),
            Some("tok-http")
        );
    }

    #[test]
    fn bearer_token_never_trusts_discovery_supplied_origins_for_credential_matching() {
        let cases = [
            // B publishes authIssuerUrl = A's origin.
            (
                selfhost_profile(
                    "https://server-b.example",
                    "https://server-b.example",
                    "https://server-a.example",
                    None,
                ),
                serde_json::json!({
                    "token": "tok-a",
                    "serverOrigin": "https://server-a.example"
                }),
            ),
            // B publishes siteOrigin = A's origin.
            (
                selfhost_profile(
                    "https://server-b.example",
                    "https://server-b.example",
                    "https://server-b.example",
                    Some("https://server-a.example"),
                ),
                serde_json::json!({
                    "token": "tok-a",
                    "server": { "origin": "https://server-a.example" }
                }),
            ),
            // B publishes authIssuerUrl = official cloud origin.
            (
                selfhost_profile(
                    "https://server-b.example",
                    "https://server-b.example",
                    "https://api.lody.ai",
                    None,
                ),
                serde_json::json!({
                    "token": "tok-cloud",
                    "serverOrigin": "https://api.lody.ai"
                }),
            ),
            // B publishes controlApiUrl = A's origin.
            (
                selfhost_profile(
                    "https://server-b.example",
                    "https://server-a.example/api",
                    "https://server-b.example",
                    None,
                ),
                serde_json::json!({
                    "token": "tok-a",
                    "serverUrl": "https://server-a.example/api"
                }),
            ),
        ];

        for (profile, payload) in cases {
            let dir = TestTempDir::new("discovery-origin-reject");
            std::fs::write(dir.path.join("credentials.json"), payload.to_string()).unwrap();
            assert_eq!(
                load_server_bearer_token(&dir.path, &profile),
                None,
                "load_server_bearer_token must reject discovery-only origin match: {payload}"
            );
            assert_eq!(
                load_server_bearer_token_for_flat_layout(&dir.path, &profile),
                None,
                "flat-layout loader must reject discovery-only origin match: {payload}"
            );
        }
    }

    #[test]
    fn bearer_token_scoped_file_takes_strict_precedence_without_falling_back() {
        let dir = TestTempDir::new("scoped-precedence");
        let profile = selfhost_profile(
            "https://selfhost.example:8443",
            "https://selfhost.example:8443/api",
            "https://selfhost.example:8443/auth",
            None,
        );
        let scoped_dir = profile.scoped_data_dir(&dir.path);
        std::fs::create_dir_all(&scoped_dir).unwrap();
        std::fs::write(
            dir.path.join("credentials.json"),
            serde_json::json!({
                "token": "tok-flat",
                "server": {
                    "serverId": profile.server_id.as_str(),
                    "origin": profile.server_origin.as_str(),
                }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            scoped_dir.join("credentials.json"),
            serde_json::json!({ "token": "tok-scoped" }).to_string(),
        )
        .unwrap();
        assert_eq!(
            load_server_bearer_token(&dir.path, &profile).as_deref(),
            Some("tok-scoped")
        );
        assert_eq!(
            load_server_bearer_token_for_flat_layout(&dir.path, &profile).as_deref(),
            Some("tok-scoped")
        );

        // Corrupt, empty-token, and mismatched-server scoped files must NOT fall through to flat.
        for bad_scoped in [
            "{not-json".to_string(),
            serde_json::json!({ "token": "   " }).to_string(),
            serde_json::json!({
                "token": "tok-wrong-scoped",
                "serverOrigin": "https://other.example"
            })
            .to_string(),
        ] {
            std::fs::write(scoped_dir.join("credentials.json"), &bad_scoped).unwrap();
            assert_eq!(
                load_server_bearer_token(&dir.path, &profile),
                None,
                "bad scoped credentials must fail closed: {bad_scoped}"
            );
            assert_eq!(
                load_server_bearer_token_for_flat_layout(&dir.path, &profile),
                None,
                "bad scoped credentials must fail closed in flat layout too: {bad_scoped}"
            );
        }
    }

    #[test]
    fn bearer_token_strictly_rejects_mismatched_and_malformed_cross_server_credentials() {
        let profile = selfhost_profile(
            "https://server-b.example:8443",
            "https://server-b.example:8443/api",
            "https://server-b.example:8443/auth",
            None,
        );

        let rejected_payloads = [
            // Different host.
            serde_json::json!({ "token": "tok-a", "serverOrigin": "https://server-a.example:8443" }),
            // Different port.
            serde_json::json!({ "token": "tok-a", "serverOrigin": "https://server-b.example:9443" }),
            // Scheme mismatch.
            serde_json::json!({ "token": "tok-a", "serverOrigin": "http://server-b.example:8443" }),
            // Mismatched serverId.
            serde_json::json!({ "token": "tok-a", "serverId": "server-a-010203040506" }),
            // Official cloud ID against selfhost profile.
            serde_json::json!({ "token": "tok-cloud", "serverId": OFFICIAL_CLOUD_SERVER_ID }),
            // Conflicting serverId + matching origin.
            serde_json::json!({
                "token": "tok-conflict",
                "server": {
                    "serverId": "server-a-010203040506",
                    "origin": "https://server-b.example:8443"
                }
            }),
            // Matching serverId + conflicting authUrl.
            serde_json::json!({
                "token": "tok-conflict-auth",
                "serverId": profile.server_id.as_str(),
                "authUrl": "https://server-a.example:8443"
            }),
            // Malformed URL claim.
            serde_json::json!({ "token": "tok-bad-url", "serverUrl": "not-a-url" }),
            // Non-string serverId claim.
            serde_json::json!({ "token": "tok-bad-id", "serverId": 42 }),
            // Empty server object (fails closed).
            serde_json::json!({ "token": "tok-empty-srv", "server": {} }),
            // Non-object server claim.
            serde_json::json!({ "token": "tok-str-srv", "server": "server-b.example" }),
            // Official cloud URL against selfhost profile.
            serde_json::json!({ "token": "tok-cloud-url", "serverOrigin": "https://api.lody.ai" }),
        ];

        for payload in rejected_payloads {
            let dir = TestTempDir::new("flat-reject");
            std::fs::write(dir.path.join("credentials.json"), payload.to_string()).unwrap();
            assert_eq!(
                load_server_bearer_token(&dir.path, &profile),
                None,
                "expected strict rejection for {payload}"
            );
            assert_eq!(
                load_server_bearer_token_for_flat_layout(&dir.path, &profile),
                None,
                "expected strict rejection in flat layout for {payload}"
            );
        }

        // Official cloud profile accepts untagged and cloud-tagged credentials, rejects selfhost-tagged.
        let cloud = sample_profile(
            ServerId::official_cloud(),
            "https://api.lody.ai",
            Some("https://lody.ai"),
        );
        let cloud_dir = TestTempDir::new("cloud-binding");
        std::fs::write(
            cloud_dir.path.join("credentials.json"),
            serde_json::json!({ "token": "tok-cloud-untagged" }).to_string(),
        )
        .unwrap();
        assert_eq!(
            load_server_bearer_token(&cloud_dir.path, &cloud).as_deref(),
            Some("tok-cloud-untagged")
        );
        std::fs::write(
            cloud_dir.path.join("credentials.json"),
            serde_json::json!({
                "token": "tok-cloud-tagged",
                "serverOrigin": "https://app.lody.ai:443"
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            load_server_bearer_token(&cloud_dir.path, &cloud).as_deref(),
            Some("tok-cloud-tagged")
        );
        std::fs::write(
            cloud_dir.path.join("credentials.json"),
            serde_json::json!({
                "token": "tok-selfhost-leaked",
                "serverOrigin": "https://server-a.example:8443"
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(load_server_bearer_token(&cloud_dir.path, &cloud), None);
    }
}
