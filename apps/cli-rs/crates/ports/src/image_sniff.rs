#![forbid(unsafe_code)]
//! Allowlisted session image container sniffing and MIME reconciliation.
//!
//! Keep behavior in parity with `packages/shared/src/image-sniff.ts`:
//! - Dual size limits: `SESSION_IMAGE_MAX_SIZE_BYTES` (5 MiB) caps stored/wire
//!   payloads, while `SESSION_IMAGE_PROMPT_MAX_RAW_BYTES` (3,932,160 B) ensures
//!   standard Base64 prompt encoding stays `<= 5 MiB`.
//! - `SessionImageMime::validate_for_upload` is strict: matching allowlisted
//!   magic bytes override mismatched hints/extensions, known non-images and
//!   disallowed rasters return `InvalidInput`, and unknown bytes require an
//!   allowlisted hint or extension.
//! - `SessionImageMime::heal_from_bytes` / `heal_from_base64` are permissive for
//!   legacy/prompt display paths: matching allowlisted magic bytes win, else the
//!   normalized allowlisted hint is preserved, defaulting to `"image/png"`.
//! - Base64 prefix decoding operates purely on `&[u8]` into a fixed stack buffer
//!   with zero heap allocation and no UTF-8 char-boundary slicing panics.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::{PortError, PortErrorKind, PortResult};

/// Anthropic/Bedrock Base64 payload cap (5 MiB encoded string).
pub const SESSION_IMAGE_MAX_BASE64_BYTES: u64 = 5 * 1024 * 1024;

/// Maximum raw byte length whose standard Base64 encoding stays <= 5 MiB.
pub const SESSION_IMAGE_PROMPT_MAX_RAW_BYTES: u64 = (SESSION_IMAGE_MAX_BASE64_BYTES / 4) * 3;

const _: () =
    assert!(SESSION_IMAGE_PROMPT_MAX_RAW_BYTES.div_ceil(3) * 4 == SESSION_IMAGE_MAX_BASE64_BYTES);

const VALID_DIB_HEADER_SIZES: [u32; 7] = [12, 40, 52, 56, 64, 108, 124];

/// Allowlisted Lody session image formats.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SessionImageMime {
    #[serde(rename = "image/png")]
    Png,
    #[serde(rename = "image/jpeg")]
    Jpeg,
    #[serde(rename = "image/webp")]
    Webp,
    #[serde(rename = "image/gif")]
    Gif,
}

/// Result of inspecting leading container bytes of a candidate session image.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageSniffOutcome {
    /// Leading bytes match one of the four allowlisted raster formats.
    Allowed(SessionImageMime),
    /// Leading bytes match a known non-image container or non-allowlisted raster.
    Disallowed(&'static str),
    /// Bytes do not match any recognized signature (e.g. synthetic test fixtures).
    Unknown,
}

impl SessionImageMime {
    pub const ALL: [Self; 4] = [Self::Png, Self::Jpeg, Self::Webp, Self::Gif];
    pub const ALL_MIMES: [&'static str; 4] = [
        Self::Png.as_str(),
        Self::Jpeg.as_str(),
        Self::Webp.as_str(),
        Self::Gif.as_str(),
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
            Self::Gif => "image/gif",
        }
    }

    pub const fn canonical_ext(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpg",
            Self::Webp => "webp",
            Self::Gif => "gif",
        }
    }

    /// Parses a declared MIME hint (strips `;params`, lowercases, maps `image/jpg` and `image/pjpeg`).
    pub fn parse_hint(raw: &str) -> Option<Self> {
        let base = raw
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        match base.as_str() {
            "image/png" => Some(Self::Png),
            "image/jpeg" | "image/jpg" | "image/pjpeg" => Some(Self::Jpeg),
            "image/webp" => Some(Self::Webp),
            "image/gif" => Some(Self::Gif),
            _ => None,
        }
    }

    /// Maps a file path extension (`png`, `jpg`, `jpeg`, `webp`, `gif`, case-insensitive).
    pub fn from_path(path: &Path) -> Option<Self> {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(str::trim)?
            .to_ascii_lowercase();
        match ext.as_str() {
            "png" => Some(Self::Png),
            "jpg" | "jpeg" => Some(Self::Jpeg),
            "webp" => Some(Self::Webp),
            "gif" => Some(Self::Gif),
            _ => None,
        }
    }

    /// Sniffs raw leading bytes into `Allowed`, `Disallowed`, or `Unknown`.
    pub fn sniff_bytes(bytes: &[u8]) -> ImageSniffOutcome {
        if is_known_non_image_bytes(bytes) {
            return ImageSniffOutcome::Disallowed("non-image content");
        }
        if let Some(allowed) = sniff_allowed_raster(bytes) {
            return ImageSniffOutcome::Allowed(allowed);
        }
        if let Some(disallowed) = sniff_unsupported_raster(bytes) {
            return ImageSniffOutcome::Disallowed(disallowed);
        }
        ImageSniffOutcome::Unknown
    }

    /// Strict validation for upload/prepare ingestion:
    /// - `Allowed(mime)` overrides mismatched hint/extension.
    /// - `Disallowed(kind)` returns `InvalidInput`.
    /// - `Unknown` falls back to `mime_hint`, then `path` extension; rejects when neither is allowlisted.
    pub fn validate_for_upload(
        bytes: &[u8],
        path: Option<&Path>,
        mime_hint: Option<&str>,
    ) -> PortResult<Self> {
        match Self::sniff_bytes(bytes) {
            ImageSniffOutcome::Allowed(mime) => Ok(mime),
            ImageSniffOutcome::Disallowed(kind) => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported image format: {kind}"),
            )),
            ImageSniffOutcome::Unknown => {
                if let Some(raw_hint) = mime_hint {
                    let hint = raw_hint.trim();
                    return Self::parse_hint(hint).ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            format!("unsupported image mimeType '{hint}'"),
                        )
                    });
                }
                if let Some(p) = path {
                    return Self::from_path(p).ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            format!(
                                "unsupported image file extension (expected PNG, JPG, JPEG, WEBP, or GIF): '{}'",
                                p.display()
                            ),
                        )
                    });
                }
                Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "unsupported or missing image mimeType",
                ))
            }
        }
    }

    /// Permissive healing for legacy/prompt display paths: matching allowlisted bytes win,
    /// otherwise preserves the normalized allowlisted hint or defaults to `"image/png"`.
    pub fn heal_from_bytes(bytes: &[u8], declared: Option<&str>) -> String {
        sniff_allowed_raster(bytes)
            .or_else(|| declared.and_then(Self::parse_hint))
            .unwrap_or(Self::Png)
            .as_str()
            .to_string()
    }

    /// Permissive Base64-prefix healing for ACP wire egress and inline prompt blocks.
    pub fn heal_from_base64(base64: &str, declared: Option<&str>) -> String {
        let mut prefix = [0u8; 64];
        let len = decode_base64_prefix_into(base64, &mut prefix);
        Self::heal_from_bytes(&prefix[..len], declared)
    }
}

fn sniff_allowed_raster(bytes: &[u8]) -> Option<SessionImageMime> {
    if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some(SessionImageMime::Png);
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some(SessionImageMime::Jpeg);
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some(SessionImageMime::Gif);
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(SessionImageMime::Webp);
    }
    None
}

fn sniff_unsupported_raster(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 26 && bytes[0] == 0x42 && bytes[1] == 0x4d && bytes[6..10] == [0, 0, 0, 0] {
        let dib_size = u32::from_le_bytes([bytes[14], bytes[15], bytes[16], bytes[17]]);
        if VALID_DIB_HEADER_SIZES.contains(&dib_size) {
            return Some("image/bmp");
        }
    }

    if bytes.len() >= 10
        && (bytes.starts_with(&[0x49, 0x49, 0x2a, 0x00])
            || bytes.starts_with(&[0x4d, 0x4d, 0x00, 0x2a]))
        && !(bytes[8] == b'C' && bytes[9] == b'R')
    {
        return Some("image/tiff");
    }

    if bytes.len() >= 16 && &bytes[4..8] == b"ftyp" {
        let box_size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
        if box_size >= 16 {
            let scan_end = bytes.len().min(box_size);
            let major = &bytes[8..12];
            if is_brand(major, &[b"avif", b"avis"])
                || has_brand(&bytes[16..scan_end], &[b"avif", b"avis"])
            {
                return Some("image/avif");
            }
            if is_brand(major, &[b"heic", b"heix", b"hevc", b"hevx"])
                || has_brand(&bytes[16..scan_end], &[b"heic", b"heix", b"hevc", b"hevx"])
            {
                return Some("image/heic");
            }
            if is_brand(major, &[b"mif1", b"msf1", b"heif", b"heim", b"heis"])
                || has_brand(
                    &bytes[16..scan_end],
                    &[b"mif1", b"msf1", b"heif", b"heim", b"heis"],
                )
            {
                return Some("image/heif");
            }
        }
    }

    if bytes.len() >= 6
        && (bytes.starts_with(&[0x00, 0x00, 0x01, 0x00])
            || bytes.starts_with(&[0x00, 0x00, 0x02, 0x00]))
        && u16::from_le_bytes([bytes[4], bytes[5]]) > 0
    {
        return Some("image/x-icon");
    }

    None
}

fn is_brand(brand: &[u8], targets: &[&[u8; 4]]) -> bool {
    targets.iter().any(|t| brand == t.as_slice())
}

fn has_brand(compat: &[u8], targets: &[&[u8; 4]]) -> bool {
    compat
        .as_chunks::<4>()
        .0
        .iter()
        .any(|chunk| is_brand(chunk, targets))
}

fn is_known_non_image_bytes(bytes: &[u8]) -> bool {
    if bytes.starts_with(b"%PDF-")
        || bytes.starts_with(&[0x50, 0x4b, 0x03, 0x04])
        || bytes.starts_with(&[0x50, 0x4b, 0x05, 0x06])
    {
        return true;
    }
    let mut rest = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    while let Some(&b) = rest.first() {
        if matches!(b, b' ' | b'\t' | b'\n' | b'\r') {
            rest = &rest[1..];
        } else {
            break;
        }
    }
    starts_with_ascii_ci(rest, b"<svg")
        || starts_with_ascii_ci(rest, b"<?xml")
        || starts_with_ascii_ci(rest, b"<!doctype")
        || starts_with_ascii_ci(rest, b"<html")
        || starts_with_ascii_ci(rest, b"<script")
}

fn starts_with_ascii_ci(bytes: &[u8], prefix_lower: &[u8]) -> bool {
    bytes.len() >= prefix_lower.len()
        && bytes[..prefix_lower.len()].eq_ignore_ascii_case(prefix_lower)
}

fn decode_base64_value(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn decode_base64_prefix_into(raw: &str, out: &mut [u8]) -> usize {
    if out.is_empty() {
        return 0;
    }
    let mut bytes = raw.as_bytes();
    while let Some(&b) = bytes.first() {
        if matches!(b, b' ' | b'\t' | b'\n' | b'\r') {
            bytes = &bytes[1..];
        } else {
            break;
        }
    }
    let payload = if bytes.len() >= 5 && bytes[..5].eq_ignore_ascii_case(b"data:") {
        let search_end = bytes.len().min(128);
        match bytes[5..search_end].iter().position(|&b| b == b',') {
            Some(rel_idx) => &bytes[5 + rel_idx + 1..],
            None => bytes,
        }
    } else {
        bytes
    };

    let max_chars = out.len().div_ceil(3) * 4;
    let mut sextets = [0u8; 96];
    let sextet_cap = max_chars.min(sextets.len());
    let mut sextet_len = 0;
    for &byte in payload {
        if sextet_len >= sextet_cap {
            break;
        }
        if matches!(byte, b' ' | b'\t' | b'\n' | b'\r') {
            continue;
        }
        if byte == b'=' {
            break;
        }
        let Some(val) = decode_base64_value(byte) else {
            return 0;
        };
        sextets[sextet_len] = val;
        sextet_len += 1;
    }

    if sextet_len < 2 {
        return 0;
    }
    let mut out_len = 0;
    let mut idx = 0;
    while idx + 1 < sextet_len && out_len < out.len() {
        let a = sextets[idx];
        let b = sextets[idx + 1];
        out[out_len] = (a << 2) | (b >> 4);
        out_len += 1;
        if idx + 2 < sextet_len && out_len < out.len() {
            let c = sextets[idx + 2];
            out[out_len] = ((b & 0x0f) << 4) | (c >> 2);
            out_len += 1;
            if idx + 3 < sextet_len && out_len < out.len() {
                let d = sextets[idx + 3];
                out[out_len] = ((c & 0x03) << 6) | d;
                out_len += 1;
            }
        }
        idx += 4;
    }
    out_len
}

const MAX_JPEG_HEADER_SCAN_BYTES: usize = 64 * 1024;

fn read_jpeg_byte<R: Read>(reader: &mut R, scanned: &mut usize) -> Result<u8, &'static str> {
    if *scanned >= MAX_JPEG_HEADER_SCAN_BYTES {
        return Err("unsupported_type");
    }
    let mut byte = [0u8; 1];
    reader
        .read_exact(&mut byte)
        .map_err(|_| "unsupported_type")?;
    *scanned = scanned.saturating_add(1);
    Ok(byte[0])
}

fn parse_jpeg_dimensions<R: Read + Seek>(reader: &mut R) -> Result<(u32, u32), &'static str> {
    reader
        .seek(SeekFrom::Start(0))
        .map_err(|_| "unsupported_type")?;
    let mut soi = [0u8; 2];
    reader
        .read_exact(&mut soi)
        .map_err(|_| "unsupported_type")?;
    if soi != [0xff, 0xd8] {
        return Err("unsupported_type");
    }
    let mut scanned = 2usize;
    while scanned < MAX_JPEG_HEADER_SCAN_BYTES {
        let mut marker = read_jpeg_byte(reader, &mut scanned)?;
        if marker != 0xff {
            return Err("unsupported_type");
        }
        while marker == 0xff {
            marker = read_jpeg_byte(reader, &mut scanned)?;
        }
        match marker {
            0x00 | 0xd9 | 0xda => return Err("unsupported_type"),
            0x01 | 0xd0..=0xd8 => continue,
            _ => {
                let len_hi = read_jpeg_byte(reader, &mut scanned)?;
                let len_lo = read_jpeg_byte(reader, &mut scanned)?;
                let seg_len = u16::from_be_bytes([len_hi, len_lo]) as usize;
                let payload_len = seg_len.checked_sub(2).ok_or("unsupported_type")?;
                if matches!(
                    marker,
                    0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
                ) {
                    if payload_len < 5 {
                        return Err("unsupported_type");
                    }
                    let mut sof = [0u8; 5];
                    reader
                        .read_exact(&mut sof)
                        .map_err(|_| "unsupported_type")?;
                    let height = u16::from_be_bytes([sof[1], sof[2]]) as u32;
                    let width = u16::from_be_bytes([sof[3], sof[4]]) as u32;
                    return Ok((width, height));
                }
                if scanned.saturating_add(payload_len) > MAX_JPEG_HEADER_SCAN_BYTES {
                    return Err("unsupported_type");
                }
                reader
                    .seek(SeekFrom::Current(
                        i64::try_from(payload_len).map_err(|_| "unsupported_type")?,
                    ))
                    .map_err(|_| "unsupported_type")?;
                scanned = scanned.saturating_add(payload_len);
            }
        }
    }
    Err("unsupported_type")
}

/// Parses `(width, height)` from a sniffed raster image header without decoding pixel data.
pub fn parse_image_dimensions<R: Read + Seek>(
    reader: &mut R,
    mime: SessionImageMime,
    prefix: &[u8],
) -> Result<(u32, u32), &'static str> {
    let read_arr = |off: usize, n: usize| {
        prefix
            .get(off..off.saturating_add(n))
            .ok_or("unsupported_type")
    };
    let be_u32 = |off: usize| {
        Ok::<_, &'static str>(u32::from_be_bytes(
            read_arr(off, 4)?
                .try_into()
                .map_err(|_| "unsupported_type")?,
        ))
    };
    let le_u32 = |off: usize| {
        Ok::<_, &'static str>(u32::from_le_bytes(
            read_arr(off, 4)?
                .try_into()
                .map_err(|_| "unsupported_type")?,
        ))
    };
    let le_u16 = |off: usize| {
        Ok::<_, &'static str>(u16::from_le_bytes(
            read_arr(off, 2)?
                .try_into()
                .map_err(|_| "unsupported_type")?,
        ))
    };
    match mime {
        SessionImageMime::Png => {
            if prefix.get(..8) != Some(b"\x89PNG\r\n\x1a\n".as_slice())
                || be_u32(8)? != 13
                || prefix.get(12..16) != Some(b"IHDR".as_slice())
            {
                return Err("unsupported_type");
            }
            Ok((be_u32(16)?, be_u32(20)?))
        }
        SessionImageMime::Gif => {
            if !matches!(prefix.get(..6), Some(b"GIF87a" | b"GIF89a")) {
                return Err("unsupported_type");
            }
            Ok((u32::from(le_u16(6)?), u32::from(le_u16(8)?)))
        }
        SessionImageMime::Webp => {
            if prefix.len() < 25
                || prefix.get(..4) != Some(b"RIFF".as_slice())
                || prefix.get(8..12) != Some(b"WEBP".as_slice())
            {
                return Err("unsupported_type");
            }
            match prefix.get(12..16) {
                Some(b"VP8X") if prefix.len() >= 30 && le_u32(16)? >= 10 => {
                    let b = prefix.get(24..30).ok_or("unsupported_type")?;
                    let [w0, w1, w2, h0, h1, h2]: [u8; 6] =
                        b.try_into().map_err(|_| "unsupported_type")?;
                    let width = 1 + (u32::from(w0) | u32::from(w1) << 8 | u32::from(w2) << 16);
                    let height = 1 + (u32::from(h0) | u32::from(h1) << 8 | u32::from(h2) << 16);
                    Ok((width, height))
                }
                Some(b"VP8L") if prefix.get(20) == Some(&0x2f) => {
                    let bits = le_u32(21)?;
                    Ok(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
                }
                Some(b"VP8 ")
                    if prefix.len() >= 30
                        && prefix.get(23..26) == Some([0x9d, 0x01, 0x2a].as_slice()) =>
                {
                    Ok((
                        u32::from(le_u16(26)? & 0x3fff),
                        u32::from(le_u16(28)? & 0x3fff),
                    ))
                }
                _ => Err("unsupported_type"),
            }
        }
        SessionImageMime::Jpeg => parse_jpeg_dimensions(reader),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_allowed_disallowed_non_image_and_unknown_headers() {
        assert_eq!(
            SessionImageMime::sniff_bytes(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            ImageSniffOutcome::Allowed(SessionImageMime::Png)
        );
        assert_eq!(
            SessionImageMime::sniff_bytes(&[0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
            ImageSniffOutcome::Allowed(SessionImageMime::Jpeg)
        );
        assert_eq!(
            SessionImageMime::sniff_bytes(b"GIF87a\x01\x00"),
            ImageSniffOutcome::Allowed(SessionImageMime::Gif)
        );
        assert_eq!(
            SessionImageMime::sniff_bytes(b"RIFF\x24\x00\x00\x00WEBPVP8 "),
            ImageSniffOutcome::Allowed(SessionImageMime::Webp)
        );
        assert_eq!(
            SessionImageMime::sniff_bytes(b"%PDF-1.7"),
            ImageSniffOutcome::Disallowed("non-image content")
        );
        assert_eq!(
            SessionImageMime::sniff_bytes(&[0xef, 0xbb, 0xbf, b' ', b'<', b'S', b'V', b'G']),
            ImageSniffOutcome::Disallowed("non-image content")
        );
        let mut bmp = [0u8; 26];
        bmp[0] = b'B';
        bmp[1] = b'M';
        bmp[14] = 40;
        assert_eq!(
            SessionImageMime::sniff_bytes(&bmp),
            ImageSniffOutcome::Disallowed("image/bmp")
        );
        assert_eq!(
            SessionImageMime::sniff_bytes(b"BM plain text longer than 26 bytes"),
            ImageSniffOutcome::Unknown
        );
        assert_eq!(
            SessionImageMime::sniff_bytes(b"RIFF\x24\x00\x00\x00WAVEfmt "),
            ImageSniffOutcome::Unknown
        );
        let mut heic = [0u8; 24];
        heic[0..4].copy_from_slice(&24u32.to_be_bytes());
        heic[4..8].copy_from_slice(b"ftyp");
        heic[8..12].copy_from_slice(b"mif1");
        heic[16..20].copy_from_slice(b"heic");
        assert_eq!(
            SessionImageMime::sniff_bytes(&heic),
            ImageSniffOutcome::Disallowed("image/heic")
        );
        assert_eq!(
            SessionImageMime::sniff_bytes(b"existing-img"),
            ImageSniffOutcome::Unknown
        );
    }

    #[test]
    fn validates_uploads_strictly_and_heals_mismatched_and_non_ascii_base64_safely() {
        assert_eq!(
            SessionImageMime::validate_for_upload(
                &[0xff, 0xd8, 0xff, 0xe1],
                Some(Path::new("qq.png")),
                Some("image/png"),
            )
            .unwrap(),
            SessionImageMime::Jpeg
        );
        assert!(
            SessionImageMime::validate_for_upload(
                b"%PDF-1.7",
                Some(Path::new("evil.png")),
                Some("image/png"),
            )
            .is_err()
        );
        assert!(
            SessionImageMime::validate_for_upload(
                b"synthetic",
                Some(Path::new("empty.png")),
                Some(""),
            )
            .is_err()
        );
        assert_eq!(
            SessionImageMime::validate_for_upload(b"synthetic", Some(Path::new("ok.png")), None)
                .unwrap(),
            SessionImageMime::Png
        );

        let b64 = "  data:image/png;base64,\n/9j/4AAQ\nSkZJRgAB";
        assert_eq!(
            SessionImageMime::heal_from_base64(b64, Some("image/png")),
            "image/jpeg"
        );
        assert_eq!(
            SessionImageMime::heal_from_base64("你好世界非ASCII", Some("image/jpg")),
            "image/jpeg"
        );
        assert_eq!(
            SessionImageMime::heal_from_bytes(b"synthetic", None),
            "image/png"
        );
    }
}
