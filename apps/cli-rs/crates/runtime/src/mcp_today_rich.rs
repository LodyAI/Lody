//! Today rich nodes on the daemon MCP surface (`.agents/docs/today-rich-nodes.md`
//! §1–§3, §6): `kind`/`lang`/`image` node data, https node addresses, and image
//! assets (size rules, cloud upload, the local-only store). Encrypted workspaces refuse
//! images until the `today-asset` attachment context is specified.

use super::mentions::TodayRichText;
use crate::DaemonRuntime;
use lody_app::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use lody_core::today::{
    TODAY_IMAGE_MAX_BYTES, TODAY_WEB_DEFAULT_ORIGINS, TodayImageRef, TodayImageTransport,
    TodayImageUploadInput, TodayImageUploadPlan, TodayNodeBlock, TodayParsedFragment,
    TodayRejectReason, build_today_web_url, create_today_asset_id, normalize_today_code_lang,
    parse_today_markdown, parse_today_web_url, plan_today_image_upload, read_today_image_ref,
    read_today_node_block, today_asset_relative_path,
};
use loro::{LoroMap, LoroValue, ValueOrContainer};
use serde_json::{Map, Value, json};
use std::io::Cursor;
use std::path::{Path, PathBuf};

/// Largest source an agent may hand to `uploadImage` before the §3 size rules run.
const MAX_SOURCE_BYTES: u64 = 64 * 1024 * 1024;

fn invalid(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, message)
}

fn map_loro_err(err: loro::LoroError) -> PortError {
    PortError::from_source(PortErrorKind::Internal, "today loro operation failed", err)
}

fn meta_string(meta: &LoroMap, key: &str) -> Option<String> {
    match meta.get(key)? {
        ValueOrContainer::Value(LoroValue::String(s)) => Some(s.to_string()),
        _ => None,
    }
}

pub(super) fn read_node_block(meta: &LoroMap) -> Option<TodayNodeBlock> {
    read_today_node_block(
        meta_string(meta, "kind").as_deref(),
        meta_string(meta, "lang").as_deref(),
    )
}

pub(super) fn read_node_image(meta: &LoroMap) -> Option<TodayImageRef> {
    match meta.get("image")? {
        ValueOrContainer::Value(value) => read_today_image_ref(&Value::from(value)),
        ValueOrContainer::Container(_) => None,
    }
}

/// Writes `kind`/`lang` (or removes them for a text node); a block clears `todo`.
pub(super) fn write_node_block(meta: &LoroMap, block: Option<&TodayNodeBlock>) -> PortResult<()> {
    match block {
        None => {
            meta.delete("kind").map_err(map_loro_err)?;
            meta.delete("lang").map_err(map_loro_err)?;
        }
        Some(TodayNodeBlock::Table) => {
            return Err(invalid("Today table nodes cannot be written yet"));
        }
        Some(TodayNodeBlock::Code { lang }) => {
            meta.insert("kind", "code").map_err(map_loro_err)?;
            meta.insert("lang", lang.as_str()).map_err(map_loro_err)?;
            meta.delete("todo").map_err(map_loro_err)?;
        }
    }
    Ok(())
}

/// Writes the `image` value whole (last writer wins), or deletes it.
pub(super) fn write_node_image(meta: &LoroMap, image: Option<&TodayImageRef>) -> PortResult<()> {
    match image {
        None => meta.delete("image").map_err(map_loro_err),
        Some(image) => {
            let value = serde_json::to_value(image)
                .map_err(|err| invalid(format!("Invalid Today image: {err}")))?;
            meta.insert("image", LoroValue::from(value))
                .map_err(map_loro_err)
        }
    }
}

/// Table storage is under review (`.agents/docs/today-rich-nodes.md` §1): agents create and
/// edit no table nodes; existing tables stay readable.
pub(super) fn table_writes_unavailable() -> PortError {
    invalid("Writing Today tables is not available yet; table nodes are read-only.")
}

pub(super) fn reject_table_fragments(fragments: &[TodayParsedFragment]) -> PortResult<()> {
    for fragment in fragments {
        if matches!(fragment.block, Some(TodayNodeBlock::Table)) {
            return Err(invalid(
                "Writing Today tables is not available yet; table nodes are read-only. The Markdown contains a table.",
            ));
        }
        reject_table_fragments(&fragment.children)?;
    }
    Ok(())
}

/// The single node an `edit`'s Markdown describes: one fragment without children.
pub(super) fn single_markdown_fragment(text: &str) -> PortResult<TodayParsedFragment> {
    let mut parsed = parse_today_markdown(text);
    if parsed.len() != 1 || !parsed[0].children.is_empty() {
        return Err(invalid(format!(
            "Markdown for an edit must describe exactly one node without children (got {} top-level node(s)); use add for a subtree.",
            parsed.len()
        )));
    }
    let fragment = parsed.remove(0);
    reject_table_fragments(std::slice::from_ref(&fragment))?;
    Ok(fragment)
}

/// The code language of the node being written, or `None` for a text node. `kind`
/// omitted keeps the existing form (`existing_lang` is `Some` for a code node).
pub(super) fn requested_code_lang(
    obj: &Map<String, Value>,
    existing_lang: Option<&str>,
) -> PortResult<Option<String>> {
    let lang = obj.get("lang").and_then(Value::as_str);
    let code = match obj.get("kind").and_then(Value::as_str) {
        None => existing_lang.is_some(),
        Some("text") => false,
        Some("code") => true,
        Some("table") => return Err(table_writes_unavailable()),
        Some(other) => return Err(invalid(format!("Unknown Today node kind '{other}'"))),
    };
    if !code {
        return match lang {
            Some(_) => Err(invalid("lang applies only to kind \"code\".")),
            None => Ok(None),
        };
    }
    Ok(Some(normalize_today_code_lang(
        lang.or(existing_lang).unwrap_or(""),
    )))
}

/// A code node's stored text: verbatim, without mention placeholders.
pub(super) fn code_text(text: &str) -> TodayRichText {
    TodayRichText {
        text: text
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .replace('\u{FFFC}', ""),
        mentions: Vec::new(),
    }
}

/// The agent-facing `image` projection (§6): no transport, bytes or encryption manifest.
pub(super) fn image_json(image: &TodayImageRef) -> Value {
    let mut out = Map::new();
    out.insert("assetId".into(), json!(image.asset_id));
    out.insert("mime".into(), json!(image.mime));
    out.insert("width".into(), json!(image.width));
    out.insert("height".into(), json!(image.height));
    if let Some(width) = image.display_width {
        out.insert("displayWidth".into(), json!(width));
    }
    if let Some(height) = image.display_height {
        out.insert("displayHeight".into(), json!(height));
    }
    if let Some(alt) = &image.alt {
        out.insert("alt".into(), json!(alt));
    }
    Value::Object(out)
}

pub(super) fn kind_str(block: Option<&TodayNodeBlock>) -> &'static str {
    block.map_or("text", TodayNodeBlock::kind)
}

/// Per-workspace facts for links and image storage, resolved once per request.
pub(super) struct TodayWebContext {
    origin: Option<String>,
    slug: Option<String>,
    trusted: Vec<String>,
    pub(super) local_only: bool,
}

impl TodayWebContext {
    pub(super) fn load(runtime: &DaemonRuntime, workspace_id: &WorkspaceId) -> Self {
        // The configured app origin, else https://lody.ai (as the Node CLI's SITE_URL default).
        let origin = runtime.deps.backend.as_ref().map(|backend| {
            backend
                .profile()
                .discovery
                .site_origin
                .as_deref()
                .map(str::trim)
                .filter(|origin| !origin.is_empty())
                .unwrap_or(TODAY_WEB_DEFAULT_ORIGINS[0])
                .trim_end_matches('/')
                .to_string()
        });
        let slug = runtime
            .project_catalog_data_dir
            .as_deref()
            .and_then(|dir| {
                crate::ts_schedule_sync_gate::read_json_file(&dir.join("workspace-catalog.json"))
            })
            .and_then(|catalog| {
                catalog
                    .get("workspaces")?
                    .as_array()?
                    .iter()
                    .find(|ws| {
                        ws.get("workspaceId").and_then(Value::as_str) == Some(&workspace_id.0)
                    })?
                    .get("slug")?
                    .as_str()
                    .map(str::to_string)
            });
        let local_only = !runtime.is_connected_composition() || slug.as_deref() == Some("local");
        let mut trusted: Vec<String> = TODAY_WEB_DEFAULT_ORIGINS
            .iter()
            .map(|origin| (*origin).to_string())
            .collect();
        trusted.extend(origin.clone());
        Self {
            origin,
            slug,
            trusted,
            local_only,
        }
    }

    /// The node's https address; `None` for local-only workspaces or without a slug.
    pub(super) fn web_url(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        node_id: Option<&str>,
    ) -> Option<String> {
        if self.local_only {
            return None;
        }
        build_today_web_url(
            self.origin.as_deref()?,
            self.slug.as_deref()?,
            user_id,
            date,
            workspace_id,
            node_id,
        )
    }

    /// `https://…/today?…` from a trusted origin → `(userId, date, focus)`.
    pub(super) fn parse_web_ref(
        &self,
        raw: &str,
    ) -> Option<(String, String, String, Option<String>)> {
        let trusted: Vec<&str> = self.trusted.iter().map(String::as_str).collect();
        let parsed = parse_today_web_url(raw, &trusted)?;
        Some((
            parsed.workspace_id,
            parsed.user_id,
            parsed.date,
            parsed.focus,
        ))
    }
}

/// Encrypted workspaces have no `today-asset` attachment context yet (contract §6).
pub(super) fn require_image_store(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> PortResult<()> {
    if matches!(
        runtime
            .deps
            .engine
            .read_workspace_security_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Encrypted { .. })
    ) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Images in encrypted workspaces cannot be uploaded or read by the Lody daemon yet.",
        ));
    }
    Ok(())
}

fn store_path(runtime: &DaemonRuntime, workspace_id: &str, asset_id: &str) -> PortResult<PathBuf> {
    let data_dir = runtime.project_catalog_data_dir.as_deref().ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unavailable,
            "Today local asset store unavailable",
        )
    })?;
    Ok(data_dir.join(today_asset_relative_path(workspace_id, asset_id)?))
}

fn write_file(path: &Path, bytes: &[u8]) -> PortResult<()> {
    let io = |err: std::io::Error| {
        PortError::from_source(PortErrorKind::Internal, "Today asset write failed", err)
    };
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(io)?;
    }
    let tmp = path.with_extension("partial");
    std::fs::write(&tmp, bytes).map_err(io)?;
    std::fs::rename(&tmp, path).map_err(io)
}

/// Picked image bytes ready for upload (after the §3 rules).
struct PreparedImage {
    bytes: Vec<u8>,
    mime: &'static str,
    width: u32,
    height: u32,
}

fn mime_of(format: image::ImageFormat) -> Option<&'static str> {
    match format {
        image::ImageFormat::Png => Some("image/png"),
        image::ImageFormat::Jpeg => Some("image/jpeg"),
        image::ImageFormat::WebP => Some("image/webp"),
        image::ImageFormat::Gif => Some("image/gif"),
        _ => None,
    }
}

fn gif_is_animated(bytes: &[u8]) -> bool {
    use image::AnimationDecoder;
    image::codecs::gif::GifDecoder::new(Cursor::new(bytes))
        .map(|decoder| decoder.into_frames().take(2).count() > 1)
        .unwrap_or(false)
}

fn decode_error(err: image::ImageError) -> PortError {
    invalid(format!("Unreadable image: {err}"))
}

fn encode_png(img: &image::DynamicImage) -> PortResult<Vec<u8>> {
    let mut out = Cursor::new(Vec::new());
    img.write_to(&mut out, image::ImageFormat::Png)
        .map_err(decode_error)?;
    Ok(out.into_inner())
}

fn encode_jpeg(img: &image::DynamicImage, quality: u8) -> PortResult<Vec<u8>> {
    let mut out = Vec::new();
    let rgb = img.to_rgb8();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality)
        .encode_image(&rgb)
        .map_err(decode_error)?;
    Ok(out)
}

fn has_transparency(img: &image::DynamicImage) -> bool {
    img.color().has_alpha() && img.to_rgba8().pixels().any(|pixel| pixel.0[3] < 255)
}

/// Applies the §3 size rules: upload as is, or scale and re-encode (PNG kept when it has
/// transparency and fits, else JPEG: the `image` crate has no lossy WebP encoder), stepping
/// quality to 0.6 and then scale by 0.8 until the result fits.
fn prepare_image(bytes: Vec<u8>) -> PortResult<PreparedImage> {
    let reader = image::ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|err| invalid(format!("Unreadable image: {err}")))?;
    let mime = reader
        .format()
        .and_then(mime_of)
        .ok_or_else(|| invalid("Unsupported image type; use PNG, JPEG, WebP or GIF"))?;
    let (width, height) = reader.into_dimensions().map_err(decode_error)?;
    let animated = (mime == "image/gif").then(|| gif_is_animated(&bytes));
    match plan_today_image_upload(TodayImageUploadInput {
        mime,
        bytes: bytes.len() as u64,
        width,
        height,
        animated,
    }) {
        TodayImageUploadPlan::Upload => Ok(PreparedImage {
            bytes,
            mime,
            width,
            height,
        }),
        TodayImageUploadPlan::Reject(TodayRejectReason::TooLarge) => Err(invalid(
            "Image exceeds the 10 MB limit (animated GIFs are uploaded as is)",
        )),
        TodayImageUploadPlan::Reject(TodayRejectReason::UnsupportedType) => Err(invalid(
            "Unsupported image type; use PNG, JPEG, WebP or GIF",
        )),
        TodayImageUploadPlan::Compress {
            width: target_w,
            height: target_h,
            max_bytes,
            quality,
        } => {
            let source = image::load_from_memory(&bytes).map_err(decode_error)?;
            let transparent = has_transparency(&source);
            let (mut w, mut h) = (target_w, target_h);
            loop {
                let scaled = source.resize_exact(w, h, image::imageops::FilterType::Lanczos3);
                if transparent {
                    let png = encode_png(&scaled)?;
                    if png.len() as u64 <= max_bytes {
                        return Ok(PreparedImage {
                            bytes: png,
                            mime: "image/png",
                            width: w,
                            height: h,
                        });
                    }
                }
                let mut q = (quality * 100.0).round() as u8;
                loop {
                    let jpeg = encode_jpeg(&scaled, q)?;
                    if jpeg.len() as u64 <= max_bytes {
                        return Ok(PreparedImage {
                            bytes: jpeg,
                            mime: "image/jpeg",
                            width: w,
                            height: h,
                        });
                    }
                    if q <= 60 {
                        break;
                    }
                    q = q.saturating_sub(5).max(60);
                }
                if w <= 16 || h <= 16 {
                    return Err(invalid("Image could not be compressed below 10 MB"));
                }
                w = ((f64::from(w) * 0.8).round() as u32).max(1);
                h = ((f64::from(h) * 0.8).round() as u32).max(1);
            }
        }
    }
}

fn read_source(
    runtime: &DaemonRuntime,
    path: Option<&str>,
    url: Option<&str>,
) -> PortResult<Vec<u8>> {
    if let Some(path) = path {
        let meta = std::fs::metadata(path).map_err(|err| {
            PortError::from_source(
                PortErrorKind::NotFound,
                format!("Cannot read image {path}"),
                err,
            )
        })?;
        if !meta.is_file() || meta.len() > MAX_SOURCE_BYTES {
            return Err(invalid(
                "Image path must be a regular file of at most 64 MB",
            ));
        }
        return std::fs::read(path).map_err(|err| {
            PortError::from_source(
                PortErrorKind::NotFound,
                format!("Cannot read image {path}"),
                err,
            )
        });
    }
    let url = url.ok_or_else(|| invalid("uploadImage requires path or url"))?;
    let parsed = url::Url::parse(url).map_err(|_| invalid("url must be an http(s) URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(invalid("url must be an http(s) URL"));
    }
    runtime.block_on_sync("Image download unavailable", async move {
        let unavailable = |err: reqwest::Error| {
            PortError::from_source(PortErrorKind::Unavailable, "Image download failed", err)
        };
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .map_err(unavailable)?;
        let mut resp = client
            .get(parsed)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(unavailable)?;
        let mut body = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(unavailable)? {
            body.extend_from_slice(&chunk);
            if body.len() as u64 > MAX_SOURCE_BYTES {
                return Err(invalid("Downloaded image exceeds 64 MB"));
            }
        }
        Ok(body)
    })
}

/// Arguments of `uploadImage` after validation.
pub(super) struct UploadImageArgs<'a> {
    pub(super) path: Option<&'a str>,
    pub(super) url: Option<&'a str>,
    pub(super) alt: Option<&'a str>,
    pub(super) display_width: Option<f64>,
}

/// Reads, sizes and stores an image, returning the node's new `image` value.
pub(super) fn upload_image(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    web: &TodayWebContext,
    args: &UploadImageArgs<'_>,
) -> PortResult<TodayImageRef> {
    let source = read_source(runtime, args.path, args.url)?;
    let prepared = prepare_image(source)?;
    if prepared.bytes.len() as u64 > TODAY_IMAGE_MAX_BYTES {
        return Err(invalid("Image exceeds the 10 MB limit"));
    }
    let random = uuid::Uuid::new_v4().into_bytes();
    let now_ms = u64::try_from(runtime.deps.clock.now_epoch_ms().as_i64()).unwrap_or(0);
    let asset_id = create_today_asset_id(now_ms, random);
    let default_alt = args
        .path
        .or(args.url)
        .and_then(|source| source.rsplit(['/', '\\']).next())
        .map(|name| name.split(['?', '#']).next().unwrap_or(name).to_string())
        .filter(|name| !name.is_empty());
    let alt = args
        .alt
        .map(str::to_string)
        .filter(|alt| !alt.is_empty())
        .or(default_alt);

    let (transport, machine_id) = if web.local_only {
        write_file(
            &store_path(runtime, &workspace_id.0, &asset_id)?,
            &prepared.bytes,
        )?;
        (
            TodayImageTransport::Local,
            Some(runtime.deps.machine_id.0.clone()),
        )
    } else {
        runtime
            .deps
            .backend
            .as_deref()
            .and_then(|backend| backend.cloud_attachment_upload())
            .ok_or_else(|| {
                PortError::new(PortErrorKind::Unavailable, "Today image upload unavailable")
            })?
            .upload_today_asset(workspace_id, &asset_id, prepared.mime, &prepared.bytes)?;
        (TodayImageTransport::Cloud, None)
    };
    let mut record = json!({
        "assetId": asset_id,
        "transport": transport,
        "mime": prepared.mime,
        "bytes": prepared.bytes.len(),
        "width": prepared.width,
        "height": prepared.height,
    });
    if let Some(map) = record.as_object_mut() {
        if let Some(machine_id) = machine_id {
            map.insert("machineId".into(), json!(machine_id));
        }
        if let Some(width) = args.display_width {
            map.insert("displayWidth".into(), json!(width));
        }
        if let Some(alt) = alt {
            map.insert("alt".into(), json!(alt));
        }
    }
    read_today_image_ref(&record)
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "Invalid Today image reference"))
}

/// The original bytes of a node's image, plus its local-store file for a local image.
pub(super) fn fetch_image(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    image: &TodayImageRef,
) -> PortResult<(Vec<u8>, Option<PathBuf>)> {
    if image.transport == TodayImageTransport::Local {
        if image.machine_id.as_deref() != Some(runtime.deps.machine_id.0.as_str()) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!(
                    "Today image is stored on machine {}",
                    image.machine_id.as_deref().unwrap_or("unknown")
                ),
            ));
        }
        let path = store_path(runtime, &workspace_id.0, &image.asset_id)?;
        let bytes = std::fs::read(&path).map_err(|err| {
            PortError::from_source(
                PortErrorKind::NotFound,
                "Today image missing from store",
                err,
            )
        })?;
        return Ok((bytes, Some(path)));
    }
    let uploader = runtime
        .deps
        .backend
        .as_deref()
        .and_then(|backend| backend.cloud_attachment_upload())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Today image download unavailable",
            )
        })?;
    if image.encryption.is_some() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Encrypted Today images cannot be read by the Lody daemon yet.",
        ));
    }
    Ok((
        uploader.download_today_asset(workspace_id, &image.asset_id)?,
        None,
    ))
}

fn extension_for(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        _ => "gif",
    }
}

/// Writes the original image to `out` and returns its path. Without `out` a local-store
/// image returns its store file and a cloud image a file in the system temp dir.
pub(super) fn save_image(
    image: &TodayImageRef,
    bytes: &[u8],
    store_file: Option<PathBuf>,
    out: Option<&str>,
) -> PortResult<PathBuf> {
    let path = match (out, store_file) {
        (Some(out), _) => PathBuf::from(out),
        (None, Some(store_file)) => return Ok(store_file),
        (None, None) => std::env::temp_dir().join(format!(
            "lody-today-{}.{}",
            image.asset_id,
            extension_for(&image.mime)
        )),
    };
    write_file(&path, bytes)?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32, alpha: u8) -> Vec<u8> {
        let img = image::RgbaImage::from_fn(width, height, |x, y| {
            image::Rgba([
                (x % 251) as u8,
                (y % 241) as u8,
                ((x * y) % 239) as u8,
                alpha,
            ])
        });
        encode_png(&image::DynamicImage::ImageRgba8(img)).expect("png")
    }

    #[test]
    fn oversized_images_are_scaled_within_the_side_limit() {
        // 4500×2000 exceeds the 4096 px side and is scaled to it, aspect kept.
        let prepared = prepare_image(png(4500, 2000, 255)).expect("prepare");
        assert_eq!((prepared.width, prepared.height), (4096, 1820));
        assert!(prepared.bytes.len() as u64 <= lody_core::today::TODAY_IMAGE_COMPRESS_ABOVE_BYTES);
        // Transparent images that fit stay PNG.
        let clear = prepare_image(png(4200, 10, 10)).expect("prepare");
        assert_eq!(clear.mime, "image/png");
        // Small images upload untouched.
        let small = png(10, 10, 255);
        let kept = prepare_image(small.clone()).expect("prepare");
        assert_eq!(kept.bytes, small);
    }

    #[test]
    fn unsupported_sources_are_refused() {
        assert!(prepare_image(b"not an image".to_vec()).is_err());
    }
}
