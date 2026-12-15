//! UniFFI bindings for 4 MiB AES-256-GCM chunked encrypted attachment seal/open.

use crate::MobileLodyClient;
use crate::types::MobileClientError;
use lody_client::{decrypt_attachment_bytes, encrypt_attachment_bytes};
use lody_core::e2ee::encrypted_attachment::{
    EncryptedAttachmentChunk, EncryptedAttachmentKind, EncryptedAttachmentManifest,
};

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileEncryptedAttachmentChunk {
    pub part_index: u32,
    pub part_id: String,
    pub ciphertext: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileSealedAttachment {
    pub manifest_json: String,
    pub chunks: Vec<MobileEncryptedAttachmentChunk>,
    pub sha256_hex: String,
}

#[uniffi::export]
impl MobileLodyClient {
    /// Encrypts an arbitrary attachment payload into 4 MiB AES-256-GCM chunks and returns the
    /// manifest JSON + chunks + SHA-256 hex digest.
    pub fn seal_encrypted_attachment(
        &self,
        workspace_id: String,
        session_id: String,
        kind: String,
        file_name: String,
        mime_type: String,
        plaintext: Vec<u8>,
    ) -> Result<MobileSealedAttachment, MobileClientError> {
        let parsed_kind = match kind.trim() {
            "image" => EncryptedAttachmentKind::Image,
            "file" => EncryptedAttachmentKind::File,
            other => {
                return Err(MobileClientError::invalid_input(format!(
                    "unsupported encrypted attachment kind '{other}'"
                )));
            }
        };
        let pkg = encrypt_attachment_bytes(
            &workspace_id,
            &session_id,
            parsed_kind,
            &file_name,
            &mime_type,
            &plaintext,
        )?;
        let manifest_json = serde_json::to_string(&pkg.manifest).map_err(|e| {
            MobileClientError::internal(format!("serialize attachment manifest: {e}"))
        })?;
        let chunks = pkg
            .chunks
            .into_iter()
            .map(|c| MobileEncryptedAttachmentChunk {
                part_index: c.part_index,
                part_id: c.part_id,
                ciphertext: c.ciphertext,
            })
            .collect();
        Ok(MobileSealedAttachment {
            manifest_json,
            chunks,
            sha256_hex: pkg.sha256_hex,
        })
    }

    /// Decrypts and authenticates 4 MiB AES-256-GCM chunks against `manifest_json` and `(workspace_id, session_id)`.
    pub fn open_encrypted_attachment(
        &self,
        workspace_id: String,
        session_id: String,
        manifest_json: String,
        chunks: Vec<MobileEncryptedAttachmentChunk>,
    ) -> Result<Vec<u8>, MobileClientError> {
        let manifest: EncryptedAttachmentManifest =
            serde_json::from_str(&manifest_json).map_err(|e| {
                MobileClientError::invalid_input(format!("invalid attachment manifest JSON: {e}"))
            })?;
        let core_chunks: Vec<EncryptedAttachmentChunk> = chunks
            .into_iter()
            .map(|c| EncryptedAttachmentChunk {
                resource_id: manifest.resource_id.clone(),
                part_index: c.part_index,
                part_id: c.part_id,
                ciphertext: c.ciphertext,
            })
            .collect();
        Ok(decrypt_attachment_bytes(
            &workspace_id,
            &session_id,
            &manifest,
            &core_chunks,
        )?)
    }
}
