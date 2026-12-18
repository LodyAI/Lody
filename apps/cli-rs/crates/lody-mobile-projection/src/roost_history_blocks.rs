//! Pure-L1 `inputConfig` sanitization helpers mirroring `sanitizeRoostInputConfigValue`
//! in `packages/shared/src/session-data/roost-message-state.ts:321-353` and
//! `SessionInputBlocksSchema` in `packages/shared/src/message-schemas.ts`.
//!
//! Strictly free of `lody-core`, crypto, or I/O dependencies (Arch Rule 3c).

use serde_json::{Map, Value};
use std::collections::HashSet;

use crate::js_text::js_trim;

const MAX_SAFE_INTEGER_U64: u64 = (1u64 << 53) - 1;
const SESSION_IMAGE_MAX_COUNT: usize = 8;
const SESSION_FILE_MAX_COUNT: usize = 8;
const SESSION_IMAGE_MAX_SIZE_BYTES: u64 = 5 * 1024 * 1024;
const SESSION_FILE_MAX_SIZE_BYTES: u64 = 100 * 1024 * 1024;
const ENCRYPTED_ATTACHMENT_CHUNK_BYTES_U64: u64 = 4 * 1024 * 1024;
const MAX_MESSAGE_TEXT_SPAN_MARK_LEN: usize = 16;
const MEMBER_FILE_KEY_PREFIX: &str = "\0lody-root:";

const SESSION_IMAGE_ALLOWED_MIME_TYPES: [&str; 4] =
    ["image/png", "image/jpeg", "image/webp", "image/gif"];

const MESSAGE_TEXT_SPAN_KINDS: [&str; 11] = [
    "file",
    "dir",
    "issue",
    "pr",
    "skill",
    "session",
    "command",
    "agent_role",
    "pasted_text",
    "message_quote",
    "attachment",
];

fn parse_safe_nonneg_int(v: &Value) -> Option<u64> {
    if let Some(u) = v.as_u64() {
        return (u <= MAX_SAFE_INTEGER_U64).then_some(u);
    }
    if let Some(i) = v.as_i64() {
        return (i >= 0 && (i as u64) <= MAX_SAFE_INTEGER_U64).then_some(i as u64);
    }
    let f = v.as_f64()?;
    if f.is_finite() && f >= 0.0 && f <= MAX_SAFE_INTEGER_U64 as f64 && f.fract() == 0.0 {
        Some(f as u64)
    } else {
        None
    }
}

fn parse_safe_pos_int(v: &Value) -> Option<u64> {
    parse_safe_nonneg_int(v).filter(|&n| n >= 1)
}

fn parse_safe_int(v: &Value) -> Option<i64> {
    let max_i64 = MAX_SAFE_INTEGER_U64 as i64;
    if let Some(i) = v.as_i64() {
        return (i.unsigned_abs() <= MAX_SAFE_INTEGER_U64).then_some(i);
    }
    if let Some(u) = v.as_u64() {
        return (u <= MAX_SAFE_INTEGER_U64).then_some(u as i64);
    }
    let f = v.as_f64()?;
    if f.is_finite() && f.fract() == 0.0 && f >= -(max_i64 as f64) && f <= (max_i64 as f64) {
        Some(f as i64)
    } else {
        None
    }
}

fn is_finite_json_number(v: &Value) -> bool {
    v.as_f64().is_some_and(f64::is_finite)
}

fn is_lower_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_uuid_string(s: &str) -> bool {
    if s.len() != 36 {
        return false;
    }
    if s == "00000000-0000-0000-0000-000000000000" || s == "ffffffff-ffff-ffff-ffff-ffffffffffff" {
        return true;
    }
    let mut parts = s.split('-');
    let (Some(p1), Some(p2), Some(p3), Some(p4), Some(p5), None) = (
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
    ) else {
        return false;
    };
    let is_hex = |part: &str, expected: usize| {
        part.len() == expected && part.bytes().all(|c| c.is_ascii_hexdigit())
    };
    if !is_hex(p1, 8) || !is_hex(p2, 4) || !is_hex(p3, 4) || !is_hex(p4, 4) || !is_hex(p5, 12) {
        return false;
    }
    p3.as_bytes()
        .first()
        .is_some_and(|b| matches!(b, b'1'..=b'8'))
        && p4
            .as_bytes()
            .first()
            .is_some_and(|b| matches!(b, b'8' | b'9' | b'a' | b'b' | b'A' | b'B'))
}

fn is_valid_project_member_id(id: &str) -> bool {
    if matches!(id, "__proto__" | "constructor" | "prototype") {
        return false;
    }
    let Some((first, rest)) = id.as_bytes().split_first() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && rest
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

fn has_windows_drive_prefix(s: &str) -> bool {
    let mut bytes = s.bytes();
    matches!((bytes.next(), bytes.next()), (Some(d), Some(b':')) if d.is_ascii_alphabetic())
}

fn is_relative_file_path(value: &str) -> bool {
    !value.is_empty()
        && !value.contains('\0')
        && !value.starts_with('/')
        && !has_windows_drive_prefix(value)
        && value
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

fn is_session_file_source_path(value: &str) -> bool {
    if let Some(suffix) = value.strip_prefix(MEMBER_FILE_KEY_PREFIX) {
        let Some((root_id, rel)) = suffix.split_once('/') else {
            return false;
        };
        let Some(member_id) = root_id.strip_prefix("member:") else {
            return false;
        };
        if !is_valid_project_member_id(member_id) || !is_relative_file_path(rel) {
            return false;
        }
        return is_session_file_source_path(rel);
    }
    if value.is_empty() || value.contains('\0') {
        return false;
    }
    let normalized = value.replace('\\', "/");
    if normalized == "." || normalized.starts_with('/') || has_windows_drive_prefix(&normalized) {
        return false;
    }
    !normalized.split('/').any(|seg| seg == "..")
}

fn is_valid_encrypted_attachment_l1(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    const ALLOWED: [&str; 8] = [
        "v",
        "key",
        "resourceId",
        "kind",
        "sizeBytes",
        "fileName",
        "mimeType",
        "parts",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return false;
    }
    if obj.get("v").and_then(parse_safe_nonneg_int) != Some(1) {
        return false;
    }
    if !obj
        .get("key")
        .and_then(Value::as_str)
        .is_some_and(|k| is_lower_hex(k, 64))
    {
        return false;
    }
    if !obj
        .get("resourceId")
        .and_then(Value::as_str)
        .is_some_and(|r| is_lower_hex(r, 32))
    {
        return false;
    }
    let Some(kind) = obj.get("kind").and_then(Value::as_str) else {
        return false;
    };
    if !matches!(kind, "image" | "file") {
        return false;
    }
    let Some(size_bytes) = obj.get("sizeBytes").and_then(parse_safe_pos_int) else {
        return false;
    };
    if size_bytes > SESSION_FILE_MAX_SIZE_BYTES {
        return false;
    }
    // Zod v4 `.max()` uses Unicode scalar count (`chars().count()`).
    if obj
        .get("fileName")
        .and_then(Value::as_str)
        .is_none_or(|s| s.chars().count() > 4096)
    {
        return false;
    }
    let Some(mime_type) = obj.get("mimeType").and_then(Value::as_str) else {
        return false;
    };
    if mime_type.chars().count() > 256 {
        return false;
    }
    let Some(parts_arr) = obj.get("parts").and_then(Value::as_array) else {
        return false;
    };
    if parts_arr.is_empty() || parts_arr.len() > 25 {
        return false;
    }
    let mut seen_parts = HashSet::with_capacity(parts_arr.len());
    for part in parts_arr {
        let Some(p) = part.as_str() else {
            return false;
        };
        if p.is_empty()
            || p.len() > 128
            || !p
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            || !seen_parts.insert(p)
        {
            return false;
        }
    }
    if kind == "image"
        && (size_bytes > SESSION_IMAGE_MAX_SIZE_BYTES
            || !SESSION_IMAGE_ALLOWED_MIME_TYPES.contains(&mime_type))
    {
        return false;
    }
    let expected_parts = size_bytes.div_ceil(ENCRYPTED_ATTACHMENT_CHUNK_BYTES_U64) as usize;
    parts_arr.len() == expected_parts
}

fn is_valid_message_text_span_l1(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    const ALLOWED: [&str; 7] = [
        "start",
        "end",
        "kind",
        "label",
        "target",
        "quoteVersion",
        "mark",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return false;
    }
    if obj.get("start").and_then(parse_safe_nonneg_int).is_none()
        || obj.get("end").and_then(parse_safe_nonneg_int).is_none()
        || !obj
            .get("kind")
            .and_then(Value::as_str)
            .is_some_and(|k| MESSAGE_TEXT_SPAN_KINDS.contains(&k))
        || obj
            .get("label")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
    {
        return false;
    }
    if let Some(target) = obj.get("target")
        && !target.is_string()
    {
        return false;
    }
    if let Some(qv) = obj.get("quoteVersion")
        && parse_safe_nonneg_int(qv) != Some(1)
    {
        return false;
    }
    if let Some(mark) = obj.get("mark") {
        let Some(m) = mark.as_str() else {
            return false;
        };
        let len = m.chars().count();
        if len == 0 || len > MAX_MESSAGE_TEXT_SPAN_MARK_LEN {
            return false;
        }
    }
    true
}

fn is_valid_session_text_block_l1(obj: &Map<String, Value>) -> bool {
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "type" | "text" | "spans"))
    {
        return false;
    }
    if !obj.get("text").is_some_and(Value::is_string) {
        return false;
    }
    if let Some(spans) = obj.get("spans") {
        let Some(arr) = spans.as_array() else {
            return false;
        };
        if !arr.iter().all(is_valid_message_text_span_l1) {
            return false;
        }
    }
    true
}

fn is_valid_session_image_block_l1(obj: &Map<String, Value>) -> bool {
    const ALLOWED: [&str; 12] = [
        "type",
        "imageId",
        "transport",
        "machineId",
        "localImageId",
        "encryption",
        "mimeType",
        "fileName",
        "sizeBytes",
        "width",
        "height",
        "storageSessionId",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return false;
    }
    let Some(image_id) = obj.get("imageId").and_then(Value::as_str) else {
        return false;
    };
    let Some(mime_type) = obj.get("mimeType").and_then(Value::as_str) else {
        return false;
    };
    if !SESSION_IMAGE_ALLOWED_MIME_TYPES.contains(&mime_type) {
        return false;
    }
    let Some(size_bytes) = obj.get("sizeBytes").and_then(parse_safe_pos_int) else {
        return false;
    };
    if size_bytes > SESSION_IMAGE_MAX_SIZE_BYTES {
        return false;
    }
    let transport = match obj.get("transport") {
        None => None,
        Some(v) => match v.as_str() {
            Some(s @ ("local" | "r2")) => Some(s),
            _ => return false,
        },
    };
    let machine_id = match obj.get("machineId") {
        None => None,
        Some(v) => match v.as_str() {
            Some(s) => Some(s),
            None => return false,
        },
    };
    let local_image_id = match obj.get("localImageId") {
        None => None,
        Some(v) => match v.as_str() {
            Some(s) if is_uuid_string(s) => Some(s),
            _ => return false,
        },
    };
    let encryption = match obj.get("encryption") {
        None => None,
        Some(v) => {
            if !is_valid_encrypted_attachment_l1(v) {
                return false;
            }
            Some(v)
        }
    };
    let file_name = match obj.get("fileName") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_str() {
            Some(s) => Some(s),
            None => return false,
        },
    };
    for dim in ["width", "height"] {
        match obj.get(dim) {
            None | Some(Value::Null) => {}
            Some(v) if parse_safe_pos_int(v).is_some() => {}
            Some(_) => return false,
        }
    }
    if let Some(storage_sid) = obj.get("storageSessionId")
        && !storage_sid.is_string()
    {
        return false;
    }
    if transport == Some("local")
        && (machine_id.is_none_or(str::is_empty)
            || local_image_id.is_none_or(|lid| lid != image_id)
            || encryption.is_some())
    {
        return false;
    }
    if local_image_id.is_some() && machine_id.is_none_or(str::is_empty) {
        return false;
    }
    if let Some(enc) = encryption {
        let Some(enc_obj) = enc.as_object() else {
            return false;
        };
        let first_part = enc_obj
            .get("parts")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_str);
        if enc_obj.get("kind").and_then(Value::as_str) != Some("image")
            || first_part != Some(image_id)
            || enc_obj.get("sizeBytes").and_then(parse_safe_nonneg_int) != Some(size_bytes)
            || enc_obj.get("mimeType").and_then(Value::as_str) != Some(mime_type)
            || enc_obj.get("fileName").and_then(Value::as_str) != Some(file_name.unwrap_or(""))
        {
            return false;
        }
    }
    true
}

fn is_valid_session_file_block_l1(obj: &Map<String, Value>) -> bool {
    const ALLOWED: [&str; 13] = [
        "type",
        "fileId",
        "encryption",
        "fileName",
        "mimeType",
        "sizeBytes",
        "sha256",
        "textPreview",
        "sourcePath",
        "transport",
        "machineId",
        "uploadedAt",
        "storageSessionId",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return false;
    }
    let Some(file_id) = obj.get("fileId").and_then(Value::as_str) else {
        return false;
    };
    let Some(file_name) = obj.get("fileName").and_then(Value::as_str) else {
        return false;
    };
    let Some(mime_type) = obj.get("mimeType").and_then(Value::as_str) else {
        return false;
    };
    let Some(size_bytes) = obj.get("sizeBytes").and_then(parse_safe_nonneg_int) else {
        return false;
    };
    if size_bytes > SESSION_FILE_MAX_SIZE_BYTES {
        return false;
    }
    if !obj.get("sha256").is_some_and(Value::is_string)
        || !obj.get("textPreview").is_some_and(Value::is_boolean)
    {
        return false;
    }
    let Some(transport) = obj.get("transport").and_then(Value::as_str) else {
        return false;
    };
    if !matches!(transport, "r2" | "local") {
        return false;
    }
    if !obj.get("uploadedAt").is_some_and(is_finite_json_number) {
        return false;
    }
    let encryption = match obj.get("encryption") {
        None => None,
        Some(v) => {
            if !is_valid_encrypted_attachment_l1(v) {
                return false;
            }
            Some(v)
        }
    };
    if let Some(sp) = obj.get("sourcePath")
        && !sp.as_str().is_some_and(is_session_file_source_path)
    {
        return false;
    }
    let machine_id = match obj.get("machineId") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_str() {
            Some(s) => Some(s),
            None => return false,
        },
    };
    if let Some(storage_sid) = obj.get("storageSessionId")
        && !storage_sid.is_string()
    {
        return false;
    }
    if let Some(enc) = encryption {
        let Some(enc_obj) = enc.as_object() else {
            return false;
        };
        let first_part = enc_obj
            .get("parts")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_str);
        if enc_obj.get("kind").and_then(Value::as_str) != Some("file")
            || first_part != Some(file_id)
            || enc_obj.get("sizeBytes").and_then(parse_safe_nonneg_int) != Some(size_bytes)
            || enc_obj.get("fileName").and_then(Value::as_str) != Some(file_name)
            || enc_obj.get("mimeType").and_then(Value::as_str) != Some(mime_type)
            || transport != "r2"
        {
            return false;
        }
    }
    if transport == "local" && machine_id.is_none_or(str::is_empty) {
        return false;
    }
    true
}

fn is_valid_comment_reference_block_l1(obj: &Map<String, Value>) -> bool {
    if !matches!(
        obj.get("source").and_then(Value::as_str),
        Some("lody" | "github")
    ) || !obj.get("path").is_some_and(Value::is_string)
        || obj.get("lineNumber").and_then(parse_safe_int).is_none()
        || !matches!(
            obj.get("side").and_then(Value::as_str),
            Some("additions" | "deletions")
        )
        || !obj.get("commentBody").is_some_and(Value::is_string)
        || !obj.get("authorName").is_some_and(Value::is_string)
    {
        return false;
    }
    for opt_str in ["authorImage", "turnId", "threadId"] {
        if let Some(v) = obj.get(opt_str)
            && !v.is_string()
        {
            return false;
        }
    }
    if let Some(mode) = obj.get("mode")
        && !matches!(mode.as_str(), Some("conversation" | "base"))
    {
        return false;
    }
    if let Some(gh_id) = obj.get("githubThreadId")
        && parse_safe_int(gh_id).is_none()
    {
        return false;
    }
    if let Some(replies) = obj.get("replies") {
        let Some(arr) = replies.as_array() else {
            return false;
        };
        for rep in arr {
            let Some(r_obj) = rep.as_object() else {
                return false;
            };
            if !r_obj.get("authorName").is_some_and(Value::is_string)
                || !r_obj.get("body").is_some_and(Value::is_string)
            {
                return false;
            }
        }
    }
    true
}

fn check_strict_number_fields(obj: &Map<String, Value>, keys: &[&str]) -> bool {
    obj.len() == keys.len()
        && keys
            .iter()
            .all(|k| obj.get(*k).is_some_and(is_finite_json_number))
}

fn is_valid_visual_annotation_reference_block_l1(obj: &Map<String, Value>) -> bool {
    const ALLOWED: [&str; 8] = [
        "type",
        "source",
        "commentId",
        "turnId",
        "body",
        "authorName",
        "status",
        "anchor",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str()))
        || obj.get("source").and_then(Value::as_str) != Some("visual_annotation")
        || !obj.get("commentId").is_some_and(Value::is_string)
        || !obj.get("body").is_some_and(Value::is_string)
    {
        return false;
    }
    for opt_str in ["turnId", "authorName"] {
        if let Some(v) = obj.get(opt_str)
            && !v.is_string()
        {
            return false;
        }
    }
    if let Some(v) = obj.get("status")
        && !matches!(v.as_str(), Some("completed" | "submitted" | "cancelled"))
    {
        return false;
    }
    let Some(anchor) = obj.get("anchor").and_then(Value::as_object) else {
        return false;
    };
    const ANCHOR_KEYS: [&str; 5] = ["version", "page", "click", "target", "context"];
    if anchor.len() != ANCHOR_KEYS.len()
        || anchor.keys().any(|k| !ANCHOR_KEYS.contains(&k.as_str()))
        || anchor.get("version").and_then(parse_safe_nonneg_int) != Some(1)
    {
        return false;
    }
    let Some(page) = anchor.get("page").and_then(Value::as_object) else {
        return false;
    };
    if page.len() != 3
        || !page.get("url").is_some_and(Value::is_string)
        || !page.get("pathname").is_some_and(Value::is_string)
        || !page
            .get("viewport")
            .and_then(Value::as_object)
            .is_some_and(|vp| {
                check_strict_number_fields(
                    vp,
                    &["width", "height", "scrollX", "scrollY", "devicePixelRatio"],
                )
            })
    {
        return false;
    }
    if !anchor
        .get("click")
        .and_then(Value::as_object)
        .is_some_and(|click| {
            check_strict_number_fields(
                click,
                &[
                    "clientX",
                    "clientY",
                    "pageX",
                    "pageY",
                    "viewportXRatio",
                    "viewportYRatio",
                ],
            )
        })
    {
        return false;
    }
    let Some(target) = anchor.get("target").and_then(Value::as_object) else {
        return false;
    };
    const TARGET_KEYS: [&str; 9] = [
        "tag",
        "id",
        "role",
        "attributes",
        "text",
        "rect",
        "rectRatio",
        "selector",
        "xpath",
    ];
    if target.keys().any(|k| !TARGET_KEYS.contains(&k.as_str()))
        || !target.get("tag").is_some_and(Value::is_string)
        || !target.get("selector").is_some_and(Value::is_string)
    {
        return false;
    }
    for opt_str in ["id", "role", "text", "xpath"] {
        if let Some(v) = target.get(opt_str)
            && !v.is_string()
        {
            return false;
        }
    }
    // `zod@4.6.7` `z.record` skips `"__proto__"` keys before validating values.
    let Some(attrs) = target.get("attributes").and_then(Value::as_object) else {
        return false;
    };
    if attrs
        .iter()
        .any(|(k, v)| k != "__proto__" && !v.is_string())
    {
        return false;
    }
    if !target
        .get("rect")
        .and_then(Value::as_object)
        .is_some_and(|r| check_strict_number_fields(r, &["x", "y", "width", "height"]))
        || !target
            .get("rectRatio")
            .and_then(Value::as_object)
            .is_some_and(|r| check_strict_number_fields(r, &["x", "y", "width", "height"]))
    {
        return false;
    }
    let Some(context) = anchor.get("context").and_then(Value::as_object) else {
        return false;
    };
    if context
        .keys()
        .any(|k| !matches!(k.as_str(), "ancestors" | "nearbyText"))
    {
        return false;
    }
    let Some(ancestors) = context.get("ancestors").and_then(Value::as_array) else {
        return false;
    };
    for anc in ancestors {
        let Some(a_obj) = anc.as_object() else {
            return false;
        };
        if a_obj
            .keys()
            .any(|k| !matches!(k.as_str(), "tag" | "id" | "role" | "selector" | "text"))
            || !a_obj.get("tag").is_some_and(Value::is_string)
        {
            return false;
        }
        for opt_str in ["id", "role", "selector", "text"] {
            if let Some(v) = a_obj.get(opt_str)
                && !v.is_string()
            {
                return false;
            }
        }
    }
    if let Some(nearby) = context.get("nearbyText")
        && !nearby
            .as_array()
            .is_some_and(|arr| arr.iter().all(Value::is_string))
    {
        return false;
    }
    true
}

fn is_valid_memory_binding_l1(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.len() != 2 {
        return false;
    }
    // Zod v4 `.trim().min(1).max(N)` uses ECMAScript trim + Unicode scalar count (`chars().count()`).
    let valid_field = |key: &str, max_chars: usize| {
        obj.get(key).and_then(Value::as_str).is_some_and(|s| {
            let trimmed = js_trim(s);
            !trimmed.is_empty() && trimmed.chars().count() <= max_chars
        })
    };
    valid_field("providerId", 100) && valid_field("memoryId", 200)
}

fn is_valid_automation_id_l1(value: &Value) -> bool {
    // Zod v4 `z.string().min(1).max(512)` uses Unicode scalar count (`chars().count()`).
    value.as_str().is_some_and(|s| {
        let len = s.chars().count();
        (1..=512).contains(&len)
    })
}

fn is_valid_automation_origin_l1(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    const ALLOWED: [&str; 9] = [
        "invocationId",
        "ruleId",
        "ruleRevision",
        "eventRef",
        "authorizationUserId",
        "expectedHeads",
        "workIntentId",
        "nativeSessionId",
        "maintenance",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return false;
    }
    for req in ["invocationId", "ruleId", "eventRef", "authorizationUserId"] {
        if !obj.get(req).is_some_and(is_valid_automation_id_l1) {
            return false;
        }
    }
    if obj
        .get("ruleRevision")
        .and_then(parse_safe_pos_int)
        .is_none()
    {
        return false;
    }
    if let Some(heads) = obj.get("expectedHeads") {
        let Some(arr) = heads.as_array() else {
            return false;
        };
        for head in arr {
            let Some(h_obj) = head.as_object() else {
                return false;
            };
            if h_obj.len() != 2
                || !h_obj
                    .get("repository")
                    .is_some_and(is_valid_automation_id_l1)
                || !h_obj
                    .get("headSha")
                    .and_then(Value::as_str)
                    .is_some_and(|s| {
                        (40..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
                    })
            {
                return false;
            }
        }
    }
    for opt_id in ["workIntentId", "nativeSessionId"] {
        if let Some(v) = obj.get(opt_id)
            && !is_valid_automation_id_l1(v)
        {
            return false;
        }
    }
    if let Some(maint) = obj.get("maintenance") {
        let Some(m_obj) = maint.as_object() else {
            return false;
        };
        if m_obj.len() != 3
            || m_obj.get("kind").and_then(Value::as_str) != Some("compact")
            || !m_obj
                .get("idleTurnId")
                .is_some_and(is_valid_automation_id_l1)
            || m_obj
                .get("expiresAt")
                .and_then(parse_safe_nonneg_int)
                .is_none()
        {
            return false;
        }
    }
    true
}

fn has_invalid_local_attachment_blocks_l1(input_blocks: &Value) -> bool {
    let Some(arr) = input_blocks.as_array() else {
        return false;
    };
    let has_local_candidate = arr.iter().any(|b| {
        b.as_object().is_some_and(|obj| {
            let ty = obj.get("type").and_then(Value::as_str);
            ty == Some("local_attachment")
                || (ty == Some("image")
                    && obj.get("transport").and_then(Value::as_str) == Some("local"))
        })
    });
    if !has_local_candidate {
        return false;
    }
    let mut image_count = 0usize;
    let mut file_count = 0usize;
    for block in arr {
        let Some(obj) = block.as_object() else {
            return true;
        };
        match obj.get("type").and_then(Value::as_str) {
            Some("local_attachment") => {
                const ALLOWED: [&str; 7] = [
                    "type",
                    "machineId",
                    "path",
                    "kind",
                    "fileName",
                    "mimeType",
                    "sizeBytes",
                ];
                if obj.keys().any(|k| !ALLOWED.contains(&k.as_str()))
                    || !obj.get("machineId").is_some_and(Value::is_string)
                    || obj
                        .get("path")
                        .and_then(Value::as_str)
                        .is_none_or(|s| js_trim(s).is_empty())
                    || obj
                        .get("fileName")
                        .and_then(Value::as_str)
                        .is_none_or(|s| js_trim(s).is_empty())
                    || obj
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .is_none_or(|s| js_trim(s).is_empty())
                    || obj
                        .get("sizeBytes")
                        .and_then(parse_safe_nonneg_int)
                        .is_none()
                {
                    return true;
                }
                match obj.get("kind").and_then(Value::as_str) {
                    Some("image") => image_count += 1,
                    Some("file") => file_count += 1,
                    _ => return true,
                }
            }
            Some("image") => {
                image_count += 1;
                if !is_valid_session_image_block_l1(obj) {
                    return true;
                }
            }
            Some("file") => {
                file_count += 1;
                if !is_valid_session_file_block_l1(obj) {
                    return true;
                }
            }
            Some("text") => {
                if !is_valid_session_text_block_l1(obj) {
                    return true;
                }
            }
            Some("comment_reference") => {
                if !is_valid_comment_reference_block_l1(obj) {
                    return true;
                }
            }
            Some("visual_annotation_reference") => {
                if !is_valid_visual_annotation_reference_block_l1(obj) {
                    return true;
                }
            }
            _ => return true,
        }
    }
    image_count > SESSION_IMAGE_MAX_COUNT || file_count > SESSION_FILE_MAX_COUNT
}

/// Pure-L1 mirror of `sanitizeRoostInputConfigValue` (`roost-message-state.ts:321-353`).
/// Strips invalid `memory`, `_lodyAutomation`, and invalid local-attachment `inputBlocks`
/// so inherited invalid fields on `primary` do not poison legitimate `state:*` updates.
pub(crate) fn sanitize_roost_input_config_value(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    let bad_memory = obj
        .get("memory")
        .is_some_and(|m| !is_valid_memory_binding_l1(m));
    let bad_automation = obj
        .get("_lodyAutomation")
        .is_some_and(|a| !is_valid_automation_origin_l1(a));
    let bad_blocks = obj
        .get("inputBlocks")
        .is_some_and(has_invalid_local_attachment_blocks_l1);
    if !bad_memory && !bad_automation && !bad_blocks {
        return Some(value.clone());
    }
    let mut sanitized = obj.clone();
    if bad_memory {
        sanitized.remove("memory");
    }
    if bad_automation {
        sanitized.remove("_lodyAutomation");
    }
    if bad_blocks {
        sanitized.remove("inputBlocks");
    }
    Some(Value::Object(sanitized))
}
