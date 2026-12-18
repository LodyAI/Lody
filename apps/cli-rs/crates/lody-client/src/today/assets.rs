//! Today image assets for native clients (contract §3): upload and a disk cache
//! that resolves a node's `image` to a local file. HTTP is supplied by the host
//! through [`TodayAssetTransport`] (the UniFFI crate implements it over the cloud
//! routes `POST/GET /api/workspaces/:ws/today-assets/...`). Encrypted workspaces use
//! the §3 chunk format (`lody_core::today::seal_today_asset` / `open_today_asset`); the
//! cache holds decrypted files, like every other renderer's image cache.

use crate::today::types::TodayImageRef;
use async_trait::async_trait;
use lody_core::today::{
    TODAY_IMAGE_MAX_BYTES, TodayImageTransport, is_today_image_mime, open_today_asset,
    read_today_asset_encryption, seal_today_asset, today_asset_relative_path,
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
    /// `PUT …/today-assets/:assetId/chunks/:n` with the encrypted-attachment grant.
    async fn put_chunk(
        &self,
        _workspace_id: &str,
        _asset_id: &str,
        _index: u32,
        _bytes: Vec<u8>,
    ) -> PortResult<()> {
        Err(encrypted_unavailable())
    }
    /// `GET …/today-assets/:assetId/chunks/:n` with the encrypted-attachment grant.
    async fn get_chunk(
        &self,
        _workspace_id: &str,
        _asset_id: &str,
        _index: u32,
    ) -> PortResult<Vec<u8>> {
        Err(encrypted_unavailable())
    }
}

fn encrypted_unavailable() -> PortError {
    PortError::new(
        PortErrorKind::Unavailable,
        "Encrypted Today images need the workspace attachment grant",
    )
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
        let bytes = match read_today_asset_encryption(image)? {
            Some(manifest) => {
                let mut chunks = Vec::with_capacity(manifest.parts.len());
                for index in 0..manifest.parts.len() {
                    let index = u32::try_from(index).map_err(|_| {
                        PortError::new(PortErrorKind::InvalidInput, "Too many Today asset chunks")
                    })?;
                    chunks.push(
                        transport
                            .get_chunk(workspace_id, &image.asset_id, index)
                            .await?,
                    );
                }
                open_today_asset(workspace_id, image, |index| {
                    chunks
                        .get_mut(index as usize)
                        .map(std::mem::take)
                        .ok_or_else(|| {
                            PortError::new(PortErrorKind::Internal, "Today asset chunk missing")
                        })
                })?
            }
            None => transport.download(workspace_id, &image.asset_id).await?,
        };
        write_atomically(&path, &bytes)?;
        Ok(path)
    }

    /// Encrypts prepared image bytes with a fresh key, uploads the chunks, keeps a cached
    /// copy and returns the manifest JSON for the ref's `encryption`.
    pub async fn upload_encrypted(
        &self,
        workspace_id: &str,
        asset_id: &str,
        mime: &str,
        bytes: Vec<u8>,
    ) -> PortResult<String> {
        let path = self.path_for(workspace_id, asset_id)?;
        let sealed = seal_today_asset(workspace_id, asset_id, mime, &bytes)?;
        let transport = self.transport()?;
        for (index, chunk) in (0u32..).zip(sealed.chunks) {
            transport
                .put_chunk(workspace_id, asset_id, index, chunk)
                .await?;
        }
        write_atomically(&path, &bytes)?;
        Ok(sealed.encryption)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::today::types::TodayImageRef;
    use lody_core::today::create_today_asset_id;
    use std::collections::HashMap;
    use std::sync::Mutex;

    /// The cloud's view of encrypted chunks: opaque bytes per `(asset, index)`.
    #[derive(Default)]
    struct ChunkRelay(Mutex<HashMap<(String, u32), Vec<u8>>>);

    #[async_trait]
    impl TodayAssetTransport for ChunkRelay {
        async fn upload(&self, _: &str, _: &str, _: &str, _: Vec<u8>) -> PortResult<()> {
            unreachable!("encrypted workspaces never use the plaintext route")
        }
        async fn download(&self, _: &str, _: &str) -> PortResult<Vec<u8>> {
            unreachable!("encrypted workspaces never use the plaintext route")
        }
        async fn put_chunk(
            &self,
            _: &str,
            asset: &str,
            index: u32,
            bytes: Vec<u8>,
        ) -> PortResult<()> {
            self.0
                .lock()
                .unwrap()
                .insert((asset.to_string(), index), bytes);
            Ok(())
        }
        async fn get_chunk(&self, _: &str, asset: &str, index: u32) -> PortResult<Vec<u8>> {
            Ok(self.0.lock().unwrap()[&(asset.to_string(), index)].clone())
        }
    }

    #[tokio::test]
    async fn encrypted_images_upload_as_opaque_chunks_and_resolve_on_another_device() {
        let relay = Arc::new(ChunkRelay::default());
        let root = std::env::temp_dir().join(format!("lody-today-assets-{}", std::process::id()));
        let writer = TodayAssetCache::new(
            root.join("writer"),
            Some(relay.clone() as Arc<dyn TodayAssetTransport>),
        );
        let reader = TodayAssetCache::new(
            root.join("reader"),
            Some(relay.clone() as Arc<dyn TodayAssetTransport>),
        );
        let asset = create_today_asset_id(1, [3; 16]);
        let bytes = b"\x89PNG not really".to_vec();
        let encryption = writer
            .upload_encrypted("ws_1", &asset, "image/png", bytes.clone())
            .await
            .unwrap();
        // The relay never holds the plaintext.
        let stored = relay.0.lock().unwrap()[&(asset.clone(), 0)].clone();
        assert!(!stored.windows(bytes.len()).any(|w| w == bytes.as_slice()));

        let image = TodayImageRef {
            asset_id: asset.clone(),
            transport: TodayImageTransport::Cloud,
            machine_id: None,
            mime: "image/png".into(),
            bytes: bytes.len() as u64,
            width: 1,
            height: 1,
            display_width: None,
            display_height: None,
            alt: None,
            encryption: Some(encryption),
            thumbhash: None,
        };
        let path = reader.fetch("ws_1", &image).await.unwrap();
        assert_eq!(std::fs::read(path).unwrap(), bytes);
        std::fs::remove_dir_all(root).unwrap();
    }
}
