//! High-level 4 MiB AES-256-GCM chunked encrypted attachment seal/open helpers
//! delegating to [`lody_core::e2ee::encrypted_attachment`].

use lody_core::e2ee::encrypted_attachment::{
    AttachmentContext, EncryptedAttachmentChunk, EncryptedAttachmentDecryptor,
    EncryptedAttachmentEncryptor, EncryptedAttachmentKind, EncryptedAttachmentManifest,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use std::io::Cursor;

/// Complete encrypted attachment bundle (secret manifest + 4 MiB AES-GCM ciphertext chunks + plaintext SHA-256).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedAttachmentPackage {
    pub manifest: EncryptedAttachmentManifest,
    pub chunks: Vec<EncryptedAttachmentChunk>,
    pub sha256_hex: String,
}

/// Seals `plaintext` in 4 MiB AES-256-GCM chunks with fresh OS CSPRNG key and resource ID.
pub fn encrypt_attachment_bytes(
    workspace_id: &str,
    session_id: &str,
    kind: EncryptedAttachmentKind,
    file_name: &str,
    mime_type: &str,
    plaintext: &[u8],
) -> PortResult<SealedAttachmentPackage> {
    let size_bytes = u64::try_from(plaintext.len())
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "attachment size overflow"))?;
    let context = AttachmentContext {
        workspace_id: workspace_id.to_string(),
        session_id: session_id.to_string(),
    };
    let enc = EncryptedAttachmentEncryptor::new(context, kind, file_name, mime_type, size_bytes)?;
    let mut chunks = Vec::new();
    let mut reader = Cursor::new(plaintext);

    let (manifest, sha256_hex) = enc.encrypt_reader(&mut reader, |index, ciphertext| {
        let part_id = format!("part_{index}");
        chunks.push(EncryptedAttachmentChunk {
            resource_id: String::new(),
            part_index: index,
            part_id: part_id.clone(),
            ciphertext: ciphertext.to_vec(),
        });
        Ok(part_id)
    })?;
    for chunk in &mut chunks {
        chunk.resource_id = manifest.resource_id.clone();
    }
    if !plaintext.is_empty() && chunks.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "encrypted attachment produced zero chunks",
        ));
    }
    Ok(SealedAttachmentPackage {
        manifest,
        chunks,
        sha256_hex,
    })
}

/// Opens and authenticates 4 MiB AES-256-GCM encrypted attachment chunks against `manifest` and `(workspace_id, session_id)` AAD.
pub fn decrypt_attachment_bytes(
    workspace_id: &str,
    session_id: &str,
    manifest: &EncryptedAttachmentManifest,
    chunks: &[EncryptedAttachmentChunk],
) -> PortResult<Vec<u8>> {
    let context = AttachmentContext {
        workspace_id: workspace_id.to_string(),
        session_id: session_id.to_string(),
    };
    let dec = EncryptedAttachmentDecryptor::new(context, manifest.clone())?;
    let expected_parts = manifest.parts.len();
    if chunks.len() != expected_parts {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "encrypted attachment chunk count mismatch: expected {expected_parts}, got {}",
                chunks.len()
            ),
        ));
    }

    let mut ordered: Vec<&EncryptedAttachmentChunk> = chunks.iter().collect();
    ordered.sort_by_key(|c| c.part_index);
    let cap = usize::try_from(manifest.size_bytes).unwrap_or(0);
    let mut plaintext = Vec::with_capacity(cap);

    for (expected_idx, chunk) in ordered.into_iter().enumerate() {
        let idx = u32::try_from(expected_idx)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "part index overflow"))?;
        if chunk.part_index != idx {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "missing or out-of-sequence attachment chunk: expected {idx}, got {}",
                    chunk.part_index
                ),
            ));
        }
        if !chunk.resource_id.is_empty() && chunk.resource_id != manifest.resource_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "encrypted attachment resourceId mismatch",
            ));
        }
        let mut buf = chunk.ciphertext.clone();
        dec.decrypt_part_in_place(idx, &chunk.part_id, &mut buf)?;
        plaintext.extend_from_slice(&buf);
    }

    if u64::try_from(plaintext.len()).ok() != Some(manifest.size_bytes) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "decrypted attachment byte length mismatch",
        ));
    }
    Ok(plaintext)
}
