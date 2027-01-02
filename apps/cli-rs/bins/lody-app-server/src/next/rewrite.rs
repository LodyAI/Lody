//! Local edit and resend preserving verified attachments and message quotes.
//! The original turn, session owner, replacement ID, and a canonical
//! fingerprint over preserved attachments/quotes are bound before the editor
//! opens. Renderer input never carries paths, attachment references, or quote
//! payloads. Read-only verification checks both the resulting history row and
//! the dispatch metadata.

use super::assets::{extract_local_attachment_filename, non_empty_trimmed, sanitize_asset_name};
use super::{Host, Owner, parse, port, wire};
use lody_app::{ApplicationService as _, local_roost};
use lody_app_protocol::next::{Error, Quote, Revision, SessionId};
use lody_client::{MessageQuoteInput, append_message_quotes};
use lody_ports::attachments::is_safe_session_file_segment;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const MAX_SESSION_ID_BYTES: usize = 128;
const MAX_TURN_ID_BYTES: usize = 256;
const MAX_PROMPT_BYTES: usize = 32 * 1024;
const MAX_PRESERVED_MEDIA_BLOCKS: usize = 16;
const MAX_ASSET_NAME_BYTES: usize = 120;
const QUOTE_HEADER: &str = "<message-quote>\nQuoted message (context):\n";
const QUOTE_FOOTER: &str = "\n</message-quote>";
const MESSAGE_QUOTE_VERSION: u64 = 1;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum RewriteRequest {
    PrepareEdit {
        session_id: SessionId,
        expected_user_turn_id: String,
    },
    EditAndResend {
        session_id: SessionId,
        expected_user_turn_id: String,
        replacement_user_turn_id: String,
        prompt: String,
        #[serde(default)]
        expected_version: Option<Revision>,
        #[serde(default)]
        expected_fingerprint: Option<String>,
    },
    CheckEdit {
        session_id: SessionId,
        expected_user_turn_id: String,
        replacement_user_turn_id: String,
        expected_prompt: String,
        #[serde(default)]
        expected_fingerprint: Option<String>,
    },
}

fn valid_id(raw: &str, max_bytes: usize) -> bool {
    !raw.is_empty()
        && raw.len() <= max_bytes
        && raw.trim() == raw
        && !raw.chars().any(char::is_control)
}

fn valid_fingerprint(raw: &str) -> bool {
    raw.len() == 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn validate_prompt(raw: &str) -> Result<&str, Error> {
    if raw.len() > MAX_PROMPT_BYTES || raw.contains('\0') {
        return Err(Error::InvalidRequest);
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed)
}

fn validate_request(req: &RewriteRequest) -> Result<(), Error> {
    match req {
        RewriteRequest::PrepareEdit {
            session_id,
            expected_user_turn_id,
        } => {
            if !valid_id(&session_id.0, MAX_SESSION_ID_BYTES)
                || !valid_id(expected_user_turn_id, MAX_TURN_ID_BYTES)
            {
                return Err(Error::InvalidRequest);
            }
            Ok(())
        }
        RewriteRequest::EditAndResend {
            session_id,
            expected_user_turn_id,
            replacement_user_turn_id,
            prompt,
            expected_fingerprint,
            ..
        }
        | RewriteRequest::CheckEdit {
            session_id,
            expected_user_turn_id,
            replacement_user_turn_id,
            expected_prompt: prompt,
            expected_fingerprint,
        } => {
            if !valid_id(&session_id.0, MAX_SESSION_ID_BYTES)
                || !valid_id(expected_user_turn_id, MAX_TURN_ID_BYTES)
                || !valid_id(replacement_user_turn_id, MAX_TURN_ID_BYTES)
                || expected_user_turn_id == replacement_user_turn_id
            {
                return Err(Error::InvalidRequest);
            }
            if expected_fingerprint
                .as_deref()
                .is_some_and(|fp| !valid_fingerprint(fp))
            {
                return Err(Error::InvalidRequest);
            }
            validate_prompt(prompt)?;
            Ok(())
        }
    }
}

// Ordinary Next sends require a UUID. A separate, source-bound business ID
// prevents an ordinary turn with the same prompt from proving a replacement.
fn replacement_id(owner: &Owner, session: &SessionId, original: &str, nonce: Uuid) -> String {
    let mut binding = Sha256::new();
    for part in [
        owner.user.0.as_str(),
        &owner.machine.0,
        &owner.ws.0,
        &session.0,
        original,
    ] {
        binding.update((part.len() as u64).to_be_bytes());
        binding.update(part.as_bytes());
    }
    binding.update(nonce.as_bytes());
    format!(
        "edit-{}-{}",
        nonce.simple(),
        hex::encode(binding.finalize())
    )
}

fn verify_replacement(
    owner: &Owner,
    session: &SessionId,
    original: &str,
    id: &str,
) -> Result<(), Error> {
    let nonce = id
        .strip_prefix("edit-")
        .and_then(|rest| rest.split_once('-'))
        .and_then(|(value, _)| Uuid::parse_str(value).ok())
        .ok_or(Error::InvalidRequest)?;
    if replacement_id(owner, session, original, nonce) != id {
        return Err(Error::Stale);
    }
    Ok(())
}

fn source_version(entry: &Value, id: &str) -> Result<Revision, Error> {
    super::message::project(entry)
        .into_iter()
        .find(|row| row.id.0 == id)
        .map(|row| row.version)
        .ok_or(Error::Unsupported)
}

fn has_structured_field(value: Option<&Value>) -> bool {
    value.is_some_and(|v| !v.is_null() && v.as_array().is_none_or(|a| !a.is_empty()))
}

fn validate_preserved_media_block(
    block: &Value,
    expected_sid: &str,
    local_machine_id: &str,
) -> Result<&'static str, Error> {
    // Inline image bytes take precedence over the on-disk reference in the
    // runner. Reject dual sources and any remote or encrypted representation.
    if [
        "url",
        "downloadUrl",
        "storageId",
        "encryption",
        "data",
        "base64",
    ]
    .iter()
    .any(|key| block.get(*key).is_some_and(|v| !v.is_null()))
        || block.get("machineId").and_then(Value::as_str) != Some(local_machine_id)
        || block
            .get("storageSessionId")
            .is_some_and(|v| !v.is_null() && v.as_str() != Some(expected_sid))
    {
        return Err(Error::Unsupported);
    }
    match block.get("type").and_then(Value::as_str) {
        Some("image") => {
            let id = block
                .get("localImageId")
                .and_then(Value::as_str)
                .filter(|id| is_safe_session_file_segment(id))
                .ok_or(Error::Unsupported)?;
            if block.get("transport").and_then(Value::as_str) != Some("local")
                || block
                    .get("imageId")
                    .is_some_and(|v| !v.is_null() && v.as_str() != Some(id))
            {
                return Err(Error::Unsupported);
            }
            Ok("image")
        }
        Some("local_attachment") => {
            if non_empty_trimmed(block.get("fileName")).is_none()
                || non_empty_trimmed(block.get("mimeType")).is_none()
                || block
                    .get("transport")
                    .is_some_and(|v| !v.is_null() && v.as_str() != Some("local"))
            {
                return Err(Error::Unsupported);
            }
            let raw_path = non_empty_trimmed(block.get("path")).ok_or(Error::Unsupported)?;
            extract_local_attachment_filename(raw_path, expected_sid)
                .map_err(|_| Error::Unsupported)?;
            match block.get("kind").and_then(Value::as_str) {
                Some("image") => Ok("image"),
                Some("file") => Ok("file"),
                _ => Err(Error::Unsupported),
            }
        }
        // The legacy file materializer may replace a missing or unwritable
        // file with a text placeholder. Never offer a lossy edit for it.
        _ => Err(Error::Unsupported),
    }
}

fn utf16_slice(text: &str, start_u16: usize, end_u16: usize) -> Option<&str> {
    if end_u16 <= start_u16 {
        return None;
    }
    let mut u16_pos = 0usize;
    let mut start_byte = None;
    let mut end_byte = None;
    for (byte_idx, ch) in text.char_indices() {
        if u16_pos == start_u16 {
            start_byte = Some(byte_idx);
        }
        if u16_pos == end_u16 {
            end_byte = Some(byte_idx);
            break;
        }
        u16_pos += ch.len_utf16();
    }
    if u16_pos == start_u16 && start_byte.is_none() {
        start_byte = Some(text.len());
    }
    if u16_pos == end_u16 && end_byte.is_none() {
        end_byte = Some(text.len());
    }
    text.get(start_byte?..end_byte?)
}

/// Projects a validated media block onto its canonical immutable identity.
/// Ignores harmless display/read-model metadata (`fileName`, `mimeType`,
/// `sizeBytes`, `itemId`) so legacy normalization cannot cause false
/// fingerprint mismatches while keeping every security/content identity bound.
fn canonical_media_identity(block: &Value) -> Result<Value, Error> {
    let kind = block
        .get("type")
        .and_then(Value::as_str)
        .ok_or(Error::Unsupported)?;
    let transport = non_empty_trimmed(block.get("transport")).unwrap_or("");
    let storage_sid = non_empty_trimmed(block.get("storageSessionId"));
    let machine_id = non_empty_trimmed(block.get("machineId"));
    let sha256 = non_empty_trimmed(block.get("sha256")).map(str::to_ascii_lowercase);
    match kind {
        "image" => {
            let image_id =
                non_empty_trimmed(block.get("localImageId")).ok_or(Error::Unsupported)?;
            Ok(json!({
                "type": "image",
                "transport": transport,
                "storageSessionId": storage_sid,
                "machineId": machine_id,
                "imageId": image_id,
                "sha256": sha256,
            }))
        }
        "local_attachment" => {
            let att_kind = match non_empty_trimmed(block.get("kind")) {
                Some("image") => "image",
                _ => "file",
            };
            let path = non_empty_trimmed(block.get("path")).ok_or(Error::Unsupported)?;
            Ok(json!({
                "type": "local_attachment",
                "kind": att_kind,
                "machineId": machine_id,
                "path": path,
                "sha256": sha256,
            }))
        }
        _ => Err(Error::Unsupported),
    }
}

fn normalize_quote_spans_for_compare(spans_val: &Value) -> Result<Value, Error> {
    let spans = spans_val.as_array().ok_or(Error::Unsupported)?;
    let mut normalized = Vec::with_capacity(spans.len());
    for span in spans {
        let obj = span.as_object().ok_or(Error::Unsupported)?;
        if !obj.keys().all(|k| {
            matches!(
                k.as_str(),
                "start" | "end" | "kind" | "label" | "target" | "mark" | "quoteVersion" | "quote"
            )
        }) {
            return Err(Error::Unsupported);
        }
        // Refuse non-null `mark` or inline `quote` comment metadata so we never
        // drop them silently; ignore explicit JSON `null` emitted by TS writers.
        if obj.get("mark").is_some_and(|v| !v.is_null())
            || obj.get("quote").is_some_and(|v| !v.is_null())
        {
            return Err(Error::Unsupported);
        }
        let mut clean = Map::new();
        for (k, v) in obj {
            if matches!(k.as_str(), "mark" | "quote") && v.is_null() {
                continue;
            }
            clean.insert(k.clone(), v.clone());
        }
        normalized.push(Value::Object(clean));
    }
    Ok(Value::Array(normalized))
}

fn read_message_quote(text: &str) -> Option<String> {
    let inner = text
        .strip_prefix(QUOTE_HEADER)
        .and_then(|s| s.strip_suffix(QUOTE_FOOTER))?;
    let mut lines = Vec::new();
    for line in inner.split('\n') {
        lines.push(line.strip_prefix("> ")?);
    }
    Some(lines.join("\n"))
}

/// Separates editable prose from verified trailing `message_quote` v1 spans.
/// Fails closed unless recomposing `(prose, quotes)` reproduces `text` and
/// every span identically.
fn parse_editable_text_and_quotes(
    text: &str,
    raw_spans: Option<&Value>,
) -> Result<(String, Vec<Quote>), Error> {
    let Some(spans_val) = raw_spans.filter(|v| !v.is_null()) else {
        return Ok((text.to_owned(), Vec::new()));
    };
    let spans = spans_val.as_array().ok_or(Error::Unsupported)?;
    if spans.is_empty() {
        return Ok((text.to_owned(), Vec::new()));
    }
    if spans.len() > 8 || text.len() > MAX_PROMPT_BYTES * 2 {
        return Err(Error::Unsupported);
    }
    let mut parsed = Vec::with_capacity(spans.len());
    for span in spans {
        let obj = span.as_object().ok_or(Error::Unsupported)?;
        if obj.get("kind").and_then(Value::as_str) != Some("message_quote")
            || obj.get("quoteVersion").and_then(Value::as_u64) != Some(MESSAGE_QUOTE_VERSION)
        {
            return Err(Error::Unsupported);
        }
        let target = non_empty_trimmed(obj.get("target"))
            .ok_or(Error::Unsupported)?
            .to_owned();
        let (Some(start), Some(end)) = (
            obj.get("start")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok()),
            obj.get("end")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok()),
        ) else {
            return Err(Error::Unsupported);
        };
        let slice = utf16_slice(text, start, end).ok_or(Error::Unsupported)?;
        let quote_text = read_message_quote(slice).ok_or(Error::Unsupported)?;
        parsed.push((start, end, target, quote_text));
    }
    parsed.sort_by_key(|(start, end, _, _)| (*start, *end));
    let first_start = parsed.first().ok_or(Error::Unsupported)?.0;
    let prefix = utf16_slice(text, 0, first_start)
        .or_else(|| (first_start == 0).then_some(""))
        .ok_or(Error::Unsupported)?;
    let prose = if prefix.is_empty() {
        ""
    } else {
        prefix.strip_suffix("\n\n").ok_or(Error::Unsupported)?
    };
    let quotes: Vec<Quote> = parsed
        .iter()
        .map(|(_, _, id, q)| Quote {
            id: id.clone(),
            text: q.clone(),
        })
        .collect();
    super::input::validate_quotes(&quotes)?;
    let quote_inputs: Vec<MessageQuoteInput> = quotes
        .iter()
        .map(|q| MessageQuoteInput {
            id: q.id.clone(),
            text: q.text.clone(),
            comment: None,
        })
        .collect();
    let (recomposed_text, recomposed_spans) =
        append_message_quotes(prose.trim(), Vec::new(), &quote_inputs);
    let normalized_spans = normalize_quote_spans_for_compare(spans_val)?;
    if recomposed_text != text
        || serde_json::to_value(&recomposed_spans).ok().as_ref() != Some(&normalized_spans)
    {
        return Err(Error::Unsupported);
    }
    Ok((prose.to_owned(), quotes))
}

fn hash_canonical_json(hasher: &mut Sha256, value: &Value) {
    match value {
        Value::Null => hasher.update([0u8]),
        Value::Bool(false) => hasher.update([1u8]),
        Value::Bool(true) => hasher.update([2u8]),
        Value::Number(n) => {
            hasher.update([3u8]);
            let s = n.to_string();
            hasher.update((s.len() as u64).to_be_bytes());
            hasher.update(s.as_bytes());
        }
        Value::String(s) => {
            hasher.update([4u8]);
            hasher.update((s.len() as u64).to_be_bytes());
            hasher.update(s.as_bytes());
        }
        Value::Array(items) => {
            hasher.update([5u8]);
            hasher.update((items.len() as u64).to_be_bytes());
            for item in items {
                hash_canonical_json(hasher, item);
            }
        }
        Value::Object(map) => {
            hasher.update([6u8]);
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            hasher.update((keys.len() as u64).to_be_bytes());
            for key in keys {
                hasher.update((key.len() as u64).to_be_bytes());
                hasher.update(key.as_bytes());
                hash_canonical_json(hasher, &map[key]);
            }
        }
    }
}

#[derive(Debug, Clone)]
struct PreservedTurn {
    prose: String,
    has_input_blocks: bool,
    media_blocks: Vec<Value>,
    attachment_summaries: Vec<Value>,
    quotes: Vec<Quote>,
    media_digests: Vec<[u8; 32]>,
}

impl PreservedTurn {
    fn has_preserved(&self) -> bool {
        !self.media_blocks.is_empty() || !self.quotes.is_empty()
    }

    fn fingerprint(&self, owner: &Owner, session: &SessionId, expected_turn_id: &str) -> String {
        let mut hasher = Sha256::new();
        for part in [
            "lody-next-edit-fingerprint-v1",
            owner.user.0.as_str(),
            &owner.machine.0,
            &owner.ws.0,
            &session.0,
            expected_turn_id,
        ] {
            hasher.update((part.len() as u64).to_be_bytes());
            hasher.update(part.as_bytes());
        }
        // Bind all execution metadata from inputConfig, including file name
        // and MIME. Read-model items may have different display-only fields.
        hasher.update((self.media_blocks.len() as u64).to_be_bytes());
        for block in &self.media_blocks {
            hash_canonical_json(&mut hasher, block);
        }
        for digest in &self.media_digests {
            hasher.update(digest);
        }
        hash_canonical_json(
            &mut hasher,
            &json!(
                self.quotes
                    .iter()
                    .map(|q| json!({ "id": q.id, "text": q.text }))
                    .collect::<Vec<_>>()
            ),
        );
        hex::encode(hasher.finalize())
    }

    fn redacted_summary(&self) -> Value {
        json!({
            "attachments": self.attachment_summaries,
            "quoteCount": self.quotes.len(),
        })
    }
}

/// Parses and validates a user turn for safe edit-and-resend while preserving
/// verified local attachments and `message_quote` v1 spans strictly server-side.
fn extract_preserved_turn(
    entry: &Value,
    expected_id: &str,
    expected_sid: &str,
    local_machine_id: &str,
) -> Result<PreservedTurn, Error> {
    if entry.get("id").and_then(Value::as_str) != Some(expected_id)
        || entry.get("role").and_then(Value::as_str) != Some("user")
    {
        return Err(Error::InvalidRequest);
    }
    if matches!(
        entry.get("status").and_then(Value::as_str),
        Some("pending_apply" | "delivery_unknown")
    ) {
        return Err(Error::InvalidRequest);
    }
    if entry.get("author").is_some_and(|author| {
        !author.is_null() && author.get("kind").and_then(Value::as_str) != Some("human")
    }) || entry.get("derivedFrom").is_some_and(|v| !v.is_null())
    {
        return Err(Error::Unsupported);
    }

    let cfg = entry.get("inputConfig").and_then(Value::as_object);
    if let Some(cfg) = cfg {
        if cfg.get("_lodyDeliveryKind").and_then(Value::as_str) == Some("steer") {
            return Err(Error::InvalidRequest);
        }
        for field in [
            "attachments",
            "localAttachments",
            "quotes",
            "images",
            "files",
            "spans",
            "_lodyAutomation",
        ] {
            if has_structured_field(cfg.get(field)) {
                return Err(Error::Unsupported);
            }
        }
    }

    let (has_input_blocks, prose, media_blocks, attachment_summaries, quotes) = match cfg
        .and_then(|c| c.get("inputBlocks"))
        .filter(|v| !v.as_array().is_some_and(Vec::is_empty))
    {
        None | Some(Value::Null) => {
            if let Some(raw_items) = entry.get("items") {
                let items = raw_items.as_array().ok_or(Error::Unsupported)?;
                if items.len() > 1 {
                    return Err(Error::Unsupported);
                }
                for item in items {
                    if item.get("type").and_then(Value::as_str) != Some("text")
                        || has_structured_field(item.get("spans"))
                        || item.get("attachments").is_some_and(|v| !v.is_null())
                    {
                        return Err(Error::Unsupported);
                    }
                }
            }
            let raw_prompt = cfg
                .and_then(|c| c.get("prompt"))
                .and_then(Value::as_str)
                .or_else(|| entry.pointer("/items/0/text").and_then(Value::as_str))
                .ok_or(Error::Unsupported)?;
            if entry
                .pointer("/items/0/text")
                .is_some_and(|text| text.as_str() != Some(raw_prompt))
            {
                return Err(Error::Unsupported);
            }
            (
                false,
                raw_prompt.to_owned(),
                Vec::new(),
                Vec::new(),
                Vec::new(),
            )
        }
        Some(Value::Array(blocks)) => {
            if blocks.len() > MAX_PRESERVED_MEDIA_BLOCKS + 1 {
                return Err(Error::Unsupported);
            }
            let mut text_block = None;
            let mut media = Vec::new();
            let mut summaries = Vec::new();
            let mut images = 0;
            let mut files = 0;
            for (idx, block) in blocks.iter().enumerate() {
                if block.get("type").and_then(Value::as_str) == Some("text") {
                    if idx != 0 || text_block.is_some() {
                        return Err(Error::Unsupported);
                    }
                    let obj = block.as_object().ok_or(Error::Unsupported)?;
                    if !obj
                        .keys()
                        .all(|k| matches!(k.as_str(), "type" | "text" | "spans"))
                    {
                        return Err(Error::Unsupported);
                    }
                    text_block = Some(block);
                } else {
                    if media.len() >= MAX_PRESERVED_MEDIA_BLOCKS {
                        return Err(Error::Unsupported);
                    }
                    let summary_kind =
                        validate_preserved_media_block(block, expected_sid, local_machine_id)?;
                    if summary_kind == "image" {
                        images += 1;
                    } else {
                        files += 1;
                    }
                    if images > lody_ports::SESSION_IMAGE_MAX_COUNT
                        || files > lody_ports::SESSION_FILE_MAX_COUNT
                    {
                        return Err(Error::Unsupported);
                    }
                    let name = sanitize_asset_name(
                        block.get("fileName").or_else(|| block.get("name")),
                        MAX_ASSET_NAME_BYTES,
                    );
                    summaries.push(json!({ "kind": summary_kind, "name": name }));
                    media.push(block.clone());
                }
            }
            let (prose, quotes) = if let Some(tb) = text_block {
                let raw_text = tb
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or(Error::Unsupported)?;
                if cfg
                    .and_then(|c| c.get("prompt"))
                    .is_some_and(|v| !v.is_null() && v.as_str() != Some(raw_text))
                {
                    return Err(Error::Unsupported);
                }
                parse_editable_text_and_quotes(raw_text, tb.get("spans"))?
            } else {
                if non_empty_trimmed(cfg.and_then(|c| c.get("prompt"))).is_some() {
                    return Err(Error::Unsupported);
                }
                (String::new(), Vec::new())
            };
            // Require strict parity between `entry.items` and `inputConfig.inputBlocks`
            // for both media blocks and quote spans so dropped or mismatched items fail closed.
            if let Some(raw_items) = entry.get("items") {
                let items = raw_items.as_array().ok_or(Error::Unsupported)?;
                if items.len() != blocks.len()
                    || items.iter().zip(blocks).any(|(item, block)| {
                        item.get("type") != block.get("type")
                            || item.get("text") != block.get("text")
                            || item.get("attachments").is_some_and(|v| !v.is_null())
                    })
                {
                    return Err(Error::Unsupported);
                }
                for item in items
                    .iter()
                    .filter(|item| item.get("type").and_then(Value::as_str) != Some("text"))
                {
                    validate_preserved_media_block(item, expected_sid, local_machine_id)?;
                }
                let item_media: Vec<Value> = items
                    .iter()
                    .filter(|item| item.get("type").and_then(Value::as_str) != Some("text"))
                    .map(canonical_media_identity)
                    .collect::<Result<_, _>>()?;
                let block_media: Vec<Value> = media
                    .iter()
                    .map(canonical_media_identity)
                    .collect::<Result<_, _>>()?;
                if item_media != block_media {
                    return Err(Error::Unsupported);
                }
                let item_spans = items
                    .iter()
                    .find(|item| item.get("type").and_then(Value::as_str) == Some("text"))
                    .and_then(|item| item.get("spans"))
                    .filter(|v| !v.is_null() && v.as_array().is_none_or(|a| !a.is_empty()))
                    .map(normalize_quote_spans_for_compare)
                    .transpose()?;
                let block_spans = text_block
                    .and_then(|tb| tb.get("spans"))
                    .filter(|v| !v.is_null() && v.as_array().is_none_or(|a| !a.is_empty()))
                    .map(normalize_quote_spans_for_compare)
                    .transpose()?;
                if item_spans != block_spans {
                    return Err(Error::Unsupported);
                }
            } else if !media.is_empty() || !quotes.is_empty() {
                return Err(Error::Unsupported);
            }
            (true, prose, media, summaries, quotes)
        }
        Some(_) => return Err(Error::Unsupported),
    };

    Ok(PreservedTurn {
        media_digests: Vec::new(),
        prose,
        has_input_blocks,
        media_blocks,
        attachment_summaries,
        quotes,
    })
}

fn build_edit_params(
    session_id: &SessionId,
    expected_user_turn_id: &str,
    replacement_user_turn_id: &str,
    owner_user_id: &str,
    timestamp_iso: &str,
    prose: &str,
    original: &PreservedTurn,
) -> Result<Value, Error> {
    let composed = super::input::compose_input(prose, &original.quotes)?;
    let mut input_config = Map::new();
    input_config.insert("prompt".to_owned(), json!(composed.prompt));
    if original.has_input_blocks || original.has_preserved() {
        let mut blocks = original.media_blocks.clone();
        if let Some(text_block) = composed.text_block {
            blocks.insert(0, text_block);
        }
        input_config.insert("inputBlocks".to_owned(), Value::Array(blocks));
    }
    Ok(json!({
        "sessionId": session_id.0,
        "expectedUserTurnId": expected_user_turn_id,
        "replacementUserTurnId": replacement_user_turn_id,
        "requestedByUserId": owner_user_id,
        "timestamp": timestamp_iso,
        "inputConfig": input_config,
    }))
}

fn map_edit_response(
    response: &Value,
    expected_session_id: &str,
    expected_replacement_id: &str,
) -> Result<bool, Error> {
    if response.get("type").and_then(Value::as_str) != Some("session/edit-and-resend_response")
        || response.get("sessionId").and_then(Value::as_str) != Some(expected_session_id)
        || response
            .get("replacementUserTurnId")
            .and_then(Value::as_str)
            != Some(expected_replacement_id)
    {
        return Err(Error::Unconfirmed);
    }
    if response.get("success").and_then(Value::as_bool) == Some(true) {
        return Ok(response
            .get("deduplicated")
            .and_then(Value::as_bool)
            .unwrap_or(false));
    }
    let code = response
        .pointer("/error/code")
        .and_then(Value::as_str)
        .unwrap_or("");
    Err(match code {
        "STALE_USER_TURN" => Error::Stale,
        "ACTIVE_AUTOMATION" => Error::Busy,
        "UNSUPPORTED_AGENT" => Error::Unsupported,
        "SESSION_ARCHIVED" | "USER_TURN_NOT_EDITABLE" => Error::InvalidRequest,
        "SESSION_NOT_FOUND" | "MACHINE_ACCESS_DENIED" | "E2EE_SIGNATURE_UNAVAILABLE" => {
            Error::Unauthorized
        }
        _ => Error::Unconfirmed,
    })
}

fn verify_local_session(meta: &Map<String, Value>) -> Result<(), Error> {
    if local_roost::archived(meta) {
        return Err(Error::InvalidRequest);
    }
    if meta.get("historyBackend").and_then(Value::as_str) != Some("roost")
        || meta.get("cliType").and_then(Value::as_str) != Some("builtin")
        || !matches!(
            meta.get("agentType").and_then(Value::as_str),
            Some("codex" | "claude")
        )
    {
        return Err(Error::Unsupported);
    }
    Ok(())
}

fn require_author(entry: &Value, owner: &Owner) -> Result<(), Error> {
    if entry.get("userId").and_then(Value::as_str) != Some(owner.user.0.as_str()) {
        return Err(Error::Unauthorized);
    }
    Ok(())
}

fn dispatch_confirmed(meta: &Map<String, Value>, entry: &Value, id: &str) -> bool {
    // The history mutation and the metadata update are distinct writes.
    // A pending replacement alone cannot prove the runner was notified.
    [
        "latestUserMsgId",
        "processingUserMsgId",
        "lastHandledUserMsgId",
    ]
    .iter()
    .any(|key| meta.get(*key).and_then(Value::as_str) == Some(id))
        || entry.get("status").and_then(Value::as_str) == Some("handled")
}

impl Host {
    async fn bind_edit_media(
        &self,
        sid: &SessionId,
        mut turn: PreservedTurn,
    ) -> Result<PreservedTurn, Error> {
        if turn.media_blocks.is_empty() {
            return Ok(turn);
        }
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let dir = self.server.data_dir.clone();
        let owner = self.owner.clone();
        let caller = self.caller();
        let target = sid.clone();
        let turn = tokio::task::spawn_blocking(move || {
            runtime
                .local_roost_input_config(&caller, &owner.machine, &owner.ws, &target, true)
                .map_err(port)?;
            turn.media_digests = super::assets::rewrite_asset_digests(
                runtime.session_attachments().ok_or(Error::Unsupported)?,
                dir,
                &owner.ws,
                &owner.machine.0,
                &target.0,
                &turn.media_blocks,
            )?;
            Ok::<_, Error>(turn)
        })
        .await
        .map_err(|_| Error::Unconfirmed)??;
        self.verify().await?;
        verify_local_session(&self.session(sid)?)?;
        Ok(turn)
    }

    async fn original_for_edit(
        &self,
        sid: &SessionId,
        id: &str,
    ) -> Result<(PreservedTurn, Value), Error> {
        let meta = self.session(sid)?;
        verify_local_session(&meta)?;
        if meta
            .get("latestUserMsgId")
            .and_then(Value::as_str)
            .is_some_and(|latest| latest != id)
        {
            return Err(Error::Stale);
        }
        let entry = self.turn(sid, id).await?.ok_or(Error::Stale)?;
        require_author(&entry, &self.owner)?;
        let turn = extract_preserved_turn(&entry, id, &sid.0, &self.owner.machine.0)?;
        if !turn.has_preserved() || !turn.prose.is_empty() {
            validate_prompt(&turn.prose)?;
        }
        Ok((self.bind_edit_media(sid, turn).await?, entry))
    }

    async fn check_replacement(
        &self,
        sid: &SessionId,
        expected_original_id: &str,
        replacement_id: &str,
        expected_prose: &str,
        expected_fingerprint: Option<&str>,
    ) -> Result<Option<bool>, Error> {
        let Some(entry) = self.turn(sid, replacement_id).await? else {
            return Ok(None);
        };
        require_author(&entry, &self.owner)?;
        let parsed = extract_preserved_turn(&entry, replacement_id, &sid.0, &self.owner.machine.0)
            .map_err(|_| Error::Unconfirmed)?;
        if parsed.has_preserved() && expected_fingerprint.is_none() {
            // Never deduplicate or confirm a rich replacement without a
            // fingerprint covering its preserved attachments and quotes.
            return Err(Error::Unconfirmed);
        }
        let parsed = self
            .bind_edit_media(sid, parsed)
            .await
            .map_err(|error| match error {
                Error::Unauthorized | Error::Closed => error,
                _ => Error::Unconfirmed,
            })?;
        let actual_fp = parsed.fingerprint(&self.owner, sid, expected_original_id);
        let fp_ok = expected_fingerprint.is_none_or(|expected| expected == actual_fp);
        if parsed.prose != expected_prose || !fp_ok {
            return Ok(Some(false));
        }
        let meta = self.session(sid)?;
        verify_local_session(&meta)?;
        if !dispatch_confirmed(&meta, &entry, replacement_id) {
            return Err(Error::Unconfirmed);
        }
        Ok(Some(true))
    }

    pub(super) async fn rewrite(&self, data: Value) -> Result<Value, Error> {
        let req: RewriteRequest = parse(data)?;
        validate_request(&req)?;
        if !lody_ports::is_local_workspace_id(&self.owner.ws.0) {
            return Err(Error::Unauthorized);
        }
        match req {
            RewriteRequest::PrepareEdit {
                session_id,
                expected_user_turn_id,
            } => {
                let (original, entry) = self
                    .original_for_edit(&session_id, &expected_user_turn_id)
                    .await?;
                let replacement = replacement_id(
                    &self.owner,
                    &session_id,
                    &expected_user_turn_id,
                    Uuid::new_v4(),
                );
                let fingerprint =
                    original.fingerprint(&self.owner, &session_id, &expected_user_turn_id);
                wire(json!({
                    "op": "prepareEdit",
                    "sourceVersion": source_version(&entry, &expected_user_turn_id)?,
                    "sessionId": session_id.0,
                    "expectedUserTurnId": expected_user_turn_id,
                    "replacementUserTurnId": replacement,
                    "prompt": original.prose,
                    "fingerprint": fingerprint,
                    "preserved": original.redacted_summary(),
                }))
            }
            RewriteRequest::EditAndResend {
                session_id,
                expected_user_turn_id,
                replacement_user_turn_id,
                prompt,
                expected_version,
                expected_fingerprint,
            } => {
                verify_local_session(&self.session(&session_id)?)?;
                verify_replacement(
                    &self.owner,
                    &session_id,
                    &expected_user_turn_id,
                    &replacement_user_turn_id,
                )?;
                let clean_prompt = validate_prompt(&prompt)?;
                let prior = self
                    .check_replacement(
                        &session_id,
                        &expected_user_turn_id,
                        &replacement_user_turn_id,
                        clean_prompt,
                        expected_fingerprint.as_deref(),
                    )
                    .await?;
                if prior == Some(false) {
                    return Err(Error::Stale);
                }
                let mut deduplicated = prior.is_some();
                if prior.is_none() {
                    let (original, observed) = self
                        .original_for_edit(&session_id, &expected_user_turn_id)
                        .await?;
                    let original_fp =
                        original.fingerprint(&self.owner, &session_id, &expected_user_turn_id);
                    if let Some(expected_fp) = expected_fingerprint.as_deref() {
                        if expected_fp != original_fp {
                            return Err(Error::Stale);
                        }
                    } else if original.has_preserved() {
                        return Err(Error::InvalidRequest);
                    }
                    if original.prose.trim() == clean_prompt {
                        return Err(Error::InvalidRequest);
                    }
                    // The preserved fingerprint intentionally ignores prose,
                    // since a readback has the new body. Compare the original
                    // message revision separately before replacing anything.
                    if let Some(version) = expected_version {
                        if source_version(&observed, &expected_user_turn_id)? != version {
                            return Err(Error::Stale);
                        }
                    } else if original.has_preserved() {
                        return Err(Error::InvalidRequest);
                    }
                    let runtime = self
                        .server
                        .agent_subsystem
                        .active_runtime()
                        .ok_or(Error::Busy)?;
                    let caller = self.caller();
                    let owner = self.owner.clone();
                    let params = build_edit_params(
                        &session_id,
                        &expected_user_turn_id,
                        &replacement_user_turn_id,
                        &owner.user.0,
                        &self.server.ports.clock.now_iso_utc(),
                        clean_prompt,
                        &original,
                    )?;
                    let response = tokio::task::spawn_blocking(move || {
                        runtime.edit_local_roost(
                            &caller,
                            &owner.machine,
                            &owner.ws,
                            &observed,
                            params,
                        )
                    })
                    .await
                    .map_err(|_| Error::Unconfirmed)?
                    .map_err(port)?;
                    self.verify().await?;
                    self.session(&session_id)?;
                    deduplicated =
                        map_edit_response(&response, &session_id.0, &replacement_user_turn_id)?;
                    // Validate the winning turn and dispatch, even when
                    // another window completed this replacement first.
                    match self
                        .check_replacement(
                            &session_id,
                            &expected_user_turn_id,
                            &replacement_user_turn_id,
                            clean_prompt,
                            Some(&original_fp),
                        )
                        .await
                        .map_err(|err| match err {
                            Error::Closed | Error::Unauthorized => err,
                            _ => Error::Unconfirmed,
                        })? {
                        Some(true) => {}
                        Some(false) => return Err(Error::Stale),
                        None => return Err(Error::Unconfirmed),
                    }
                }
                wire(json!({
                    "op": "editAndResend",
                    "sessionId": session_id.0,
                    "replacementUserTurnId": replacement_user_turn_id,
                    "accepted": true,
                    "deduplicated": deduplicated,
                }))
            }
            RewriteRequest::CheckEdit {
                session_id,
                expected_user_turn_id,
                replacement_user_turn_id,
                expected_prompt,
                expected_fingerprint,
            } => {
                verify_replacement(
                    &self.owner,
                    &session_id,
                    &expected_user_turn_id,
                    &replacement_user_turn_id,
                )?;
                let result = self
                    .check_replacement(
                        &session_id,
                        &expected_user_turn_id,
                        &replacement_user_turn_id,
                        validate_prompt(&expected_prompt)?,
                        expected_fingerprint.as_deref(),
                    )
                    .await?;
                wire(json!({
                    "op": "checkEdit",
                    "sessionId": session_id.0,
                    "replacementUserTurnId": replacement_user_turn_id,
                    "present": result.is_some(),
                    "matchesPrompt": result,
                }))
            }
        }
    }
}

#[cfg(test)]
#[path = "rewrite_tests.rs"]
mod tests;
