//! Today image assets for native clients (contract §3): upload and a disk cache
//! that resolves a node's `image` to a local file. HTTP is supplied by the host
//! through [`TodayAssetTransport`] (the UniFFI crate implements it over the cloud
//! routes `POST/GET /api/workspaces/:ws/today-assets/...`). Encrypted images are
//! refused until the `today-asset` attachment context is specified.

use crate::today::types::TodayImageRef;
use async_trait::async_trait;
use lody_core::today::{
    TODAY_IMAGE_MAX_BYTES, TodayImageTransport, is_today_image_mime, today_asset_relative_path,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Cloud routes for Today assets; implementations add auth and the server origin.
#[async_trait]
pub trait TodayAssetTransport: Send + Sync {
    /// `POST /api/workspaces/:ws/today-assets/upload` (plaintext workspaces), idempotent per asset.
    async fn upload(
        &self,
        workspace_id: &str,
        asset_id: &str,
        mime: &str,
        bytes: Vec<u8>,
    ) -> PortResult<()>;
    /// `GET /api/workspaces/:ws/today-assets/:assetId`.
    async fn download(&self, workspace_id: &str, asset_id: &str) -> PortResult<Vec<u8>>;
}

/// Disk cache of Today assets at `<root>/today-assets/<ws>/<assetId>`. With `root` set to
/// the Lody data dir the layout coincides with the daemon's local-only store, so a
/// `transport: 'local'` image on this machine resolves without a download.
#[derive(Clone)]
pub struct TodayAssetCache {
    root: PathBuf,
    transport: Option<Arc<dyn TodayAssetTransport>>,
}

impl TodayAssetCache {
    /// A cache without cloud access resolves only files already on disk.
    pub fn new(root: impl Into<PathBuf>, transport: Option<Arc<dyn TodayAssetTransport>>) -> Self {
        Self {
            root: root.into(),
            transport,
        }
    }

    /// Where `asset_id` of `workspace_id` lives on disk (whether or not it exists yet).
    pub fn path_for(&self, workspace_id: &str, asset_id: &str) -> PortResult<PathBuf> {
        Ok(self
            .root
            .join(today_asset_relative_path(workspace_id, asset_id)?))
    }

    fn transport(&self) -> PortResult<&Arc<dyn TodayAssetTransport>> {
        self.transport.as_ref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Today image needs cloud access, which this client does not have",
            )
        })
    }

    /// Resolves an image to a local file: the cached copy, else a download. A `local` image
    /// stored on another machine, or an encrypted image, is `Unavailable`.
    pub async fn fetch(&self, workspace_id: &str, image: &TodayImageRef) -> PortResult<PathBuf> {
        let path = self.path_for(workspace_id, &image.asset_id)?;
        if path.is_file() {
            return Ok(path);
        }
        if image.transport == TodayImageTransport::Local {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!(
                    "Today image is stored on machine {}",
                    image.machine_id.as_deref().unwrap_or("unknown")
                ),
            ));
        }
        let transport = self.transport()?;
        if image.encryption.is_some() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Encrypted Today images are not readable yet",
            ));
        }
        let bytes = transport.download(workspace_id, &image.asset_id).await?;
        write_atomically(&path, &bytes)?;
        Ok(path)
    }

    /// Uploads prepared image bytes (already within the §3 size rules) of a plaintext
    /// workspace and keeps a cached copy.
    pub async fn upload(
        &self,
        workspace_id: &str,
        asset_id: &str,
        mime: &str,
        bytes: Vec<u8>,
    ) -> PortResult<()> {
        let path = self.path_for(workspace_id, asset_id)?;
        if !is_today_image_mime(mime) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Unsupported Today image type: {mime}"),
            ));
        }
        if bytes.len() as u64 > TODAY_IMAGE_MAX_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Today images are limited to 10 MB",
            ));
        }
        self.transport()?
            .upload(workspace_id, asset_id, mime, bytes.clone())
            .await?;
        write_atomically(&path, &bytes)
    }
}

fn write_atomically(path: &Path, bytes: &[u8]) -> PortResult<()> {
    let io = |err: std::io::Error| {
        PortError::new(
            PortErrorKind::Internal,
            format!("Today asset cache write failed: {err}"),
        )
    };
    let parent = path
        .parent()
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "Today asset path has no parent"))?;
    std::fs::create_dir_all(parent).map_err(io)?;
    let tmp = path.with_extension("partial");
    std::fs::write(&tmp, bytes).map_err(io)?;
    std::fs::rename(&tmp, path).map_err(io)
}
