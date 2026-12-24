//! Host mount lifecycle contract (`MountManager`) shared across Local and TiDB FS volumes.

use crate::error::CloudFsResult;
use crate::target::{AccessMode, VolumeTarget};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::PathBuf;
use std::time::Duration;

/// Opaque identifier of a live volume mount managed by a [`MountManager`].
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct MountId(String);

impl MountId {
    /// Creates a new mount identifier from an opaque string.
    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }

    /// Returns the underlying string slice.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for MountId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Workload profile controlling durability and local-overlay behavior on FUSE mounts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MountProfile {
    /// Small-file workloads (e.g. Artifacts): prioritize cross-device visibility (`close-sync` on FUSE).
    ImmediateSync,
    /// Code workspaces: enable local overlay rules (`coding-agent`) so dependencies and build outputs stay local.
    CodingWorkspace,
}

/// Caller preference for how a remote volume should be mounted on the host.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestedMountMode {
    /// Select the platform default (FUSE on Linux, `auto` on macOS/Windows).
    #[default]
    Auto,
    /// Require FUSE (fails closed when unsupported on the host OS).
    Fuse,
    /// Request WebDAV mount mode.
    WebDav,
}

/// Resolved concrete mount mechanism backing a [`MountedVolume`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MountMode {
    /// Zero-overhead direct local directory passthrough.
    DirectLocal,
    /// Host FUSE mount supervised via the managed `drive9` binary.
    Fuse,
    /// Host WebDAV mount supervised via the managed `drive9` binary.
    WebDav,
}

/// Parameters required to mount a local or TiDB FS volume onto a host path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountRequest {
    /// Logical volume target (local directory or regional TiDB FS prefix).
    pub target: VolumeTarget,
    /// Desired local mount directory (for `VolumeTarget::Local`, ignored in favor of `root_dir`).
    pub mountpoint: PathBuf,
    /// Workload durability / overlay profile.
    pub profile: MountProfile,
    /// Preferred mount driver mode (ignored for `VolumeTarget::Local`).
    pub requested_mode: RequestedMountMode,
    /// Requested credential access scope for remote mounts.
    pub access: AccessMode,
    /// Local overlay root directory required when mounting `CodingWorkspace` in FUSE mode.
    pub local_overlay_root: Option<PathBuf>,
    /// Optional unique client actor ID attached to remote requests for event self-filtering.
    pub actor_id: Option<String>,
}

/// Handle representing an active mounted volume usable as an ordinary host directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountedVolume {
    pub id: MountId,
    pub local_path: PathBuf,
    pub mode: MountMode,
    pub target: VolumeTarget,
}

/// Observed health state of a managed mount.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum MountHealth {
    Active,
    Degraded { reason: String },
    Stopped,
}

/// Diagnostic status snapshot for a managed mount.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MountStatus {
    pub id: MountId,
    pub mode: MountMode,
    pub local_path: PathBuf,
    pub health: MountHealth,
}

/// Host mount capabilities detected on the current machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct HostMountCapabilities {
    pub fuse_available: bool,
    pub webdav_available: bool,
}

/// Uniform host mount lifecycle controller.
///
/// Local volumes resolve to [`MountMode::DirectLocal`] with no-op `drain` and `unmount`,
/// allowing callers to treat local and cloud mounts identically.
#[async_trait]
pub trait MountManager: Send + Sync {
    /// Probes mount drivers available on the current host.
    async fn probe_capabilities(&self) -> HostMountCapabilities;

    /// Mounts the target volume and returns a usable local path.
    async fn mount(&self, req: MountRequest) -> CloudFsResult<MountedVolume>;

    /// Returns the current health and metadata of a mounted volume.
    async fn status(&self, id: &MountId) -> CloudFsResult<MountStatus>;

    /// Flushes any buffered local writes upstream before machine switch, sleep, or unmount.
    async fn drain(&self, id: &MountId, timeout: Duration) -> CloudFsResult<()>;

    /// Drains (when applicable) and unmounts a previously mounted volume.
    async fn unmount(&self, id: &MountId) -> CloudFsResult<()>;
}
