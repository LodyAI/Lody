//! Extracts allowlisted, UI-safe structured blocks from a single authorized
//! history entry and paginates them within a strict JSON-escaped byte budget.
//!
//! Raw tool inputs/outputs, permission tokens, option payloads, metadata blobs,
//! file paths, and URLs are never serialized to the renderer.

use std::collections::BTreeMap;

use lody_app::history_query::entry_business_id;
use lody_app_protocol::next::{Error, MESSAGE_BYTES, Revision, SessionId, encoded_len};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{Host, data, message, wire};

const CURSOR_PREFIX: &str = "b1";
const MAX_CURSOR_LEN: usize = 64;
const MAX_ID_BYTES: usize = 256;
const MAX_LIMIT: u16 = 128;
const DEFAULT_LIMIT: u16 = 32;
const MIN_PAGE_BYTES: u32 = 256;
const DEFAULT_PAGE_BYTES: u32 = 32 * 1024;
const PAGE_ENVELOPE_HEADROOM: u32 = 2048;
const MAX_PAGE_BYTES: u32 = MESSAGE_BYTES.saturating_sub(PAGE_ENVELOPE_HEADROOM);
const MIN_PARTIAL_TEXT_BYTES: usize = 128;
const MAX_EXTRACTED_BLOCKS: usize = 4_096;
const MAX_SCALAR_BYTES: usize = 64;
const MAX_NAME_BYTES: usize = 128;
const MAX_TITLE_BYTES: usize = 512;
const MAX_SUMMARY_TARGETS: usize = 5;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BlocksRequest {
    session_id: SessionId,
    id: String,
    version: Revision,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    limit: Option<u16>,
    #[serde(default)]
    bytes: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct BlocksPage {
    id: String,
    version: Revision,
    items: Vec<Block>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

/// Closed, allowlisted block representation safe to send to a UI renderer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Block {
    Markdown {
        text: String,
        truncated: bool,
    },
    Thought {
        text: String,
        truncated: bool,
    },
    ToolCall {
        id: String,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        #[serde(rename = "toolKind", skip_serializing_if = "Option::is_none")]
        tool_kind: Option<String>,
        #[serde(rename = "toolName", skip_serializing_if = "Option::is_none")]
        tool_name: Option<String>,
    },
    Permission {
        id: String,
        #[serde(rename = "toolCallId", skip_serializing_if = "Option::is_none")]
        tool_call_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
    },
    Media {
        #[serde(rename = "mediaKind")]
        media_kind: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
}

enum RawBlock {
    Markdown(String),
    Thought(String),
    Fixed(Block),
}

struct ParsedCursor {
    tag: String,
    block_idx: usize,
    byte_offset: usize,
}

impl Host {
    /// Point-query one authorized entry (Roost or hinted read-only legacy Loro)
    /// and return a bounded page of safe allowlisted blocks.
    pub(super) async fn blocks(&self, payload: Value) -> Result<Value, Error> {
        let req: BlocksRequest = data(payload)?;
        validate_request(&req)?;
        self.verify().await?;
        let (backend, entry) = self
            .read_blocks_entry(&req.session_id, &req.id, req.version)
            .await?;
        let entry = entry.ok_or(Error::Stale)?;
        let page = extract_blocks_page(&entry, &req)?;
        self.verify().await?;
        self.recheck_blocks_backend(&req.session_id, backend)?;
        wire(page)
    }
}

fn validate_request(req: &BlocksRequest) -> Result<(u16, u32, Option<ParsedCursor>), Error> {
    if req.id.is_empty() || req.id.trim() != req.id || req.id.len() > MAX_ID_BYTES {
        return Err(Error::InvalidRequest);
    }
    let limit = match req.limit {
        Some(0) => return Err(Error::InvalidRequest),
        Some(n) if n > MAX_LIMIT => return Err(Error::InvalidRequest),
        Some(n) => n,
        None => DEFAULT_LIMIT,
    };
    let budget = match req.bytes {
        Some(b) if b < MIN_PAGE_BYTES => return Err(Error::BudgetTooSmall),
        Some(b) => b.min(MAX_PAGE_BYTES),
        None => DEFAULT_PAGE_BYTES.min(MAX_PAGE_BYTES),
    };
    let cursor = match req.cursor.as_deref() {
        Some(raw) => Some(parse_cursor(raw)?),
        None => None,
    };
    Ok((limit, budget, cursor))
}

fn extract_blocks_page(entry: &Value, req: &BlocksRequest) -> Result<BlocksPage, Error> {
    let (limit, budget, cursor) = validate_request(req)?;
    let projected = message::project(entry)
        .into_iter()
        .find(|row| row.id.0 == req.id)
        .ok_or(Error::InvalidRequest)?;
    if projected.version != req.version {
        return Err(Error::Stale);
    }

    let tag = cursor_tag(&req.session_id, &req.id, req.version);
    let blocks = extract_blocks(entry, &req.id)?;
    let (mut idx, mut offset) = match cursor {
        Some(parsed) => {
            if parsed.tag != tag {
                return Err(Error::Stale);
            }
            let target = blocks.get(parsed.block_idx).ok_or(Error::InvalidRequest)?;
            validate_cursor_offset(target, parsed.byte_offset)?;
            (parsed.block_idx, parsed.byte_offset)
        }
        None => (0, 0),
    };

    let worst_cursor = encode_cursor(&tag, blocks.len(), usize::MAX);
    let mut page = BlocksPage {
        id: req.id.clone(),
        version: req.version,
        items: Vec::new(),
        next_cursor: None,
    };

    while idx < blocks.len() {
        if page.items.len() >= usize::from(limit) {
            page.next_cursor = Some(encode_cursor(&tag, idx, offset));
            break;
        }
        let had_items = !page.items.is_empty();
        let Some(raw) = blocks.get(idx) else {
            break;
        };
        match raw {
            RawBlock::Markdown(full) | RawBlock::Thought(full) => {
                let is_thought = matches!(raw, RawBlock::Thought(_));
                let rest = full.get(offset..).ok_or(Error::InvalidRequest)?;
                if rest.is_empty() {
                    return Err(Error::InvalidRequest);
                }
                page.next_cursor = Some(worst_cursor.clone());
                // Reserve with `truncated: false` (5 bytes vs 4 for `true`).
                page.items
                    .push(make_text_block(is_thought, String::new(), false));
                let base_bytes = match encoded_len(&page, budget) {
                    Ok(n) => n,
                    Err(Error::BudgetTooSmall) if had_items => {
                        page.items.pop();
                        page.next_cursor = Some(encode_cursor(&tag, idx, offset));
                        break;
                    }
                    Err(e) => return Err(e),
                };
                let avail = budget.saturating_sub(base_bytes) as usize;
                let (chunk, next_off) = take_escaped_prefix(rest, avail);
                let new_offset = offset.checked_add(next_off).ok_or(Error::InvalidRequest)?;
                let truncated = new_offset < full.len();
                if next_off == 0 || (had_items && truncated && avail < MIN_PARTIAL_TEXT_BYTES) {
                    page.items.pop();
                    if !had_items {
                        return Err(Error::BudgetTooSmall);
                    }
                    page.next_cursor = Some(encode_cursor(&tag, idx, offset));
                    break;
                }
                if let Some(slot) = page.items.last_mut() {
                    *slot = make_text_block(is_thought, chunk, truncated);
                }
                if truncated {
                    page.next_cursor = Some(encode_cursor(&tag, idx, new_offset));
                    break;
                }
                page.next_cursor = None;
                idx = idx.saturating_add(1);
                offset = 0;
            }
            RawBlock::Fixed(block) => {
                page.items.push(block.clone());
                page.next_cursor = if idx.saturating_add(1) < blocks.len() {
                    Some(worst_cursor.clone())
                } else {
                    None
                };
                if let Err(e) = encoded_len(&page, budget) {
                    page.items.pop();
                    if e == Error::BudgetTooSmall && had_items {
                        page.next_cursor = Some(encode_cursor(&tag, idx, 0));
                        break;
                    }
                    return Err(e);
                }
                page.next_cursor = None;
                idx = idx.saturating_add(1);
                offset = 0;
            }
        }
    }

    encoded_len(&page, budget)?;
    Ok(page)
}

fn make_text_block(is_thought: bool, text: String, truncated: bool) -> Block {
    if is_thought {
        Block::Thought { text, truncated }
    } else {
        Block::Markdown { text, truncated }
    }
}

fn validate_cursor_offset(block: &RawBlock, offset: usize) -> Result<(), Error> {
    match block {
        RawBlock::Markdown(text) | RawBlock::Thought(text) => {
            if offset >= text.len() || text.get(offset..).is_none() {
                return Err(Error::InvalidRequest);
            }
            Ok(())
        }
        RawBlock::Fixed(_) => {
            if offset != 0 {
                return Err(Error::InvalidRequest);
            }
            Ok(())
        }
    }
}

fn extract_blocks(entry: &Value, req_id: &str) -> Result<Vec<RawBlock>, Error> {
    let Some(base_id) = entry_business_id(entry) else {
        return Err(Error::InvalidRequest);
    };
    let mut out = Vec::new();
    match entry.get("role").and_then(Value::as_str) {
        Some("user") => {
            if req_id != base_id {
                return Err(Error::InvalidRequest);
            }
            extract_standard_entry(entry, "user", &mut out)?;
        }
        Some(role @ ("assistant" | "system")) => {
            if req_id != base_id {
                return Err(Error::InvalidRequest);
            }
            extract_standard_entry(entry, role, &mut out)?;
        }
        None => {
            if req_id == base_id {
                if let Some(prompt) = non_empty_trimmed(entry.get("userPrompt")) {
                    push_block(&mut out, RawBlock::Markdown(prompt.to_owned()))?;
                }
            } else if req_id == format!("assistant:{base_id}") {
                extract_legacy_assistant_entry(entry, &mut out)?;
            } else {
                return Err(Error::InvalidRequest);
            }
        }
        _ => return Err(Error::InvalidRequest),
    }
    Ok(out)
}

fn extract_standard_entry(entry: &Value, role: &str, out: &mut Vec<RawBlock>) -> Result<(), Error> {
    let items = entry
        .get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for item in items {
        extract_standard_item(role, item, out)?;
    }
    if out.is_empty()
        && role == "user"
        && let Some(prompt) = non_empty_trimmed(entry.pointer("/inputConfig/prompt"))
    {
        push_block(out, RawBlock::Markdown(prompt.to_owned()))?;
    }
    Ok(())
}

fn extract_standard_item(role: &str, item: &Value, out: &mut Vec<RawBlock>) -> Result<(), Error> {
    let Some(item_type) = item.get("type").and_then(Value::as_str) else {
        return Ok(());
    };
    if role == "system" {
        match item_type {
            "operation_completion" => {
                if let Some(summary) = format_operation_completion_summary(item) {
                    push_block(out, RawBlock::Markdown(summary))?;
                }
            }
            "system_notice" => {
                if let Some(text) = format_system_notice(item) {
                    push_block(out, RawBlock::Markdown(text.to_owned()))?;
                }
            }
            _ => {}
        }
        return Ok(());
    }
    match item_type {
        "text" => {
            if let Some(text) = non_empty_trimmed(item.get("text")) {
                push_block(out, RawBlock::Markdown(text.to_owned()))?;
            }
        }
        "thought" | "reasoning" | "thinking" => {
            if let Some(text) = non_empty_trimmed(item.get("text")) {
                push_block(out, RawBlock::Thought(text.to_owned()))?;
            }
        }
        "tool_call" => {
            if let Some(block) = extract_standard_tool_call(item) {
                push_block(out, RawBlock::Fixed(block))?;
            }
            if let Some(pr) = item.get("permissionRequest").filter(|v| v.is_object())
                && let Some(block) = extract_permission(pr, item.get("toolCallId"))
            {
                push_block(out, RawBlock::Fixed(block))?;
            }
        }
        "permission_request" => {
            if let Some(block) = extract_permission(item, None) {
                push_block(out, RawBlock::Fixed(block))?;
            }
        }
        "image" => {
            push_block(
                out,
                RawBlock::Fixed(extract_media("image", item.get("name"))),
            )?;
        }
        "image_group" => {
            if let Some(images) = item.get("images").and_then(Value::as_array) {
                for img in images {
                    push_block(
                        out,
                        RawBlock::Fixed(extract_media("image", img.get("name"))),
                    )?;
                }
            }
        }
        "file" => {
            push_block(
                out,
                RawBlock::Fixed(extract_media(
                    "file",
                    item.get("fileName").or_else(|| item.get("name")),
                )),
            )?;
        }
        "operation_completion" => {
            if let Some(summary) = format_operation_completion_summary(item) {
                push_block(out, RawBlock::Markdown(summary))?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn extract_legacy_assistant_entry(entry: &Value, out: &mut Vec<RawBlock>) -> Result<(), Error> {
    let Some(blocks) = entry.get("assistantBlocks").and_then(Value::as_array) else {
        return Ok(());
    };
    for block in blocks {
        let Some(kind) = block.get("kind").and_then(Value::as_str) else {
            continue;
        };
        match kind {
            "text" => {
                if let Some(text) = non_empty_trimmed(block.get("text")) {
                    push_block(out, RawBlock::Markdown(text.to_owned()))?;
                }
            }
            "tool_call" => {
                let id =
                    bounded_trimmed(block.get("tool_call_id"), MAX_ID_BYTES).unwrap_or_default();
                let title =
                    bounded_trimmed(block.get("title"), MAX_TITLE_BYTES).unwrap_or_default();
                if id.is_empty() && title.is_empty() {
                    continue;
                }
                push_block(
                    out,
                    RawBlock::Fixed(Block::ToolCall {
                        id,
                        title,
                        status: bounded_trimmed(block.get("status"), MAX_SCALAR_BYTES),
                        tool_kind: bounded_trimmed(block.get("tool_kind"), MAX_SCALAR_BYTES),
                        tool_name: bounded_trimmed(block.get("tool_name"), MAX_NAME_BYTES),
                    }),
                )?;
            }
            "permission_request" => {
                let id = bounded_trimmed(block.get("request_id"), MAX_ID_BYTES).unwrap_or_default();
                let tool_call_id = bounded_trimmed(block.get("tool_call_id"), MAX_ID_BYTES);
                if id.is_empty() && tool_call_id.is_none() {
                    continue;
                }
                let resolved = block
                    .get("resolved_option_id")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                push_block(
                    out,
                    RawBlock::Fixed(Block::Permission {
                        id,
                        tool_call_id,
                        status: Some(if resolved { "resolved" } else { "pending" }.to_owned()),
                        title: None,
                    }),
                )?;
            }
            _ => {}
        }
    }
    Ok(())
}

fn extract_standard_tool_call(item: &Value) -> Option<Block> {
    let id = bounded_trimmed(item.get("toolCallId"), MAX_ID_BYTES).unwrap_or_default();
    let title = bounded_trimmed(item.get("title"), MAX_TITLE_BYTES).unwrap_or_default();
    if id.is_empty() && title.is_empty() {
        return None;
    }
    Some(Block::ToolCall {
        id,
        title,
        status: bounded_trimmed(item.get("status"), MAX_SCALAR_BYTES),
        tool_kind: bounded_trimmed(
            item.get("kind").or_else(|| item.get("toolKind")),
            MAX_SCALAR_BYTES,
        ),
        tool_name: bounded_trimmed(item.get("toolName"), MAX_NAME_BYTES),
    })
}

fn extract_permission(item: &Value, fallback_tool_call_id: Option<&Value>) -> Option<Block> {
    let id = bounded_trimmed(item.get("requestId"), MAX_ID_BYTES).unwrap_or_default();
    let tool_call_id = bounded_trimmed(
        item.get("toolCallId").or(fallback_tool_call_id),
        MAX_ID_BYTES,
    );
    if id.is_empty() && tool_call_id.is_none() {
        return None;
    }
    Some(Block::Permission {
        id,
        tool_call_id,
        status: permission_status(item.get("outcome")),
        title: bounded_trimmed(item.get("title"), MAX_TITLE_BYTES),
    })
}

/// Collapse permission outcomes to closed status labels without leaking option IDs or tokens.
fn permission_status(outcome: Option<&Value>) -> Option<String> {
    let label = match outcome {
        None | Some(Value::Null) => "pending",
        Some(Value::Object(map)) => match map.get("outcome").and_then(Value::as_str) {
            Some("selected") => "resolved",
            Some("cancelled" | "canceled") => "cancelled",
            Some("denied" | "rejected") => "denied",
            Some("pending") => "pending",
            Some(_) => "resolved",
            None => "pending",
        },
        Some(Value::String(s)) => match s.trim() {
            "selected" | "resolved" => "resolved",
            "cancelled" | "canceled" => "cancelled",
            "denied" | "rejected" => "denied",
            "pending" => "pending",
            _ => return None,
        },
        Some(_) => return None,
    };
    Some(label.to_owned())
}

fn extract_media(media_kind: &str, name: Option<&Value>) -> Block {
    Block::Media {
        media_kind: media_kind.to_owned(),
        name: bounded_trimmed(name, MAX_NAME_BYTES),
    }
}

fn push_block(out: &mut Vec<RawBlock>, block: RawBlock) -> Result<(), Error> {
    if out.len() >= MAX_EXTRACTED_BLOCKS {
        return Err(Error::BudgetTooSmall);
    }
    out.push(block);
    Ok(())
}

fn cursor_tag(session_id: &SessionId, id: &str, version: Revision) -> String {
    let mut hasher = Sha256::new();
    hasher.update(session_id.0.as_bytes());
    hasher.update([0]);
    hasher.update(id.as_bytes());
    hasher.update([0]);
    hasher.update(version.0.to_le_bytes());
    let digest = hasher.finalize();
    hex::encode(&digest[..4])
}

fn encode_cursor(tag: &str, block_idx: usize, byte_offset: usize) -> String {
    format!("{CURSOR_PREFIX}:{tag}:{block_idx}:{byte_offset}")
}

fn parse_cursor(raw: &str) -> Result<ParsedCursor, Error> {
    if raw.is_empty() || raw.len() > MAX_CURSOR_LEN || !raw.is_ascii() {
        return Err(Error::InvalidRequest);
    }
    let mut parts = raw.split(':');
    let prefix = parts.next().ok_or(Error::InvalidRequest)?;
    let tag = parts.next().ok_or(Error::InvalidRequest)?;
    let block_raw = parts.next().ok_or(Error::InvalidRequest)?;
    let offset_raw = parts.next().ok_or(Error::InvalidRequest)?;
    if parts.next().is_some()
        || prefix != CURSOR_PREFIX
        || tag.len() != 8
        || !tag
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(Error::InvalidRequest);
    }
    Ok(ParsedCursor {
        tag: tag.to_owned(),
        block_idx: parse_canonical_usize(block_raw)?,
        byte_offset: parse_canonical_usize(offset_raw)?,
    })
}

fn parse_canonical_usize(raw: &str) -> Result<usize, Error> {
    if raw.is_empty()
        || (raw.len() > 1 && raw.starts_with('0'))
        || !raw.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(Error::InvalidRequest);
    }
    raw.parse::<usize>().map_err(|_| Error::InvalidRequest)
}

fn take_escaped_prefix(text: &str, max_escaped_bytes: usize) -> (String, usize) {
    let mut out = String::new();
    let mut escaped = 0usize;
    let mut raw_len = 0usize;
    for ch in text.chars() {
        let Some(next) = escaped.checked_add(json_escaped_char_len(ch)) else {
            break;
        };
        if next > max_escaped_bytes {
            break;
        }
        escaped = next;
        raw_len = raw_len.saturating_add(ch.len_utf8());
        out.push(ch);
    }
    (out, raw_len)
}

fn format_system_notice(item: &Value) -> Option<&str> {
    if let Some(text) = non_empty_trimmed(item.get("text")) {
        return Some(text);
    }
    // Never serialize `meta` (it may carry internal session/ACP receipts).
    match item.get("name").and_then(Value::as_str) {
        Some("agent_switched") => Some("[agent switched]"),
        _ => None,
    }
}

fn format_operation_completion_summary(item: &Value) -> Option<String> {
    let op_id = non_empty_trimmed(item.get("operationId"))?;
    let op_kind = non_empty_trimmed(item.get("operationKind")).unwrap_or("operation");
    let completion = item.get("completion")?;
    let comp_type = non_empty_trimmed(completion.get("type")).unwrap_or("completed");
    let items = completion
        .get("items")
        .or_else(|| completion.pointer("/value/items"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut targets = Vec::new();
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for entry in items {
        if targets.len() < MAX_SUMMARY_TARGETS
            && let Some(sid) = non_empty_trimmed(entry.pointer("/target/sessionId"))
        {
            match non_empty_trimmed(entry.get("label")) {
                Some(label) => targets.push(format!("{label}({sid})")),
                None => targets.push(sid.to_string()),
            }
        }
        if let Some(status) = non_empty_trimmed(entry.get("status")) {
            *counts.entry(status).or_insert(0) += 1;
        }
    }

    let counts_suffix = if counts.is_empty() {
        String::new()
    } else {
        let joined: Vec<String> = counts
            .into_iter()
            .map(|(status, count)| format!("{count} {status}"))
            .collect();
        format!(" ({})", joined.join(", "))
    };
    let targets_suffix = if targets.is_empty() {
        String::new()
    } else {
        let more = if items.len() > targets.len() {
            format!(", +{} more", items.len() - targets.len())
        } else {
            String::new()
        };
        format!("; targets: {}{more}", targets.join(", "))
    };
    Some(format!(
        "[operation_completion {op_id} ({op_kind}): {comp_type}{counts_suffix}{targets_suffix}]"
    ))
}

fn non_empty_trimmed(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn bounded_trimmed(value: Option<&Value>, max_bytes: usize) -> Option<String> {
    let trimmed = non_empty_trimmed(value)?;
    if trimmed.len() <= max_bytes {
        return Some(trimmed.to_owned());
    }
    let mut out = String::new();
    for ch in trimmed.chars() {
        if out.len().saturating_add(ch.len_utf8()) > max_bytes {
            break;
        }
        out.push(ch);
    }
    if out.is_empty() { None } else { Some(out) }
}

/// Exact JSON string byte width for one UTF-8 scalar, matching `serde_json`'s ESCAPE table.
fn json_escaped_char_len(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\x08' | '\x0c' | '\n' | '\r' | '\t' => 2,
        '\x00'..='\x1f' => 6,
        _ => ch.len_utf8(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn req_for(entry: &Value, id: &str) -> BlocksRequest {
        let version = message::project(entry)
            .into_iter()
            .find(|row| row.id.0 == id)
            .expect("projected row")
            .version;
        BlocksRequest {
            session_id: SessionId("sess-1".to_owned()),
            id: id.to_owned(),
            version,
            cursor: None,
            limit: None,
            bytes: None,
        }
    }

    #[test]
    fn extracts_standard_blocks_and_strips_sensitive_fields() {
        let entry = json!({
            "id": "a-1",
            "role": "assistant",
            "userTurnId": "u-1",
            "items": [
                {
                    "type": "thought",
                    "text": "Plan step 1",
                    "nativeTurnId": "secret-native-turn",
                    "messageId": "internal-msg-id"
                },
                { "type": "reasoning", "text": "Verify input" },
                { "type": "text", "text": "# Result\n\nDone." },
                {
                    "type": "tool_call",
                    "toolCallId": "tc-1",
                    "title": "Read config",
                    "status": "completed",
                    "kind": "read",
                    "toolName": "read_file",
                    "rawInput": { "apiKey": "sk-secret-value" },
                    "rawOutput": "TOKEN=raw-secret-output",
                    "content": [{ "text": "secret-content" }],
                    "_meta": { "internal": "meta-secret" },
                    "locations": [{ "path": "/etc/passwd" }],
                    "permissionRequest": {
                        "requestId": "pr-1",
                        "title": "Allow read",
                        "permissionToken": "perm-secret-token",
                        "outcome": { "outcome": "selected", "optionId": "allow-once-secret" }
                    }
                },
                {
                    "type": "permission_request",
                    "requestId": "pr-2",
                    "toolCallId": "tc-2",
                    "options": [{ "optionId": "opt-secret", "name": "Always" }]
                },
                {
                    "type": "image",
                    "name": "diagram.png",
                    "url": "https://example.com/private?sig=secret"
                },
                {
                    "type": "file",
                    "fileName": "report.pdf",
                    "fileId": "file-secret-id",
                    "sha256": "deadbeef",
                    "sourcePath": "/Users/alice/private/report.pdf"
                }
            ]
        });

        let page = extract_blocks_page(&entry, &req_for(&entry, "a-1")).expect("blocks page");
        assert!(page.next_cursor.is_none());
        assert_eq!(
            page.items,
            vec![
                Block::Thought {
                    text: "Plan step 1".to_owned(),
                    truncated: false,
                },
                Block::Thought {
                    text: "Verify input".to_owned(),
                    truncated: false,
                },
                Block::Markdown {
                    text: "# Result\n\nDone.".to_owned(),
                    truncated: false,
                },
                Block::ToolCall {
                    id: "tc-1".to_owned(),
                    title: "Read config".to_owned(),
                    status: Some("completed".to_owned()),
                    tool_kind: Some("read".to_owned()),
                    tool_name: Some("read_file".to_owned()),
                },
                Block::Permission {
                    id: "pr-1".to_owned(),
                    tool_call_id: Some("tc-1".to_owned()),
                    status: Some("resolved".to_owned()),
                    title: Some("Allow read".to_owned()),
                },
                Block::Permission {
                    id: "pr-2".to_owned(),
                    tool_call_id: Some("tc-2".to_owned()),
                    status: Some("pending".to_owned()),
                    title: None,
                },
                Block::Media {
                    media_kind: "image".to_owned(),
                    name: Some("diagram.png".to_owned()),
                },
                Block::Media {
                    media_kind: "file".to_owned(),
                    name: Some("report.pdf".to_owned()),
                },
            ]
        );

        let serialized = serde_json::to_string(&page).expect("serialize");
        for forbidden in [
            "sk-secret-value",
            "raw-secret-output",
            "secret-content",
            "meta-secret",
            "/etc/passwd",
            "perm-secret-token",
            "allow-once-secret",
            "opt-secret",
            "secret-native-turn",
            "internal-msg-id",
            "https://example.com",
            "file-secret-id",
            "deadbeef",
            "/Users/alice/private",
            "rawInput",
            "rawOutput",
            "sourcePath",
            "optionId",
        ] {
            assert!(!serialized.contains(forbidden), "leaked {forbidden}");
        }
        assert!(encoded_len(&page, MESSAGE_BYTES).is_ok());
    }

    #[test]
    fn extracts_legacy_compact_blocks_without_raw_payloads() {
        let entry = json!({
            "id": "turn-9",
            "lodyTurnId": "turn-9",
            "userPrompt": "Run check",
            "assistantBlocks": [
                { "kind": "text", "text": "Checking now." },
                {
                    "kind": "tool_call",
                    "tool_call_id": "tc-9",
                    "title": "cargo check",
                    "status": "completed",
                    "tool_kind": "execute",
                    "tool_name": "exec_command",
                    "raw_input": { "secret": "hidden" },
                    "raw_output": "secret-stdout",
                    "meta": { "token": "hidden-token" }
                },
                {
                    "kind": "permission_request",
                    "request_id": "pr-9",
                    "tool_call_id": "tc-9",
                    "resolved_option_id": "allow-secret"
                }
            ]
        });

        let user_page = extract_blocks_page(&entry, &req_for(&entry, "turn-9")).expect("user page");
        assert_eq!(
            user_page.items,
            vec![Block::Markdown {
                text: "Run check".to_owned(),
                truncated: false,
            }]
        );

        let assistant_page = extract_blocks_page(&entry, &req_for(&entry, "assistant:turn-9"))
            .expect("assistant page");
        assert_eq!(
            assistant_page.items,
            vec![
                Block::Markdown {
                    text: "Checking now.".to_owned(),
                    truncated: false,
                },
                Block::ToolCall {
                    id: "tc-9".to_owned(),
                    title: "cargo check".to_owned(),
                    status: Some("completed".to_owned()),
                    tool_kind: Some("execute".to_owned()),
                    tool_name: Some("exec_command".to_owned()),
                },
                Block::Permission {
                    id: "pr-9".to_owned(),
                    tool_call_id: Some("tc-9".to_owned()),
                    status: Some("resolved".to_owned()),
                    title: None,
                },
            ]
        );
        let serialized = serde_json::to_string(&assistant_page).expect("serialize");
        assert!(!serialized.contains("hidden"));
        assert!(!serialized.contains("secret-stdout"));
        assert!(!serialized.contains("allow-secret"));
    }

    #[test]
    fn paginates_large_utf8_and_escaped_text_within_budget() {
        let mut full = String::new();
        for idx in 0..80 {
            full.push_str(&format!("段{idx}\"\\\n😀 "));
        }
        let entry = json!({
            "id": "a-big",
            "role": "assistant",
            "items": [
                { "type": "text", "text": full.clone() },
                { "type": "tool_call", "toolCallId": "tc-end", "title": "Finish", "status": "completed" }
            ]
        });
        let base = req_for(&entry, "a-big");
        let budget = 320u32;
        let mut cursor = None;
        let mut collected = String::new();
        let mut saw_tool = false;
        let mut pages = 0usize;
        loop {
            let req = BlocksRequest {
                session_id: base.session_id.clone(),
                id: base.id.clone(),
                version: base.version,
                cursor,
                limit: Some(10),
                bytes: Some(budget),
            };
            let page = extract_blocks_page(&entry, &req).expect("page");
            assert!(encoded_len(&page, budget).is_ok());
            pages += 1;
            assert!(pages < 64, "pagination failed to terminate");
            for item in page.items {
                match item {
                    Block::Markdown { text, .. } => collected.push_str(&text),
                    Block::ToolCall { id, .. } => {
                        assert_eq!(id, "tc-end");
                        saw_tool = true;
                    }
                    other => panic!("unexpected block: {other:?}"),
                }
            }
            cursor = page.next_cursor;
            if cursor.is_none() {
                break;
            }
        }
        assert!(pages > 2);
        assert_eq!(collected, full.trim());
        assert!(saw_tool);
    }

    #[test]
    fn rejects_stale_version_and_invalid_cursors() {
        let entry = json!({
            "id": "a-2",
            "role": "assistant",
            "items": [{ "type": "text", "text": "你😀好" }]
        });
        let base = req_for(&entry, "a-2");

        let mut stale = req_for(&entry, "a-2");
        stale.version = Revision(stale.version.0.wrapping_add(1));
        assert_eq!(extract_blocks_page(&entry, &stale), Err(Error::Stale));

        let tag = cursor_tag(&base.session_id, &base.id, base.version);
        let c_leading = format!("b1:{tag}:01:0");
        let c_oob = format!("b1:{tag}:1:0");
        let c_mid_utf8 = format!("b1:{tag}:0:1");
        let c_end = format!("b1:{tag}:0:{}", "你😀好".len());
        // Empty, malformed, wrong tag, out-of-bounds block, mid-UTF8 offset, end offset.
        let bad_cursors = [
            ("", Error::InvalidRequest),
            ("v0:00000000:0:0", Error::InvalidRequest),
            ("b1:00000000:0:0", Error::Stale),
            (c_leading.as_str(), Error::InvalidRequest),
            (c_oob.as_str(), Error::InvalidRequest),
            (c_mid_utf8.as_str(), Error::InvalidRequest),
            (c_end.as_str(), Error::InvalidRequest),
        ];
        for (raw, expected) in bad_cursors {
            let req = BlocksRequest {
                session_id: base.session_id.clone(),
                id: base.id.clone(),
                version: base.version,
                cursor: Some(raw.to_owned()),
                limit: None,
                bytes: None,
            };
            assert_eq!(extract_blocks_page(&entry, &req), Err(expected), "{raw}");
        }

        // Cross-session replay must fail with Stale.
        let mut wrong_session = req_for(&entry, "a-2");
        wrong_session.session_id = SessionId("sess-other".to_owned());
        wrong_session.cursor = Some(encode_cursor(&tag, 0, 0));
        assert_eq!(
            extract_blocks_page(&entry, &wrong_session),
            Err(Error::Stale)
        );
    }

    #[test]
    fn enforces_system_notice_and_limit_bounds() {
        let entry = json!({
            "id": "sys-1",
            "role": "system",
            "items": [
                {
                    "type": "system_notice",
                    "name": "agent_switched",
                    "meta": { "secret": "never-emit" }
                }
            ]
        });
        let page = extract_blocks_page(&entry, &req_for(&entry, "sys-1")).expect("sys page");
        assert_eq!(
            page.items,
            vec![Block::Markdown {
                text: "[agent switched]".to_owned(),
                truncated: false,
            }]
        );
        assert!(
            !serde_json::to_string(&page)
                .expect("json")
                .contains("never-emit")
        );

        let mut zero_limit = req_for(&entry, "sys-1");
        zero_limit.limit = Some(0);
        assert_eq!(
            extract_blocks_page(&entry, &zero_limit),
            Err(Error::InvalidRequest)
        );

        let mut tiny_budget = req_for(&entry, "sys-1");
        tiny_budget.bytes = Some(16);
        assert_eq!(
            extract_blocks_page(&entry, &tiny_budget),
            Err(Error::BudgetTooSmall)
        );
    }

    #[test]
    fn loro_blocks_page_allowlists_and_paginates_without_leaking_raw_fields() {
        let entry = serde_json::json!({
            "id": "loro-a1",
            "role": "assistant",
            "items": [
                { "type": "thinking", "text": "check bounds" },
                {
                    "type": "tool_call",
                    "toolCallId": "tc-1",
                    "title": "Read file",
                    "status": "completed",
                    "kind": "read",
                    "rawInput": { "token": "secret-tok", "path": "/etc/passwd" }
                },
                { "type": "text", "text": "done" }
            ]
        });
        let mut first_req = req_for(&entry, "loro-a1");
        first_req.limit = Some(1);
        let first = extract_blocks_page(&entry, &first_req).expect("first block");
        assert_eq!(first.items.len(), 1);
        assert_eq!(
            first.items[0],
            Block::Thought {
                text: "check bounds".to_owned(),
                truncated: false,
            }
        );
        let cursor = first.next_cursor.clone().expect("next cursor");

        let mut second_req = req_for(&entry, "loro-a1");
        second_req.limit = Some(1);
        second_req.cursor = Some(cursor);
        let second = extract_blocks_page(&entry, &second_req).expect("second block");
        let second_cursor = second.next_cursor.clone().expect("second next cursor");
        assert_eq!(
            second.items,
            vec![Block::ToolCall {
                id: "tc-1".to_owned(),
                title: "Read file".to_owned(),
                status: Some("completed".to_owned()),
                tool_kind: Some("read".to_owned()),
                tool_name: None,
            }]
        );
        let encoded = serde_json::to_string(&second).expect("encode");
        assert!(!encoded.contains("secret-tok"));
        assert!(!encoded.contains("/etc/passwd"));

        let mut third_req = req_for(&entry, "loro-a1");
        third_req.limit = Some(1);
        third_req.cursor = Some(second_cursor);
        let third = extract_blocks_page(&entry, &third_req).expect("third block");
        assert_eq!(third.next_cursor, None);
        assert_eq!(
            third.items,
            vec![Block::Markdown {
                text: "done".to_owned(),
                truncated: false,
            }]
        );

        let mut stale_req = req_for(&entry, "loro-a1");
        stale_req.version = Revision(stale_req.version.0.wrapping_add(1));
        assert_eq!(extract_blocks_page(&entry, &stale_req), Err(Error::Stale));
    }
}
