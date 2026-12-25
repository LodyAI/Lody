//! Volume addressing, regional TiDB FS endpoint validation, and credential injection.

use crate::error::{CloudFsError, CloudFsResult};
use crate::path::VolumePath;
use async_trait::async_trait;
use serde::{Deserialize, Deserializer, Serialize};
use std::fmt;
use std::path::{Path, PathBuf};
use url::Url;
use zeroize::{Zeroize, ZeroizeOnDrop};

/// Default Drive9 SaaS origin that explicitly rejects TiDB Cloud Filesystem tokens.
const DISALLOWED_GLOBAL_DRIVE9_HOST: &str = "api.drive9.ai";

/// Redacted, zeroized-on-drop credential string.
///
/// Prevents accidental token exposure via `Debug`, `Display`, or tracing logs.
#[derive(Clone, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct SecretString(String);

impl SecretString {
    /// Wraps a raw secret value.
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// Exposes the underlying secret value for wire authorization headers or child env injection.
    pub fn expose_secret(&self) -> &str {
        &self.0
    }

    /// Returns `true` when the secret is empty.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl fmt::Display for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

/// Requested access level for a volume or credential scope.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccessMode {
    ReadOnly,
    ReadWrite,
}

/// Short-lived filesystem token returned by a [`CredentialProvider`].
#[derive(Debug, Clone)]
pub struct FsCredential {
    /// Bearer token scoped to the target filesystem and path prefix.
    pub token: SecretString,
    /// Optional Unix epoch expiration timestamp in milliseconds.
    pub expires_at_ms: Option<i64>,
}

/// Validated local filesystem directory target (offline, zero cloud dependencies).
///
/// Private fields enforce non-empty `root_dir` at construction and deserialization time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LocalTarget {
    root_dir: PathBuf,
}

impl LocalTarget {
    /// Constructs a validated local target.
    pub fn new(root_dir: impl Into<PathBuf>) -> CloudFsResult<Self> {
        let root_dir = root_dir.into();
        if root_dir.as_os_str().is_empty() {
            return Err(CloudFsError::InvalidTarget {
                reason: "local root_dir must not be empty".to_owned(),
            });
        }
        Ok(Self { root_dir })
    }

    /// Returns the validated local directory path.
    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }
}

impl<'de> Deserialize<'de> for LocalTarget {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Raw {
            root_dir: PathBuf,
        }
        let raw = Raw::deserialize(deserializer)?;
        Self::new(raw.root_dir).map_err(serde::de::Error::custom)
    }
}

/// Validated regional managed TiDB Cloud Filesystem target.
///
/// Private fields enforce non-empty region, HTTPS (or loopback HTTP) origin without
/// userinfo/query/fragment, and explicit rejection of global `api.drive9.ai` at
/// construction and deserialization time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TiDbFsTarget {
    region: String,
    endpoint: Url,
    root_prefix: VolumePath,
}

impl TiDbFsTarget {
    /// Constructs a validated regional TiDB Cloud Filesystem target.
    pub fn new(
        region: impl Into<String>,
        endpoint: Url,
        root_prefix: VolumePath,
    ) -> CloudFsResult<Self> {
        let region = region.into().trim().to_owned();
        validate_tidbfs_endpoint(&region, &endpoint)?;
        Ok(Self {
            region,
            endpoint,
            root_prefix,
        })
    }

    /// Returns the trimmed cloud region identifier.
    pub fn region(&self) -> &str {
        &self.region
    }

    /// Returns the validated regional endpoint URL.
    pub fn endpoint(&self) -> &Url {
        &self.endpoint
    }

    /// Returns the validated root prefix within the TiDB Cloud Filesystem.
    pub fn root_prefix(&self) -> &VolumePath {
        &self.root_prefix
    }
}

impl<'de> Deserialize<'de> for TiDbFsTarget {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Raw {
            region: String,
            endpoint: Url,
            root_prefix: VolumePath,
        }
        let raw = Raw::deserialize(deserializer)?;
        Self::new(raw.region, raw.endpoint, raw.root_prefix).map_err(serde::de::Error::custom)
    }
}

/// Backend-explicit logical volume locator.
///
/// Business callers construct either a validated [`LocalTarget`] or a regional
/// [`TiDbFsTarget`] and pass it uniformly across store, mount, and migration APIs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum VolumeTarget {
    /// Pure local filesystem directory (offline, zero cloud dependencies).
    Local(LocalTarget),
    /// Managed TiDB Cloud Filesystem (Drive9 regional endpoint + prefix).
    #[serde(rename = "ti_db_fs")]
    TiDbFs(TiDbFsTarget),
}

impl VolumeTarget {
    /// Constructs a validated local volume target.
    pub fn local(root_dir: impl Into<PathBuf>) -> CloudFsResult<Self> {
        Ok(Self::Local(LocalTarget::new(root_dir)?))
    }

    /// Constructs a validated managed TiDB Cloud Filesystem target.
    pub fn tidbfs(
        region: impl Into<String>,
        endpoint: Url,
        root_prefix: VolumePath,
    ) -> CloudFsResult<Self> {
        Ok(Self::TiDbFs(TiDbFsTarget::new(
            region,
            endpoint,
            root_prefix,
        )?))
    }

    /// Returns `true` when this target points at a local directory.
    pub fn is_local(&self) -> bool {
        matches!(self, Self::Local(_))
    }

    /// Returns the inner [`LocalTarget`] when this is a local volume.
    pub fn as_local(&self) -> Option<&LocalTarget> {
        match self {
            Self::Local(target) => Some(target),
            Self::TiDbFs(_) => None,
        }
    }

    /// Returns the inner [`TiDbFsTarget`] when this is a TiDB FS volume.
    pub fn as_tidbfs(&self) -> Option<&TiDbFsTarget> {
        match self {
            Self::TiDbFs(target) => Some(target),
            Self::Local(_) => None,
        }
    }
}

/// Validates that a TiDB Cloud Filesystem region and endpoint uphold security and routing invariants.
pub fn validate_tidbfs_endpoint(region: &str, endpoint: &Url) -> CloudFsResult<()> {
    if region.trim().is_empty() {
        return Err(CloudFsError::InvalidTarget {
            reason: "TiDB FS region must not be empty".to_owned(),
        });
    }
    if !is_secure_credential_origin(endpoint) {
        return Err(CloudFsError::InvalidTarget {
            reason: format!(
                "endpoint `{endpoint}` must use https (or plain http only on loopback hosts)"
            ),
        });
    }
    if endpoint.query().is_some() || endpoint.fragment().is_some() {
        return Err(CloudFsError::InvalidTarget {
            reason: "endpoint must not contain query parameters or fragments".to_owned(),
        });
    }
    if !endpoint.username().is_empty() || endpoint.password().is_some() {
        return Err(CloudFsError::InvalidTarget {
            reason: "endpoint must not embed credentials in URL userinfo".to_owned(),
        });
    }
    let Some(host) = endpoint.host_str() else {
        return Err(CloudFsError::InvalidTarget {
            reason: "endpoint is missing host".to_owned(),
        });
    };
    if host.eq_ignore_ascii_case(DISALLOWED_GLOBAL_DRIVE9_HOST) {
        return Err(CloudFsError::InvalidTarget {
            reason: format!(
                "`{DISALLOWED_GLOBAL_DRIVE9_HOST}` does not accept TiDB Cloud Filesystem tokens; specify the regional endpoint (e.g. https://aws-us-east-1.drive9.ai)"
            ),
        });
    }
    Ok(())
}

/// Returns `true` when bearer credentials may safely be sent to `url`:
/// HTTPS is always allowed; plain HTTP is restricted to loopback hosts.
pub fn is_secure_credential_origin(url: &Url) -> bool {
    match url.scheme() {
        "https" => url.host_str().is_some(),
        "http" => matches!(
            url.host_str(),
            Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
        ),
        _ => false,
    }
}

/// Control-plane-agnostic credential supplier injected by the embedding application.
///
/// Cloud control planes mint short-lived, path-scoped FS tokens behind this trait
/// so `packages/cloudfs` never handles TiDB Cloud organization keys or user auth.
#[async_trait]
pub trait CredentialProvider: Send + Sync {
    /// Returns a currently usable credential for `target` and `access`.
    async fn get_token(
        &self,
        target: &VolumeTarget,
        access: AccessMode,
    ) -> CloudFsResult<FsCredential>;

    /// Forces renewal after an observed authentication failure (HTTP 401).
    async fn refresh_token(
        &self,
        target: &VolumeTarget,
        access: AccessMode,
    ) -> CloudFsResult<FsCredential>;
}

/// Simple static token provider for tests (`test-support` feature only).
///
/// Fails closed with [`CloudFsError::TokenExpired`] on refresh rather than re-serving
/// a known-expired credential.
#[cfg(feature = "test-support")]
#[derive(Debug, Clone)]
pub struct StaticCredentialProvider {
    credential: FsCredential,
}

#[cfg(feature = "test-support")]
impl StaticCredentialProvider {
    /// Creates a provider that returns the given static token.
    pub fn new(token: impl Into<String>) -> Self {
        Self {
            credential: FsCredential {
                token: SecretString::new(token),
                expires_at_ms: None,
            },
        }
    }
}

#[cfg(feature = "test-support")]
#[async_trait]
impl CredentialProvider for StaticCredentialProvider {
    async fn get_token(
        &self,
        _target: &VolumeTarget,
        _access: AccessMode,
    ) -> CloudFsResult<FsCredential> {
        Ok(self.credential.clone())
    }

    async fn refresh_token(
        &self,
        _target: &VolumeTarget,
        _access: AccessMode,
    ) -> CloudFsResult<FsCredential> {
        Err(CloudFsError::TokenExpired {
            message: "static test credential cannot be refreshed".to_owned(),
        })
    }
}
