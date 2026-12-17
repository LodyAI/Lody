//! Today image assets shared by the daemon store and native disk caches (contract §3):
//! the on-disk layout `today-assets/<workspaceId>/<assetId>`, and the encrypted chunk
//! format of encrypted workspaces (TS `uploadTodayAsset` / `downloadTodayAsset`).

use super::TODAY_IMAGE_MAX_BYTES;
use super::rich_node::{TodayImageRef, is_today_asset_id, is_today_image_mime};
use crate::e2ee::{
    AttachmentAadContext, ENCRYPTED_ATTACHMENT_CHUNK_BYTES, EncryptedAttachmentDecryptor,
    EncryptedAttachmentEncryptor, EncryptedAttachmentKind, EncryptedAttachmentManifest,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use std::path::PathBuf;

/// An encrypted Today asset is at most this many 4 MB chunks (the 10 MB limit).
pub const TODAY_ASSET_MAX_CHUNKS: usize = 3;

/// The ciphertext chunks of one encrypted Today asset (`chunks/:n`, `n` = index) and the
/// manifest JSON stored in the ref's `encryption`.
#[derive(Debug)]
pub struct SealedTodayAsset {
    pub encryption: String,
    pub chunks: Vec<Vec<u8>>,
}

fn invalid_reference() -> PortError {
    PortError::new(PortErrorKind::InvalidInput, "Invalid Today asset reference")
}

fn today_aad(workspace_id: &str, asset_id: &str) -> AttachmentAadContext {
    AttachmentAadContext::TodayAsset {
        workspace_id: workspace_id.to_string(),
        asset_id: asset_id.to_string(),
    }
}

/// Encrypts an image's final bytes with a fresh key: manifest `kind: 'file'`, `fileName`
/// = the asset id, `mimeType` = `mime`, `parts` = `["0", "1", …]`.
pub fn seal_today_asset(
    workspace_id: &str,
    asset_id: &str,
    mime: &str,
    bytes: &[u8],
) -> PortResult<SealedTodayAsset> {
    if !is_today_asset_id(asset_id) {
        return Err(invalid_reference());
    }
    if !is_today_image_mime(mime) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Unsupported Today image type",
        ));
    }
    if bytes.is_empty() || bytes.len() as u64 > TODAY_IMAGE_MAX_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Today image exceeds the 10 MB limit",
        ));
    }
    let mut encryptor = EncryptedAttachmentEncryptor::new(
        today_aad(workspace_id, asset_id),
        EncryptedAttachmentKind::File,
        asset_id,
        mime,
        bytes.len() as u64,
    )?;
    let mut chunks = Vec::new();
    let mut parts = Vec::new();
    for plaintext in bytes.chunks(ENCRYPTED_ATTACHMENT_CHUNK_BYTES) {
        let (index, ciphertext) = encryptor.encrypt_next_chunk(plaintext)?;
        parts.push(index.to_string());
        chunks.push(ciphertext);
    }
    let (manifest, _sha256) = encryptor.finish(parts)?;
    let encryption = serde_json::to_string(&manifest)
        .map_err(|err| PortError::from_source(PortErrorKind::Internal, "manifest", err))?;
    Ok(SealedTodayAsset { encryption, chunks })
}

/// The manifest of an encrypted ref, checked against the ref it is stored in (TS
/// `readTodayAssetEncryption`); `None` for a plaintext ref.
pub fn read_today_asset_encryption(
    image: &TodayImageRef,
) -> PortResult<Option<EncryptedAttachmentManifest>> {
    let Some(raw) = image.encryption.as_deref() else {
        return Ok(None);
    };
    let manifest: EncryptedAttachmentManifest =
        serde_json::from_str(raw).map_err(|_| invalid_reference())?;
    manifest.validate().map_err(|_| invalid_reference())?;
    let parts_in_order = manifest
        .parts
        .iter()
        .enumerate()
        .all(|(index, part)| *part == index.to_string());
    if manifest.kind != EncryptedAttachmentKind::File
        || manifest.file_name != image.asset_id
        || manifest.mime_type != image.mime
        || manifest.size_bytes != image.bytes
        || manifest.parts.len() > TODAY_ASSET_MAX_CHUNKS
        || !parts_in_order
    {
        return Err(invalid_reference());
    }
    Ok(Some(manifest))
}

/// Decrypts an encrypted asset, authenticating each chunk `fetch(index)` returns.
pub fn open_today_asset(
    workspace_id: &str,
    image: &TodayImageRef,
    mut fetch: impl FnMut(u32) -> PortResult<Vec<u8>>,
) -> PortResult<Vec<u8>> {
    let manifest = read_today_asset_encryption(image)?.ok_or_else(invalid_reference)?;
    let decryptor =
        EncryptedAttachmentDecryptor::new(today_aad(workspace_id, &image.asset_id), manifest)?;
    let mut out = Vec::with_capacity(usize::try_from(image.bytes).unwrap_or(0));
    decryptor.decrypt_to_writer(
        |index, _part, buf| {
            *buf = fetch(index)?;
            Ok(())
        },
        &mut out,
    )?;
    Ok(out)
}

/// Directory name under the Lody data dir (daemon store) or a client cache root.
pub const TODAY_ASSETS_DIR: &str = "today-assets";

/// `today-assets/<workspaceId>/<assetId>`, rejecting ids that could escape the directory.
pub fn today_asset_relative_path(workspace_id: &str, asset_id: &str) -> PortResult<PathBuf> {
    let workspace_ok = !workspace_id.is_empty()
        && workspace_id.len() <= 128
        && workspace_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !workspace_ok || !is_today_asset_id(asset_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid Today asset reference",
        ));
    }
    Ok(PathBuf::from(TODAY_ASSETS_DIR)
        .join(workspace_id)
        .join(asset_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::e2ee::attachment_chunk_aad_for;
    use crate::today::{TodayImageTransport, rich_node::create_today_asset_id};

    fn cloud_ref(asset_id: &str, mime: &str, bytes: u64, encryption: String) -> TodayImageRef {
        TodayImageRef {
            asset_id: asset_id.to_string(),
            transport: TodayImageTransport::Cloud,
            machine_id: None,
            mime: mime.to_string(),
            bytes,
            width: 10,
            height: 10,
            display_width: None,
            display_height: None,
            alt: None,
            encryption: Some(encryption),
            thumbhash: None,
        }
    }

    #[test]
    fn today_asset_chunks_bind_the_workspace_and_asset() {
        // The §3 associated data, byte for byte.
        let aad = attachment_chunk_aad_for(
            &today_aad("ws_1", "ta_x"),
            "rid",
            EncryptedAttachmentKind::File,
            7,
            "ta_x",
            "image/png",
            1,
        )
        .expect("aad");
        assert_eq!(
            String::from_utf8(aad).expect("utf8"),
            r#"["lody-encrypted-attachment-v1","today-asset","ws_1","ta_x","rid","file",7,"ta_x","image/png",4194304,1]"#
        );

        let asset = create_today_asset_id(5, [1; 16]);
        let bytes: Vec<u8> = (0..ENCRYPTED_ATTACHMENT_CHUNK_BYTES + 9)
            .map(|i| (i % 253) as u8)
            .collect();
        let sealed = seal_today_asset("ws_1", &asset, "image/png", &bytes).expect("seal");
        assert_eq!(sealed.chunks.len(), 2);
        let image = cloud_ref(
            &asset,
            "image/png",
            bytes.len() as u64,
            sealed.encryption.clone(),
        );
        let fetch = |index: u32| Ok(sealed.chunks[index as usize].clone());
        assert_eq!(
            open_today_asset("ws_1", &image, fetch).expect("open"),
            bytes
        );
        // Another workspace cannot authenticate the chunks.
        assert!(open_today_asset("ws_2", &image, fetch).is_err());
        // A manifest copied onto another asset or MIME type is refused before decrypting.
        let other = create_today_asset_id(6, [2; 16]);
        let moved = cloud_ref(
            &other,
            "image/png",
            bytes.len() as u64,
            sealed.encryption.clone(),
        );
        assert!(read_today_asset_encryption(&moved).is_err());
        let relabeled = cloud_ref(&asset, "image/gif", bytes.len() as u64, sealed.encryption);
        assert!(read_today_asset_encryption(&relabeled).is_err());
    }

    #[test]
    fn asset_paths_cannot_escape_the_store() {
        let asset = create_today_asset_id(5, [1; 16]);
        assert!(today_asset_relative_path("ws_1", &asset).is_ok());
        assert!(today_asset_relative_path("../x", &asset).is_err());
        assert!(today_asset_relative_path("ws_1", "ta_../../etc").is_err());
    }
}
