//! Configuration for [`crate::TiDbFsStore`].

use cloudfs_core::{AccessMode, CloudFsError, CloudFsResult, VolumePath, VolumeTarget};
use std::time::Duration;
use url::Url;

/// Inline PUT cutoff (50 KiB, matching TiDB Cloud Filesystem's inline storage tier).
pub const DEFAULT_INLINE_THRESHOLD_BYTES: u64 = 50_000;

/// Default HTTP total request timeout for metadata and small-file operations.
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Default TCP/TLS connect timeout for HTTP requests.
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Default per-read stall timeout for streaming downloads and large part uploads.
pub const DEFAULT_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// Configuration for connecting to one scoped prefix on a managed TiDB Cloud Filesystem.
#[derive(Debug, Clone)]
pub struct TiDbFsConfig {
    /// Validated regional TiDB Cloud Filesystem target (`VolumeTarget::TiDbFs`).
    pub target: VolumeTarget,
    /// Access scope requested from the injected [`cloudfs_core::CredentialProvider`].
    pub access: AccessMode,
    /// Optional unique actor ID sent via `X-Dat9-Actor`.
    pub actor_id: Option<String>,
    /// Files smaller than this size use inline `PUT /v1/fs/*`; files at or above this size use `/v2/uploads/*`.
    pub inline_threshold_bytes: u64,
    /// Total HTTP timeout applied to metadata and small inline requests (not streaming downloads).
    pub request_timeout: Duration,
    /// TCP/TLS connect timeout for all HTTP requests.
    pub connect_timeout: Duration,
    /// Idle read stall timeout applied to streaming transfers so healthy large downloads never hit `request_timeout`.
    pub stream_idle_timeout: Duration,
    /// Optional caller-configured HTTP client (e.g. custom CA bundle or proxy settings).
    pub http_client: Option<reqwest::Client>,
}

impl TiDbFsConfig {
    /// Constructs a validated configuration from a [`VolumeTarget::TiDbFs`].
    pub fn new(target: VolumeTarget) -> CloudFsResult<Self> {
        target.validate()?;
        if !matches!(target, VolumeTarget::TiDbFs { .. }) {
            return Err(CloudFsError::InvalidTarget {
                reason: "TiDbFsConfig requires VolumeTarget::TiDbFs".to_owned(),
            });
        }
        Ok(Self {
            target,
            access: AccessMode::ReadWrite,
            actor_id: None,
            inline_threshold_bytes: DEFAULT_INLINE_THRESHOLD_BYTES,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            stream_idle_timeout: DEFAULT_STREAM_IDLE_TIMEOUT,
            http_client: None,
        })
    }

    /// Convenience constructor from explicit region, regional endpoint URL, and root prefix.
    pub fn from_regional(
        region: impl Into<String>,
        endpoint: Url,
        root_prefix: VolumePath,
    ) -> CloudFsResult<Self> {
        let target = VolumeTarget::tidbfs(region, endpoint, root_prefix)?;
        Self::new(target)
    }

    /// Sets the requested credential access mode.
    pub fn with_access(mut self, access: AccessMode) -> Self {
        self.access = access;
        self
    }

    /// Sets the unique client actor identifier sent via `X-Dat9-Actor`.
    pub fn with_actor_id(mut self, actor_id: impl Into<String>) -> Self {
        let trimmed = actor_id.into().trim().to_owned();
        if !trimmed.is_empty() {
            self.actor_id = Some(trimmed);
        }
        self
    }

    /// Overrides the inline-vs-multipart size threshold in bytes.
    pub fn with_inline_threshold_bytes(mut self, bytes: u64) -> Self {
        self.inline_threshold_bytes = bytes;
        self
    }

    /// Overrides the total timeout for metadata and small-file requests.
    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    /// Overrides the per-read idle stall timeout for streaming transfers.
    pub fn with_stream_idle_timeout(mut self, timeout: Duration) -> Self {
        self.stream_idle_timeout = timeout;
        self
    }

    /// Supplies a pre-configured `reqwest::Client` (e.g. with custom TLS/proxy policy).
    pub fn with_http_client(mut self, client: reqwest::Client) -> Self {
        self.http_client = Some(client);
        self
    }

    pub(crate) fn endpoint_and_prefix(&self) -> CloudFsResult<(&Url, &VolumePath)> {
        match &self.target {
            VolumeTarget::TiDbFs {
                endpoint,
                root_prefix,
                ..
            } => Ok((endpoint, root_prefix)),
            VolumeTarget::Local { .. } => Err(CloudFsError::InvalidTarget {
                reason: "TiDbFsConfig requires VolumeTarget::TiDbFs".to_owned(),
            }),
        }
    }
}
