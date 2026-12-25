use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

use super::execution_intent::{EXECUTION_INTENT_MAX_LEDGER_POSITION, canonical_intent_json};

// ============================================================================
// Unified E2EE Execution Intent Content Normalization (single source of truth)
// Mirrors `packages/shared/src/e2ee-execution-intent.ts`, `session-input.ts`,
// `message-schemas.ts`, `message-text-spans.ts`, and `workspace-mcp.ts`.
// ============================================================================

const SESSION_IMAGE_MAX_COUNT: usize = 8;
const SESSION_FILE_MAX_COUNT: usize = 8;
const SESSION_IMAGE_MAX_SIZE_BYTES: u64 = 5 * 1024 * 1024;
const SESSION_FILE_MAX_SIZE_BYTES: u64 = 100 * 1024 * 1024;
const ENCRYPTED_ATTACHMENT_CHUNK_BYTES_U64: u64 = 4 * 1024 * 1024;
const MAX_MESSAGE_TEXT_SPAN_MARK_LEN: usize = 16;
const MEMBER_FILE_KEY_PREFIX: &str = "\0lody-root:";
const MESSAGE_QUOTE_HEADER: &str = "<message-quote>\nQuoted message (context):\n";
const MESSAGE_QUOTE_FOOTER: &str = "\n</message-quote>";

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

fn invalid_intent(msg: &str) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg.to_string())
}

/// Returns `true` when `value` contains an own `"__proto__"` object key at any depth
/// (matching `hasUnsafePrototypeOrProtoKey` in `e2ee-execution-intent.ts`).
pub fn has_unsafe_proto_key(value: &Value) -> bool {
    let mut stack = vec![value];
    while let Some(curr) = stack.pop() {
        match curr {
            Value::Object(map) => {
                for (k, v) in map {
                    if k.as_str() == "__proto__" {
                        return true;
                    }
                    stack.push(v);
                }
            }
            Value::Array(items) => {
                for item in items {
                    stack.push(item);
                }
            }
            _ => {}
        }
    }
    false
}

/// Recursively strips only Loro Mirror `"$cid"` object keys while preserving all JSON `null`
/// values in objects and arrays (matching `stripMirrorMetadata` in `e2ee-execution-intent.ts`).
pub fn strip_mirror_metadata(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(strip_mirror_metadata).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(k, _)| k.as_str() != "$cid")
                .map(|(k, v)| (k.clone(), strip_mirror_metadata(v)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Matches the exact 25 ECMAScript `WhiteSpace | LineTerminator` scalar values used by
/// JavaScript `String.prototype.trim()` and `zod@4.6.7` `.trim()` (explicitly excluding
/// `U+0085` NEL and including `U+FEFF` BOM).
pub fn is_js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// Trims leading and trailing ECMAScript whitespace (matching JS `String.prototype.trim()`).
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

/// Trims leading ECMAScript whitespace (matching JS `String.prototype.trimStart()`).
pub fn js_trim_start(s: &str) -> &str {
    s.trim_start_matches(is_js_whitespace)
}

fn trim_non_empty(value: Option<&Value>) -> Option<String> {
    let raw = value?.as_str()?;
    let trimmed = js_trim(raw);
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// UTF-16 code-unit length (matching JS `string.length` for span offsets and `sanitizeMessageTextSpans`).
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn slice_utf16(s: &str, start: usize, end: usize) -> Option<String> {
    let units: Vec<u16> = s.encode_utf16().collect();
    let slice = units.get(start..end)?;
    String::from_utf16(slice).ok()
}

fn parse_safe_nonneg_int(v: &Value) -> Option<u64> {
    if let Some(u) = v.as_u64() {
        return (u <= EXECUTION_INTENT_MAX_LEDGER_POSITION).then_some(u);
    }
    if let Some(i) = v.as_i64() {
        return (i >= 0 && (i as u64) <= EXECUTION_INTENT_MAX_LEDGER_POSITION).then_some(i as u64);
    }
    let f = v.as_f64()?;
    if f.is_finite()
        && f >= 0.0
        && f <= EXECUTION_INTENT_MAX_LEDGER_POSITION as f64
        && f.fract() == 0.0
    {
        Some(f as u64)
    } else {
        None
    }
}

fn parse_safe_pos_int(v: &Value) -> Option<u64> {
    parse_safe_nonneg_int(v).filter(|&n| n >= 1)
}

fn parse_safe_int(v: &Value) -> Option<i64> {
    let max_i64 = EXECUTION_INTENT_MAX_LEDGER_POSITION as i64;
    if let Some(i) = v.as_i64() {
        return (i.unsigned_abs() <= EXECUTION_INTENT_MAX_LEDGER_POSITION).then_some(i);
    }
    if let Some(u) = v.as_u64() {
        return (u <= EXECUTION_INTENT_MAX_LEDGER_POSITION).then_some(u as i64);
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

fn is_ascii_hex_range(s: &str, min: usize, max: usize) -> bool {
    s.len() >= min && s.len() <= max && s.bytes().all(|b| b.is_ascii_hexdigit())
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

fn is_agent_config_cli_type(s: &str) -> bool {
    matches!(s, "builtin" | "registry" | "custom")
}

/// Legacy builtin CLI type set matching `LEGACY_BUILTIN_CLI_TYPES` in
/// `packages/shared/src/message-schemas.ts:4481`.
fn is_legacy_builtin_cli_type(s: &str) -> bool {
    matches!(s, "claude" | "codex")
}

/// Normalizes legacy ACP session config shapes (`normalizeLegacyAcpSessionConfig` in
/// `packages/shared/src/message-schemas.ts:4657-4696`).
fn normalize_legacy_acp_session_config(value: &Value) -> Value {
    let Some(obj) = value.as_object() else {
        return value.clone();
    };
    let mut normalized = obj.clone();
    normalized.remove("chatMode");
    let cli_type = trim_non_empty(normalized.get("cliType"));
    let agent_type = trim_non_empty(normalized.get("agentType"));

    if let (Some(ct), Some(at)) = (cli_type.as_deref(), agent_type.as_deref())
        && is_agent_config_cli_type(ct)
    {
        normalized.insert("cliType".to_string(), Value::String(ct.to_string()));
        normalized.insert("agentType".to_string(), Value::String(at.to_string()));
        return Value::Object(normalized);
    }

    if let Some(ct) = cli_type.as_deref()
        && !is_legacy_builtin_cli_type(ct)
    {
        return Value::Object(normalized);
    }

    if cli_type.is_none()
        && let Some(at) = agent_type.as_deref()
        && is_legacy_builtin_cli_type(at)
    {
        normalized.insert("cliType".to_string(), Value::String("builtin".to_string()));
        normalized.insert("agentType".to_string(), Value::String(at.to_string()));
        return Value::Object(normalized);
    }

    if let Some(ct) = cli_type.as_deref()
        && is_legacy_builtin_cli_type(ct)
        && agent_type.is_none()
    {
        normalized.insert("cliType".to_string(), Value::String("builtin".to_string()));
        normalized.insert("agentType".to_string(), Value::String(ct.to_string()));
        return Value::Object(normalized);
    }

    if let (Some(ct), Some(at)) = (cli_type.as_deref(), agent_type.as_deref())
        && is_legacy_builtin_cli_type(ct)
        && is_legacy_builtin_cli_type(at)
    {
        normalized.insert("cliType".to_string(), Value::String("builtin".to_string()));
        normalized.insert("agentType".to_string(), Value::String(at.to_string()));
        return Value::Object(normalized);
    }

    Value::Object(normalized)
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

fn parse_encrypted_attachment(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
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
        return None;
    }
    if parse_safe_nonneg_int(obj.get("v")?) != Some(1) {
        return None;
    }
    let key = obj.get("key")?.as_str()?;
    if !is_lower_hex(key, 64) {
        return None;
    }
    let resource_id = obj.get("resourceId")?.as_str()?;
    if !is_lower_hex(resource_id, 32) {
        return None;
    }
    let kind = obj.get("kind")?.as_str()?;
    if !matches!(kind, "image" | "file") {
        return None;
    }
    let size_bytes = parse_safe_pos_int(obj.get("sizeBytes")?)?;
    if size_bytes > SESSION_FILE_MAX_SIZE_BYTES {
        return None;
    }
    // Zod v4 `.max()` uses Unicode scalar count (`util.codePointLength`), NOT UTF-16.
    let file_name = obj.get("fileName")?.as_str()?;
    if file_name.chars().count() > 4096 {
        return None;
    }
    let mime_type = obj.get("mimeType")?.as_str()?;
    if mime_type.chars().count() > 256 {
        return None;
    }
    let parts_arr = obj.get("parts")?.as_array()?;
    if parts_arr.is_empty() || parts_arr.len() > 25 {
        return None;
    }
    let mut seen_parts = HashSet::with_capacity(parts_arr.len());
    for part in parts_arr {
        let p = part.as_str()?;
        if p.is_empty()
            || p.len() > 128
            || !p
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return None;
        }
        if !seen_parts.insert(p) {
            return None;
        }
    }
    if kind == "image"
        && (size_bytes > SESSION_IMAGE_MAX_SIZE_BYTES
            || !SESSION_IMAGE_ALLOWED_MIME_TYPES.contains(&mime_type))
    {
        return None;
    }
    let expected_parts = size_bytes.div_ceil(ENCRYPTED_ATTACHMENT_CHUNK_BYTES_U64) as usize;
    if parts_arr.len() != expected_parts {
        return None;
    }
    Some(value.clone())
}

fn parse_message_text_span(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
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
        return None;
    }
    let start = parse_safe_nonneg_int(obj.get("start")?)?;
    let end = parse_safe_nonneg_int(obj.get("end")?)?;
    let kind = obj.get("kind")?.as_str()?;
    if !MESSAGE_TEXT_SPAN_KINDS.contains(&kind) {
        return None;
    }
    let label = obj.get("label")?.as_str()?;
    if label.is_empty() {
        return None;
    }
    let mut out = Map::new();
    out.insert("start".to_string(), json!(start));
    out.insert("end".to_string(), json!(end));
    out.insert("kind".to_string(), Value::String(kind.to_string()));
    out.insert("label".to_string(), Value::String(label.to_string()));
    if let Some(target) = obj.get("target") {
        let t = target.as_str()?;
        out.insert("target".to_string(), Value::String(t.to_string()));
    }
    if let Some(qv) = obj.get("quoteVersion") {
        if parse_safe_nonneg_int(qv) != Some(1) {
            return None;
        }
        out.insert("quoteVersion".to_string(), json!(1));
    }
    if let Some(mark) = obj.get("mark") {
        let m = mark.as_str()?;
        // Zod v4 `z.string().min(1).max(16)` uses Unicode scalar count (`chars().count()`).
        let len = m.chars().count();
        if len == 0 || len > MAX_MESSAGE_TEXT_SPAN_MARK_LEN {
            return None;
        }
        out.insert("mark".to_string(), Value::String(m.to_string()));
    }
    Some(Value::Object(out))
}

fn read_message_quote(text: &str, version: Option<u64>) -> bool {
    if version != Some(1) {
        return false;
    }
    let Some(inner) = text
        .strip_prefix(MESSAGE_QUOTE_HEADER)
        .and_then(|s| s.strip_suffix(MESSAGE_QUOTE_FOOTER))
    else {
        return false;
    };
    inner.split('\n').all(|line| line.starts_with("> "))
}

fn parse_inline_attachment_span_index(target: Option<&str>) -> Option<u64> {
    let t = target?;
    if t.is_empty() || !t.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if t.len() > 1 && t.starts_with('0') {
        return None;
    }
    let idx = t.parse::<u64>().ok()?;
    (idx <= EXECUTION_INTENT_MAX_LEDGER_POSITION).then_some(idx)
}

fn sanitize_message_text_spans(text: &str, spans: &[Value]) -> Option<Vec<Value>> {
    if spans.is_empty() {
        return None;
    }
    let text_utf16_len = utf16_len(text);
    let mut candidates: Vec<(u64, u64, Value)> = Vec::new();
    for span in spans {
        let Some(obj) = span.as_object() else {
            continue;
        };
        let (Some(start), Some(end)) = (
            obj.get("start").and_then(parse_safe_nonneg_int),
            obj.get("end").and_then(parse_safe_nonneg_int),
        ) else {
            continue;
        };
        let Ok(start_usize) = usize::try_from(start) else {
            continue;
        };
        let Ok(end_usize) = usize::try_from(end) else {
            continue;
        };
        if end <= start || end_usize > text_utf16_len {
            continue;
        }
        let Some(kind) = obj
            .get("kind")
            .and_then(Value::as_str)
            .filter(|k| MESSAGE_TEXT_SPAN_KINDS.contains(k))
        else {
            continue;
        };
        let Some(label) = obj
            .get("label")
            .and_then(Value::as_str)
            .filter(|l| !l.is_empty())
        else {
            continue;
        };
        let target = match obj.get("target") {
            None => None,
            Some(v) => match v.as_str() {
                Some(s) => Some(s),
                None => continue,
            },
        };
        let quote_version = obj.get("quoteVersion").and_then(parse_safe_nonneg_int);
        if kind == "message_quote" {
            let Some(sliced) = slice_utf16(text, start_usize, end_usize) else {
                continue;
            };
            if !read_message_quote(&sliced, quote_version) {
                continue;
            }
        }
        if kind == "attachment" && parse_inline_attachment_span_index(target).is_none() {
            continue;
        }
        // `sanitizeMessageTextSpans` in `message-text-spans.ts:177` checks JS `.length` (UTF-16).
        let kept_mark = obj.get("mark").and_then(Value::as_str).filter(|m| {
            let len = utf16_len(m);
            len > 0 && len <= MAX_MESSAGE_TEXT_SPAN_MARK_LEN
        });

        let mut clean = Map::new();
        clean.insert("start".to_string(), json!(start));
        clean.insert("end".to_string(), json!(end));
        clean.insert("kind".to_string(), Value::String(kind.to_string()));
        clean.insert("label".to_string(), Value::String(label.to_string()));
        if let Some(t) = target {
            clean.insert("target".to_string(), Value::String(t.to_string()));
        }
        if let Some(m) = kept_mark {
            clean.insert("mark".to_string(), Value::String(m.to_string()));
        }
        if kind == "message_quote" {
            clean.insert("quoteVersion".to_string(), json!(1));
        }
        candidates.push((start, end, Value::Object(clean)));
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut kept = Vec::new();
    let mut last_end = 0u64;
    for (start, end, val) in candidates {
        if start < last_end {
            continue;
        }
        kept.push(val);
        last_end = end;
    }
    (!kept.is_empty()).then_some(kept)
}

fn reanchor_message_text_spans_for_trim(
    original_text: &str,
    trimmed_text: &str,
    spans: Option<&[Value]>,
) -> Option<Vec<Value>> {
    let spans = spans.filter(|s| !s.is_empty())?;
    let leading = utf16_len(original_text).saturating_sub(utf16_len(js_trim_start(original_text)));
    if leading == 0 {
        return sanitize_message_text_spans(trimmed_text, spans);
    }
    let leading_i64 = i64::try_from(leading).ok()?;
    let shifted: Vec<Value> = spans
        .iter()
        .map(|span| {
            let Some(obj) = span.as_object() else {
                return span.clone();
            };
            let (Some(start), Some(end)) = (
                obj.get("start").and_then(parse_safe_nonneg_int),
                obj.get("end").and_then(parse_safe_nonneg_int),
            ) else {
                return span.clone();
            };
            let (Some(shifted_start), Some(shifted_end)) = (
                i64::try_from(start)
                    .ok()
                    .and_then(|v| v.checked_sub(leading_i64)),
                i64::try_from(end)
                    .ok()
                    .and_then(|v| v.checked_sub(leading_i64)),
            ) else {
                return span.clone();
            };
            let mut copy = obj.clone();
            copy.insert("start".to_string(), json!(shifted_start));
            copy.insert("end".to_string(), json!(shifted_end));
            Value::Object(copy)
        })
        .collect();
    sanitize_message_text_spans(trimmed_text, &shifted)
}

fn parse_session_image_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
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
        return None;
    }
    if obj.get("type")?.as_str()? != "image" {
        return None;
    }
    let image_id = obj.get("imageId")?.as_str()?;
    let mime_type = obj.get("mimeType")?.as_str()?;
    if !SESSION_IMAGE_ALLOWED_MIME_TYPES.contains(&mime_type) {
        return None;
    }
    let size_bytes = parse_safe_pos_int(obj.get("sizeBytes")?)?;
    if size_bytes > SESSION_IMAGE_MAX_SIZE_BYTES {
        return None;
    }
    let mut out = Map::new();
    out.insert("type".to_string(), Value::String("image".to_string()));
    out.insert("imageId".to_string(), Value::String(image_id.to_string()));
    out.insert("mimeType".to_string(), Value::String(mime_type.to_string()));
    out.insert("sizeBytes".to_string(), json!(size_bytes));

    let transport = match obj.get("transport") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            if !matches!(s, "local" | "r2") {
                return None;
            }
            out.insert("transport".to_string(), Value::String(s.to_string()));
            Some(s)
        }
    };
    let machine_id = match obj.get("machineId") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            out.insert("machineId".to_string(), Value::String(s.to_string()));
            Some(s)
        }
    };
    let local_image_id = match obj.get("localImageId") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            if !is_uuid_string(s) {
                return None;
            }
            out.insert("localImageId".to_string(), Value::String(s.to_string()));
            Some(s)
        }
    };
    let encryption = match obj.get("encryption") {
        None => None,
        Some(v) => {
            let parsed = parse_encrypted_attachment(v)?;
            out.insert("encryption".to_string(), parsed.clone());
            Some(parsed)
        }
    };
    let file_name = match obj.get("fileName") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str()?;
            out.insert("fileName".to_string(), Value::String(s.to_string()));
            Some(s)
        }
    };
    match obj.get("width") {
        None | Some(Value::Null) => {}
        Some(v) => {
            let w = parse_safe_pos_int(v)?;
            out.insert("width".to_string(), json!(w));
        }
    }
    match obj.get("height") {
        None | Some(Value::Null) => {}
        Some(v) => {
            let h = parse_safe_pos_int(v)?;
            out.insert("height".to_string(), json!(h));
        }
    }
    if let Some(storage_sid) = obj.get("storageSessionId") {
        let s = storage_sid.as_str()?;
        out.insert("storageSessionId".to_string(), Value::String(s.to_string()));
    }

    if transport == Some("local")
        && (machine_id.is_none_or(str::is_empty)
            || local_image_id.is_none_or(|lid| lid != image_id)
            || encryption.is_some())
    {
        return None;
    }
    if local_image_id.is_some() && machine_id.is_none_or(str::is_empty) {
        return None;
    }
    if let Some(ref enc) = encryption {
        let enc_obj = enc.as_object()?;
        let first_part = enc_obj
            .get("parts")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_str)?;
        if enc_obj.get("kind").and_then(Value::as_str) != Some("image")
            || first_part != image_id
            || enc_obj.get("sizeBytes").and_then(parse_safe_nonneg_int) != Some(size_bytes)
            || enc_obj.get("mimeType").and_then(Value::as_str) != Some(mime_type)
            || enc_obj.get("fileName").and_then(Value::as_str) != Some(file_name.unwrap_or(""))
        {
            return None;
        }
    }
    Some(Value::Object(out))
}

fn parse_session_file_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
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
        return None;
    }
    if obj.get("type")?.as_str()? != "file" {
        return None;
    }
    let file_id = obj.get("fileId")?.as_str()?;
    let file_name = obj.get("fileName")?.as_str()?;
    let mime_type = obj.get("mimeType")?.as_str()?;
    let size_bytes = parse_safe_nonneg_int(obj.get("sizeBytes")?)?;
    if size_bytes > SESSION_FILE_MAX_SIZE_BYTES {
        return None;
    }
    let sha256 = obj.get("sha256")?.as_str()?;
    let text_preview = obj.get("textPreview")?.as_bool()?;
    let transport = obj.get("transport")?.as_str()?;
    if !matches!(transport, "r2" | "local") {
        return None;
    }
    let uploaded_at = obj.get("uploadedAt")?;
    if !is_finite_json_number(uploaded_at) {
        return None;
    }

    let mut out = Map::new();
    out.insert("type".to_string(), Value::String("file".to_string()));
    out.insert("fileId".to_string(), Value::String(file_id.to_string()));
    out.insert("fileName".to_string(), Value::String(file_name.to_string()));
    out.insert("mimeType".to_string(), Value::String(mime_type.to_string()));
    out.insert("sizeBytes".to_string(), json!(size_bytes));
    out.insert("sha256".to_string(), Value::String(sha256.to_string()));
    out.insert("textPreview".to_string(), Value::Bool(text_preview));
    out.insert(
        "transport".to_string(),
        Value::String(transport.to_string()),
    );
    out.insert("uploadedAt".to_string(), uploaded_at.clone());

    let encryption = match obj.get("encryption") {
        None => None,
        Some(v) => {
            let parsed = parse_encrypted_attachment(v)?;
            out.insert("encryption".to_string(), parsed.clone());
            Some(parsed)
        }
    };
    if let Some(sp) = obj.get("sourcePath") {
        let s = sp.as_str()?;
        if !is_session_file_source_path(s) {
            return None;
        }
        out.insert("sourcePath".to_string(), Value::String(s.to_string()));
    }
    let machine_id = match obj.get("machineId") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str()?;
            out.insert("machineId".to_string(), Value::String(s.to_string()));
            Some(s)
        }
    };
    if let Some(storage_sid) = obj.get("storageSessionId") {
        let s = storage_sid.as_str()?;
        out.insert("storageSessionId".to_string(), Value::String(s.to_string()));
    }

    if let Some(ref enc) = encryption {
        let enc_obj = enc.as_object()?;
        let first_part = enc_obj
            .get("parts")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_str)?;
        if enc_obj.get("kind").and_then(Value::as_str) != Some("file")
            || file_id != first_part
            || enc_obj.get("sizeBytes").and_then(parse_safe_nonneg_int) != Some(size_bytes)
            || enc_obj.get("fileName").and_then(Value::as_str) != Some(file_name)
            || enc_obj.get("mimeType").and_then(Value::as_str) != Some(mime_type)
            || transport != "r2"
        {
            return None;
        }
    }
    if transport == "local" && machine_id.is_none_or(str::is_empty) {
        return None;
    }
    Some(Value::Object(out))
}

fn parse_local_attachment_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    const ALLOWED: [&str; 7] = [
        "type",
        "machineId",
        "path",
        "kind",
        "fileName",
        "mimeType",
        "sizeBytes",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return None;
    }
    if obj.get("type")?.as_str()? != "local_attachment" {
        return None;
    }
    let machine_id = obj.get("machineId")?.as_str()?;
    let path = trim_non_empty(obj.get("path"))?;
    let kind = obj.get("kind")?.as_str()?;
    if !matches!(kind, "file" | "image") {
        return None;
    }
    let file_name = trim_non_empty(obj.get("fileName"))?;
    let mime_type = trim_non_empty(obj.get("mimeType"))?;
    let size_bytes = parse_safe_nonneg_int(obj.get("sizeBytes")?)?;

    Some(json!({
        "type": "local_attachment",
        "machineId": machine_id,
        "path": path,
        "kind": kind,
        "fileName": file_name,
        "mimeType": mime_type,
        "sizeBytes": size_bytes,
    }))
}

fn parse_comment_reference_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    if obj.get("type")?.as_str()? != "comment_reference" {
        return None;
    }
    let source = obj.get("source")?.as_str()?;
    if !matches!(source, "lody" | "github") {
        return None;
    }
    let path = obj.get("path")?.as_str()?;
    let line_number = parse_safe_int(obj.get("lineNumber")?)?;
    let side = obj.get("side")?.as_str()?;
    if !matches!(side, "additions" | "deletions") {
        return None;
    }
    let comment_body = obj.get("commentBody")?.as_str()?;
    let author_name = obj.get("authorName")?.as_str()?;

    let mut out = Map::new();
    out.insert(
        "type".to_string(),
        Value::String("comment_reference".to_string()),
    );
    out.insert("source".to_string(), Value::String(source.to_string()));
    out.insert("path".to_string(), Value::String(path.to_string()));
    out.insert("lineNumber".to_string(), json!(line_number));
    out.insert("side".to_string(), Value::String(side.to_string()));
    out.insert(
        "commentBody".to_string(),
        Value::String(comment_body.to_string()),
    );
    out.insert(
        "authorName".to_string(),
        Value::String(author_name.to_string()),
    );

    if let Some(img) = obj.get("authorImage") {
        out.insert(
            "authorImage".to_string(),
            Value::String(img.as_str()?.to_string()),
        );
    }
    if let Some(replies) = obj.get("replies") {
        let arr = replies.as_array()?;
        let mut parsed_replies = Vec::with_capacity(arr.len());
        for rep in arr {
            let r_obj = rep.as_object()?;
            let r_author = r_obj.get("authorName")?.as_str()?;
            let r_body = r_obj.get("body")?.as_str()?;
            parsed_replies.push(json!({ "authorName": r_author, "body": r_body }));
        }
        out.insert("replies".to_string(), Value::Array(parsed_replies));
    }
    if let Some(tid) = obj.get("turnId") {
        out.insert(
            "turnId".to_string(),
            Value::String(tid.as_str()?.to_string()),
        );
    }
    if let Some(mode) = obj.get("mode") {
        let m = mode.as_str()?;
        if !matches!(m, "conversation" | "base") {
            return None;
        }
        out.insert("mode".to_string(), Value::String(m.to_string()));
    }
    if let Some(thid) = obj.get("threadId") {
        out.insert(
            "threadId".to_string(),
            Value::String(thid.as_str()?.to_string()),
        );
    }
    if let Some(gh_id) = obj.get("githubThreadId") {
        out.insert("githubThreadId".to_string(), json!(parse_safe_int(gh_id)?));
    }
    Some(Value::Object(out))
}

fn check_strict_number_fields(obj: &Map<String, Value>, keys: &[&str]) -> bool {
    obj.len() == keys.len()
        && keys
            .iter()
            .all(|k| obj.get(*k).is_some_and(is_finite_json_number))
}

fn parse_visual_annotation_reference_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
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
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return None;
    }
    if obj.get("type")?.as_str()? != "visual_annotation_reference"
        || obj.get("source")?.as_str()? != "visual_annotation"
    {
        return None;
    }
    let _comment_id = obj.get("commentId")?.as_str()?;
    let _body = obj.get("body")?.as_str()?;
    if let Some(v) = obj.get("turnId") {
        v.as_str()?;
    }
    if let Some(v) = obj.get("authorName") {
        v.as_str()?;
    }
    if let Some(v) = obj.get("status")
        && !matches!(v.as_str()?, "completed" | "submitted" | "cancelled")
    {
        return None;
    }

    let anchor = obj.get("anchor")?.as_object()?;
    const ANCHOR_KEYS: [&str; 5] = ["version", "page", "click", "target", "context"];
    if anchor.len() != ANCHOR_KEYS.len()
        || anchor.keys().any(|k| !ANCHOR_KEYS.contains(&k.as_str()))
    {
        return None;
    }
    if parse_safe_nonneg_int(anchor.get("version")?) != Some(1) {
        return None;
    }
    let page = anchor.get("page")?.as_object()?;
    if page.len() != 3 {
        return None;
    }
    page.get("url")?.as_str()?;
    page.get("pathname")?.as_str()?;
    let viewport = page.get("viewport")?.as_object()?;
    if !check_strict_number_fields(
        viewport,
        &["width", "height", "scrollX", "scrollY", "devicePixelRatio"],
    ) {
        return None;
    }
    let click = anchor.get("click")?.as_object()?;
    if !check_strict_number_fields(
        click,
        &[
            "clientX",
            "clientY",
            "pageX",
            "pageY",
            "viewportXRatio",
            "viewportYRatio",
        ],
    ) {
        return None;
    }
    let target = anchor.get("target")?.as_object()?;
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
    if target.keys().any(|k| !TARGET_KEYS.contains(&k.as_str())) {
        return None;
    }
    target.get("tag")?.as_str()?;
    target.get("selector")?.as_str()?;
    for opt_str in ["id", "role", "text", "xpath"] {
        if let Some(v) = target.get(opt_str) {
            v.as_str()?;
        }
    }
    // `zod@4.6.7` `z.record` skips own `"__proto__"` keys BEFORE validating values.
    let attrs = target.get("attributes")?.as_object()?;
    let mut clean_attrs = Map::new();
    for (k, v) in attrs {
        if k == "__proto__" {
            continue;
        }
        let s = v.as_str()?;
        clean_attrs.insert(k.clone(), Value::String(s.to_string()));
    }
    if !check_strict_number_fields(
        target.get("rect")?.as_object()?,
        &["x", "y", "width", "height"],
    ) || !check_strict_number_fields(
        target.get("rectRatio")?.as_object()?,
        &["x", "y", "width", "height"],
    ) {
        return None;
    }
    let context = anchor.get("context")?.as_object()?;
    if context
        .keys()
        .any(|k| !matches!(k.as_str(), "ancestors" | "nearbyText"))
    {
        return None;
    }
    let ancestors = context.get("ancestors")?.as_array()?;
    for anc in ancestors {
        let a_obj = anc.as_object()?;
        if a_obj
            .keys()
            .any(|k| !matches!(k.as_str(), "tag" | "id" | "role" | "selector" | "text"))
        {
            return None;
        }
        a_obj.get("tag")?.as_str()?;
        for opt_str in ["id", "role", "selector", "text"] {
            if let Some(v) = a_obj.get(opt_str) {
                v.as_str()?;
            }
        }
    }
    if let Some(nearby) = context.get("nearbyText")
        && !nearby.as_array()?.iter().all(Value::is_string)
    {
        return None;
    }
    let mut out = value.clone();
    if let Some(target_mut) = out
        .get_mut("anchor")
        .and_then(Value::as_object_mut)
        .and_then(|a| a.get_mut("target"))
        .and_then(Value::as_object_mut)
    {
        target_mut.insert("attributes".to_string(), Value::Object(clean_attrs));
    }
    Some(out)
}

fn parse_session_text_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "type" | "text" | "spans"))
    {
        return None;
    }
    if obj.get("type")?.as_str()? != "text" {
        return None;
    }
    let text = obj.get("text")?.as_str()?;
    let mut out = Map::new();
    out.insert("type".to_string(), Value::String("text".to_string()));
    out.insert("text".to_string(), Value::String(text.to_string()));
    if let Some(spans_val) = obj.get("spans") {
        let arr = spans_val.as_array()?;
        let mut parsed_spans = Vec::with_capacity(arr.len());
        for span in arr {
            parsed_spans.push(parse_message_text_span(span)?);
        }
        out.insert("spans".to_string(), Value::Array(parsed_spans));
    }
    Some(Value::Object(out))
}

fn parse_session_input_blocks(value: &Value) -> Option<Vec<Value>> {
    let arr = value.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    let mut image_count = 0usize;
    let mut file_count = 0usize;
    for block in arr {
        let kind = block.as_object()?.get("type")?.as_str()?;
        let parsed = match kind {
            "text" => parse_session_text_block(block)?,
            "image" => {
                image_count += 1;
                parse_session_image_block(block)?
            }
            "file" => {
                file_count += 1;
                parse_session_file_block(block)?
            }
            "local_attachment" => {
                let b = parse_local_attachment_block(block)?;
                match b.get("kind").and_then(Value::as_str) {
                    Some("image") => image_count += 1,
                    Some("file") => file_count += 1,
                    _ => return None,
                }
                b
            }
            "comment_reference" => parse_comment_reference_block(block)?,
            "visual_annotation_reference" => parse_visual_annotation_reference_block(block)?,
            _ => return None,
        };
        out.push(parsed);
    }
    if image_count > SESSION_IMAGE_MAX_COUNT || file_count > SESSION_FILE_MAX_COUNT {
        return None;
    }
    Some(out)
}

fn has_local_attachment_candidate(value: Option<&Value>) -> bool {
    value.and_then(Value::as_array).is_some_and(|arr| {
        arr.iter().any(|b| {
            let Some(obj) = b.as_object() else {
                return false;
            };
            let ty = obj.get("type").and_then(Value::as_str);
            ty == Some("local_attachment")
                || (ty == Some("image")
                    && obj.get("transport").and_then(Value::as_str) == Some("local"))
        })
    })
}

fn normalize_text_input_block(block: &Value) -> Option<Value> {
    let obj = block.as_object()?;
    let raw_text = obj.get("text")?.as_str()?;
    let trimmed = js_trim(raw_text);
    if trimmed.is_empty() {
        return None;
    }
    let spans_slice = obj
        .get("spans")
        .and_then(Value::as_array)
        .map(Vec::as_slice);
    let spans = reanchor_message_text_spans_for_trim(raw_text, trimmed, spans_slice);
    let mut out = Map::new();
    out.insert("type".to_string(), Value::String("text".to_string()));
    out.insert("text".to_string(), Value::String(trimmed.to_string()));
    if let Some(reanchored) = spans {
        out.insert("spans".to_string(), Value::Array(reanchored));
    }
    Some(Value::Object(out))
}

fn normalize_session_input_blocks(
    input_blocks: Option<&Value>,
    fallback_prompt: &str,
) -> PortResult<Vec<Value>> {
    let parsed = input_blocks.and_then(parse_session_input_blocks);
    if parsed.is_none() && has_local_attachment_candidate(input_blocks) {
        return Err(invalid_intent("e2ee_intent_invalid_local_attachment"));
    }
    if let Some(blocks) = parsed
        && !blocks.is_empty()
    {
        let mut normalized = Vec::with_capacity(blocks.len());
        for block in blocks {
            if block.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(norm_text) = normalize_text_input_block(&block) {
                    normalized.push(norm_text);
                }
                continue;
            }
            normalized.push(block);
        }
        if !normalized.is_empty() {
            return Ok(normalized);
        }
    }
    let trimmed_fallback = js_trim(fallback_prompt);
    if trimmed_fallback.is_empty() {
        return Ok(Vec::new());
    }
    Ok(vec![json!({ "type": "text", "text": trimmed_fallback })])
}

fn extract_prompt_preview_from_input_blocks(blocks: &[Value]) -> String {
    let mut parts = Vec::new();
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("text")
            && let Some(text) = block.get("text").and_then(Value::as_str)
        {
            let trimmed = js_trim(text);
            if !trimmed.is_empty() {
                parts.push(trimmed);
            }
        }
    }
    parts.join("\n\n")
}

fn parse_config_option_values(value: &Value) -> Option<Map<String, Value>> {
    let obj = value.as_object()?;
    let mut out = Map::new();
    for (k, v) in obj {
        // `zod@4.6.7` `z.record` skips own `"__proto__"` keys BEFORE validating values.
        if k == "__proto__" {
            continue;
        }
        if !v.is_string() && !v.is_boolean() {
            return None;
        }
        if k != "$cid" {
            out.insert(k.clone(), v.clone());
        }
    }
    Some(out)
}

fn parse_memory_binding(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    if obj.len() != 2 {
        return None;
    }
    let provider_id = trim_non_empty(obj.get("providerId"))?;
    let memory_id = trim_non_empty(obj.get("memoryId"))?;
    // Zod v4 `.trim().min(1).max(N)` uses Unicode scalar count (`chars().count()`).
    if provider_id.chars().count() > 100 || memory_id.chars().count() > 200 {
        return None;
    }
    Some(json!({
        "providerId": provider_id,
        "memoryId": memory_id,
    }))
}

fn is_automation_id(value: &Value) -> bool {
    // Zod v4 `z.string().min(1).max(512)` uses Unicode scalar count (`chars().count()`).
    value.as_str().is_some_and(|s| {
        let len = s.chars().count();
        (1..=512).contains(&len)
    })
}

fn parse_automation_origin(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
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
        return None;
    }
    for req in ["invocationId", "ruleId", "eventRef", "authorizationUserId"] {
        if !is_automation_id(obj.get(req)?) {
            return None;
        }
    }
    parse_safe_pos_int(obj.get("ruleRevision")?)?;
    if let Some(heads) = obj.get("expectedHeads") {
        for head in heads.as_array()? {
            let h_obj = head.as_object()?;
            if h_obj.len() != 2 {
                return None;
            }
            if !is_automation_id(h_obj.get("repository")?) {
                return None;
            }
            let sha = h_obj.get("headSha")?.as_str()?;
            if !is_ascii_hex_range(sha, 40, 64) {
                return None;
            }
        }
    }
    for opt_id in ["workIntentId", "nativeSessionId"] {
        if let Some(v) = obj.get(opt_id)
            && !is_automation_id(v)
        {
            return None;
        }
    }
    if let Some(maint) = obj.get("maintenance") {
        let m_obj = maint.as_object()?;
        if m_obj.len() != 3 {
            return None;
        }
        if m_obj.get("kind")?.as_str()? != "compact" {
            return None;
        }
        if !is_automation_id(m_obj.get("idleTurnId")?) {
            return None;
        }
        parse_safe_nonneg_int(m_obj.get("expiresAt")?)?;
    }
    Some(value.clone())
}

fn parse_agent_role_snapshot(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    let id = trim_non_empty(obj.get("id"))?;
    let name = trim_non_empty(obj.get("name"))?;
    let revision = parse_safe_nonneg_int(obj.get("revision")?)?;
    let emoji = obj.get("emoji")?.as_str()?;
    // Zod v4 `.max(N)` uses Unicode scalar count (`chars().count()`).
    if id.chars().count() > 256 || name.chars().count() > 256 || emoji.chars().count() > 64 {
        return None;
    }
    Some(json!({
        "id": id,
        "revision": revision,
        "name": name,
        "emoji": emoji,
    }))
}

fn parse_issue_pr_mentions(value: &Value) -> Option<Vec<Value>> {
    let arr = value.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item.as_object()?;
        if obj.len() != 4 {
            return None;
        }
        let kind = obj.get("type")?.as_str()?;
        if !matches!(kind, "issue" | "pr") {
            return None;
        }
        obj.get("title")?.as_str()?;
        obj.get("url")?.as_str()?;
        if !is_finite_json_number(obj.get("number")?) {
            return None;
        }
        out.push(item.clone());
    }
    Some(out)
}

fn normalize_mcp_server_ids(value: &Value) -> Option<Vec<String>> {
    let arr = value.as_array()?;
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for item in arr {
        let Some(raw) = item.as_str() else {
            continue;
        };
        let trimmed = js_trim(raw);
        if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
            continue;
        }
        ids.push(trimmed.to_string());
    }
    Some(ids)
}

/// Equivalent of `SessionHistoryInputConfigSchema.safeParse(value)` (`message-schemas.ts:474-480`).
fn parse_session_history_input_config(value: &Value) -> Option<Map<String, Value>> {
    let obj = value.as_object()?;
    let mut out = Map::new();
    if let Some(v) = obj.get("prompt") {
        out.insert("prompt".to_string(), Value::String(v.as_str()?.to_string()));
    }
    if let Some(v) = obj.get("inputBlocks") {
        out.insert(
            "inputBlocks".to_string(),
            Value::Array(parse_session_input_blocks(v)?),
        );
    }
    if let Some(v) = obj.get("agentConfigId") {
        out.insert(
            "agentConfigId".to_string(),
            Value::String(trim_non_empty(Some(v))?),
        );
    }
    if let Some(v) = obj.get("cliType") {
        let s = v.as_str()?;
        if !is_agent_config_cli_type(s) {
            return None;
        }
        out.insert("cliType".to_string(), Value::String(s.to_string()));
    }
    if let Some(v) = obj.get("agentType") {
        out.insert(
            "agentType".to_string(),
            Value::String(trim_non_empty(Some(v))?),
        );
    }
    if let Some(v) = obj.get("modeId") {
        out.insert("modeId".to_string(), Value::String(v.as_str()?.to_string()));
    }
    if let Some(v) = obj.get("modelId") {
        out.insert(
            "modelId".to_string(),
            Value::String(v.as_str()?.to_string()),
        );
    }
    if let Some(v) = obj.get("configOptionValues") {
        out.insert(
            "configOptionValues".to_string(),
            Value::Object(parse_config_option_values(v)?),
        );
    }
    if let Some(v) = obj.get("memory") {
        out.insert("memory".to_string(), parse_memory_binding(v)?);
    }
    if let Some(v) = obj.get("mcpServerIds") {
        let arr = v.as_array()?;
        if !arr.iter().all(Value::is_string) {
            return None;
        }
        out.insert("mcpServerIds".to_string(), Value::Array(arr.clone()));
    }
    if let Some(v) = obj.get("agentRoleId") {
        if v.is_null() {
            out.insert("agentRoleId".to_string(), Value::Null);
        } else {
            out.insert(
                "agentRoleId".to_string(),
                Value::String(trim_non_empty(Some(v))?),
            );
        }
    }
    if let Some(v) = obj.get("agentRoleRevision") {
        out.insert(
            "agentRoleRevision".to_string(),
            json!(parse_safe_nonneg_int(v)?),
        );
    }
    if let Some(v) = obj.get("agentRoleSnapshot") {
        out.insert(
            "agentRoleSnapshot".to_string(),
            parse_agent_role_snapshot(v)?,
        );
    }
    if let Some(v) = obj.get("issuePRMentions") {
        out.insert(
            "issuePRMentions".to_string(),
            Value::Array(parse_issue_pr_mentions(v)?),
        );
    }
    if let Some(v) = obj.get("resume") {
        out.insert("resume".to_string(), Value::String(v.as_str()?.to_string()));
    }
    if let Some(v) = obj.get("chainDepth") {
        out.insert("chainDepth".to_string(), json!(parse_safe_nonneg_int(v)?));
    }
    if let Some(v) = obj.get("_lodyDeliveryKind") {
        if v.as_str()? != "steer" {
            return None;
        }
        out.insert(
            "_lodyDeliveryKind".to_string(),
            Value::String("steer".to_string()),
        );
    }
    if let Some(v) = obj.get("_lodyAutomation") {
        out.insert("_lodyAutomation".to_string(), parse_automation_origin(v)?);
    }
    if let Some(v) = obj.get("_lodyStandaloneCreate") {
        if v.as_bool() != Some(true) {
            return None;
        }
        out.insert("_lodyStandaloneCreate".to_string(), Value::Bool(true));
    }
    Some(out)
}

/// Equivalent of `queuedInputEvidence(config)` (`session-input.ts:784-800` +
/// `normalizeSessionTurnInputConfig` in `message-schemas.ts:507-637`).
///
/// Returns:
/// - `Ok(Some(chosen_obj))` when the input is a complete member-signable composer input;
/// - `Ok(None)` when the input is incomplete (machine-authored / missing agent or empty content);
/// - `Err(_)` when `_lodyAutomation`, `memory`, or local attachment fields are explicitly present
///   and invalid (matching TS throwing in `normalizeSessionTurnInputConfig` / `normalizeSessionInputBlocks`).
fn build_complete_queued_input_value(config: &Value) -> PortResult<Option<Value>> {
    let Some(record) = config.as_object() else {
        return Ok(None);
    };

    // Strict throwing checks matching `normalizeSessionTurnInputConfig` order.
    let automation = match record.get("_lodyAutomation") {
        None => None,
        Some(v) => Some(
            parse_automation_origin(v)
                .ok_or_else(|| invalid_intent("e2ee_intent_invalid_automation_origin"))?,
        ),
    };

    let prompt = trim_non_empty(record.get("prompt"));

    let raw_input_blocks = record.get("inputBlocks");
    let parsed_input_blocks = raw_input_blocks.and_then(parse_session_input_blocks);
    if parsed_input_blocks.is_none() && has_local_attachment_candidate(raw_input_blocks) {
        return Err(invalid_intent("e2ee_intent_invalid_local_attachment"));
    }

    let agent_config_id = trim_non_empty(record.get("agentConfigId"));
    let cli_type = record
        .get("cliType")
        .and_then(Value::as_str)
        .filter(|s| is_agent_config_cli_type(s))
        .map(ToOwned::to_owned);
    let agent_type = trim_non_empty(record.get("agentType"));
    let mode_id = trim_non_empty(record.get("modeId"));
    let model_id = trim_non_empty(record.get("modelId"));
    let config_option_values = record
        .get("configOptionValues")
        .and_then(parse_config_option_values);

    let memory = match record.get("memory") {
        None => None,
        Some(v) => Some(
            parse_memory_binding(v)
                .ok_or_else(|| invalid_intent("e2ee_intent_invalid_memory_binding"))?,
        ),
    };

    let mcp_server_ids = record
        .get("mcpServerIds")
        .and_then(normalize_mcp_server_ids);

    let agent_role_id: Option<Value> = match record.get("agentRoleId") {
        Some(Value::Null) => Some(Value::Null),
        other => trim_non_empty(other).map(Value::String),
    };
    let agent_role_revision = record
        .get("agentRoleRevision")
        .and_then(parse_safe_nonneg_int);
    let agent_role_snapshot = record
        .get("agentRoleSnapshot")
        .and_then(parse_agent_role_snapshot)
        .filter(|snap| {
            let snap_id = snap.get("id").and_then(Value::as_str);
            let snap_rev = snap.get("revision").and_then(parse_safe_nonneg_int);
            let role_id_str = agent_role_id.as_ref().and_then(Value::as_str);
            snap_id.is_some()
                && snap_id == role_id_str
                && snap_rev.is_some()
                && snap_rev == agent_role_revision
        });

    let issue_pr_mentions = record
        .get("issuePRMentions")
        .and_then(parse_issue_pr_mentions);

    let (Some(cli_type), Some(agent_type)) = (cli_type, agent_type) else {
        return Ok(None);
    };

    let input_blocks_val = parsed_input_blocks.map(Value::Array);
    let normalized_blocks =
        normalize_session_input_blocks(input_blocks_val.as_ref(), prompt.as_deref().unwrap_or(""))?;
    if normalized_blocks.is_empty() {
        return Ok(None);
    }

    let effective_prompt =
        prompt.unwrap_or_else(|| extract_prompt_preview_from_input_blocks(&normalized_blocks));

    let mut chosen = Map::new();
    chosen.insert("prompt".to_string(), Value::String(effective_prompt));
    chosen.insert("inputBlocks".to_string(), Value::Array(normalized_blocks));
    if let Some(cid) = agent_config_id {
        chosen.insert("agentConfigId".to_string(), Value::String(cid));
    }
    chosen.insert("cliType".to_string(), Value::String(cli_type));
    chosen.insert("agentType".to_string(), Value::String(agent_type));
    if let Some(mode) = mode_id {
        chosen.insert("modeId".to_string(), Value::String(mode));
    }
    if let Some(model) = model_id {
        chosen.insert("modelId".to_string(), Value::String(model));
    }
    if let Some(cov) = config_option_values
        && !cov.is_empty()
    {
        chosen.insert("configOptionValues".to_string(), Value::Object(cov));
    }
    if let Some(mem) = memory {
        chosen.insert("memory".to_string(), mem);
    }
    if let Some(mcp) = mcp_server_ids
        && !mcp.is_empty()
    {
        chosen.insert(
            "mcpServerIds".to_string(),
            Value::Array(mcp.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(ref role_id) = agent_role_id {
        chosen.insert("agentRoleId".to_string(), role_id.clone());
        if role_id.is_string()
            && let Some(rev) = agent_role_revision
        {
            chosen.insert("agentRoleRevision".to_string(), json!(rev));
            if let Some(snap) = agent_role_snapshot {
                chosen.insert("agentRoleSnapshot".to_string(), snap);
            }
        }
    }
    if let Some(mentions) = issue_pr_mentions {
        chosen.insert("issuePRMentions".to_string(), Value::Array(mentions));
    }
    if let Some(auto) = automation {
        chosen.insert("_lodyAutomation".to_string(), auto);
    }
    Ok(Some(Value::Object(chosen)))
}

/// Returns `true` when `input_config` is a complete composer turn that a member signs
/// directly (`isMemberSignableInput` in `packages/shared/src/e2ee-execution-intent.ts:200-201`).
pub fn is_member_signable_input(input_config: &Value) -> bool {
    matches!(build_complete_queued_input_value(input_config), Ok(Some(_)))
}

/// Returns the canonical normalized `input` object covered by `turn_execution_content`,
/// without ever reading unsigned history `items`.
pub fn turn_execution_input_value(input_config: &Value) -> PortResult<Value> {
    if !input_config.is_object() {
        return Err(invalid_intent("e2ee_intent_input_invalid"));
    }
    let legacy_normalized = normalize_legacy_acp_session_config(input_config);
    let config = match parse_session_history_input_config(&legacy_normalized) {
        Some(parsed) => Value::Object(parsed),
        None => legacy_normalized,
    };
    let Some(config_obj) = config.as_object() else {
        return Err(invalid_intent("e2ee_intent_input_invalid"));
    };

    match build_complete_queued_input_value(&config)? {
        Some(complete) => Ok(complete),
        None => {
            let mut chosen = config_obj.clone();
            chosen.remove("resume");
            Ok(Value::Object(chosen))
        }
    }
}

/// Canonical JSON string binding what a turn runs (`turnExecutionContent` in
/// `packages/shared/src/e2ee-execution-intent.ts:169-194`).
///
/// Supports optional top-level `derived_from` (`derivedFrom`) and `schedule_run`
/// (`scheduleRun`) metadata for machine-authored turns.
pub fn turn_execution_content(
    input_config: &Value,
    derived_from: Option<&Value>,
    schedule_run: Option<&Value>,
) -> PortResult<String> {
    let input_val = turn_execution_input_value(input_config)?;

    let mut payload = Map::new();
    payload.insert("v".to_string(), json!(1));
    payload.insert("input".to_string(), input_val);
    if let Some(df) = derived_from {
        payload.insert("derivedFrom".to_string(), df.clone());
    }
    if let Some(sr) = schedule_run {
        payload.insert("scheduleRun".to_string(), sr.clone());
    }
    canonical_intent_json(&Value::Object(payload))
}

/// Validates and canonicalizes a `PermissionResponsePromptBinding` object
/// (`canonicalizePermissionResponsePrompt` in `packages/shared/src/e2ee-execution-intent.ts:279-371`).
pub fn canonicalize_permission_response_prompt(input: &Value) -> PortResult<Value> {
    let Some(obj) = input.as_object() else {
        return Err(invalid_intent("e2ee_permission_prompt_invalid"));
    };
    if has_unsafe_proto_key(input) {
        return Err(invalid_intent("e2ee_permission_prompt_invalid"));
    }
    let tool_call_id = obj
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|s| !js_trim(s).is_empty())
        .ok_or_else(|| invalid_intent("e2ee_permission_prompt_missing"))?;
    let raw_options = obj
        .get("options")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_intent("e2ee_permission_prompt_missing"))?;

    let opt_string_or_null = |key: &str| -> PortResult<Option<&str>> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.as_str())),
            Some(_) => Err(invalid_intent("e2ee_permission_prompt_invalid")),
        }
    };
    let opt_array_or_null = |key: &str| -> PortResult<Option<&Vec<Value>>> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::Array(arr)) => Ok(Some(arr)),
            Some(_) => Err(invalid_intent("e2ee_permission_prompt_invalid")),
        }
    };
    let opt_object_or_null = |key: &str| -> PortResult<Option<&Value>> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) if v.is_object() => Ok(Some(v)),
            Some(_) => Err(invalid_intent("e2ee_permission_prompt_invalid")),
        }
    };

    let title = opt_string_or_null("title")?;
    let kind = opt_string_or_null("kind")?;
    let content = opt_array_or_null("content")?;
    let locations = opt_array_or_null("locations")?;
    let raw_input = opt_object_or_null("rawInput")?;
    let meta = opt_object_or_null("_meta")?;

    let mut options = Vec::with_capacity(raw_options.len());
    for raw_opt in raw_options {
        let Some(opt_obj) = raw_opt.as_object() else {
            return Err(invalid_intent("e2ee_permission_prompt_invalid"));
        };
        let (Some(option_id), Some(name)) = (
            opt_obj.get("optionId").and_then(Value::as_str),
            opt_obj.get("name").and_then(Value::as_str),
        ) else {
            return Err(invalid_intent("e2ee_permission_prompt_invalid"));
        };
        let mut opt_out = Map::new();
        opt_out.insert("optionId".to_string(), Value::String(option_id.to_string()));
        opt_out.insert("name".to_string(), Value::String(name.to_string()));
        for key in ["kind", "description"] {
            match opt_obj.get(key) {
                None | Some(Value::Null) => {}
                Some(Value::String(s)) => {
                    opt_out.insert(key.to_string(), Value::String(s.clone()));
                }
                Some(_) => return Err(invalid_intent("e2ee_permission_prompt_invalid")),
            }
        }
        match opt_obj.get("_meta") {
            None | Some(Value::Null) => {}
            Some(v) if v.is_object() => {
                opt_out.insert("_meta".to_string(), strip_mirror_metadata(v));
            }
            Some(_) => return Err(invalid_intent("e2ee_permission_prompt_invalid")),
        }
        options.push(Value::Object(opt_out));
    }

    let mut binding = Map::new();
    binding.insert(
        "toolCallId".to_string(),
        Value::String(tool_call_id.to_string()),
    );
    if let Some(t) = title {
        binding.insert("title".to_string(), Value::String(t.to_string()));
    }
    if let Some(k) = kind {
        binding.insert("kind".to_string(), Value::String(k.to_string()));
    }
    if let Some(c) = content
        && !c.is_empty()
    {
        binding.insert(
            "content".to_string(),
            strip_mirror_metadata(&Value::Array(c.clone())),
        );
    }
    if let Some(locs) = locations
        && !locs.is_empty()
    {
        binding.insert(
            "locations".to_string(),
            strip_mirror_metadata(&Value::Array(locs.clone())),
        );
    }
    if let Some(ri) = raw_input {
        binding.insert("rawInput".to_string(), strip_mirror_metadata(ri));
    }
    binding.insert("options".to_string(), Value::Array(options));
    if let Some(m) = meta {
        binding.insert("_meta".to_string(), strip_mirror_metadata(m));
    }
    Ok(Value::Object(binding))
}

/// Extracts and canonicalizes the prompt binding from either:
/// - a `tool_call` item (or untyped tool call) carrying a `permissionRequest` object
///   (`options` and `_meta` read strictly from `permissionRequest`), OR
/// - a standalone `type == "permission_request"` item (reading prompt fields directly from `item`).
pub fn permission_prompt_binding(item: &Value) -> PortResult<Value> {
    let Some(obj) = item.as_object() else {
        return Err(invalid_intent("e2ee_permission_prompt_missing"));
    };
    if has_unsafe_proto_key(item) {
        return Err(invalid_intent("e2ee_permission_prompt_invalid"));
    }
    let item_type = match obj.get("type") {
        None => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => return Err(invalid_intent("e2ee_permission_prompt_missing")),
    };

    let mut prompt_input = Map::new();
    match item_type {
        None | Some("tool_call") => {
            let Some(request) = obj.get("permissionRequest").and_then(Value::as_object) else {
                return Err(invalid_intent("e2ee_permission_prompt_missing"));
            };
            for key in [
                "toolCallId",
                "title",
                "kind",
                "content",
                "locations",
                "rawInput",
            ] {
                if let Some(v) = obj.get(key) {
                    prompt_input.insert(key.to_string(), v.clone());
                }
            }
            if let Some(opts) = request.get("options") {
                prompt_input.insert("options".to_string(), opts.clone());
            }
            if let Some(meta) = request.get("_meta") {
                prompt_input.insert("_meta".to_string(), meta.clone());
            }
        }
        Some("permission_request") => {
            for key in [
                "toolCallId",
                "title",
                "content",
                "locations",
                "rawInput",
                "options",
                "_meta",
            ] {
                if let Some(v) = obj.get(key) {
                    prompt_input.insert(key.to_string(), v.clone());
                }
            }
            // Extract tool kind matching `session_items.rs:1305` and `roost_history.rs:1793`:
            // `toolKind` -> `tool_kind` -> `kind`, filtering out the discriminant tag
            // `"permission_request"` while preserving invalid non-string values for fail-closed
            // rejection in `canonicalize_permission_response_prompt`.
            let is_usable_kind =
                |v: &&Value| !v.is_null() && v.as_str() != Some("permission_request");
            if let Some(k) = obj
                .get("toolKind")
                .filter(is_usable_kind)
                .or_else(|| obj.get("tool_kind").filter(is_usable_kind))
                .or_else(|| obj.get("kind").filter(is_usable_kind))
            {
                prompt_input.insert("kind".to_string(), k.clone());
            }
        }
        Some(_) => return Err(invalid_intent("e2ee_permission_prompt_missing")),
    }
    canonicalize_permission_response_prompt(&Value::Object(prompt_input))
}

fn validate_permission_outcome(outcome: &Value) -> PortResult<()> {
    let Some(obj) = outcome.as_object() else {
        return Err(invalid_intent("e2ee_permission_outcome_invalid"));
    };
    if has_unsafe_proto_key(outcome) {
        return Err(invalid_intent("e2ee_permission_outcome_invalid"));
    }
    if let Some(meta) = obj.get("_meta")
        && !meta.is_null()
        && !meta.is_object()
    {
        return Err(invalid_intent("e2ee_permission_outcome_invalid"));
    }
    match obj.get("outcome").and_then(Value::as_str) {
        Some("cancelled") => Ok(()),
        Some("selected") => {
            if obj.get("optionId").is_some_and(Value::is_string) {
                Ok(())
            } else {
                Err(invalid_intent("e2ee_permission_outcome_invalid"))
            }
        }
        _ => Err(invalid_intent("e2ee_permission_outcome_invalid")),
    }
}

/// Canonical content signed for a permission response (`permissionResponseContent` in
/// `packages/shared/src/e2ee-execution-intent.ts:463-480`).
pub fn permission_response_content(outcome: &Value, prompt: &Value) -> PortResult<String> {
    validate_permission_outcome(outcome)?;
    let canonical_prompt = canonicalize_permission_response_prompt(prompt)?;
    let mut stripped_outcome = outcome.clone();
    if let Some(map) = stripped_outcome.as_object_mut() {
        map.remove("e2eeIntent");
    }
    let clean_outcome = strip_mirror_metadata(&stripped_outcome);
    canonical_intent_json(&json!({
        "v": 1,
        "outcome": clean_outcome,
        "prompt": canonical_prompt,
    }))
}
