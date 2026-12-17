//! Today rich nodes for native renderers (`.agents/docs/today-rich-nodes.md`): row
//! kinds and images, image file resolution through the shared disk cache, node
//! links for "Copy link", and the §4 image display box.

use crate::MobileLodyClient;
use crate::types::MobileClientError;
use async_trait::async_trait;
use lody_client::ClientHostBridge;
use lody_client::today::assets::{TodayAssetCache, TodayAssetTransport};
use lody_client::today::{
    TodayImageRef, TodayImageTransport, TodayNodeBlock, build_today_link, build_today_web_url,
    today_image_display_box,
};
use lody_core::ServerId;
use lody_ports::{PortError, PortErrorKind, PortResult, encode_uri_component};
use std::sync::Arc;

/// How a row renders: text, a code block, or a GFM table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MobileTodayNodeKind {
    Text,
    Code,
    Table,
}

/// Where an image's bytes live.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MobileTodayImageTransport {
    Cloud,
    /// Local-only workspace: stored on `machine_id`'s daemon.
    Local,
}

/// One image on a Today row (§1). The encryption key is never exposed; resolve the
/// file with `today_resolve_image`.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct MobileTodayImage {
    pub asset_id: String,
    pub transport: MobileTodayImageTransport,
    pub machine_id: Option<String>,
    pub mime: String,
    pub bytes: u64,
    pub width: u64,
    pub height: u64,
    pub display_width: Option<f64>,
    pub display_height: Option<f64>,
    pub alt: Option<String>,
    pub encrypted: bool,
}

// Validated images never hold NaN sizes.
impl Eq for MobileTodayImage {}

impl From<TodayImageRef> for MobileTodayImage {
    fn from(image: TodayImageRef) -> Self {
        Self {
            asset_id: image.asset_id,
            transport: match image.transport {
                TodayImageTransport::Cloud => MobileTodayImageTransport::Cloud,
                TodayImageTransport::Local => MobileTodayImageTransport::Local,
            },
            machine_id: image.machine_id,
            mime: image.mime,
            bytes: image.bytes,
            width: image.width,
            height: image.height,
            display_width: image.display_width,
            display_height: image.display_height,
            alt: image.alt,
            encrypted: image.encryption.is_some(),
        }
    }
}

/// `(kind, lang)` for a row's stored block.
pub(crate) fn row_kind(block: Option<&TodayNodeBlock>) -> (MobileTodayNodeKind, Option<String>) {
    match block {
        None => (MobileTodayNodeKind::Text, None),
        Some(TodayNodeBlock::Table) => (MobileTodayNodeKind::Table, None),
        Some(TodayNodeBlock::Code { lang }) => (MobileTodayNodeKind::Code, Some(lang.clone())),
    }
}

/// The box an image renders in (§4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayImageBox {
    pub width: u32,
    pub height: u32,
    pub full_height: u32,
    /// Taller than 480 px and not expanded: crop from the top with a bottom fade and "Expand".
    pub cropped: bool,
}

/// Width = `min(displayWidth ?? width, available)`, height by aspect (or the unlocked
/// `displayHeight`), capped at 480 px until `expanded`.
#[uniffi::export]
pub fn today_image_display_box_for(
    image: MobileTodayImage,
    available: f64,
    expanded: bool,
) -> MobileTodayImageBox {
    let reference = TodayImageRef {
        asset_id: image.asset_id,
        transport: TodayImageTransport::Cloud,
        machine_id: None,
        mime: image.mime,
        bytes: image.bytes,
        width: image.width.max(1),
        height: image.height.max(1),
        display_width: image.display_width,
        display_height: image.display_height,
        alt: None,
        encryption: None,
    };
    let laid_out = today_image_display_box(&reference, available, expanded);
    MobileTodayImageBox {
        width: laid_out.width,
        height: laid_out.height,
        full_height: laid_out.full_height,
        cropped: laid_out.cropped,
    }
}

/// Clipboard content for a node's "Copy link" (§2).
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayNodeLink {
    /// `lody://today/<user>/<date>?workspace=<id>&focus=<node>`.
    pub lody_url: String,
    /// `https://<origin>/<slug>/today?…`; `None` for local-only workspaces.
    pub web_url: Option<String>,
    /// `text/plain`: the https address when there is one, else the `lody://` link.
    pub plain_text: String,
    /// `[label](url)` for Markdown consumers.
    pub markdown: String,
    /// `text/html`: `<a href="url">label</a>`.
    pub html: String,
    pub label: String,
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Builds the "Copy link" payload. `label_text` is the node's plain text with mentions as
/// their titles; it is trimmed to 80 characters and replaced by the date when empty.
/// Pass `web_origin` and `workspace_slug` for cloud workspaces; omit them for local-only.
#[uniffi::export]
pub fn today_node_link(
    workspace_id: String,
    user_id: String,
    date: String,
    node_id: String,
    label_text: String,
    web_origin: Option<String>,
    workspace_slug: Option<String>,
) -> Result<MobileTodayNodeLink, MobileClientError> {
    let parsed_date = lody_client::today::parse_today_date(&date)
        .ok_or_else(|| MobileClientError::invalid_input("date must be YYYY-MM-DD"))?;
    if lody_core::today::parse_today_focus(&node_id).is_none() {
        return Err(MobileClientError::invalid_input(
            "node_id must be a Loro TreeID (counter@peer)",
        ));
    }
    let lody_url = format!(
        "{}&focus={}",
        build_today_link(&workspace_id, &user_id, &parsed_date),
        encode_uri_component(&node_id)
    );
    let web_url = match (web_origin, workspace_slug) {
        (Some(origin), Some(slug)) => build_today_web_url(
            &origin,
            &slug,
            &user_id,
            &date,
            &workspace_id,
            Some(&node_id),
        ),
        _ => None,
    };
    let trimmed = label_text.replace('\u{FFFC}', "");
    let trimmed = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    let label = if trimmed.is_empty() {
        date
    } else {
        trimmed.chars().take(80).collect()
    };
    let url = web_url.clone().unwrap_or_else(|| lody_url.clone());
    Ok(MobileTodayNodeLink {
        markdown: format!("[{}]({url})", label.replace(['[', ']'], "")),
        html: format!(
            "<a href=\"{}\">{}</a>",
            escape_html(&url),
            escape_html(&label)
        ),
        plain_text: url,
        lody_url,
        web_url,
        label,
    })
}

/// Today asset routes over the host's session token (`/api/workspaces/:ws/today-assets`).
struct MobileTodayAssetHttp {
    http: reqwest::Client,
    base: String,
    server_id: ServerId,
    host: Arc<dyn ClientHostBridge>,
}

impl MobileTodayAssetHttp {
    fn url(&self, workspace_id: &str, asset_id: &str) -> String {
        format!(
            "{}/api/workspaces/{}/today-assets/{}",
            self.base,
            encode_uri_component(workspace_id),
            encode_uri_component(asset_id)
        )
    }

    async fn token(&self) -> PortResult<String> {
        self.host
            .current_auth_token(&self.server_id)
            .await?
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty())
            .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "not signed in"))
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> PortResult<Vec<u8>> {
        let failure = |err: reqwest::Error| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("today asset request failed: {err}"),
            )
        };
        let response = request
            .bearer_auth(self.token().await?)
            .send()
            .await
            .map_err(failure)?;
        let status = response.status();
        if !status.is_success() {
            let kind = match status.as_u16() {
                401 => PortErrorKind::Unauthorized,
                403 => PortErrorKind::Forbidden,
                404 | 410 => PortErrorKind::NotFound,
                _ => PortErrorKind::Unavailable,
            };
            return Err(PortError::new(kind, format!("today_asset_http_{status}")));
        }
        response
            .bytes()
            .await
            .map(|bytes| bytes.to_vec())
            .map_err(failure)
    }
}

#[async_trait]
impl TodayAssetTransport for MobileTodayAssetHttp {
    async fn upload(
        &self,
        workspace_id: &str,
        asset_id: &str,
        mime: &str,
        bytes: Vec<u8>,
    ) -> PortResult<()> {
        let boundary = format!("----LodyTodayAsset{asset_id}");
        let mut body = Vec::with_capacity(bytes.len() + 512);
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"assetId\"\r\n\r\n{asset_id}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{asset_id}\"\r\nContent-Type: {mime}\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(&bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let url = format!(
            "{}/api/workspaces/{}/today-assets/upload",
            self.base,
            encode_uri_component(workspace_id)
        );
        self.send(
            self.http
                .post(url)
                .header(
                    "content-type",
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(body),
        )
        .await
        .map(|_| ())
    }

    async fn download(&self, workspace_id: &str, asset_id: &str) -> PortResult<Vec<u8>> {
        self.send(self.http.get(self.url(workspace_id, asset_id)))
            .await
    }
}

impl MobileLodyClient {
    fn today_asset_cache(&self) -> Result<TodayAssetCache, MobileClientError> {
        let origin = self
            .production_plan
            .as_ref()
            .map(|plan| plan.profile.server_origin.trim_end_matches('/').to_string());
        let transport = match (origin, self.host_bridge_adapter()?) {
            (Some(base), Some(host)) => Some(Arc::new(MobileTodayAssetHttp {
                http: reqwest::Client::new(),
                base,
                server_id: self.server_id.clone(),
                host,
            }) as Arc<dyn TodayAssetTransport>),
            _ => None,
        };
        Ok(TodayAssetCache::new(self.base_data_dir.clone(), transport))
    }
}

#[uniffi::export]
impl MobileLodyClient {
    /// Resolves the image of `node_id` on an open Today page to a local file path,
    /// downloading into the disk cache at
    /// `<base_data_dir>/today-assets/<workspace>/<assetId>` on first use. Errors with
    /// `NotFound` when the node has no image and `Unavailable` when a local-only image
    /// lives on another machine or the image is encrypted.
    pub fn today_resolve_image(
        &self,
        workspace_id: String,
        user_id: String,
        date: String,
        node_id: String,
    ) -> Result<String, MobileClientError> {
        self.ensure_ready()?;
        let image = self
            .today
            .manager
            .node_image(&workspace_id, &user_id, &date, &node_id)?
            .ok_or_else(|| {
                MobileClientError::from(PortError::new(
                    PortErrorKind::NotFound,
                    "Today node has no image",
                ))
            })?;
        let cache = self.today_asset_cache()?;
        let path = self
            .tokio_runtime
            .block_on(cache.fetch(&workspace_id, &image))?;
        Ok(path.to_string_lossy().into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copy_link_prefers_web_url_and_falls_back_to_date_label() {
        let link = today_node_link(
            "ws_1".into(),
            "u1".into(),
            "2026-12-17".into(),
            "3@7".into(),
            "  ".into(),
            Some("https://lody.ai".into()),
            Some("team".into()),
        )
        .expect("link");
        assert_eq!(link.label, "2026-12-17");
        assert_eq!(
            link.plain_text,
            "https://lody.ai/team/today?member=u1&date=2026-12-17&workspace=ws_1&focus=3%407"
        );
        assert_eq!(
            link.lody_url,
            "lody://today/u1/2026-12-17?workspace=ws_1&focus=3%407"
        );
        let local = today_node_link(
            "ws_1".into(),
            "u1".into(),
            "2026-12-17".into(),
            "3@7".into(),
            "a <b> & c".into(),
            None,
            None,
        )
        .expect("link");
        assert_eq!(local.web_url, None);
        assert_eq!(local.plain_text, local.lody_url);
        assert!(local.html.ends_with(">a &lt;b&gt; &amp; c</a>"));
    }
}
