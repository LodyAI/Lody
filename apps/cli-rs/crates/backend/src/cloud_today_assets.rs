//! Today image asset routes (`.agents/docs/today-rich-nodes.md` §3) on the cloud
//! attachment client: storage separate from session attachments, never reclaimed.

use super::{CloudAttachmentClient, build_multipart_boundary, sanitize_header_filename};
use lody_ports::{ErrorCode, PortError, PortResult, WorkspaceId, encode_uri_component};

fn asset_url(base: &str, workspace_id: &WorkspaceId, asset_id: &str) -> String {
    format!(
        "{base}/api/workspaces/{}/today-assets/{}",
        encode_uri_component(&workspace_id.0),
        encode_uri_component(asset_id)
    )
}

impl CloudAttachmentClient {
    pub(super) fn today_asset_upload(
        &self,
        workspace_id: &WorkspaceId,
        asset_id: &str,
        mime_type: &str,
        bytes: &[u8],
    ) -> PortResult<()> {
        let token = self.require_token()?;
        let url = format!(
            "{}/api/workspaces/{}/today-assets/upload",
            self.api_base_url,
            encode_uri_component(&workspace_id.0)
        );
        let boundary = build_multipart_boundary();
        let safe_name = sanitize_header_filename(asset_id, "image");
        let mut body = Vec::with_capacity(bytes.len() + 512);
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"assetId\"\r\n\r\n{asset_id}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{safe_name}\"\r\nContent-Type: {mime_type}\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        Self::run_sync(async {
            self.send_checked(
                "cloud_attachment.upload_today_asset",
                self.http
                    .post(&url)
                    .bearer_auth(&token)
                    .header(
                        reqwest::header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(body)
                    .send()
                    .await,
            )
            .await
            .map(|_| ())
        })
    }

    /// The original plaintext asset.
    pub(super) fn today_asset_get(
        &self,
        workspace_id: &WorkspaceId,
        asset_id: &str,
    ) -> PortResult<Vec<u8>> {
        let token = self.require_token()?;
        let url = asset_url(&self.api_base_url, workspace_id, asset_id);
        Self::run_sync(async {
            let resp = self
                .send_checked(
                    "cloud_attachment.download_today_asset",
                    self.http.get(&url).bearer_auth(&token).send().await,
                )
                .await?;
            resp.bytes().await.map(|b| b.to_vec()).map_err(|e| {
                PortError::with_code(
                    ErrorCode::UpstreamUnavailable,
                    self.redact_text(&format!("Failed to read Today asset bytes: {e}")),
                )
            })
        })
    }
}
