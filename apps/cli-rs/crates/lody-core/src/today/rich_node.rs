//! Node data keys `kind`, `lang` and `image` (contract §1) and the image size
//! rules (§3, §4). Mirrors `packages/shared/src/today-rich-node.ts`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// To-do state stored on an outline node (`todo` data key).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodayTodoState {
    Todo,
    Done,
}

impl TodayTodoState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Todo => "todo",
            Self::Done => "done",
        }
    }

    pub fn from_str_value(value: &str) -> Option<Self> {
        match value {
            "todo" => Some(Self::Todo),
            "done" => Some(Self::Done),
            _ => None,
        }
    }
}

/// A node's block form as stored in `kind` (+ `lang`); absent for text nodes.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum TodayNodeBlock {
    Code { lang: String },
    Table,
}

impl TodayNodeBlock {
    /// The stored `kind` value.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Code { .. } => "code",
            Self::Table => "table",
        }
    }
}

/// `lang` is the first word of a fence info string, lowercased, at most 32 characters.
pub fn normalize_today_code_lang(value: &str) -> String {
    value
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_lowercase()
        .chars()
        .take(32)
        .collect()
}

/// Reads stored `kind` / `lang` values; unknown kinds read as a text node.
pub fn read_today_node_block(kind: Option<&str>, lang: Option<&str>) -> Option<TodayNodeBlock> {
    match kind? {
        "code" => Some(TodayNodeBlock::Code {
            lang: normalize_today_code_lang(lang.unwrap_or("")),
        }),
        "table" => Some(TodayNodeBlock::Table),
        _ => None,
    }
}

/// Image MIME types every uploader and the service accept.
pub const TODAY_IMAGE_MIME_TYPES: [&str; 4] =
    ["image/png", "image/jpeg", "image/webp", "image/gif"];
/// Hard limit per image, enforced by every uploader and the service.
pub const TODAY_IMAGE_MAX_BYTES: u64 = 10 * 1024 * 1024;
/// Still images above this, or with a side above [`TODAY_IMAGE_MAX_SIDE`], are compressed first.
pub const TODAY_IMAGE_COMPRESS_ABOVE_BYTES: u64 = 5 * 1024 * 1024;
pub const TODAY_IMAGE_MAX_SIDE: u32 = 4096;
/// Long screenshots: the long side may reach this to keep the short side readable.
pub const TODAY_IMAGE_MAX_LONG_SIDE: u32 = 16384;
pub const TODAY_IMAGE_MIN_SHORT_SIDE: u32 = 1080;
pub const TODAY_IMAGE_QUALITY: f64 = 0.85;
/// Rendered height cap before "Expand".
pub const TODAY_IMAGE_COLLAPSED_MAX_HEIGHT: u32 = 480;
pub const TODAY_ASSET_ID_PREFIX: &str = "ta_";

const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

pub fn is_today_image_mime(value: &str) -> bool {
    TODAY_IMAGE_MIME_TYPES.contains(&value)
}

/// `ta_` + 26 Crockford base32 characters (a ULID).
pub fn is_today_asset_id(value: &str) -> bool {
    value
        .strip_prefix(TODAY_ASSET_ID_PREFIX)
        .is_some_and(|rest| rest.len() == 26 && rest.bytes().all(|byte| CROCKFORD.contains(&byte)))
}

/// A new asset id: 48-bit millisecond time then 80 random bits, as a ULID.
pub fn create_today_asset_id(now_ms: u64, random: [u8; 16]) -> String {
    let mut time = [b'0'; 10];
    let mut rest = now_ms;
    for slot in time.iter_mut().rev() {
        *slot = CROCKFORD[(rest % 32) as usize];
        rest /= 32;
    }
    let mut id = String::with_capacity(29);
    id.push_str(TODAY_ASSET_ID_PREFIX);
    id.extend(time.iter().map(|&byte| byte as char));
    id.extend(
        random
            .iter()
            .map(|&byte| CROCKFORD[(byte % 32) as usize] as char),
    );
    id
}

/// Where an image's bytes live.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TodayImageTransport {
    Cloud,
    /// Local-only workspace: the daemon store on `machineId`.
    Local,
}

/// The `image` value on a node's data map: one plain JSON value written whole
/// (last writer wins). Construct through [`read_today_image_ref`] so every field
/// is validated.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayImageRef {
    pub asset_id: String,
    pub transport: TodayImageTransport,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    pub mime: String,
    pub bytes: u64,
    pub width: u64,
    pub height: u64,
    /// CSS px the user chose; absent means auto.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_width: Option<f64>,
    /// Only when the user unlocked the aspect ratio.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_height: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt: Option<String>,
    /// Encrypted workspaces: the encrypted attachment manifest as JSON.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encryption: Option<String>,
}

// Validated refs never hold NaN, so equality is total.
impl Eq for TodayImageRef {}

fn positive_int(value: Option<&Value>) -> Option<u64> {
    let number = value?.as_f64()?;
    (number.is_finite()
        && number > 0.0
        && number.fract() == 0.0
        && number <= 9_007_199_254_740_991.0)
        .then_some(number as u64)
}

fn positive(value: Option<&Value>) -> Option<f64> {
    let number = value?.as_f64()?;
    (number.is_finite() && number > 0.0).then_some(number)
}

fn non_empty_string(value: Option<&Value>) -> Option<String> {
    value?
        .as_str()
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// A stored `image` value, or `None` when it is missing or malformed (rendered as no image).
pub fn read_today_image_ref(value: &Value) -> Option<TodayImageRef> {
    let record = value.as_object()?;
    let asset_id = record.get("assetId")?.as_str()?;
    if !is_today_asset_id(asset_id) {
        return None;
    }
    let transport = match record.get("transport")?.as_str()? {
        "cloud" => TodayImageTransport::Cloud,
        "local" => TodayImageTransport::Local,
        _ => return None,
    };
    let machine_id = match transport {
        TodayImageTransport::Local => Some(record.get("machineId")?.as_str()?.to_string()),
        TodayImageTransport::Cloud => None,
    };
    let mime = record.get("mime")?.as_str()?;
    if !is_today_image_mime(mime) {
        return None;
    }
    let display_width = positive(record.get("displayWidth"));
    Some(TodayImageRef {
        asset_id: asset_id.to_string(),
        transport,
        machine_id,
        mime: mime.to_string(),
        bytes: positive_int(record.get("bytes"))?,
        width: positive_int(record.get("width"))?,
        height: positive_int(record.get("height"))?,
        display_width,
        display_height: display_width.and(positive(record.get("displayHeight"))),
        alt: non_empty_string(record.get("alt")),
        encryption: non_empty_string(record.get("encryption")),
    })
}

/// Input to [`plan_today_image_upload`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TodayImageUploadInput<'a> {
    pub mime: &'a str,
    pub bytes: u64,
    pub width: u32,
    pub height: u32,
    /// `None` = unknown; a GIF of unknown animation is treated as animated.
    pub animated: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum TodayRejectReason {
    UnsupportedType,
    TooLarge,
}

/// What an uploader does with a picked image before upload (§3).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum TodayImageUploadPlan {
    Upload,
    /// Scale to `width`×`height`, re-encode at `quality`; above `max_bytes` step quality
    /// down to 0.6 and then scale by 0.8 per step until it fits.
    Compress {
        width: u32,
        height: u32,
        max_bytes: u64,
        quality: f64,
    },
    Reject(TodayRejectReason),
}

/// The §3 size plan. Animated GIFs are never re-encoded.
pub fn plan_today_image_upload(input: TodayImageUploadInput<'_>) -> TodayImageUploadPlan {
    if !is_today_image_mime(input.mime) {
        return TodayImageUploadPlan::Reject(TodayRejectReason::UnsupportedType);
    }
    if input.mime == "image/gif" && input.animated != Some(false) {
        return if input.bytes <= TODAY_IMAGE_MAX_BYTES {
            TodayImageUploadPlan::Upload
        } else {
            TodayImageUploadPlan::Reject(TodayRejectReason::TooLarge)
        };
    }
    let long = f64::from(input.width.max(input.height));
    let short = f64::from(input.width.min(input.height));
    if input.bytes <= TODAY_IMAGE_COMPRESS_ABOVE_BYTES && long <= f64::from(TODAY_IMAGE_MAX_SIDE) {
        return TodayImageUploadPlan::Upload;
    }
    let mut scale = (f64::from(TODAY_IMAGE_MAX_SIDE) / long).min(1.0);
    let min_short = f64::from(TODAY_IMAGE_MIN_SHORT_SIDE).min(short);
    if short * scale < min_short {
        scale = 1f64
            .min(min_short / short)
            .min(f64::from(TODAY_IMAGE_MAX_LONG_SIDE) / long);
    }
    let side = |value: u32| (f64::from(value) * scale).round().max(1.0) as u32;
    TodayImageUploadPlan::Compress {
        width: side(input.width),
        height: side(input.height),
        max_bytes: TODAY_IMAGE_COMPRESS_ABOVE_BYTES,
        quality: TODAY_IMAGE_QUALITY,
    }
}

/// The box an image renders in (§4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayImageDisplayBox {
    pub width: u32,
    pub height: u32,
    pub full_height: u32,
    pub cropped: bool,
}

/// Never wider than `available`, aspect kept (or the unlocked `displayHeight` scaled by
/// the same factor), height capped at 480 px until expanded.
pub fn today_image_display_box(
    image: &TodayImageRef,
    available: f64,
    expanded: bool,
) -> TodayImageDisplayBox {
    let wanted = image.display_width.unwrap_or(image.width as f64);
    let width = wanted.min(available).max(1.0);
    let factor = width / wanted;
    let natural_height = image
        .display_height
        .unwrap_or(wanted * image.height as f64 / image.width as f64);
    let full_height = (natural_height * factor).round().max(1.0) as u32;
    let cropped = !expanded && full_height > TODAY_IMAGE_COLLAPSED_MAX_HEIGHT;
    TodayImageDisplayBox {
        width: width.round() as u32,
        height: if cropped {
            TODAY_IMAGE_COLLAPSED_MAX_HEIGHT
        } else {
            full_height
        },
        full_height,
        cropped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn image(width: u64, height: u64) -> TodayImageRef {
        read_today_image_ref(&json!({
            "assetId": create_today_asset_id(1, [7; 16]),
            "transport": "cloud", "mime": "image/png", "bytes": 10, "width": width, "height": height,
        }))
        .expect("valid ref")
    }

    #[test]
    fn malformed_image_values_read_as_no_image() {
        let ok = json!({"assetId": create_today_asset_id(0, [0; 16]), "transport": "local",
            "machineId": "m1", "mime": "image/gif", "bytes": 1, "width": 2, "height": 3,
            "displayHeight": 9, "extra": true});
        let parsed = read_today_image_ref(&ok).expect("valid");
        // displayHeight only counts with a displayWidth.
        assert_eq!(parsed.display_height, None);
        for broken in [
            json!({"assetId": "ta_bad", "transport": "cloud", "mime": "image/png", "bytes": 1, "width": 1, "height": 1}),
            json!({"assetId": create_today_asset_id(0, [0; 16]), "transport": "local", "mime": "image/png", "bytes": 1, "width": 1, "height": 1}),
            json!({"assetId": create_today_asset_id(0, [0; 16]), "transport": "cloud", "mime": "image/bmp", "bytes": 1, "width": 1, "height": 1}),
            json!({"assetId": create_today_asset_id(0, [0; 16]), "transport": "cloud", "mime": "image/png", "bytes": 1.5, "width": 1, "height": 1}),
            json!([1]),
        ] {
            assert_eq!(read_today_image_ref(&broken), None, "{broken}");
        }
    }

    #[test]
    fn upload_plan_keeps_long_screenshots_readable() {
        // 1200×20000 at 6 MB: the long side may grow to 16384 so the short side stays ≥ 1080.
        let plan = plan_today_image_upload(TodayImageUploadInput {
            mime: "image/png",
            bytes: 6 * 1024 * 1024,
            width: 1200,
            height: 20000,
            animated: None,
        });
        assert_eq!(
            plan,
            TodayImageUploadPlan::Compress {
                width: 983,
                height: 16384,
                max_bytes: TODAY_IMAGE_COMPRESS_ABOVE_BYTES,
                quality: TODAY_IMAGE_QUALITY
            }
        );
        let gif = |bytes| TodayImageUploadInput {
            mime: "image/gif",
            bytes,
            width: 9000,
            height: 9000,
            animated: None,
        };
        assert_eq!(
            plan_today_image_upload(gif(TODAY_IMAGE_MAX_BYTES)),
            TodayImageUploadPlan::Upload
        );
        assert_eq!(
            plan_today_image_upload(gif(TODAY_IMAGE_MAX_BYTES + 1)),
            TodayImageUploadPlan::Reject(TodayRejectReason::TooLarge)
        );
    }

    #[test]
    fn display_box_caps_height_until_expanded() {
        let tall = image(800, 2000);
        let collapsed = today_image_display_box(&tall, 400.0, false);
        assert_eq!(
            collapsed,
            TodayImageDisplayBox {
                width: 400,
                height: 480,
                full_height: 1000,
                cropped: true
            }
        );
        assert_eq!(today_image_display_box(&tall, 400.0, true).height, 1000);
    }
}
