//! Zero-overhead passthrough [`MountManager`] for pure local volumes.

use async_trait::async_trait;
use cloudfs_core::{
    CloudFsError, CloudFsResult, HostMountCapabilities, MountHealth, MountId, MountManager,
    MountMode, MountRequest, MountStatus, MountedVolume,
};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use uuid::Uuid;

/// Passthrough [`MountManager`] that exposes [`VolumeTarget::Local`] directories directly.
///
/// Requires zero host drivers or subprocesses; `drain` and `unmount` are safe no-ops
/// that never delete files from the underlying directory.
#[derive(Debug, Default)]
pub struct LocalMountManager {
    mounts: Mutex<HashMap<MountId, PathBuf>>,
}

impl LocalMountManager {
    /// Creates an empty local mount manager.
    pub fn new() -> Self {
        Self::default()
    }

    fn lock_mounts(&self) -> CloudFsResult<MutexGuard<'_, HashMap<MountId, PathBuf>>> {
        self.mounts.lock().map_err(|_| CloudFsError::Unavailable {
            message: "local mount registry lock poisoned".to_owned(),
        })
    }
}

#[async_trait]
impl MountManager for LocalMountManager {
    async fn probe_capabilities(&self) -> HostMountCapabilities {
        HostMountCapabilities::default()
    }

    async fn mount(&self, req: MountRequest) -> CloudFsResult<MountedVolume> {
        let Some(local_target) = req.target.as_local() else {
            return Err(CloudFsError::Unsupported {
                operation: "mount".to_owned(),
                reason: "LocalMountManager only supports VolumeTarget::Local".to_owned(),
            });
        };
        let root_dir = local_target.root_dir().to_path_buf();

        if let Ok(meta) = tokio::fs::symlink_metadata(&root_dir).await {
            if meta.file_type().is_symlink() {
                return Err(CloudFsError::InvalidPath {
                    path: root_dir.display().to_string(),
                    reason: "local volume root must not be a symbolic link".to_owned(),
                });
            }
            if !meta.is_dir() {
                return Err(CloudFsError::InvalidTarget {
                    reason: format!("{} exists and is not a directory", root_dir.display()),
                });
            }
        } else {
            tokio::fs::create_dir_all(&root_dir)
                .await
                .map_err(|source| CloudFsError::Io {
                    context: format!("create local mount dir {}", root_dir.display()),
                    source,
                })?;
        }

        let id = MountId::new(format!("local-{}", Uuid::new_v4()));
        self.lock_mounts()?.insert(id.clone(), root_dir.clone());

        Ok(MountedVolume {
            id,
            local_path: root_dir,
            mode: MountMode::DirectLocal,
            target: req.target,
        })
    }

    async fn status(&self, id: &MountId) -> CloudFsResult<MountStatus> {
        let local_path =
            self.lock_mounts()?
                .get(id)
                .cloned()
                .ok_or_else(|| CloudFsError::NotFound {
                    path: id.to_string(),
                })?;

        let health = match tokio::fs::metadata(&local_path).await {
            Ok(meta) if meta.is_dir() => MountHealth::Active,
            Ok(_) => MountHealth::Degraded {
                reason: "target path is no longer a directory".to_owned(),
            },
            Err(err) => MountHealth::Degraded {
                reason: format!("local path inaccessible: {err}"),
            },
        };

        Ok(MountStatus {
            id: id.clone(),
            mode: MountMode::DirectLocal,
            local_path,
            health,
        })
    }

    async fn drain(&self, id: &MountId, _timeout: Duration) -> CloudFsResult<()> {
        if !self.lock_mounts()?.contains_key(id) {
            return Err(CloudFsError::NotFound {
                path: id.to_string(),
            });
        }
        Ok(())
    }

    async fn unmount(&self, id: &MountId) -> CloudFsResult<()> {
        if self.lock_mounts()?.remove(id).is_none() {
            return Err(CloudFsError::NotFound {
                path: id.to_string(),
            });
        }
        Ok(())
    }
}
