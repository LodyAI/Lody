//! Supervised TiDB FS mount manager and unified Local + Cloud composite mount manager.

use crate::binary::Drive9BinaryLocator;
use crate::command::{HostOs, build_drain_command, build_mount_command, build_unmount_command};
use async_trait::async_trait;
use cloudfs_core::{
    CloudFsError, CloudFsResult, CredentialProvider, HostMountCapabilities, MountHealth, MountId,
    MountManager, MountMode, MountProfile, MountRequest, MountStatus, MountedVolume, VolumeTarget,
};
use cloudfs_local::LocalMountManager;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Child;
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

const STDERR_TAIL_LIMIT_BYTES: usize = 16 * 1024;

/// Runtime configuration for [`TiDbFsMountManager`].
#[derive(Debug, Clone)]
pub struct TiDbFsMountConfig {
    /// Directory used for isolated per-mount home/config dirs and default `local_overlay_root` trees.
    pub scratch_root: PathBuf,
    /// Grace window to observe whether the spawned `drive9` mount worker exits immediately on startup.
    pub startup_probe_delay: Duration,
    /// Default timeout passed to `drive9 umount --drain-timeout`.
    pub default_drain_timeout: Duration,
}

impl TiDbFsMountConfig {
    /// Creates a mount configuration rooted under `scratch_root`.
    pub fn new(scratch_root: impl Into<PathBuf>) -> Self {
        Self {
            scratch_root: scratch_root.into(),
            startup_probe_delay: Duration::from_millis(250),
            default_drain_timeout: Duration::from_secs(30),
        }
    }
}

struct LiveMount {
    local_path: PathBuf,
    mode: MountMode,
    isolated_home_dir: PathBuf,
    stderr_tail: Arc<Mutex<String>>,
    child: Arc<AsyncMutex<Child>>,
}

/// CLI-host [`MountManager`] that supervises managed `drive9` mount worker processes.
pub struct TiDbFsMountManager {
    locator: Arc<dyn Drive9BinaryLocator>,
    credentials: Arc<dyn CredentialProvider>,
    config: TiDbFsMountConfig,
    mounts: Mutex<HashMap<MountId, LiveMount>>,
}

impl TiDbFsMountManager {
    /// Constructs a TiDB FS mount manager using the supplied binary locator and credential provider.
    pub fn new(
        locator: Arc<dyn Drive9BinaryLocator>,
        credentials: Arc<dyn CredentialProvider>,
        config: TiDbFsMountConfig,
    ) -> Self {
        Self {
            locator,
            credentials,
            config,
            mounts: Mutex::new(HashMap::new()),
        }
    }

    /// Best-effort shutdown hook draining and unmounting every live mount owned by this manager.
    pub async fn shutdown_all(&self) {
        let ids: Vec<MountId> = self.mounts.lock().keys().cloned().collect();
        for id in ids {
            if let Err(err) = self.unmount(&id).await {
                tracing::warn!(
                    mount_id = %id,
                    error = %err,
                    "failed to cleanly unmount TiDB FS mount on shutdown"
                );
            }
        }
    }
}

#[async_trait]
impl MountManager for TiDbFsMountManager {
    async fn probe_capabilities(&self) -> HostMountCapabilities {
        if self.locator.resolve().await.is_err() {
            return HostMountCapabilities::default();
        }
        match HostOs::current() {
            HostOs::Linux => HostMountCapabilities {
                fuse_available: tokio::fs::metadata("/dev/fuse").await.is_ok(),
                webdav_available: false,
            },
            HostOs::MacOs => HostMountCapabilities {
                fuse_available: macos_fuse_installed().await,
                webdav_available: true,
            },
            HostOs::Windows => HostMountCapabilities {
                fuse_available: false,
                webdav_available: true,
            },
            HostOs::Other => HostMountCapabilities::default(),
        }
    }

    async fn mount(&self, mut req: MountRequest) -> CloudFsResult<MountedVolume> {
        req.target.validate()?;
        if !matches!(req.target, VolumeTarget::TiDbFs { .. }) {
            return Err(CloudFsError::Unsupported {
                operation: "mount".to_owned(),
                reason: "TiDbFsMountManager only supports VolumeTarget::TiDbFs".to_owned(),
            });
        }

        let binary = self.locator.resolve().await?;
        let credential = self.credentials.get_token(&req.target, req.access).await?;
        let mount_uuid = Uuid::new_v4();
        let id = MountId::new(format!("tidbfs-{mount_uuid}"));
        let mount_scratch = self.config.scratch_root.join(mount_uuid.to_string());
        let isolated_home_dir = mount_scratch.join("home");
        tokio::fs::create_dir_all(&isolated_home_dir)
            .await
            .map_err(|source| CloudFsError::Io {
                context: format!("create isolated home dir {}", isolated_home_dir.display()),
                source,
            })?;

        if req.profile == MountProfile::CodingWorkspace && req.local_overlay_root.is_none() {
            let overlay = mount_scratch.join("overlay");
            tokio::fs::create_dir_all(&overlay)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("create local overlay dir {}", overlay.display()),
                    source,
                })?;
            req.local_overlay_root = Some(overlay);
        }

        let host_os = HostOs::current();
        if host_os != HostOs::Windows {
            tokio::fs::create_dir_all(&req.mountpoint)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("create mountpoint {}", req.mountpoint.display()),
                    source,
                })?;
        }

        let spec = build_mount_command(&binary, &req, &credential, &isolated_home_dir, host_os)?;
        let mut cmd = spec.to_tokio_command();
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|source| CloudFsError::Io {
            context: format!("spawn `{}`", spec.program.display()),
            source,
        })?;

        // Continuously drain child stderr into a bounded tail buffer so a long-lived
        // mount process can never block on a full stderr pipe.
        let stderr_tail = Arc::new(Mutex::new(String::new()));
        if let Some(mut stderr) = child.stderr.take() {
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                while let Ok(n) = stderr.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let chunk = String::from_utf8_lossy(&buf[..n]);
                    let mut guard = tail.lock();
                    guard.push_str(&chunk);
                    if guard.len() > STDERR_TAIL_LIMIT_BYTES {
                        let excess = guard.len() - STDERR_TAIL_LIMIT_BYTES;
                        let cut = guard
                            .char_indices()
                            .find(|(idx, _)| *idx >= excess)
                            .map_or(guard.len(), |(idx, _)| idx);
                        guard.drain(..cut);
                    }
                }
            });
        }

        // Observe immediate startup failure (e.g. bad credentials, missing /dev/fuse).
        tokio::time::sleep(self.config.startup_probe_delay).await;
        if let Some(exit_status) = child.try_wait().map_err(|source| CloudFsError::Io {
            context: "poll drive9 mount child".to_owned(),
            source,
        })? {
            let diagnostics = stderr_tail.lock().trim().to_owned();
            return Err(CloudFsError::Unavailable {
                message: format!(
                    "drive9 mount exited immediately with {exit_status}: {diagnostics}"
                ),
            });
        }

        let live = LiveMount {
            local_path: req.mountpoint.clone(),
            mode: spec.resolved_mode,
            isolated_home_dir,
            stderr_tail,
            child: Arc::new(AsyncMutex::new(child)),
        };
        self.mounts.lock().insert(id.clone(), live);

        Ok(MountedVolume {
            id,
            local_path: req.mountpoint,
            mode: spec.resolved_mode,
            target: req.target,
        })
    }

    async fn status(&self, id: &MountId) -> CloudFsResult<MountStatus> {
        let (local_path, mode, stderr_tail, child) = {
            let guard = self.mounts.lock();
            let live = guard.get(id).ok_or_else(|| CloudFsError::NotFound {
                path: id.to_string(),
            })?;
            (
                live.local_path.clone(),
                live.mode,
                Arc::clone(&live.stderr_tail),
                Arc::clone(&live.child),
            )
        };

        let mut child_guard = child.lock().await;
        let health = match child_guard.try_wait() {
            Ok(None) => MountHealth::Active,
            Ok(Some(status)) if status.success() => MountHealth::Stopped,
            Ok(Some(status)) => {
                let tail = stderr_tail.lock().trim().to_owned();
                MountHealth::Degraded {
                    reason: if tail.is_empty() {
                        format!("mount worker exited abnormally: {status}")
                    } else {
                        format!("mount worker exited abnormally ({status}): {tail}")
                    },
                }
            }
            Err(err) => MountHealth::Degraded {
                reason: format!("failed to poll mount worker: {err}"),
            },
        };

        Ok(MountStatus {
            id: id.clone(),
            mode,
            local_path,
            health,
        })
    }

    async fn drain(&self, id: &MountId, timeout: Duration) -> CloudFsResult<()> {
        let (local_path, mode, isolated_home_dir) = {
            let guard = self.mounts.lock();
            let live = guard.get(id).ok_or_else(|| CloudFsError::NotFound {
                path: id.to_string(),
            })?;
            (
                live.local_path.clone(),
                live.mode,
                live.isolated_home_dir.clone(),
            )
        };

        if mode != MountMode::Fuse {
            // WebDAV writes synchronously per request and has no local write-back queue to drain.
            return Ok(());
        }

        let binary = self.locator.resolve().await?;
        let spec = build_drain_command(
            &binary,
            &local_path,
            timeout,
            &isolated_home_dir,
            HostOs::current(),
        );
        let output = spec
            .to_tokio_command()
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|source| CloudFsError::Io {
                context: format!("run drive9 mount drain for `{}`", local_path.display()),
                source,
            })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(CloudFsError::Unavailable {
                message: format!(
                    "drive9 mount drain failed ({}): {}",
                    output.status,
                    stderr.trim()
                ),
            });
        }
        Ok(())
    }

    async fn unmount(&self, id: &MountId) -> CloudFsResult<()> {
        // Keep ownership registered until `drive9 umount --require-drain` succeeds so a
        // failed drain/unmount leaves the mount inspectable and retryable without losing data.
        let (local_path, mode, isolated_home_dir, child) = {
            let guard = self.mounts.lock();
            let live = guard.get(id).ok_or_else(|| CloudFsError::NotFound {
                path: id.to_string(),
            })?;
            (
                live.local_path.clone(),
                live.mode,
                live.isolated_home_dir.clone(),
                Arc::clone(&live.child),
            )
        };

        let binary = self.locator.resolve().await?;
        let drain_before_stop = mode == MountMode::Fuse;
        let spec = build_unmount_command(
            &binary,
            &local_path,
            drain_before_stop,
            self.config.default_drain_timeout,
            &isolated_home_dir,
            HostOs::current(),
        );

        let output = spec
            .to_tokio_command()
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|source| CloudFsError::Io {
                context: format!("run drive9 umount for `{}`", local_path.display()),
                source,
            })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(CloudFsError::Unavailable {
                message: format!(
                    "drive9 umount failed ({}): {}",
                    output.status,
                    stderr.trim()
                ),
            });
        }

        let mut child_guard = child.lock().await;
        if child_guard.try_wait().ok().flatten().is_none() {
            if let Err(err) = child_guard.kill().await {
                tracing::debug!(error = %err, "failed to kill drive9 mount child after unmount");
            }
            if let Err(err) = child_guard.wait().await {
                tracing::debug!(error = %err, "failed to reap drive9 mount child after unmount");
            }
        }
        drop(child_guard);

        self.mounts.lock().remove(id);
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MountOwner {
    Local,
    TiDbFs,
}

/// Unified [`MountManager`] routing [`VolumeTarget::Local`] to [`LocalMountManager`] and
/// [`VolumeTarget::TiDbFs`] to [`TiDbFsMountManager`] behind one interface.
pub struct CompositeMountManager {
    local: Arc<LocalMountManager>,
    tidbfs: Arc<TiDbFsMountManager>,
    owners: Mutex<HashMap<MountId, MountOwner>>,
}

impl CompositeMountManager {
    /// Creates a composite manager composing local passthrough and TiDB FS remote mounting.
    pub fn new(local: Arc<LocalMountManager>, tidbfs: Arc<TiDbFsMountManager>) -> Self {
        Self {
            local,
            tidbfs,
            owners: Mutex::new(HashMap::new()),
        }
    }
}

#[async_trait]
impl MountManager for CompositeMountManager {
    async fn probe_capabilities(&self) -> HostMountCapabilities {
        self.tidbfs.probe_capabilities().await
    }

    async fn mount(&self, req: MountRequest) -> CloudFsResult<MountedVolume> {
        let (owner, mounted) = match &req.target {
            VolumeTarget::Local { .. } => (MountOwner::Local, self.local.mount(req).await?),
            VolumeTarget::TiDbFs { .. } => (MountOwner::TiDbFs, self.tidbfs.mount(req).await?),
        };
        self.owners.lock().insert(mounted.id.clone(), owner);
        Ok(mounted)
    }

    async fn status(&self, id: &MountId) -> CloudFsResult<MountStatus> {
        let owner = self
            .owners
            .lock()
            .get(id)
            .copied()
            .ok_or_else(|| CloudFsError::NotFound {
                path: id.to_string(),
            })?;
        match owner {
            MountOwner::Local => self.local.status(id).await,
            MountOwner::TiDbFs => self.tidbfs.status(id).await,
        }
    }

    async fn drain(&self, id: &MountId, timeout: Duration) -> CloudFsResult<()> {
        let owner = self
            .owners
            .lock()
            .get(id)
            .copied()
            .ok_or_else(|| CloudFsError::NotFound {
                path: id.to_string(),
            })?;
        match owner {
            MountOwner::Local => self.local.drain(id, timeout).await,
            MountOwner::TiDbFs => self.tidbfs.drain(id, timeout).await,
        }
    }

    async fn unmount(&self, id: &MountId) -> CloudFsResult<()> {
        let owner = self
            .owners
            .lock()
            .get(id)
            .copied()
            .ok_or_else(|| CloudFsError::NotFound {
                path: id.to_string(),
            })?;
        match owner {
            MountOwner::Local => self.local.unmount(id).await?,
            MountOwner::TiDbFs => self.tidbfs.unmount(id).await?,
        }
        self.owners.lock().remove(id);
        Ok(())
    }
}

async fn macos_fuse_installed() -> bool {
    const CANDIDATES: &[&str] = &[
        "/Library/Filesystems/macfuse.fs",
        "/usr/local/bin/mount_fusefs",
        "/opt/homebrew/bin/mount_fusefs",
    ];
    for path in CANDIDATES {
        if tokio::fs::metadata(path).await.is_ok() {
            return true;
        }
    }
    false
}
