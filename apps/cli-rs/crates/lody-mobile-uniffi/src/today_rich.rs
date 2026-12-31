//! Today rich nodes for native renderers (`.agents/docs/today-rich-nodes.md`): row
//! kinds, tables and images, image file resolution through the shared disk cache
//! (encrypted workspaces included), ThumbHash placeholders, node links for "Copy
//! link", and the §4 image display box.

use crate::MobileLodyClient;
use crate::types::MobileClientError;
use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use lody_client::ClientHostBridge;
use lody_client::today::assets::{TodayAssetCache, TodayAssetTransport};
use lody_client::today::{
    TodayImageRef, TodayImageTransport, TodayNodeBlock, TodayTable, TodayTableAlign,
    build_today_link, build_today_web_url, parse_today_table, today_image_display_box,
};
use lody_core::ServerId;
use lody_ports::{PortError, PortErrorKind, PortResult, encode_uri_component};
use std::sync::Arc;
use std::time::Duration;

const TODAY_ASSET_HTTP_TIMEOUT: Duration = Duration::from_secs(120);

/// How a row renders: text, a code block, or a GFM table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MobileTodayNodeKind {
    Text,
    Code,
    Table,
}

/// Column alignment of a table (`None` in `align` = unaligned).
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MobileTodayTableAlign {
    Left,
    Center,
    Right,
}

/// A table row's cells (§1): `header` and every row have one entry per column; cell
/// text is plain (pipes unescaped, `<br>` as newlines).
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayTable {
    pub header: Vec<String>,
    pub align: Vec<Option<MobileTodayTableAlign>>,
    pub rows: Vec<Vec<String>>,
}

impl From<TodayTable> for MobileTodayTable {
    fn from(table: TodayTable) -> Self {
        Self {
            header: table.header,
            align: table
                .align
                .into_iter()
                .map(|align| {
                    align.map(|align| match align {
                        TodayTableAlign::Left => MobileTodayTableAlign::Left,
                        TodayTableAlign::Center => MobileTodayTableAlign::Center,
                        TodayTableAlign::Right => MobileTodayTableAlign::Right,
                    })
                })
                .collect(),
            rows: table.rows,
        }
    }
}

/// The table of a table row, read from its text (the projection of the structure).
pub(crate) fn row_table(kind: MobileTodayNodeKind, text: &str) -> Option<MobileTodayTable> {
    (kind == MobileTodayNodeKind::Table)
        .then(|| parse_today_table(text))
        .flatten()
        .map(Into::into)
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
    /// ThumbHash (standard base64) to draw in the reserved box until the file loads;
    /// decode it with `today_thumbhash_rgba`. `None` = a neutral box.
    pub thumbhash: Option<String>,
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
            thumbhash: image.thumbhash,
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
        thumbhash: None,
    };
    let laid_out = today_image_display_box(&reference, available, expanded);
    MobileTodayImageBox {
        width: laid_out.width,
        height: laid_out.height,
        full_height: laid_out.full_height,
        cropped: laid_out.cropped,
    }
}

/// A decoded ThumbHash placeholder: `width`×`height` RGBA pixels (≤ 32 px per side),
/// meant to be scaled up into the image box.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayThumbHashImage {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Decodes a `MobileTodayImage.thumbhash` into RGBA pixels for a native placeholder.
#[uniffi::export]
pub fn today_thumbhash_rgba(hash: String) -> Result<MobileTodayThumbHashImage, MobileClientError> {
    let invalid = || MobileClientError::invalid_input("thumbhash is not a valid ThumbHash");
    let bytes = BASE64.decode(hash.trim()).map_err(|_| invalid())?;
    let (width, height, rgba) = thumbhash::thumb_hash_to_rgba(&bytes).map_err(|()| invalid())?;
    Ok(MobileTodayThumbHashImage {
        width: u32::try_from(width).map_err(|_| invalid())?,
        height: u32::try_from(height).map_err(|_| invalid())?,
        rgba,
    })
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

/// Today asset routes over the host's session token (`/api/workspaces/:ws/today-assets`);
/// encrypted chunks use the workspace attachment grant minted before the call.
struct MobileTodayAssetHttp {
    http: reqwest::Client,
    base: String,
    server_id: ServerId,
    host: Arc<dyn ClientHostBridge>,
    attachment_token: Option<String>,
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

    fn chunk_url(&self, workspace_id: &str, asset_id: &str, index: u32) -> String {
        format!("{}/chunks/{index}", self.url(workspace_id, asset_id))
    }

    fn grant(&self) -> PortResult<String> {
        self.attachment_token.clone().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "encrypted attachment grant unavailable",
            )
        })
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> PortResult<Vec<u8>> {
        let token = self.token().await?;
        self.send_with(request, &token).await
    }

    async fn send_with(
        &self,
        request: reqwest::RequestBuilder,
        token: &str,
    ) -> PortResult<Vec<u8>> {
        let failure = |err: reqwest::Error| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("today asset request failed: {err}"),
            )
        };
        let response = request.bearer_auth(token).send().await.map_err(failure)?;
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

    async fn put_chunk(
        &self,
        workspace_id: &str,
        asset_id: &str,
        index: u32,
        bytes: Vec<u8>,
    ) -> PortResult<()> {
        let request = self
            .http
            .put(self.chunk_url(workspace_id, asset_id, index))
            .header("content-type", "application/octet-stream")
            .body(bytes);
        self.send_with(request, &self.grant()?).await.map(|_| ())
    }

    async fn get_chunk(
        &self,
        workspace_id: &str,
        asset_id: &str,
        index: u32,
    ) -> PortResult<Vec<u8>> {
        let request = self.http.get(self.chunk_url(workspace_id, asset_id, index));
        self.send_with(request, &self.grant()?).await
    }
}

impl MobileLodyClient {
    fn today_asset_http_client(&self) -> Result<reqwest::Client, MobileClientError> {
        {
            let guard = self
                .production_plan
                .today_asset_http
                .read()
                .map_err(|_| MobileClientError::internal("today asset http lock poisoned"))?;
            if let Some(client) = guard.as_ref() {
                return Ok(client.clone());
            }
        }
        let built = lody_backend::convex_client::build_async_http_client(
            &self.production_plan.profile.network,
            Some(TODAY_ASSET_HTTP_TIMEOUT),
        )?;
        let mut guard = self
            .production_plan
            .today_asset_http
            .write()
            .map_err(|_| MobileClientError::internal("today asset http lock poisoned"))?;
        Ok(guard.get_or_insert(built).clone())
    }

    fn today_asset_cache(
        &self,
        attachment_token: Option<String>,
    ) -> Result<TodayAssetCache, MobileClientError> {
        let base = self
            .production_plan
            .profile
            .server_origin
            .trim_end_matches('/')
            .to_string();
        let transport = match self.host_bridge_adapter()? {
            Some(host) => Some(Arc::new(MobileTodayAssetHttp {
                http: self.today_asset_http_client()?,
                base,
                server_id: self.server_id.clone(),
                host,
                attachment_token,
            }) as Arc<dyn TodayAssetTransport>),
            None => None,
        };
        Ok(TodayAssetCache::new(self.base_data_dir.clone(), transport))
    }
}

#[uniffi::export]
impl MobileLodyClient {
    /// Resolves the image of `node_id` on an open Today page to a local file path,
    /// downloading into the disk cache at
    /// `<base_data_dir>/today-assets/<workspace>/<assetId>` on first use. Encrypted
    /// images are fetched as chunks with the workspace attachment grant and decrypted
    /// into the cache. Errors with `NotFound` when the node has no image and
    /// `Unavailable` when a local-only image lives on another machine.
    pub fn today_resolve_image(
        &self,
        workspace_id: String,
        user_id: String,
        date: String,
        node_id: String,
    ) -> Result<String, MobileClientError> {
        self.ensure_ready()?;
        let ws = self.pregate_workspace_read(&workspace_id)?;
        let image = self
            .today
            .manager
            .node_image(&ws.0, &user_id, &date, &node_id)?
            .ok_or_else(|| {
                MobileClientError::from(PortError::new(
                    PortErrorKind::NotFound,
                    "Today node has no image",
                ))
            })?;
        let cached_path = TodayAssetCache::new(self.base_data_dir.clone(), None)
            .path_for(&ws.0, &image.asset_id)?;
        if cached_path.is_file() {
            return Ok(cached_path.to_string_lossy().into_owned());
        }
        let grant = if image.encryption.is_some() {
            Some(self.e2ee_attachment_token(ws.0.clone())?)
        } else {
            None
        };
        let cache = self.today_asset_cache(grant)?;
        let path = self.tokio_runtime.block_on(cache.fetch(&ws.0, &image))?;
        Ok(path.to_string_lossy().into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumbhash_placeholders_decode_and_tables_read_from_row_text() {
        let pixels: Vec<u8> = (0..16 * 8).flat_map(|i| [i as u8, 80, 200, 255]).collect();
        let hash = BASE64.encode(thumbhash::rgba_to_thumb_hash(16, 8, &pixels));
        let decoded = today_thumbhash_rgba(hash).expect("decode");
        assert!(decoded.width > decoded.height, "aspect ratio kept");
        assert_eq!(
            decoded.rgba.len(),
            (decoded.width * decoded.height * 4) as usize
        );
        assert!(today_thumbhash_rgba("%%".into()).is_err());

        let table = row_table(
            MobileTodayNodeKind::Table,
            "| a | b |\n| --- | --: |\n| x\\|y | 2 |",
        )
        .expect("table");
        assert_eq!(table.header, ["a", "b"]);
        assert_eq!(table.align, [None, Some(MobileTodayTableAlign::Right)]);
        assert_eq!(table.rows, [["x|y", "2"]]);
        assert_eq!(row_table(MobileTodayNodeKind::Text, "| a |\n| --- |"), None);
    }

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

    #[test]
    fn today_asset_http_client_honors_custom_ca_bundle_path() {
        let dir = tempfile::tempdir().expect("tempdir");
        let config = |name: &str| crate::MobileProductionConfig {
            server_id: "selfhost-ca-test".into(),
            base_data_dir: dir.path().join(name).to_string_lossy().into_owned(),
            initial_workspace_id: None,
            read_only_offline: false,
            instance_id: "inst-ca-test".into(),
            control_api_url: "https://api.example.test".into(),
            auth_issuer_url: "https://auth.example.test".into(),
            streams_sync_url: None,
            user_id: Some("u1".into()),
        };

        let missing_ca = dir.path().join("missing-ca.pem");
        let with_missing_ca =
            crate::open_mobile_lody_client_with_ca(config("missing"), Some(missing_ca))
                .expect("open client with missing ca path");
        let err = with_missing_ca
            .today_asset_http_client()
            .expect_err("missing custom CA bundle must fail instead of falling back");
        let MobileClientError::Failed { code, .. } = err;
        assert_eq!(code, "invalid_input");
        assert!(
            with_missing_ca
                .production_plan
                .today_asset_http
                .read()
                .expect("read lock")
                .is_none()
        );

        let with_default_ca =
            crate::open_mobile_lody_client_with_ca(config("default"), None).expect("open client");
        let _first = with_default_ca
            .today_asset_http_client()
            .expect("build default client");
        assert!(
            with_default_ca
                .production_plan
                .today_asset_http
                .read()
                .expect("read lock")
                .is_some()
        );
        let _second = with_default_ca
            .today_asset_http_client()
            .expect("reuse cached client");
    }
}
