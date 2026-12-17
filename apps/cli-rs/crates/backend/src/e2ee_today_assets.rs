//! Opaque encrypted Today image chunks (`.agents/docs/today-rich-nodes.md` §3):
//! `PUT`/`GET /api/workspaces/:ws/today-assets/:assetId/chunks/:n` with the workspace
//! encrypted-attachment grant as bearer. Encryption happens in `lody_core::today`.

use super::{E2eeMachineBackend, MAX_ENCRYPTED_ATTACHMENT_WIRE_CHUNK_BYTES, validate_path_segment};
use crate::cloud_link::SecretString;
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use lody_ports::{PortError, PortErrorKind, PortResult};

fn chunk_url(base_url: &str, workspace_id: &str, asset_id: &str, index: u32) -> PortResult<String> {
    validate_path_segment(workspace_id, "workspaceId")?;
    validate_path_segment(asset_id, "assetId")?;
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "attachment base_url must not be empty",
        ));
    }
    Ok(format!(
        "{base}/api/workspaces/{workspace_id}/today-assets/{asset_id}/chunks/{index}"
    ))
}

fn require_token(token: &SecretString) -> PortResult<&str> {
    let tok = token.expose_secret();
    if tok.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "e2ee_attachment_unavailable: missing attachmentToken",
        ));
    }
    Ok(tok)
}

impl E2eeMachineBackend {
    /// Uploads one encrypted Today asset chunk (idempotent per asset and index).
    pub async fn put_today_asset_chunk(
        &self,
        base_url: &str,
        attachment_token: &SecretString,
        workspace_id: &str,
        asset_id: &str,
        index: u32,
        ciphertext: &[u8],
    ) -> PortResult<()> {
        if ciphertext.is_empty() || ciphertext.len() > MAX_ENCRYPTED_ATTACHMENT_WIRE_CHUNK_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "encrypted Today asset chunk size out of range",
            ));
        }
        let tok = require_token(attachment_token)?;
        let url = chunk_url(base_url, workspace_id, asset_id, index)?;
        let resp = self
            .http
            .put(&url)
            .bearer_auth(tok)
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .body(ciphertext.to_vec())
            .send()
            .await
            .map_err(|e| classify_transport_error("encrypted Today asset upload failed", e))?;
        let status = resp.status();
        if status.is_success() {
            return Ok(());
        }
        let retry_after = parse_retry_after_ms(resp.headers());
        let body = self.redact_text(resp.text().await.unwrap_or_default(), &[tok]);
        Err(classify_http_status_error(
            "encrypted Today asset upload",
            status,
            &body,
            retry_after,
        ))
    }

    /// Downloads one encrypted Today asset chunk, refusing bodies over one wire chunk.
    pub async fn get_today_asset_chunk(
        &self,
        base_url: &str,
        attachment_token: &SecretString,
        workspace_id: &str,
        asset_id: &str,
        index: u32,
    ) -> PortResult<Vec<u8>> {
        let tok = require_token(attachment_token)?;
        let url = chunk_url(base_url, workspace_id, asset_id, index)?;
        let mut resp = self
            .http
            .get(&url)
            .bearer_auth(tok)
            .send()
            .await
            .map_err(|e| classify_transport_error("encrypted Today asset download failed", e))?;
        let status = resp.status();
        if !status.is_success() {
            let retry_after = parse_retry_after_ms(resp.headers());
            let body = self.redact_text(resp.text().await.unwrap_or_default(), &[tok]);
            return Err(classify_http_status_error(
                "encrypted Today asset download",
                status,
                &body,
                retry_after,
            ));
        }
        let mut buf = Vec::new();
        while let Some(piece) = resp
            .chunk()
            .await
            .map_err(|e| classify_transport_error("encrypted Today asset stream failed", e))?
        {
            if buf.len().saturating_add(piece.len()) > MAX_ENCRYPTED_ATTACHMENT_WIRE_CHUNK_BYTES {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "encrypted Today asset chunk exceeded maximum size",
                ));
            }
            buf.extend_from_slice(&piece);
        }
        Ok(buf)
    }
}
