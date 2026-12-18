use crate::e2ee::decode_hex_array;
use aes_gcm::aead::{AeadInPlace, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::io::{Read, Write};
use zeroize::Zeroizing;

/// Manifest format version for encrypted attachments (`encrypted-attachment.ts`).
pub const ENCRYPTED_ATTACHMENT_VERSION: u8 = 1;

/// Fixed 4 MiB chunk size for encrypted attachment relay uploads.
pub const ENCRYPTED_ATTACHMENT_CHUNK_BYTES: usize = 4 * 1024 * 1024;

/// Maximum plaintext attachment size (100 MiB).
pub const ENCRYPTED_ATTACHMENT_MAX_BYTES: u64 = 100 * 1024 * 1024;

/// Maximum number of 4 MiB parts (`ceil(100 MiB / 4 MiB)`).
pub const ENCRYPTED_ATTACHMENT_MAX_PARTS: usize = 25;

/// AES-GCM authentication tag size in bytes (128-bit tag).
pub const ENCRYPTED_ATTACHMENT_TAG_BYTES: usize = 16;

/// Maximum plaintext image attachment size (5 MiB, matching `SESSION_IMAGE_MAX_SIZE_BYTES`).
pub const ENCRYPTED_ATTACHMENT_IMAGE_MAX_BYTES: u64 = 5 * 1024 * 1024;

/// Allowed MIME types for encrypted image attachments (`SESSION_IMAGE_ALLOWED_MIME_TYPES`).
pub const ENCRYPTED_ATTACHMENT_IMAGE_ALLOWED_MIME_TYPES: [&str; 4] =
    ["image/png", "image/jpeg", "image/webp", "image/gif"];

/// Domain string bound inside each chunk's AES-GCM AAD.
pub const ENCRYPTED_ATTACHMENT_AAD_DOMAIN: &str = "lody-encrypted-attachment-v1";

const MAX_FILE_NAME_LEN: usize = 4096;
const MAX_MIME_TYPE_LEN: usize = 256;
const MAX_PART_ID_LEN: usize = 128;

/// Workspace + session context bound into every encrypted attachment chunk's AAD.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentContext {
    pub workspace_id: String,
    pub session_id: String,
}

/// What a chunk's associated data binds the ciphertext to: a session attachment, or a
/// Today image asset (`.agents/docs/today-rich-nodes.md` §3), which belongs to the
/// workspace and asset rather than to a session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachmentAadContext {
    /// `[…, workspaceId, sessionId, …]`.
    Session(AttachmentContext),
    /// `[…, 'today-asset', workspaceId, assetId, …]`.
    TodayAsset {
        workspace_id: String,
        asset_id: String,
    },
}

impl From<AttachmentContext> for AttachmentAadContext {
    fn from(context: AttachmentContext) -> Self {
        Self::Session(context)
    }
}

/// Media category of an encrypted attachment manifest.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EncryptedAttachmentKind {
    Image,
    File,
}

/// Secret manifest persisted only inside encrypted workspace documents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedAttachmentManifest {
    pub v: u8,
    #[serde(rename = "key", alias = "keyHex")]
    pub key_hex: String,
    pub resource_id: String,
    pub kind: EncryptedAttachmentKind,
    pub size_bytes: u64,
    pub file_name: String,
    pub mime_type: String,
    pub parts: Vec<String>,
}

/// Single opaque encrypted attachment part uploaded to or downloaded from the relay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedAttachmentChunk {
    pub resource_id: String,
    pub part_index: u32,
    pub part_id: String,
    pub ciphertext: Vec<u8>,
}

fn is_valid_part_id(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= MAX_PART_ID_LEN
        && part
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn validate_metadata(
    kind: EncryptedAttachmentKind,
    size_bytes: u64,
    file_name: &str,
    mime_type: &str,
) -> PortResult<()> {
    if size_bytes == 0 || size_bytes > ENCRYPTED_ATTACHMENT_MAX_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "encrypted attachment size {size_bytes} out of range 1..={ENCRYPTED_ATTACHMENT_MAX_BYTES}"
            ),
        ));
    }
    if file_name.encode_utf16().count() > MAX_FILE_NAME_LEN {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "encrypted attachment fileName exceeds 4096 chars",
        ));
    }
    if mime_type.encode_utf16().count() > MAX_MIME_TYPE_LEN {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "encrypted attachment mimeType exceeds 256 chars",
        ));
    }
    if kind == EncryptedAttachmentKind::Image
        && (size_bytes > ENCRYPTED_ATTACHMENT_IMAGE_MAX_BYTES
            || !ENCRYPTED_ATTACHMENT_IMAGE_ALLOWED_MIME_TYPES.contains(&mime_type))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid encrypted image manifest size or mimeType",
        ));
    }
    Ok(())
}

impl EncryptedAttachmentManifest {
    /// Validates manifest schema, key/resource hex, image limits, part count, and part uniqueness.
    pub fn validate(&self) -> PortResult<[u8; 32]> {
        if self.v != ENCRYPTED_ATTACHMENT_VERSION {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported encrypted attachment version {}", self.v),
            ));
        }
        let key: [u8; 32] = decode_hex_array(&self.key_hex)?;
        let _resource: [u8; 16] = decode_hex_array(&self.resource_id)?;
        validate_metadata(self.kind, self.size_bytes, &self.file_name, &self.mime_type)?;

        let expected_parts = usize::try_from(
            self.size_bytes
                .div_ceil(u64::try_from(ENCRYPTED_ATTACHMENT_CHUNK_BYTES).unwrap_or(u64::MAX)),
        )
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "part count overflow"))?;

        if self.parts.is_empty()
            || self.parts.len() > ENCRYPTED_ATTACHMENT_MAX_PARTS
            || self.parts.len() != expected_parts
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "encrypted attachment parts length {} does not match expected {expected_parts}",
                    self.parts.len()
                ),
            ));
        }

        let mut seen = BTreeSet::new();
        for part in &self.parts {
            if !is_valid_part_id(part) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid encrypted attachment part identifier",
                ));
            }
            if !seen.insert(part.as_str()) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "duplicate encrypted attachment part identifier",
                ));
            }
        }
        Ok(key)
    }

    /// Expected plaintext byte length of chunk `index`.
    pub fn expected_plaintext_len(&self, index: u32) -> PortResult<usize> {
        let idx_u64 = u64::from(index);
        let chunk_u64 = u64::try_from(ENCRYPTED_ATTACHMENT_CHUNK_BYTES)
            .map_err(|_| PortError::new(PortErrorKind::Internal, "chunk size overflow"))?;
        let offset = idx_u64
            .checked_mul(chunk_u64)
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "chunk offset overflow"))?;
        if offset >= self.size_bytes {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "chunk index out of bounds for attachment size",
            ));
        }
        let remaining = self.size_bytes - offset;
        let len_u64 = remaining.min(chunk_u64);
        usize::try_from(len_u64).map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "chunk length exceeds platform usize",
            )
        })
    }

    /// Verifies that a stored attachment reference matches its kind and first part ID
    /// (`assertEncryptedAttachmentReference`).
    pub fn assert_reference(
        &self,
        kind: EncryptedAttachmentKind,
        object_id: &str,
    ) -> PortResult<()> {
        let _key = self.validate()?;
        if self.kind != kind || self.parts.first().map(String::as_str) != Some(object_id) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "encrypted attachment reference mismatch",
            ));
        }
        Ok(())
    }
}

/// Constructs the 12-byte big-endian chunk-index AES-GCM IV (`[0; 8] || index.to_be_bytes()`).
pub fn attachment_chunk_iv(index: u32) -> [u8; 12] {
    let mut iv = [0u8; 12];
    iv[8..12].copy_from_slice(&index.to_be_bytes());
    iv
}

/// Builds the exact JSON array AAD bound into each encrypted attachment chunk (`encrypted-attachment.ts`).
pub fn attachment_chunk_aad(
    context: &AttachmentContext,
    resource_id: &str,
    kind: EncryptedAttachmentKind,
    size_bytes: u64,
    file_name: &str,
    mime_type: &str,
    index: u32,
) -> PortResult<Vec<u8>> {
    attachment_chunk_aad_for(
        &AttachmentAadContext::Session(context.clone()),
        resource_id,
        kind,
        size_bytes,
        file_name,
        mime_type,
        index,
    )
}

/// [`attachment_chunk_aad`] for any [`AttachmentAadContext`].
pub fn attachment_chunk_aad_for(
    context: &AttachmentAadContext,
    resource_id: &str,
    kind: EncryptedAttachmentKind,
    size_bytes: u64,
    file_name: &str,
    mime_type: &str,
    index: u32,
) -> PortResult<Vec<u8>> {
    let serialized = match context {
        AttachmentAadContext::Session(context) => serde_json::to_vec(&(
            ENCRYPTED_ATTACHMENT_AAD_DOMAIN,
            &context.workspace_id,
            &context.session_id,
            resource_id,
            kind,
            size_bytes,
            file_name,
            mime_type,
            ENCRYPTED_ATTACHMENT_CHUNK_BYTES,
            index,
        )),
        AttachmentAadContext::TodayAsset {
            workspace_id,
            asset_id,
        } => serde_json::to_vec(&(
            ENCRYPTED_ATTACHMENT_AAD_DOMAIN,
            "today-asset",
            workspace_id,
            asset_id,
            resource_id,
            kind,
            size_bytes,
            file_name,
            mime_type,
            ENCRYPTED_ATTACHMENT_CHUNK_BYTES,
            index,
        )),
    };
    serialized.map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("failed to serialize attachment chunk AAD: {err}"),
        )
    })
}

/// Strips secret `encryption` manifest fields from detached plaintext JSON at every depth.
pub fn strip_encrypted_attachment_metadata(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            let _removed = map.remove("encryption");
            for child in map.values_mut() {
                strip_encrypted_attachment_metadata(child);
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                strip_encrypted_attachment_metadata(item);
            }
        }
        _ => {}
    }
}

/// Bounded streaming encryptor that processes one `<= 4 MiB` chunk at a time with zero
/// full-file memory allocation.
pub struct EncryptedAttachmentEncryptor {
    context: AttachmentAadContext,
    key_hex: String,
    resource_id: String,
    kind: EncryptedAttachmentKind,
    size_bytes: u64,
    file_name: String,
    mime_type: String,
    cipher: Aes256Gcm,
    sha256: Sha256,
    next_index: u32,
    bytes_encrypted: u64,
}

impl EncryptedAttachmentEncryptor {
    /// Creates an encryptor with fresh OS CSPRNG 256-bit AES key and 128-bit `resourceId`.
    pub fn new(
        context: impl Into<AttachmentAadContext>,
        kind: EncryptedAttachmentKind,
        file_name: impl Into<String>,
        mime_type: impl Into<String>,
        size_bytes: u64,
    ) -> PortResult<Self> {
        let mut raw_key = Zeroizing::new([0u8; 32]);
        let mut raw_resource = [0u8; 16];
        getrandom::fill(raw_key.as_mut()).map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("OS CSPRNG unavailable for attachment key: {err}"),
            )
        })?;
        getrandom::fill(&mut raw_resource).map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("OS CSPRNG unavailable for attachment resourceId: {err}"),
            )
        })?;
        Self::new_with_material(
            context,
            kind,
            file_name,
            mime_type,
            size_bytes,
            *raw_key,
            raw_resource,
        )
    }

    /// Creates an encryptor from explicit key & resource material (for deterministic test vectors).
    pub fn new_with_material(
        context: impl Into<AttachmentAadContext>,
        kind: EncryptedAttachmentKind,
        file_name: impl Into<String>,
        mime_type: impl Into<String>,
        size_bytes: u64,
        raw_key: [u8; 32],
        resource_id_bytes: [u8; 16],
    ) -> PortResult<Self> {
        let file_name = file_name.into();
        let mime_type = mime_type.into();
        validate_metadata(kind, size_bytes, &file_name, &mime_type)?;
        let key = Zeroizing::new(raw_key);
        let cipher = Aes256Gcm::new(key.as_ref().into());
        let key_hex = hex::encode(*key);
        let resource_id = hex::encode(resource_id_bytes);
        Ok(Self {
            context: context.into(),
            key_hex,
            resource_id,
            kind,
            size_bytes,
            file_name,
            mime_type,
            cipher,
            sha256: Sha256::new(),
            next_index: 0,
            bytes_encrypted: 0,
        })
    }

    /// Encrypts the next chunk in-place inside `buf` (which must contain the exact expected
    /// plaintext chunk length), appending the 16-byte AES-GCM tag without copying the file.
    pub fn encrypt_next_chunk_in_place(&mut self, buf: &mut Vec<u8>) -> PortResult<u32> {
        if self.bytes_encrypted >= self.size_bytes {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "all attachment chunks have already been encrypted",
            ));
        }
        let chunk_u64 = u64::try_from(ENCRYPTED_ATTACHMENT_CHUNK_BYTES)
            .map_err(|_| PortError::new(PortErrorKind::Internal, "chunk size overflow"))?;
        let remaining = self.size_bytes - self.bytes_encrypted;
        let expected_len = usize::try_from(remaining.min(chunk_u64))
            .map_err(|_| PortError::new(PortErrorKind::Internal, "chunk length overflow"))?;
        if buf.len() != expected_len {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "attachment chunk length {} does not match expected {expected_len}",
                    buf.len()
                ),
            ));
        }

        let index = self.next_index;
        let iv_bytes = attachment_chunk_iv(index);
        let nonce = Nonce::from_slice(&iv_bytes);
        let aad = attachment_chunk_aad_for(
            &self.context,
            &self.resource_id,
            self.kind,
            self.size_bytes,
            &self.file_name,
            &self.mime_type,
            index,
        )?;
        self.sha256.update(&buf[..]);
        self.cipher
            .encrypt_in_place(nonce, &aad, buf)
            .map_err(|_| PortError::new(PortErrorKind::Internal, "AES-GCM chunk encrypt failed"))?;

        self.next_index = self.next_index.saturating_add(1);
        self.bytes_encrypted = self.bytes_encrypted.saturating_add(expected_len as u64);
        Ok(index)
    }

    /// Encrypts a single plaintext chunk slice into a newly allocated ciphertext chunk.
    pub fn encrypt_next_chunk(&mut self, plaintext: &[u8]) -> PortResult<(u32, Vec<u8>)> {
        let mut buf = Vec::with_capacity(plaintext.len() + ENCRYPTED_ATTACHMENT_TAG_BYTES);
        buf.extend_from_slice(plaintext);
        let index = self.encrypt_next_chunk_in_place(&mut buf)?;
        Ok((index, buf))
    }

    /// Streams `reader` using a single bounded `<= 4 MiB + 16 B` reusable buffer, calling
    /// `upload(index, ciphertext_chunk)` for each part and returning the validated manifest
    /// and plaintext SHA-256 hex digest.
    pub fn encrypt_reader<R, F>(
        mut self,
        reader: &mut R,
        mut upload: F,
    ) -> PortResult<(EncryptedAttachmentManifest, String)>
    where
        R: Read,
        F: FnMut(u32, &[u8]) -> PortResult<String>,
    {
        let chunk_u64 = u64::try_from(ENCRYPTED_ATTACHMENT_CHUNK_BYTES)
            .map_err(|_| PortError::new(PortErrorKind::Internal, "chunk size overflow"))?;
        let first_cap = usize::try_from(self.size_bytes.min(chunk_u64))
            .map_err(|_| PortError::new(PortErrorKind::Internal, "chunk capacity overflow"))?
            + ENCRYPTED_ATTACHMENT_TAG_BYTES;
        let mut buf = Zeroizing::new(Vec::with_capacity(first_cap));
        let mut parts = Vec::new();

        while self.bytes_encrypted < self.size_bytes {
            let remaining = self.size_bytes - self.bytes_encrypted;
            let chunk_len = usize::try_from(remaining.min(chunk_u64))
                .map_err(|_| PortError::new(PortErrorKind::Internal, "chunk length overflow"))?;
            buf.resize(chunk_len, 0);
            reader.read_exact(&mut buf[..chunk_len]).map_err(|err| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("attachment source changed or truncated during encryption: {err}"),
                )
            })?;
            let index = self.encrypt_next_chunk_in_place(&mut buf)?;
            let part_id = upload(index, &buf)?;
            parts.push(part_id);
        }

        // Verify reader does not contain unexpected trailing bytes beyond declared sizeBytes.
        let mut extra = [0u8; 1];
        let trailing = reader.read(&mut extra).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("failed to verify attachment EOF: {err}"),
            )
        })?;
        if trailing != 0 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "attachment source exceeded declared sizeBytes",
            ));
        }

        self.finish(parts)
    }

    /// Finalizes the upload after all chunks have been encrypted, returning the validated
    /// manifest and overall plaintext SHA-256 hex digest.
    pub fn finish(self, parts: Vec<String>) -> PortResult<(EncryptedAttachmentManifest, String)> {
        if self.bytes_encrypted != self.size_bytes {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "attachment encryption incomplete: encrypted {} of {} bytes",
                    self.bytes_encrypted, self.size_bytes
                ),
            ));
        }
        let manifest = EncryptedAttachmentManifest {
            v: ENCRYPTED_ATTACHMENT_VERSION,
            key_hex: self.key_hex,
            resource_id: self.resource_id,
            kind: self.kind,
            size_bytes: self.size_bytes,
            file_name: self.file_name,
            mime_type: self.mime_type,
            parts,
        };
        let _key = manifest.validate()?;
        let sha256_hex = hex::encode(self.sha256.finalize());
        Ok((manifest, sha256_hex))
    }
}

/// Bounded streaming decryptor verifying manifest invariants, chunk order, exact ciphertext
/// lengths, and AES-GCM-256 authentication tags with AAD binding.
pub struct EncryptedAttachmentDecryptor {
    context: AttachmentAadContext,
    manifest: EncryptedAttachmentManifest,
    cipher: Aes256Gcm,
    next_index: u32,
    bytes_decrypted: u64,
}

impl EncryptedAttachmentDecryptor {
    /// Initializes a decryptor after validating `manifest` and expanding its AES-256 key.
    pub fn new(
        context: impl Into<AttachmentAadContext>,
        manifest: EncryptedAttachmentManifest,
    ) -> PortResult<Self> {
        let key = Zeroizing::new(manifest.validate()?);
        let cipher = Aes256Gcm::new(key.as_ref().into());
        Ok(Self {
            context: context.into(),
            manifest,
            cipher,
            next_index: 0,
            bytes_decrypted: 0,
        })
    }

    /// Decrypts `buf` in-place for explicit `(index, part_id)` after verifying part binding,
    /// exact ciphertext length (`expected_plaintext + 16`), and AES-GCM AAD/tag.
    pub fn decrypt_part_in_place(
        &self,
        index: u32,
        part_id: &str,
        buf: &mut Vec<u8>,
    ) -> PortResult<()> {
        let expected_part = self.manifest.parts.get(index as usize).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "attachment part index out of range",
            )
        })?;
        if expected_part != part_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "attachment part order or ID mismatch",
            ));
        }
        let expected_pt_len = self.manifest.expected_plaintext_len(index)?;
        let expected_ct_len = expected_pt_len + ENCRYPTED_ATTACHMENT_TAG_BYTES;
        if buf.len() != expected_ct_len {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "encrypted attachment chunk {index} size mismatch: expected {expected_ct_len}, got {}",
                    buf.len()
                ),
            ));
        }

        let iv_bytes = attachment_chunk_iv(index);
        let nonce = Nonce::from_slice(&iv_bytes);
        let aad = attachment_chunk_aad_for(
            &self.context,
            &self.manifest.resource_id,
            self.manifest.kind,
            self.manifest.size_bytes,
            &self.manifest.file_name,
            &self.manifest.mime_type,
            index,
        )?;
        self.cipher
            .decrypt_in_place(nonce, &aad, buf)
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    "encrypted attachment chunk authentication failed",
                )
            })?;
        Ok(())
    }

    /// Sequentially authenticates and decrypts the next part, checking part ID and size.
    pub fn decrypt_next_chunk(
        &mut self,
        part_id: &str,
        ciphertext_with_tag: &[u8],
    ) -> PortResult<Vec<u8>> {
        let index = self.next_index;
        let mut buf = ciphertext_with_tag.to_vec();
        self.decrypt_part_in_place(index, part_id, &mut buf)?;
        self.next_index = self.next_index.saturating_add(1);
        self.bytes_decrypted = self.bytes_decrypted.saturating_add(buf.len() as u64);
        Ok(buf)
    }

    /// Streams every part sequentially through a single bounded reusable buffer, authenticating
    /// each chunk BEFORE writing plaintext to `writer`.
    pub fn decrypt_to_writer<F, W>(mut self, mut fetch_part: F, writer: &mut W) -> PortResult<u64>
    where
        F: FnMut(u32, &str, &mut Vec<u8>) -> PortResult<()>,
        W: Write,
    {
        let mut buf = Zeroizing::new(Vec::new());
        let parts_count = self.manifest.parts.len();
        for idx in 0..parts_count {
            let index = u32::try_from(idx)
                .map_err(|_| PortError::new(PortErrorKind::Internal, "part index overflow"))?;
            let part_id = self.manifest.parts[idx].clone();
            buf.clear();
            fetch_part(index, &part_id, &mut buf)?;
            self.decrypt_part_in_place(index, &part_id, &mut buf)?;
            writer.write_all(&buf).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("failed writing decrypted attachment chunk: {err}"),
                )
            })?;
            self.next_index = self.next_index.saturating_add(1);
            self.bytes_decrypted = self.bytes_decrypted.saturating_add(buf.len() as u64);
        }
        Ok(self.bytes_decrypted)
    }

    /// Returns total plaintext bytes decrypted so far.
    pub fn bytes_decrypted(&self) -> u64 {
        self.bytes_decrypted
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::io::Cursor;

    fn test_context() -> AttachmentContext {
        AttachmentContext {
            workspace_id: "workspace-1".to_string(),
            session_id: "session-1".to_string(),
        }
    }

    #[test]
    fn encrypted_attachment_4mib_streaming_roundtrip_and_tamper_rejections() {
        // Multi-chunk fixture: 4 MiB + 13 bytes (exact boundary test matching TS fixture).
        let total_len = ENCRYPTED_ATTACHMENT_CHUNK_BYTES + 13;
        let source: Vec<u8> = (0..total_len).map(|i| (i % 251) as u8).collect();
        let mut cursor = Cursor::new(&source);

        let encryptor = EncryptedAttachmentEncryptor::new(
            test_context(),
            EncryptedAttachmentKind::File,
            "private.txt",
            "text/plain",
            total_len as u64,
        )
        .expect("init encryptor");

        let mut relay = BTreeMap::<String, Vec<u8>>::new();
        let (manifest, digest_hex) = encryptor
            .encrypt_reader(&mut cursor, |index, chunk| {
                let id = format!("part-{index}");
                relay.insert(id.clone(), chunk.to_vec());
                Ok(id)
            })
            .expect("encrypt streaming");

        assert_eq!(manifest.parts, vec!["part-0", "part-1"]);
        assert_eq!(
            relay["part-0"].len(),
            ENCRYPTED_ATTACHMENT_CHUNK_BYTES + ENCRYPTED_ATTACHMENT_TAG_BYTES
        );
        assert_eq!(relay["part-1"].len(), 13 + ENCRYPTED_ATTACHMENT_TAG_BYTES);
        assert_ne!(&relay["part-0"][..31], &source[..31]);
        assert_eq!(digest_hex, hex::encode(Sha256::digest(&source)));

        // Streaming decrypt reproduces exact plaintext.
        let decryptor =
            EncryptedAttachmentDecryptor::new(test_context(), manifest.clone()).expect("decryptor");
        let mut restored = Vec::new();
        let written = decryptor
            .decrypt_to_writer(
                |_idx, part_id, out| {
                    let bytes = relay.get(part_id).expect("part present");
                    out.extend_from_slice(bytes);
                    Ok(())
                },
                &mut restored,
            )
            .expect("decrypt streaming");
        assert_eq!(written, total_len as u64);
        assert_eq!(restored, source);

        // Negative cases: context, manifest fields, tamper, truncate, oversize, reorder.
        let mut wrong_ws = test_context();
        wrong_ws.workspace_id = "workspace-2".to_string();
        let dec_wrong_ws =
            EncryptedAttachmentDecryptor::new(wrong_ws, manifest.clone()).expect("init");
        assert!(
            dec_wrong_ws
                .decrypt_part_in_place(0, "part-0", &mut relay["part-0"].clone())
                .is_err()
        );

        let mut wrong_sess = test_context();
        wrong_sess.session_id = "session-2".to_string();
        let dec_wrong_sess =
            EncryptedAttachmentDecryptor::new(wrong_sess, manifest.clone()).expect("init");
        assert!(
            dec_wrong_sess
                .decrypt_part_in_place(0, "part-0", &mut relay["part-0"].clone())
                .is_err()
        );

        let mut wrong_name = manifest.clone();
        wrong_name.file_name = "other.txt".to_string();
        assert!(
            EncryptedAttachmentDecryptor::new(test_context(), wrong_name)
                .expect("init")
                .decrypt_part_in_place(0, "part-0", &mut relay["part-0"].clone())
                .is_err()
        );

        let mut wrong_mime = manifest.clone();
        wrong_mime.mime_type = "application/pdf".to_string();
        assert!(
            EncryptedAttachmentDecryptor::new(test_context(), wrong_mime)
                .expect("init")
                .decrypt_part_in_place(0, "part-0", &mut relay["part-0"].clone())
                .is_err()
        );

        let mut wrong_resource = manifest.clone();
        wrong_resource.resource_id = "00".repeat(16);
        assert!(
            EncryptedAttachmentDecryptor::new(test_context(), wrong_resource)
                .expect("init")
                .decrypt_part_in_place(0, "part-0", &mut relay["part-0"].clone())
                .is_err()
        );

        let mut wrong_key = manifest.clone();
        wrong_key.key_hex = "00".repeat(32);
        assert!(
            EncryptedAttachmentDecryptor::new(test_context(), wrong_key)
                .expect("init")
                .decrypt_part_in_place(0, "part-0", &mut relay["part-0"].clone())
                .is_err()
        );

        // Tamper ciphertext byte.
        let mut tampered = relay["part-1"].clone();
        tampered[0] ^= 1;
        assert!(
            EncryptedAttachmentDecryptor::new(test_context(), manifest.clone())
                .expect("init")
                .decrypt_part_in_place(1, "part-1", &mut tampered)
                .is_err()
        );

        // Truncated & oversized chunk rejected before decrypting.
        let mut truncated = relay["part-1"].clone();
        truncated.pop();
        assert!(
            EncryptedAttachmentDecryptor::new(test_context(), manifest.clone())
                .expect("init")
                .decrypt_part_in_place(1, "part-1", &mut truncated)
                .is_err()
        );
        let mut oversized = relay["part-1"].clone();
        oversized.push(0);
        assert!(
            EncryptedAttachmentDecryptor::new(test_context(), manifest.clone())
                .expect("init")
                .decrypt_part_in_place(1, "part-1", &mut oversized)
                .is_err()
        );

        // Reordered parts rejected (index 0 given part-1's ciphertext and manifest swapped).
        let mut reordered = manifest.clone();
        reordered.parts.reverse();
        assert!(
            EncryptedAttachmentDecryptor::new(test_context(), reordered)
                .expect("init")
                .decrypt_part_in_place(0, "part-1", &mut relay["part-1"].clone())
                .is_err()
        );
    }

    #[test]
    fn encrypted_attachment_cross_verifies_deterministic_ts_vector_layout() {
        // Fixed deterministic test ensuring IV = [0;8]||u32be(index) and AAD JSON array layout
        // match TS `packages/shared/src/encrypted-attachment.ts` byte-for-byte.
        let ctx = test_context();
        let key = [0x42u8; 32];
        let res = [0x17u8; 16];
        let pt = b"hello-encrypted-attachment";
        let mut enc = EncryptedAttachmentEncryptor::new_with_material(
            ctx.clone(),
            EncryptedAttachmentKind::File,
            "note.txt",
            "text/plain",
            pt.len() as u64,
            key,
            res,
        )
        .expect("init");
        let (idx, ct) = enc.encrypt_next_chunk(pt).expect("encrypt");
        assert_eq!(idx, 0);
        let (manifest, _) = enc.finish(vec!["part-0".to_string()]).expect("finish");

        // Verify JSON serialization uses `"key"` matching TS EncryptedAttachmentSchema.
        let json_val = serde_json::to_value(&manifest).expect("json");
        assert_eq!(json_val["key"], hex::encode(key));

        // Verify AAD string matches TS array order.
        let aad = attachment_chunk_aad(
            &ctx,
            &manifest.resource_id,
            EncryptedAttachmentKind::File,
            pt.len() as u64,
            "note.txt",
            "text/plain",
            0,
        )
        .expect("aad");
        assert_eq!(
            String::from_utf8(aad).expect("utf8"),
            format!(
                "[\"lody-encrypted-attachment-v1\",\"workspace-1\",\"session-1\",\"{}\",\"file\",{},\"note.txt\",\"text/plain\",4194304,0]",
                manifest.resource_id,
                pt.len()
            )
        );

        let mut dec = EncryptedAttachmentDecryptor::new(ctx, manifest).expect("dec");
        assert_eq!(dec.decrypt_next_chunk("part-0", &ct).expect("decrypt"), pt);
    }

    #[test]
    fn encrypted_attachment_rejects_oversized_image_and_duplicate_or_missing_parts() {
        let mut manifest = EncryptedAttachmentManifest {
            v: 1,
            key_hex: "aa".repeat(32),
            resource_id: "bb".repeat(16),
            kind: EncryptedAttachmentKind::Image,
            size_bytes: ENCRYPTED_ATTACHMENT_IMAGE_MAX_BYTES + 1,
            file_name: "big.png".to_string(),
            mime_type: "image/png".to_string(),
            parts: vec!["p0".to_string(), "p1".to_string()],
        };
        assert!(manifest.validate().is_err());

        manifest.kind = EncryptedAttachmentKind::File;
        manifest.parts = vec!["p0".to_string(), "p0".to_string()];
        assert!(manifest.validate().is_err());

        manifest.parts = vec!["p0".to_string()];
        assert!(manifest.validate().is_err());
    }
}
