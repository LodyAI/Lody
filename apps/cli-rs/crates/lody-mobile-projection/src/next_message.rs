//! Projects stored Lody Roost entries and legacy compact records into bounded Next messages.

use std::collections::BTreeMap;

use crate::js_text::js_trim;
use crate::roost_history::entry_business_id;
use lody_app_protocol::next::{Error, Message, Revision, RowDetail, TurnId};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Maximum JSON-escaped length of a projected message body preview or streamed chunk.
pub const MAX_BODY_ESCAPED_BYTES: usize = 32 * 1024;
const MAX_SUMMARY_TARGETS: usize = 5;

/// Hash the complete visible row but keep just the requested UTF-8 window.
/// Separators and media labels participate in offsets and revisions exactly
/// like ordinary text. Only the returned slice is charged to the wire budget.
struct BodyStream {
    hasher: Sha256,
    has_any: bool,
    skip: Option<usize>,
    window: String,
    remaining: usize,
    truncated: bool,
}

impl BodyStream {
    fn begin_part(&mut self) {
        if self.has_any {
            self.push_raw("\n\n");
        }
        self.has_any = true;
    }

    fn push_part(&mut self, part: &str) {
        self.begin_part();
        self.push_raw(part);
    }

    fn push_raw(&mut self, part: &str) {
        self.hasher.update(part.as_bytes());
        if self.truncated {
            return;
        }
        let Some(skip) = self.skip else {
            return;
        };
        let n = skip.min(part.len());
        let Some(rest) = part.get(n..) else {
            // An offset into the middle of a code point cannot be resumed.
            self.skip = None;
            return;
        };
        self.skip = Some(skip - n);
        for ch in rest.chars() {
            let Some(remaining) = self.remaining.checked_sub(json_escaped_char_len(ch)) else {
                self.truncated = true;
                break;
            };
            self.remaining = remaining;
            self.window.push(ch);
        }
    }
}

pub fn project(entry: &Value) -> Vec<Message> {
    project_at(entry, None, 0)
}

/// Project both sides of an old compact turn or just the requested side.
/// A hidden-only entry has no visible message.
fn project_at(entry: &Value, only: Option<&str>, offset: u32) -> Vec<Message> {
    let Some(id) = entry_business_id(entry) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut emit = |id: &str, role: &str, turn: Option<&str>, legacy: bool| {
        if only.is_some_and(|wanted| wanted != id) {
            return;
        }
        let mut hasher = Sha256::new();
        for field in [id, role, turn.unwrap_or_default()] {
            hasher.update(field.as_bytes());
            hasher.update([0]);
        }
        let mut sink = BodyStream {
            hasher,
            has_any: false,
            skip: Some(offset as usize),
            window: String::new(),
            remaining: MAX_BODY_ESCAPED_BYTES - 2,
            truncated: false,
        };
        match (legacy, role) {
            (true, "user") => {
                if let Some(prompt) = non_empty_trimmed(entry.get("userPrompt")) {
                    sink.push_part(prompt);
                }
            }
            (true, _) => stream_legacy_assistant_body(entry, &mut sink),
            (false, _) => stream_standard_body(entry, role, &mut sink),
        }
        if !sink.has_any || sink.skip != Some(0) {
            return;
        }
        let digest = sink.hasher.finalize();
        let mut head = [0u8; 4];
        head.copy_from_slice(digest.get(..4).unwrap_or(&[0; 4]));
        out.push(Message {
            id: TurnId(id.to_owned()),
            version: Revision(u32::from_le_bytes(head)),
            body: sink.window,
            detail: Some(RowDetail::Message {
                role: role.to_owned(),
                turn_id: turn.map(ToOwned::to_owned),
                truncated: sink.truncated,
            }),
        });
    };
    match entry.get("role").and_then(Value::as_str) {
        Some("user") => emit(id, "user", Some(id), false),
        Some(role @ ("assistant" | "system")) => {
            emit(id, role, non_empty_trimmed(entry.get("userTurnId")), false)
        }
        None => {
            emit(id, "user", Some(id), true);
            emit(&format!("assistant:{id}"), "assistant", Some(id), true);
        }
        _ => {}
    }
    out
}

pub fn body_chunk(
    entry: &Value,
    id: &str,
    offset: u32,
    version: Revision,
) -> Result<(String, bool), Error> {
    let row = project_at(entry, Some(id), offset)
        .pop()
        .ok_or(Error::InvalidRequest)?;
    if row.version != version {
        return Err(Error::Stale);
    }
    Ok((
        row.body,
        matches!(
            row.detail,
            Some(RowDetail::Message {
                truncated: true,
                ..
            })
        ),
    ))
}

fn stream_standard_body(entry: &Value, role: &str, sink: &mut BodyStream) {
    let items = entry
        .get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for item in items {
        stream_visible_item(role, item, sink);
    }
    if !sink.has_any
        && role == "user"
        && let Some(prompt) = non_empty_trimmed(entry.pointer("/inputConfig/prompt"))
    {
        sink.push_part(prompt);
    }
}

fn stream_legacy_assistant_body(entry: &Value, sink: &mut BodyStream) {
    let Some(blocks) = entry.get("assistantBlocks").and_then(Value::as_array) else {
        return;
    };
    for block in blocks {
        // Only emit visible text blocks; omit tool calls and permission requests.
        if block.get("kind").and_then(Value::as_str) != Some("text") {
            continue;
        }
        if let Some(text) = non_empty_trimmed(block.get("text")) {
            sink.push_part(text);
        }
    }
}

fn stream_visible_item(role: &str, item: &Value, sink: &mut BodyStream) {
    let Some(item_type) = item.get("type").and_then(Value::as_str) else {
        return;
    };
    if role == "system" {
        match item_type {
            "operation_completion" => {
                if let Some(summary) = format_operation_completion_summary(item) {
                    sink.push_part(&summary);
                }
            }
            "system_notice" => {
                if let Some(text) = format_system_notice(item) {
                    sink.push_part(text);
                }
            }
            _ => {}
        }
        return;
    }
    match item_type {
        "text" => {
            if let Some(text) = non_empty_trimmed(item.get("text")) {
                sink.push_part(text);
            }
        }
        "image" => stream_media_label(
            "image",
            item.get("fileName").or_else(|| item.get("name")),
            sink,
        ),
        "image_group" => {
            if let Some(images) = item.get("images").and_then(Value::as_array) {
                for img in images {
                    stream_media_label("image", img.get("name"), sink);
                }
            }
        }
        "file" | "local_attachment" => stream_media_label(
            "file",
            item.get("fileName").or_else(|| item.get("name")),
            sink,
        ),
        "operation_completion" => {
            if let Some(summary) = format_operation_completion_summary(item) {
                sink.push_part(&summary);
            }
        }
        _ => {}
    }
}

fn stream_media_label(kind: &str, name: Option<&Value>, sink: &mut BodyStream) {
    sink.begin_part();
    sink.push_raw("[");
    sink.push_raw(kind);
    if let Some(n) = non_empty_trimmed(name) {
        sink.push_raw(": ");
        sink.push_raw(n);
    }
    sink.push_raw("]");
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
        .map(js_trim)
        .filter(|s| !s.is_empty())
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
    use lody_app_protocol::next::encoded_len;
    use serde_json::json;

    fn body_chunk(entry: &Value, id: &str, offset: u32) -> Result<(String, bool), Error> {
        let version = project(entry)
            .into_iter()
            .find(|row| row.id.0 == id)
            .ok_or(Error::InvalidRequest)?
            .version;
        super::body_chunk(entry, id, offset, version)
    }

    fn read_all_chunks(entry: &Value, id: &str, start_offset: u32) -> String {
        let mut offset = start_offset;
        let mut out = String::new();
        loop {
            let (chunk, more) = body_chunk(entry, id, offset).expect("body_chunk");
            assert!(
                encoded_len(&chunk, MAX_BODY_ESCAPED_BYTES as u32).is_ok(),
                "chunk exceeded escaped byte budget"
            );
            offset = offset
                .checked_add(u32::try_from(chunk.len()).expect("chunk len u32"))
                .expect("offset overflow");
            out.push_str(&chunk);
            if !more {
                break;
            }
        }
        out
    }

    fn expected_version(id: &str, role: &str, turn_id: Option<&str>, full_body: &str) -> Revision {
        let mut hasher = Sha256::new();
        for part in [
            id.as_bytes(),
            b"\0",
            role.as_bytes(),
            b"\0",
            turn_id.unwrap_or("").as_bytes(),
            b"\0",
            full_body.as_bytes(),
        ] {
            hasher.update(part);
        }
        let digest = hasher.finalize();
        let mut head = [0u8; 4];
        head.copy_from_slice(&digest[..4]);
        Revision(u32::from_le_bytes(head))
    }

    #[test]
    fn projects_standard_user_media_and_ignores_internal_metadata() {
        let entry = json!({
            "id": "u-1",
            "role": "user",
            "timestamp": "2026-12-30T00:00:00.000Z",
            "userPrompt": "ignored because role is present",
            "inputConfig": {
                "prompt": "ignored fallback",
                "mcpServerIds": ["secret-mcp"],
                "agentRoleSnapshot": { "secret": "role" }
            },
            "items": [
                { "type": "text", "text": "Look at these" },
                { "type": "image", "name": "shot.png", "url": "https://internal.invalid/x" },
                {
                    "type": "image_group",
                    "images": [
                        { "name": "a.png" },
                        {}
                    ]
                },
                {
                    "type": "file",
                    "fileName": "notes.md",
                    "fileId": "fid-secret",
                    "sha256": "deadbeef",
                    "sourcePath": "/private/secret"
                }
            ]
        });

        let msgs = project(&entry);
        assert_eq!(msgs.len(), 1);
        let msg = &msgs[0];
        assert_eq!(msg.id, TurnId("u-1".to_string()));
        assert_eq!(
            msg.body,
            "Look at these\n\n[image: shot.png]\n\n[image: a.png]\n\n[image]\n\n[file: notes.md]"
        );
        assert_eq!(
            msg.detail,
            Some(RowDetail::Message {
                role: "user".to_string(),
                turn_id: Some("u-1".to_string()),
                truncated: false,
            })
        );
        for secret in [
            "ignored because role",
            "secret-mcp",
            "fid-secret",
            "deadbeef",
            "/private/secret",
            "internal.invalid",
        ] {
            assert!(!msg.body.contains(secret), "leaked {secret}");
        }
    }

    #[test]
    fn user_falls_back_to_input_config_prompt_when_items_have_no_text() {
        let entry = json!({
            "id": "u-fallback",
            "role": "user",
            "items": [],
            "inputConfig": {
                "prompt": "  fallback prompt  ",
                "mcpServerIds": ["hidden"]
            }
        });
        let msgs = project(&entry);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].body, "fallback prompt");
        assert!(!msgs[0].body.contains("hidden"));
    }

    #[test]
    fn assistant_excludes_reasoning_tools_and_permissions_and_supports_append() {
        let tool_only = json!({
            "id": "a-hidden",
            "userTurnId": "u-1",
            "role": "assistant",
            "items": [
                { "type": "thought", "text": "chain of thought" },
                { "type": "reasoning", "text": "hidden reasoning" },
                { "type": "thinking", "text": "hidden thinking" },
                { "type": "tool_call", "title": "Bash", "rawInput": { "cmd": "env" } },
                { "type": "permission_request", "requestId": "perm-1" },
                { "type": "terminal_output", "output": "TOKEN=xyz" }
            ]
        });
        assert!(project(&tool_only).is_empty());

        let stream_v1 = json!({
            "id": "a-1",
            "userTurnId": "u-1",
            "role": "assistant",
            "items": [
                { "type": "thought", "text": "secret reasoning" },
                { "type": "text", "text": "Hello" }
            ]
        });
        let stream_v2 = json!({
            "id": "a-1",
            "userTurnId": "u-1",
            "role": "assistant",
            "items": [
                { "type": "thought", "text": "secret reasoning updated" },
                { "type": "text", "text": "Hello world" }
            ]
        });

        let m1 = project(&stream_v1);
        let m1_repeat = project(&stream_v1);
        let m2 = project(&stream_v2);
        assert_eq!(m1, m1_repeat);
        assert_eq!(m1.len(), 1);
        assert_eq!(m2.len(), 1);
        assert_eq!(m1[0].id, m2[0].id);
        assert_ne!(m1[0].version, m2[0].version);
        assert_eq!(
            super::body_chunk(&stream_v2, &m2[0].id.0, 0, m1[0].version),
            Err(Error::Stale)
        );
        assert_eq!(m2[0].body.strip_prefix(&m1[0].body), Some(" world"));
        assert_eq!(
            m2[0].detail,
            Some(RowDetail::Message {
                role: "assistant".to_string(),
                turn_id: Some("u-1".to_string()),
                truncated: false,
            })
        );
        assert!(!m2[0].body.contains("secret reasoning"));
    }

    #[test]
    fn system_entries_emit_only_safe_summaries_and_notices() {
        let completion = json!({
            "id": "sys-op",
            "role": "system",
            "items": [{
                "type": "operation_completion",
                "operationId": "op-1",
                "operationKind": "session_create",
                "completion": {
                    "type": "result",
                    "value": {
                        "items": [{
                            "status": "succeeded",
                            "label": "child",
                            "target": { "sessionId": "s-2" },
                            "output": { "text": "raw sensitive output" }
                        }]
                    }
                }
            }]
        });
        let msgs = project(&completion);
        assert_eq!(msgs.len(), 1);
        assert_eq!(
            msgs[0].body,
            "[operation_completion op-1 (session_create): result (1 succeeded); targets: child(s-2)]"
        );
        assert!(!msgs[0].body.contains("raw sensitive output"));

        let switched = json!({
            "id": "agent-switched:u-2",
            "role": "system",
            "items": [{
                "type": "system_notice",
                "name": "agent_switched",
                "meta": { "notSubmittedAcpSessionIds": ["acp-secret"] }
            }]
        });
        let msgs = project(&switched);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].body, "[agent switched]");
        assert!(!msgs[0].body.contains("acp-secret"));

        let text_notice = json!({
            "id": "sys-note",
            "role": "system",
            "items": [{ "type": "system_notice", "text": "Session resumed" }]
        });
        assert_eq!(project(&text_notice)[0].body, "Session resumed");

        let hidden_proposal = json!({
            "id": "sys-prop",
            "role": "system",
            "items": [{ "type": "system_notice", "name": "task_proposal", "meta": { "proposalId": "p1" } }]
        });
        assert!(project(&hidden_proposal).is_empty());

        let hidden_plain_system = json!({
            "id": "sys-plain",
            "role": "system",
            "items": [{ "type": "text", "text": "internal daemon note" }]
        });
        assert!(project(&hidden_plain_system).is_empty());
    }

    #[test]
    fn legacy_compact_entries_expand_to_zero_one_or_two_safe_messages() {
        let empty = json!({
            "lodyTurnId": "cmp-0",
            "userPrompt": "   ",
            "assistantBlocks": [
                { "kind": "tool_call", "tool_call_id": "tc-1", "title": "Bash", "status": "completed", "raw_input": { "secret": true } },
                { "kind": "permission_request", "request_id": "pr-1", "tool_call_id": "tc-1", "resolved_option_id": "allow" }
            ]
        });
        assert!(project(&empty).is_empty());

        let user_only = json!({
            "id": "cmp-1",
            "authorUserId": "u-secret",
            "userPrompt": "only prompt",
            "assistantBlocks": []
        });
        let msgs = project(&user_only);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].id, TurnId("cmp-1".to_string()));
        assert_eq!(msgs[0].body, "only prompt");
        assert!(!msgs[0].body.contains("u-secret"));

        let both = json!({
            "lodyTurnId": "cmp-2",
            "userPrompt": "compact question",
            "assistantBlocks": [
                { "kind": "text", "text": "part one" },
                { "kind": "tool_call", "tool_call_id": "tc-2", "title": "Read", "status": "completed", "raw_output": "secret" },
                { "kind": "permission_request", "request_id": "pr-2", "tool_call_id": "tc-2", "resolved_option_id": "deny" },
                { "kind": "text", "text": "part two" }
            ],
            "outcome": "finished"
        });
        let msgs = project(&both);
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].id, TurnId("cmp-2".to_string()));
        assert_eq!(msgs[0].body, "compact question");
        assert_eq!(
            msgs[0].detail,
            Some(RowDetail::Message {
                role: "user".to_string(),
                turn_id: Some("cmp-2".to_string()),
                truncated: false,
            })
        );
        assert_eq!(msgs[1].id, TurnId("assistant:cmp-2".to_string()));
        assert_eq!(msgs[1].body, "part one\n\npart two");
        assert_eq!(
            msgs[1].detail,
            Some(RowDetail::Message {
                role: "assistant".to_string(),
                turn_id: Some("cmp-2".to_string()),
                truncated: false,
            })
        );
        assert!(!msgs[1].body.contains("secret"));
        assert_eq!(
            body_chunk(&both, "assistant:cmp-2", 0).expect("chunk"),
            ("part one\n\npart two".to_string(), false)
        );
    }

    #[test]
    fn long_escaped_utf8_body_truncates_safely_and_chunks_losslessly() {
        let full = "你好\"\\\n🎉".repeat(6_000);
        let entry = json!({
            "id": "long-1",
            "role": "assistant",
            "userTurnId": "u-long",
            "items": [{ "type": "text", "text": full }]
        });

        let msgs = project(&entry);
        assert_eq!(msgs.len(), 1);
        let preview = &msgs[0];
        assert_eq!(
            preview.version,
            expected_version("long-1", "assistant", Some("u-long"), &full)
        );
        assert_eq!(
            preview.detail,
            Some(RowDetail::Message {
                role: "assistant".to_string(),
                turn_id: Some("u-long".to_string()),
                truncated: true,
            })
        );
        assert!(encoded_len(&preview.body, MAX_BODY_ESCAPED_BYTES as u32).is_ok());
        assert!(full.starts_with(&preview.body));

        let remainder = read_all_chunks(&entry, "long-1", preview.body.len() as u32);
        assert_eq!(format!("{}{}", preview.body, remainder), full);
        assert_eq!(read_all_chunks(&entry, "long-1", 0), full);
        assert_eq!(
            body_chunk(&entry, "long-1", full.len() as u32),
            Ok((String::new(), false))
        );
        assert_eq!(body_chunk(&entry, "missing", 0), Err(Error::InvalidRequest));
        assert_eq!(body_chunk(&entry, "long-1", 1), Err(Error::InvalidRequest));
        assert_eq!(
            body_chunk(&entry, "long-1", (full.len() + 1) as u32),
            Err(Error::InvalidRequest)
        );
    }

    #[test]
    fn streaming_handles_many_blocks_and_large_hidden_tool_payloads() {
        let huge_tool_blob = "X".repeat(8 * 1024);
        let mut items = Vec::with_capacity(2_500);
        let mut expected_parts = Vec::with_capacity(2_000);
        for i in 0..2_000 {
            let text = format!("block-{i}-中文\t\x01\"\\");
            expected_parts.push(text.clone());
            items.push(json!({ "type": "text", "text": text }));
            if i % 4 == 0 {
                items.push(json!({
                    "type": "tool_call",
                    "title": "Bash",
                    "rawInput": { "blob": &huge_tool_blob }
                }));
            }
        }
        items.push(json!({ "type": "image_group", "images": [] }));
        let expected = expected_parts.join("\n\n");
        let entry = json!({
            "id": "many-1",
            "role": "assistant",
            "userTurnId": "u-many",
            "items": items
        });

        let msgs = project(&entry);
        assert_eq!(msgs.len(), 1);
        let preview = &msgs[0];
        assert_eq!(
            preview.version,
            expected_version("many-1", "assistant", Some("u-many"), &expected)
        );
        assert_eq!(
            preview.detail,
            Some(RowDetail::Message {
                role: "assistant".to_string(),
                turn_id: Some("u-many".to_string()),
                truncated: true,
            })
        );
        assert!(encoded_len(&preview.body, MAX_BODY_ESCAPED_BYTES as u32).is_ok());
        assert_eq!(read_all_chunks(&entry, "many-1", 0), expected);
        assert_eq!(
            body_chunk(&entry, "many-1", expected.len() as u32),
            Ok((String::new(), false))
        );
        assert_eq!(
            body_chunk(&entry, "many-1", (expected.len() + 1) as u32),
            Err(Error::InvalidRequest)
        );

        // Legacy compact with many blocks and hidden tool calls.
        let mut blocks = Vec::with_capacity(1_500);
        let mut compact_parts = Vec::with_capacity(1_000);
        for i in 0..1_000 {
            let text = format!("cmp-block-{i}-🎉");
            compact_parts.push(text.clone());
            blocks.push(json!({ "kind": "text", "text": text }));
            if i % 2 == 0 {
                blocks.push(json!({
                    "kind": "tool_call",
                    "tool_call_id": format!("tc-{i}"),
                    "title": "Read",
                    "status": "completed",
                    "raw_output": &huge_tool_blob
                }));
            }
        }
        let compact_expected = compact_parts.join("\n\n");
        let compact = json!({
            "lodyTurnId": "cmp-many",
            "userPrompt": "go",
            "assistantBlocks": blocks
        });
        let cmsgs = project(&compact);
        assert_eq!(cmsgs.len(), 2);
        assert_eq!(
            cmsgs[1].version,
            expected_version(
                "assistant:cmp-many",
                "assistant",
                Some("cmp-many"),
                &compact_expected
            )
        );
        assert_eq!(
            read_all_chunks(&compact, "assistant:cmp-many", 0),
            compact_expected
        );
    }

    #[test]
    fn rejects_non_objects_and_unknown_roles() {
        assert!(project(&json!(null)).is_empty());
        assert!(project(&json!("hello")).is_empty());
        assert!(
            project(
                &json!({ "id": "x", "role": "tool", "items": [{ "type": "text", "text": "hi" }] })
            )
            .is_empty()
        );
        assert!(
            project(&json!({ "role": "user", "items": [{ "type": "text", "text": "no id" }] }))
                .is_empty()
        );
    }

    #[test]
    fn business_id_matches_roost_history_js_whitespace_semantics() {
        let nel_id = json!({
            "id": "\u{0085}turn-1",
            "role": "user",
            "items": [{ "type": "text", "text": "hello" }]
        });
        let nel_msgs = project(&nel_id);
        assert_eq!(nel_msgs.len(), 1);
        assert_eq!(nel_msgs[0].id, TurnId("\u{0085}turn-1".to_string()));

        let bom_only_id = json!({
            "id": "\u{FEFF}",
            "role": "user",
            "items": [{ "type": "text", "text": "hello" }]
        });
        assert!(project(&bom_only_id).is_empty());

        let bom_padded_id = json!({
            "id": "\u{FEFF}turn-2\u{FEFF}",
            "role": "user",
            "items": [{ "type": "text", "text": "hi" }]
        });
        let bom_msgs = project(&bom_padded_id);
        assert_eq!(bom_msgs.len(), 1);
        assert_eq!(bom_msgs[0].id, TurnId("turn-2".to_string()));
    }
}
