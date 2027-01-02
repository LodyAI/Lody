//! Today image assets on the daemon MCP surface (`.agents/docs/today-rich-nodes.md` §3,
//! §6): reading a source (local path, or a URL behind SSRF guards), the §3 compression
//! (EXIF orientation, pixel budget, lossless first, lossy WebP bisection, ThumbHash), and
//! storage: the cloud (plaintext upload, or encrypted chunks) or the local-only store.

use super::rich::TodayWebContext;
use crate::DaemonRuntime;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use image::{DynamicImage, ImageDecoder, metadata::Orientation};
use lody_app::{
    PortError, PortErrorKind, PortResult, SessionAttachmentPort as _, WorkspaceId,
    WorkspaceSecurityMode,
};
use lody_core::today::{
    TODAY_IMAGE_MAX_BYTES, TODAY_IMAGE_MAX_INPUT_BYTES, TODAY_IMAGE_MIN_SAVING, TodayImageRef,
    TodayImageTransport, TodayImageUploadInput, TodayImageUploadPlan, TodayRejectReason,
    create_today_asset_id, open_today_asset, plan_today_image_upload, read_today_image_ref,
    seal_today_asset, today_asset_relative_path,
};
use serde_json::json;
use std::io::Cursor;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Further scale-down step once the lowest lossy quality is still too large (§3).
const SCALE_STEP: f64 = 0.85;
/// ThumbHash input: the uploaded image scaled to fit this box (§3).
const THUMBHASH_SIDE: u32 = 100;
/// `getImage` inlines a copy scaled to this long side when it encodes to ≤ 1 MB (§6).
const INLINE_LONG_SIDE: u32 = 1568;
const INLINE_MAX_BYTES: usize = 1024 * 1024;
const URL_MAX_REDIRECTS: usize = 3;
const URL_TIMEOUT: Duration = Duration::from_secs(20);
/// Lossy quality bisection steps between the §3 bounds.
const QUALITY_BISECT_STEPS: usize = 5;

fn invalid(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, message)
}

fn decode_error(err: image::ImageError) -> PortError {
    invalid(format!("Unreadable image: {err}"))
}

fn store_path(runtime: &DaemonRuntime, workspace_id: &str, asset_id: &str) -> PortResult<PathBuf> {
    let folder = runtime
        .attachments
        .workspace_folder(&WorkspaceId(workspace_id.to_string()));
    let data_dir = folder.or_else(|| runtime.project_catalog_data_dir.clone());
    let data_dir = data_dir.ok_or_else(|| {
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

/// Image bytes ready for upload (after the §3 rules).
#[derive(Debug)]
pub(super) struct PreparedImage {
    pub(super) bytes: Vec<u8>,
    pub(super) mime: &'static str,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) thumbhash: Option<String>,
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

fn swaps_sides(orientation: Orientation) -> bool {
    matches!(
        orientation,
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Rotate90FlipH
            | Orientation::Rotate270FlipH
    )
}

/// Decodes the source with its EXIF orientation applied (metadata is not carried over).
fn decode_oriented(bytes: &[u8]) -> PortResult<DynamicImage> {
    let mut decoder = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|err| invalid(format!("Unreadable image: {err}")))?
        .into_decoder()
        .map_err(decode_error)?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder).map_err(decode_error)?;
    img.apply_orientation(orientation);
    Ok(img)
}

fn encode_png(img: &DynamicImage) -> PortResult<Vec<u8>> {
    let mut out = Cursor::new(Vec::new());
    img.write_to(&mut out, image::ImageFormat::Png)
        .map_err(decode_error)?;
    Ok(out.into_inner())
}

fn encode_jpeg(img: &DynamicImage, quality: f64) -> PortResult<Vec<u8>> {
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, (quality * 100.0).round() as u8)
        .encode_image(&img.to_rgb8())
        .map_err(decode_error)?;
    Ok(out)
}

/// WebP via libwebp; `None` when it cannot encode (sides over 16383 px).
fn encode_webp(img: &DynamicImage, lossless: bool, quality: f64) -> Option<Vec<u8>> {
    let (width, height) = (img.width(), img.height());
    let encoded = if img.color().has_alpha() {
        let rgba = img.to_rgba8();
        webp::Encoder::from_rgba(&rgba, width, height)
            .encode_simple(lossless, (quality * 100.0) as f32)
            .ok()?
            .to_vec()
    } else {
        let rgb = img.to_rgb8();
        webp::Encoder::from_rgb(&rgb, width, height)
            .encode_simple(lossless, (quality * 100.0) as f32)
            .ok()?
            .to_vec()
    };
    Some(encoded)
}

fn has_transparency(img: &DynamicImage) -> bool {
    img.color().has_alpha() && img.to_rgba8().pixels().any(|pixel| pixel.0[3] < 255)
}

/// Lossy encode at `quality`: WebP, or JPEG where WebP cannot encode an opaque image.
fn encode_lossy(img: &DynamicImage, quality: f64) -> PortResult<Option<(Vec<u8>, &'static str)>> {
    if let Some(webp) = encode_webp(img, false, quality) {
        return Ok(Some((webp, "image/webp")));
    }
    if has_transparency(img) {
        return Ok(None);
    }
    Ok(Some((encode_jpeg(img, quality)?, "image/jpeg")))
}

/// The highest quality in `min..=max` whose encode fits `max_bytes`, by bisection.
fn bisect_lossy(
    img: &DynamicImage,
    max_bytes: u64,
    min: f64,
    max: f64,
) -> PortResult<Option<(Vec<u8>, &'static str)>> {
    let fits = |encoded: &Option<(Vec<u8>, &'static str)>| {
        encoded
            .as_ref()
            .is_some_and(|(bytes, _)| bytes.len() as u64 <= max_bytes)
    };
    let top = encode_lossy(img, max)?;
    if fits(&top) {
        return Ok(top);
    }
    let mut best = encode_lossy(img, min)?;
    if !fits(&best) {
        return Ok(None);
    }
    let (mut lo, mut hi) = (min, max);
    for _ in 0..QUALITY_BISECT_STEPS {
        let mid = (lo + hi) / 2.0;
        let encoded = encode_lossy(img, mid)?;
        if fits(&encoded) {
            best = encoded;
            lo = mid;
        } else {
            hi = mid;
        }
    }
    Ok(best)
}

/// ThumbHash of `img` scaled to fit 100×100, standard base64.
fn thumbhash_of(img: &DynamicImage) -> String {
    let small = img.thumbnail(THUMBHASH_SIDE, THUMBHASH_SIDE).to_rgba8();
    let hash = thumbhash::rgba_to_thumb_hash(
        small.width() as usize,
        small.height() as usize,
        small.as_raw(),
    );
    BASE64.encode(hash)
}

struct Encoded {
    bytes: Vec<u8>,
    mime: &'static str,
    image: DynamicImage,
}

/// Re-encodes at the target size (lossless first, then lossy WebP), scaling down by
/// [`SCALE_STEP`] while even the lowest quality is too large.
fn compress(
    source: &DynamicImage,
    source_mime: &str,
    plan: (u32, u32, u64, bool, f64, f64),
) -> PortResult<Encoded> {
    let (mut width, mut height, max_bytes, lossless_first, quality_min, quality_max) = plan;
    loop {
        let scaled = if (width, height) == (source.width(), source.height()) {
            source.clone()
        } else {
            source.resize_exact(width, height, image::imageops::FilterType::Lanczos3)
        };
        if lossless_first {
            let lossless = if source_mime == "image/png" {
                Some((encode_png(&scaled)?, "image/png"))
            } else {
                encode_webp(&scaled, true, 0.75).map(|bytes| (bytes, "image/webp"))
            };
            if let Some((bytes, mime)) = lossless.filter(|(b, _)| b.len() as u64 <= max_bytes) {
                return Ok(Encoded {
                    bytes,
                    mime,
                    image: scaled,
                });
            }
        }
        if let Some((bytes, mime)) = bisect_lossy(&scaled, max_bytes, quality_min, quality_max)? {
            return Ok(Encoded {
                bytes,
                mime,
                image: scaled,
            });
        }
        if width <= 16 || height <= 16 {
            return Err(invalid("Image could not be compressed below 10 MB"));
        }
        width = ((f64::from(width) * SCALE_STEP).floor() as u32).max(1);
        height = ((f64::from(height) * SCALE_STEP).floor() as u32).max(1);
    }
}

/// Applies the §3 size rules to a source image.
pub(super) fn prepare_image(bytes: Vec<u8>) -> PortResult<PreparedImage> {
    if bytes.len() as u64 > TODAY_IMAGE_MAX_INPUT_BYTES {
        return Err(invalid("Image exceeds the 50 MB input limit"));
    }
    let mut decoder = image::ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|err| invalid(format!("Unreadable image: {err}")))?;
    let mime = decoder
        .format()
        .and_then(mime_of)
        .ok_or_else(|| invalid("Unsupported image type; use PNG, JPEG, WebP or GIF"))?;
    decoder.no_limits();
    let mut header = decoder.into_decoder().map_err(decode_error)?;
    let orientation = header.orientation().unwrap_or(Orientation::NoTransforms);
    let (raw_w, raw_h) = header.dimensions();
    drop(header);
    let (width, height) = if swaps_sides(orientation) {
        (raw_h, raw_w)
    } else {
        (raw_w, raw_h)
    };
    let animated = (mime == "image/gif").then(|| gif_is_animated(&bytes));
    match plan_today_image_upload(TodayImageUploadInput {
        mime,
        bytes: bytes.len() as u64,
        width,
        height,
        animated,
    }) {
        TodayImageUploadPlan::Upload => {
            let thumbhash = decode_oriented(&bytes).ok().map(|img| thumbhash_of(&img));
            Ok(PreparedImage {
                bytes,
                mime,
                width,
                height,
                thumbhash,
            })
        }
        TodayImageUploadPlan::Reject(TodayRejectReason::TooLarge) => Err(invalid(format!(
            "Image is too large ({} bytes): the limit is 10 MB, animated GIFs are uploaded as is and inputs over 50 MB are refused",
            bytes.len()
        ))),
        TodayImageUploadPlan::Reject(TodayRejectReason::UnsupportedType) => Err(invalid(
            "Unsupported image type; use PNG, JPEG, WebP or GIF",
        )),
        TodayImageUploadPlan::Compress {
            width: target_w,
            height: target_h,
            max_bytes,
            lossless_first,
            quality_min,
            quality_max,
        } => {
            let source = decode_oriented(&bytes)?;
            let encoded = compress(
                &source,
                mime,
                (
                    target_w,
                    target_h,
                    max_bytes,
                    lossless_first,
                    quality_min,
                    quality_max,
                ),
            )?;
            let within_limits = (target_w, target_h) == (width, height)
                && bytes.len() as u64 <= TODAY_IMAGE_MAX_BYTES
                && orientation == Orientation::NoTransforms;
            let saving = 1.0 - encoded.bytes.len() as f64 / bytes.len() as f64;
            if within_limits && saving < TODAY_IMAGE_MIN_SAVING {
                return Ok(PreparedImage {
                    thumbhash: Some(thumbhash_of(&source)),
                    bytes,
                    mime,
                    width,
                    height,
                });
            }
            Ok(PreparedImage {
                thumbhash: Some(thumbhash_of(&encoded.image)),
                width: encoded.image.width(),
                height: encoded.image.height(),
                bytes: encoded.bytes,
                mime: encoded.mime,
            })
        }
    }
}

/// Addresses an agent-supplied URL may not reach (§6): loopback, private, link-local,
/// CGNAT, multicast, unspecified and broadcast, IPv4-mapped IPv6 included.
fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_forbidden_v4(v4);
            }
            let first = v6.segments()[0];
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
        }
    }
}

fn is_forbidden_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || a == 0
        || (a == 100 && (64..128).contains(&b))
}

/// Resolves `url`'s host once and checks every address; the request then connects to
/// the first checked address (no second lookup).
async fn resolve_public(url: &url::Url) -> PortResult<SocketAddr> {
    let host = url.host().ok_or_else(|| invalid("url must have a host"))?;
    let port = url
        .port_or_known_default()
        .ok_or_else(|| invalid("url must be an http(s) URL"))?;
    let addrs: Vec<SocketAddr> = match host {
        url::Host::Ipv4(ip) => vec![SocketAddr::new(IpAddr::V4(ip), port)],
        url::Host::Ipv6(ip) => vec![SocketAddr::new(IpAddr::V6(ip), port)],
        url::Host::Domain(domain) => tokio::net::lookup_host((domain, port))
            .await
            .map_err(|err| {
                PortError::from_source(
                    PortErrorKind::Unavailable,
                    format!("Cannot resolve {domain}"),
                    err,
                )
            })?
            .collect(),
    };
    if addrs.is_empty() || addrs.iter().any(|addr| is_forbidden_ip(addr.ip())) {
        return Err(invalid(
            "url resolves to a private, loopback, link-local or otherwise non-public address",
        ));
    }
    Ok(addrs[0])
}

fn check_scheme(url: &url::Url) -> PortResult<()> {
    if matches!(url.scheme(), "http" | "https") {
        Ok(())
    } else {
        Err(invalid("url must be an http(s) URL"))
    }
}

/// Chooses the proxy for one request URL, or `None` for a direct connection.
pub(super) type ProxyFor<'a> = &'a (dyn Fn(&url::Url) -> Option<reqwest::Url> + Sync);

/// The proxy other daemon HTTP uses: the profile's `https_proxy` (minus `no_proxy`), else
/// the system and `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` settings.
fn daemon_proxy_matcher(runtime: &DaemonRuntime) -> hyper_util::client::proxy::matcher::Matcher {
    use hyper_util::client::proxy::matcher::Matcher;
    let network = runtime
        .deps
        .backend
        .as_ref()
        .map(|backend| backend.profile().network.clone())
        .unwrap_or_default();
    match network
        .https_proxy
        .as_deref()
        .map(str::trim)
        .filter(|proxy| !proxy.is_empty())
    {
        Some(proxy) => Matcher::builder()
            .all(proxy.to_string())
            .no(network.no_proxy.join(","))
            .build(),
        None => Matcher::from_system(),
    }
}

/// The proxy URL `matcher` picks for `url`, credentials included.
fn proxy_url_for(
    matcher: &hyper_util::client::proxy::matcher::Matcher,
    url: &url::Url,
) -> Option<reqwest::Url> {
    let intercept = matcher.intercept(&url.as_str().parse::<http::Uri>().ok()?)?;
    let mut proxy = reqwest::Url::parse(&intercept.uri().to_string()).ok()?;
    // hyper-util exposes http(s) proxy credentials as a Basic header, SOCKS ones raw.
    let basic = intercept
        .basic_auth()
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Basic "))
        .and_then(|encoded| BASE64.decode(encoded.trim()).ok())
        .and_then(|decoded| String::from_utf8(decoded).ok());
    let credentials = match (intercept.raw_auth(), basic.as_deref()) {
        (Some((user, pass)), _) => Some((user.to_string(), pass.to_string())),
        (None, Some(creds)) => {
            let (user, pass) = creds.split_once(':').unwrap_or((creds, ""));
            Some((user.to_string(), pass.to_string()))
        }
        (None, None) => None,
    };
    if let Some((user, pass)) = credentials {
        proxy.set_username(&user).ok()?;
        proxy
            .set_password(Some(pass.as_str()).filter(|p| !p.is_empty()))
            .ok()?;
    }
    Some(proxy)
}

/// Downloads an agent-supplied URL under the §6 SSRF guards. Every hop's host is resolved
/// here and must be public. Direct hops connect to that checked address; proxied hops
/// (owner decision) go through the daemon proxy, which resolves again, a DNS-rebinding
/// risk accepted for proxied networks.
async fn fetch_url(raw: &str, proxy_for: ProxyFor<'_>) -> PortResult<Vec<u8>> {
    let unavailable = |err: reqwest::Error| {
        PortError::from_source(PortErrorKind::Unavailable, "Image download failed", err)
    };
    let mut url = url::Url::parse(raw).map_err(|_| invalid("url must be an http(s) URL"))?;
    for _ in 0..=URL_MAX_REDIRECTS {
        check_scheme(&url)?;
        let addr = resolve_public(&url).await?;
        let mut builder = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none());
        match proxy_for(&url) {
            Some(proxy) => {
                builder = builder.proxy(reqwest::Proxy::all(proxy).map_err(unavailable)?);
            }
            None => {
                builder = builder.no_proxy();
                if let Some(domain) = url.domain() {
                    builder = builder.resolve(domain, addr);
                }
            }
        }
        let client = builder.build().map_err(unavailable)?;
        let mut resp = client.get(url.clone()).send().await.map_err(unavailable)?;
        if resp.status().is_redirection() {
            let location = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| invalid("Image download redirected without a location"))?;
            url = url
                .join(location)
                .map_err(|_| invalid("Image download redirected to an invalid URL"))?;
            continue;
        }
        if let Err(err) = resp.error_for_status_ref() {
            return Err(unavailable(err));
        }
        let mut body = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(unavailable)? {
            body.extend_from_slice(&chunk);
            if body.len() as u64 > TODAY_IMAGE_MAX_INPUT_BYTES {
                return Err(invalid("Downloaded image exceeds 50 MB"));
            }
        }
        return Ok(body);
    }
    Err(invalid("Image download followed more than 3 redirects"))
}

fn read_source(
    runtime: &DaemonRuntime,
    path: Option<&str>,
    url: Option<&str>,
) -> PortResult<Vec<u8>> {
    if let Some(path) = path {
        let not_found = |err: std::io::Error| {
            PortError::from_source(
                PortErrorKind::NotFound,
                format!("Cannot read image {path}"),
                err,
            )
        };
        let meta = std::fs::metadata(path).map_err(not_found)?;
        if !meta.is_file() || meta.len() > TODAY_IMAGE_MAX_INPUT_BYTES {
            return Err(invalid(
                "Image path must be a regular file of at most 50 MB",
            ));
        }
        return std::fs::read(path).map_err(not_found);
    }
    let url = url.ok_or_else(|| invalid("uploadImage requires path or url"))?;
    runtime.block_on_sync("Image download unavailable", async move {
        let matcher = daemon_proxy_matcher(runtime);
        let proxy_for = move |url: &url::Url| proxy_url_for(&matcher, url);
        tokio::time::timeout(URL_TIMEOUT, fetch_url(url, &proxy_for))
            .await
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Image download timed out (20 s)",
                )
            })?
    })
}

fn is_encrypted(runtime: &DaemonRuntime, workspace_id: &WorkspaceId) -> bool {
    matches!(
        runtime
            .deps
            .engine
            .read_workspace_security_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Encrypted { .. })
    )
}

fn e2ee_control(
    runtime: &DaemonRuntime,
) -> PortResult<std::sync::Arc<dyn lody_app::LocalE2eeControlPort>> {
    runtime.local_e2ee_control().ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unavailable,
            "Encrypted Today images need the E2EE machine controller",
        )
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

    let mut encryption = None;
    let (transport, machine_id) = if web.local_only {
        write_file(
            &store_path(runtime, &workspace_id.0, &asset_id)?,
            &prepared.bytes,
        )?;
        (
            TodayImageTransport::Local,
            Some(runtime.deps.machine_id.0.clone()),
        )
    } else if is_encrypted(runtime, workspace_id) {
        let control = e2ee_control(runtime)?;
        let sealed = seal_today_asset(&workspace_id.0, &asset_id, prepared.mime, &prepared.bytes)?;
        for (index, chunk) in (0u32..).zip(&sealed.chunks) {
            control.put_today_asset_chunk(&workspace_id.0, &asset_id, index, chunk)?;
        }
        encryption = Some(sealed.encryption);
        (TodayImageTransport::Cloud, None)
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
        let optional = [
            ("machineId", machine_id.map(|id| json!(id))),
            ("displayWidth", args.display_width.map(|w| json!(w))),
            ("alt", alt.map(|alt| json!(alt))),
            ("encryption", encryption.map(|e| json!(e))),
            ("thumbhash", prepared.thumbhash.map(|h| json!(h))),
        ];
        for (key, value) in optional {
            if let Some(value) = value {
                map.insert(key.into(), value);
            }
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
    if image.encryption.is_some() {
        let control = e2ee_control(runtime)?;
        let bytes = open_today_asset(&workspace_id.0, image, |index| {
            control.get_today_asset_chunk(&workspace_id.0, &image.asset_id, index)
        })?;
        return Ok((bytes, None));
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

/// The MCP inline copy of `getImage` (§6): `(mime, bytes)` scaled to a 1568 px long side,
/// or `None` when that copy would exceed 1 MB.
pub(super) fn inline_copy(image: &TodayImageRef, bytes: &[u8]) -> Option<(String, Vec<u8>)> {
    let long_side = image.width.max(image.height);
    if long_side <= u64::from(INLINE_LONG_SIDE) && bytes.len() <= INLINE_MAX_BYTES {
        return Some((image.mime.clone(), bytes.to_vec()));
    }
    let source = decode_oriented(bytes).ok()?;
    let scaled = source.resize(
        INLINE_LONG_SIDE,
        INLINE_LONG_SIDE,
        image::imageops::FilterType::Triangle,
    );
    let scaled = if scaled.width() > source.width() {
        source
    } else {
        scaled
    };
    let (encoded, mime) = encode_lossy(&scaled, 0.85).ok()??;
    (encoded.len() <= INLINE_MAX_BYTES).then(|| (mime.to_string(), encoded))
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;

    fn noise_png(width: u32, height: u32, alpha: u8) -> Vec<u8> {
        let mut state = 0x2545_f491_u32;
        let img = image::RgbaImage::from_fn(width, height, |_, _| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            let [r, g, b, _] = state.to_le_bytes();
            image::Rgba([r, g, b, alpha])
        });
        encode_png(&DynamicImage::ImageRgba8(img)).expect("png")
    }

    fn flat_png(width: u32, height: u32) -> Vec<u8> {
        let img = image::RgbaImage::from_fn(width, height, |x, _| {
            image::Rgba([(x % 7) as u8 * 30, 90, 160, 255])
        });
        encode_png(&DynamicImage::ImageRgba8(img)).expect("png")
    }

    #[test]
    fn oversized_images_follow_the_pixel_budget_and_stay_lossless_when_they_fit() {
        // 5000×3500 = 17.5 M pixels: scaled into 4096 px and the 16 M budget. A flat PNG
        // stays PNG (lossless first) and carries a ThumbHash.
        let prepared = prepare_image(flat_png(5000, 3500)).expect("prepare");
        assert_eq!((prepared.width, prepared.height), (4096, 2867));
        assert_eq!(prepared.mime, "image/png");
        assert!(prepared.thumbhash.is_some());
        // A long screenshot keeps its 16384 px height budget instead of 4096.
        let long = prepare_image(flat_png(800, 12000)).expect("prepare");
        assert_eq!((long.width, long.height), (800, 12000));
        // Small images upload untouched.
        let small = flat_png(10, 10);
        assert_eq!(prepare_image(small.clone()).expect("prepare").bytes, small);
    }

    #[test]
    fn incompressible_images_fall_back_to_lossy_webp_within_five_megabytes() {
        // Random noise has no lossless encode under 5 MB, so it is re-encoded as WebP.
        let prepared = prepare_image(noise_png(2600, 1800, 255)).expect("prepare");
        assert_eq!(prepared.mime, "image/webp");
        assert!(prepared.bytes.len() as u64 <= lody_core::today::TODAY_IMAGE_COMPRESS_ABOVE_BYTES);
    }

    #[test]
    fn exif_orientation_is_applied_and_metadata_dropped() {
        // A 40×20 JPEG tagged "rotate 90" (EXIF orientation 6) is a 20×40 image.
        let mut jpeg = Vec::new();
        let img = image::RgbImage::from_fn(40, 20, |x, _| image::Rgb([x as u8 * 6, 10, 10]));
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 90)
            .encode_image(&img)
            .expect("jpeg");
        let exif: &[u8] = &[
            b'E', b'x', b'i', b'f', 0, 0, b'M', b'M', 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0,
            0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0,
        ];
        let mut tagged = jpeg[..2].to_vec();
        tagged.extend_from_slice(&[0xFF, 0xE1]);
        tagged.extend_from_slice(&((exif.len() + 2) as u16).to_be_bytes());
        tagged.extend_from_slice(exif);
        tagged.extend_from_slice(&jpeg[2..]);
        let oriented = decode_oriented(&tagged).expect("decode");
        assert_eq!((oriented.width(), oriented.height()), (20, 40));
    }

    #[test]
    fn url_fetches_refuse_non_public_addresses() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
        ] {
            assert!(is_forbidden_ip(ip.parse().expect("ip")), "{ip}");
        }
        for ip in ["93.184.216.34", "2606:2800:220:1::1", "100.128.0.1"] {
            assert!(!is_forbidden_ip(ip.parse().expect("ip")), "{ip}");
        }
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("rt");
        let direct = |_: &url::Url| None;
        let err = runtime
            .block_on(fetch_url("http://127.0.0.1:9/x.png", &direct))
            .expect_err("loopback refused");
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
        assert!(
            runtime
                .block_on(fetch_url("file:///etc/passwd", &direct))
                .is_err()
        );
    }

    /// A forward proxy on loopback: answers `/img` with bytes and `/hop` with a redirect
    /// to a private address, recording each request line.
    async fn fake_proxy() -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = std::sync::Arc::clone(&seen);
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]).into_owned();
                let line = request.lines().next().unwrap_or("").to_string();
                let reply = if line.contains("/hop ") {
                    "HTTP/1.1 302 Found\r\nLocation: http://10.0.0.7/img\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc"
                        .to_string()
                };
                log.lock().expect("log").push(line);
                drop(stream.write_all(reply.as_bytes()).await);
            }
        });
        (format!("http://{addr}"), seen)
    }

    #[test]
    fn proxied_url_fetches_keep_the_address_checks() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("rt");
        let (proxy, seen) = runtime.block_on(fake_proxy());
        let proxy_url = reqwest::Url::parse(&proxy).expect("proxy url");
        let via_proxy = move |_: &url::Url| Some(proxy_url.clone());
        // A public address is fetched through the proxy (absolute-form request line).
        let body = runtime
            .block_on(fetch_url("http://93.184.216.34/img", &via_proxy))
            .expect("proxied fetch");
        assert_eq!(body, b"abc");
        assert_eq!(
            seen.lock().expect("log").as_slice(),
            ["GET http://93.184.216.34/img HTTP/1.1"]
        );
        // A private target is refused before anything reaches the proxy.
        let err = runtime
            .block_on(fetch_url("http://192.168.1.10/img", &via_proxy))
            .expect_err("private refused");
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
        assert_eq!(seen.lock().expect("log").len(), 1);
        // A redirect to a private address is re-checked and refused.
        let err = runtime
            .block_on(fetch_url("http://93.184.216.34/hop", &via_proxy))
            .expect_err("redirect refused");
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
        assert_eq!(seen.lock().expect("log").len(), 2);
    }

    #[test]
    fn the_profile_proxy_applies_except_for_no_proxy_hosts() {
        let matcher = hyper_util::client::proxy::matcher::Matcher::builder()
            .all("http://user:pw@proxy.corp:3128".to_string())
            .no("images.internal.example".to_string())
            .build();
        let proxied = proxy_url_for(
            &matcher,
            &url::Url::parse("https://cdn.example/a.png").unwrap(),
        )
        .expect("proxied");
        assert_eq!(proxied.host_str(), Some("proxy.corp"));
        assert_eq!(proxied.username(), "user");
        assert_eq!(
            proxy_url_for(
                &matcher,
                &url::Url::parse("https://images.internal.example/a.png").unwrap()
            ),
            None
        );
    }

    #[test]
    fn inline_copies_are_bounded_to_one_megabyte() {
        let flat = flat_png(3000, 1000);
        let image = TodayImageRef {
            asset_id: "ta_x".into(),
            transport: TodayImageTransport::Cloud,
            machine_id: None,
            mime: "image/png".into(),
            bytes: flat.len() as u64,
            width: 3000,
            height: 1000,
            display_width: None,
            display_height: None,
            alt: None,
            encryption: None,
            thumbhash: None,
        };
        let (mime, bytes) = inline_copy(&image, &flat).expect("flat image inlines");
        assert_eq!(mime, "image/webp");
        let decoded = image::load_from_memory(&bytes).expect("decode");
        assert_eq!((decoded.width(), decoded.height()), (1568, 523));
        let noise = noise_png(2000, 2000, 255);
        let noisy = TodayImageRef {
            bytes: noise.len() as u64,
            width: 2000,
            height: 2000,
            ..image
        };
        assert!(inline_copy(&noisy, &noise).is_none());
    }
}
