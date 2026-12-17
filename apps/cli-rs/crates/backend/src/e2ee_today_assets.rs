//! Opaque encrypted Today image chunks (`.agents/docs/today-rich-nodes.md` §3):
//! `PUT`/`GET /api/workspaces/:ws/today-assets/:assetId/chunks/:n` on the main API
//! origin (the plaintext Today asset routes' origin, not the E2EE attachment service),
//! with the workspace encrypted-attachment grant as bearer. Encryption happens in
//! `lody_core::today`.

use super::{E2eeMachineBackend, MAX_ENCRYPTED_ATTACHMENT_WIRE_CHUNK_BYTES, validate_path_segment};
use crate::cloud_link::SecretString;
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use lody_ports::{PortError, PortErrorKind, PortResult};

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
    /// `chunks/:n` of a Today asset on the main API origin.
    pub fn today_asset_chunk_url(
        &self,
        workspace_id: &str,
        asset_id: &str,
        index: u32,
    ) -> PortResult<String> {
        validate_path_segment(workspace_id, "workspaceId")?;
        validate_path_segment(asset_id, "assetId")?;
        let base = crate::cloud_attachments::api_origin(&self.profile)
            .trim()
            .trim_end_matches('/');
        Ok(format!(
            "{base}/api/workspaces/{workspace_id}/today-assets/{asset_id}/chunks/{index}"
        ))
    }

    /// Uploads one encrypted Today asset chunk (idempotent per asset and index).
    pub async fn put_today_asset_chunk(
        &self,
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
        let url = self.today_asset_chunk_url(workspace_id, asset_id, index)?;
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
        attachment_token: &SecretString,
        workspace_id: &str,
        asset_id: &str,
        index: u32,
    ) -> PortResult<Vec<u8>> {
        let tok = require_token(attachment_token)?;
        let url = self.today_asset_chunk_url(workspace_id, asset_id, index)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::e2ee_machine_backend::E2eeMachineBackendConfig;
    use lody_core::{BackendNetworkPolicy, ServerProfile};

    #[test]
    fn encrypted_chunks_go_to_the_api_origin_not_the_attachment_service() {
        let doc = serde_json::json!({
            "schemaVersion": 1,
            "instanceId": "inst-today",
            "controlApiUrl": "https://convex.example",
            "authIssuerUrl": "https://api.example",
            "blobServiceUrl": "https://blob.example",
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        })
        .to_string();
        let profile = ServerProfile::from_discovery_json(
            "https://api.example",
            &doc,
            BackendNetworkPolicy::default(),
        )
        .unwrap();
        let backend = E2eeMachineBackend::new(E2eeMachineBackendConfig {
            profile,
            auth_token: None,
            cli_token: None,
            request_timeout: None,
        })
        .unwrap();
        assert_eq!(
            backend.today_asset_chunk_url("ws_1", "ta_x", 2).unwrap(),
            "https://api.example/api/workspaces/ws_1/today-assets/ta_x/chunks/2"
        );
        assert!(backend.today_asset_chunk_url("../x", "ta_x", 0).is_err());
    }
}
