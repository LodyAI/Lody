//! Supervised TiDB FS mount manager and generic Local + Cloud composite mount manager.

use crate::command::{HostOs, build_drain_command, build_mount_command, build_unmount_command};
use async_trait::async_trait;
use cloudfs_core::{
    CloudFsError, CloudFsResult, CredentialProvider, HostMountCapabilities, MountHealth, MountId,
    MountManager, MountMode, MountProfile, MountRequest, MountStatus, MountedVolume, VolumeTarget,
};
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
const TIDBFS_MOUNT_ID_PREFIX: &str = "tidbfs-";

/// Runtime configuration for [`TiDbFsMountManager`].
#[derive(Debug, Clone)]
pub struct TiDbFsMountConfig {
    /// Path to the verified managed `drive9` binary (pinned into each [`LiveMount`] at mount time).
    pub drive9_binary: PathBuf,
    /// Directory used for isolated per-mount home/config dirs and default `local_overlay_root` trees.
    pub scratch_root: PathBuf,
    /// Grace window to observe whether the spawned `drive9` mount worker exits immediately on startup.
    pub startup_probe_delay: Duration,
    /// Default timeout passed to `drive9 umount --drain-timeout`.
    pub default_drain_timeout: Duration,
}

impl TiDbFsMountConfig {
    /// Creates a mount configuration using `drive9_binary` and rooted under `scratch_root`.
    pub fn new(drive9_binary: impl Into<PathBuf>, scratch_root: impl Into<PathBuf>) -> Self {
        Self {
            drive9_binary: drive9_binary.into(),
            scratch_root: scratch_root.into(),
            startup_probe_delay: Duration::from_millis(250),
            default_drain_timeout: Duration::from_secs(30),
        }
    }
}

struct LiveMount {
    binary: PathBuf,
    local_path: PathBuf,
    mode: MountMode,
    isolated_home_dir: PathBuf,
    stderr_tail: Arc<Mutex<String>>,
    child: Arc<AsyncMutex<Child>>,
}

/// CLI-host [`MountManager`] that supervises managed `drive9` mount worker processes.
pub struct TiDbFsMountManager {
    credentials: Arc<dyn CredentialProvider>,
    config: TiDbFsMountConfig,
    mounts: Mutex<HashMap<MountId, LiveMount>>,
}

impl TiDbFsMountManager {
    /// Constructs a TiDB FS mount manager using the supplied credential provider and config.
    pub fn new(credentials: Arc<dyn CredentialProvider>, config: TiDbFsMountConfig) -> Self {
        Self {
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

    async fn resolve_binary(&self) -> CloudFsResult<PathBuf> {
        let meta = tokio::fs::metadata(&self.config.drive9_binary)
            .await
            .map_err(|_| CloudFsError::NotFound {
                path: self.config.drive9_binary.display().to_string(),
            })?;
        if !meta.is_file() {
            return Err(CloudFsError::InvalidTarget {
                reason: format!(
                    "drive9 binary path `{}` is not a regular file",
                    self.config.drive9_binary.display()
                ),
            });
        }
        Ok(self.config.drive9_binary.clone())
    }
}

#[async_trait]
impl MountManager for TiDbFsMountManager {
    async fn probe_capabilities(&self) -> HostMountCapabilities {
        if self.resolve_binary().await.is_err() {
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
        if req.target.as_tidbfs().is_none() {
            return Err(CloudFsError::Unsupported {
                operation: "mount".to_owned(),
                reason: "TiDbFsMountManager only supports VolumeTarget::TiDbFs".to_owned(),
            });
        }

        let binary = self.resolve_binary().await?;
        let credential = self.credentials.get_token(&req.target, req.access).await?;
        let mount_uuid = Uuid::new_v4();
        let id = MountId::new(format!("{TIDBFS_MOUNT_ID_PREFIX}{mount_uuid}"));
        let mount_scratch = self.config.scratch_root.join(mount_uuid.to_string());
        let isolated_home_dir = mount_scratch.join("home");
        tokio::fs::create_dir_all(&isolated_home_dir)
            .await
            .map_err(|source| CloudFsError::Io {
                context: format!("create isolated home dir {}", isolated_home_dir.display()),
                source,
            })?;

        if let MountProfile::CodingWorkspace {
            ref mut local_overlay_root,
        } = req.profile
            && local_overlay_root.is_none()
        {
            let overlay = mount_scratch.join("overlay");
            tokio::fs::create_dir_all(&overlay)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("create local overlay dir {}", overlay.display()),
                    source,
                })?;
            *local_overlay_root = Some(overlay);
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
        let stderr_task = child.stderr.take().map(|mut stderr| {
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
            })
        });

        // Observe immediate startup failure (e.g. bad credentials, missing /dev/fuse).
        // Waiting with a bounded timeout returns as soon as a failing child exits and lets
        // the stderr drain task finish before reading diagnostics.
        if let Ok(wait_res) =
            tokio::time::timeout(self.config.startup_probe_delay, child.wait()).await
        {
            let exit_status = wait_res.map_err(|source| CloudFsError::Io {
                context: "wait on drive9 mount child".to_owned(),
                source,
            })?;
            if let Some(task) = stderr_task {
                drop(tokio::time::timeout(Duration::from_millis(200), task).await);
            }
            let diagnostics = stderr_tail.lock().trim().to_owned();
            return Err(CloudFsError::Unavailable {
                message: format!(
                    "drive9 mount exited immediately with {exit_status}: {diagnostics}"
                ),
            });
        }

        let live = LiveMount {
            binary,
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
        let (binary, local_path, mode, isolated_home_dir) = {
            let guard = self.mounts.lock();
            let live = guard.get(id).ok_or_else(|| CloudFsError::NotFound {
                path: id.to_string(),
            })?;
            (
                live.binary.clone(),
                live.local_path.clone(),
                live.mode,
                live.isolated_home_dir.clone(),
            )
        };

        if mode != MountMode::Fuse {
            // WebDAV writes synchronously per request and has no local write-back queue to drain.
            return Ok(());
        }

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
        let (binary, local_path, mode, isolated_home_dir, child) = {
            let guard = self.mounts.lock();
            let live = guard.get(id).ok_or_else(|| CloudFsError::NotFound {
                path: id.to_string(),
            })?;
            (
                live.binary.clone(),
                live.local_path.clone(),
                live.mode,
                live.isolated_home_dir.clone(),
                Arc::clone(&live.child),
            )
        };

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

/// Generic [`MountManager`] routing [`VolumeTarget::Local`] to `local` and
/// [`VolumeTarget::TiDbFs`] to `tidbfs` without duplicating mount-ownership maps.
pub struct CompositeMountManager<L: MountManager + ?Sized = dyn MountManager> {
    local: Arc<L>,
    tidbfs: Arc<TiDbFsMountManager>,
}

impl<L: MountManager + ?Sized> CompositeMountManager<L> {
    /// Creates a composite manager composing local passthrough and TiDB FS remote mounting.
    pub fn new(local: Arc<L>, tidbfs: Arc<TiDbFsMountManager>) -> Self {
        Self { local, tidbfs }
    }

    /// Drains and unmounts every live TiDB FS mount owned by the remote manager.
    pub async fn shutdown_all(&self) {
        self.tidbfs.shutdown_all().await;
    }

    fn is_tidbfs_mount_id(id: &MountId) -> bool {
        id.as_str().starts_with(TIDBFS_MOUNT_ID_PREFIX)
    }
}

#[async_trait]
impl<L: MountManager + ?Sized> MountManager for CompositeMountManager<L> {
    async fn probe_capabilities(&self) -> HostMountCapabilities {
        self.tidbfs.probe_capabilities().await
    }

    async fn mount(&self, req: MountRequest) -> CloudFsResult<MountedVolume> {
        match &req.target {
            VolumeTarget::Local(_) => self.local.mount(req).await,
            VolumeTarget::TiDbFs(_) => self.tidbfs.mount(req).await,
        }
    }

    async fn status(&self, id: &MountId) -> CloudFsResult<MountStatus> {
        if Self::is_tidbfs_mount_id(id) {
            self.tidbfs.status(id).await
        } else {
            self.local.status(id).await
        }
    }

    async fn drain(&self, id: &MountId, timeout: Duration) -> CloudFsResult<()> {
        if Self::is_tidbfs_mount_id(id) {
            self.tidbfs.drain(id, timeout).await
        } else {
            self.local.drain(id, timeout).await
        }
    }

    async fn unmount(&self, id: &MountId) -> CloudFsResult<()> {
        if Self::is_tidbfs_mount_id(id) {
            self.tidbfs.unmount(id).await
        } else {
            self.local.unmount(id).await
        }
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
