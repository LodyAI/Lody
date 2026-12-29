use lody_ports::AcpPromptBlock;
use serde_json::Value;
use std::collections::BTreeSet;

const MESSAGE_TEXT_SPAN_KINDS: &[&str] = &[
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

#[derive(Debug, Clone)]
pub(crate) struct PreparedAttachmentSlot {
    pub(crate) primary_blocks: Vec<AcpPromptBlock>,
    pub(crate) repeat_blocks: Vec<AcpPromptBlock>,
}

fn escape_xml_attribute(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn format_js_number(value: Option<&Value>) -> String {
    match value {
        Some(Value::Number(num)) => {
            if let Some(u) = num.as_u64() {
                u.to_string()
            } else if let Some(i) = num.as_i64() {
                i.to_string()
            } else if let Some(f) = num.as_f64() {
                if f.is_finite() && f.fract() == 0.0 && f.abs() < 1e16 {
                    format!("{f:.0}")
                } else {
                    num.to_string()
                }
            } else {
                num.to_string()
            }
        }
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
}

/// Format a `comment_reference` input block identically to TS `formatCommentReferenceForPrompt`.
pub(crate) fn format_comment_reference_for_prompt(block: &Value) -> String {
    let path = block.get("path").and_then(Value::as_str).unwrap_or("");
    let line_number = format_js_number(block.get("lineNumber"));
    let side = block.get("side").and_then(Value::as_str).unwrap_or("");
    let author = block
        .get("authorName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let body = block
        .get("commentBody")
        .and_then(Value::as_str)
        .unwrap_or("");

    let mut lines = vec![
        format!("<comment-reference path=\"{path}\" line=\"{line_number}\" side=\"{side}\">"),
        format!("@{author}:"),
        body.to_string(),
    ];

    if let Some(replies) = block.get("replies").and_then(Value::as_array)
        && !replies.is_empty()
    {
        lines.push(String::new());
        for reply in replies {
            let reply_author = reply
                .get("authorName")
                .and_then(Value::as_str)
                .unwrap_or("");
            let reply_body = reply.get("body").and_then(Value::as_str).unwrap_or("");
            lines.push(format!("> @{reply_author}:"));
            for line in reply_body.split('\n') {
                lines.push(format!("> {line}"));
            }
        }
    }

    lines.push("</comment-reference>".to_string());
    lines.join("\n")
}

/// Format a `visual_annotation_reference` input block identically to TS `formatVisualAnnotationReferenceForPrompt`.
pub(crate) fn format_visual_annotation_reference_for_prompt(block: &Value) -> String {
    let anchor = block.get("anchor");
    let page = anchor.and_then(|a| a.get("page"));
    let target = anchor.and_then(|a| a.get("target"));
    let click = anchor.and_then(|a| a.get("click"));
    let context = anchor.and_then(|a| a.get("context"));

    let url = escape_xml_attribute(
        page.and_then(|p| p.get("url"))
            .and_then(Value::as_str)
            .unwrap_or(""),
    );
    let pathname = escape_xml_attribute(
        page.and_then(|p| p.get("pathname"))
            .and_then(Value::as_str)
            .unwrap_or(""),
    );
    let selector = escape_xml_attribute(
        target
            .and_then(|t| t.get("selector"))
            .and_then(Value::as_str)
            .unwrap_or(""),
    );
    let tag = escape_xml_attribute(
        target
            .and_then(|t| t.get("tag"))
            .and_then(Value::as_str)
            .unwrap_or(""),
    );
    let x_ratio = format_js_number(click.and_then(|c| c.get("viewportXRatio")));
    let y_ratio = format_js_number(click.and_then(|c| c.get("viewportYRatio")));
    let author = block
        .get("authorName")
        .and_then(Value::as_str)
        .unwrap_or("Reviewer");
    let body = block.get("body").and_then(Value::as_str).unwrap_or("");

    let mut lines = vec![
        format!(
            "<visual-annotation-reference url=\"{url}\" pathname=\"{pathname}\" selector=\"{selector}\" tag=\"{tag}\" viewport-x-ratio=\"{x_ratio}\" viewport-y-ratio=\"{y_ratio}\">"
        ),
        format!("@{author}:"),
        body.to_string(),
    ];

    if let Some(target_text) = target
        .and_then(|t| t.get("text"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        lines.push(String::new());
        lines.push(format!("Target text: {target_text}"));
    }

    if let Some(nearby) = context
        .and_then(|c| c.get("nearbyText"))
        .and_then(Value::as_array)
        && !nearby.is_empty()
    {
        lines.push(String::new());
        lines.push("Nearby text:".to_string());
        for entry in nearby.iter().take(3) {
            let line = entry.as_str().unwrap_or("");
            lines.push(format!("- {line}"));
        }
    }

    lines.push("</visual-annotation-reference>".to_string());
    lines.join("\n")
}

fn utf16_to_byte_offset(text: &str, utf16_offset: usize) -> Option<usize> {
    if utf16_offset == 0 {
        return Some(0);
    }
    let mut acc = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        if acc == utf16_offset {
            return Some(byte_idx);
        }
        acc += ch.len_utf16();
        if acc == utf16_offset {
            return Some(byte_idx + ch.len_utf8());
        }
        if acc > utf16_offset {
            return None;
        }
    }
    None
}

fn parse_inline_attachment_span_index(target: &str) -> Option<usize> {
    if target.is_empty() {
        return None;
    }
    if target == "0" {
        return Some(0);
    }
    let bytes = target.as_bytes();
    if bytes[0] == b'0' || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    target.parse::<usize>().ok()
}

#[derive(Debug, Clone)]
struct SanitizedSpan {
    start_u16: usize,
    end_u16: usize,
    end_byte: usize,
    kind: String,
    target: Option<String>,
}

fn sanitize_spans_for_prompt(
    authored_text: &str,
    raw_spans: Option<&Value>,
) -> Vec<(usize, usize)> {
    let Some(Value::Array(items)) = raw_spans else {
        return Vec::new();
    };
    let utf16_len = authored_text.encode_utf16().count();
    let mut candidates = Vec::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(start_u16) = obj
            .get("start")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
        else {
            continue;
        };
        let Some(end_u16) = obj
            .get("end")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
        else {
            continue;
        };
        if end_u16 <= start_u16 || end_u16 > utf16_len {
            continue;
        }
        let Some(_) = utf16_to_byte_offset(authored_text, start_u16) else {
            continue;
        };
        let Some(end_byte) = utf16_to_byte_offset(authored_text, end_u16) else {
            continue;
        };
        let Some(kind) = obj.get("kind").and_then(Value::as_str) else {
            continue;
        };
        if !MESSAGE_TEXT_SPAN_KINDS.contains(&kind) {
            continue;
        }
        let Some(label) = obj.get("label").and_then(Value::as_str) else {
            continue;
        };
        if label.is_empty() {
            continue;
        }
        let target = match obj.get("target") {
            None => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => continue,
        };
        if kind == "attachment"
            && target
                .as_deref()
                .and_then(parse_inline_attachment_span_index)
                .is_none()
        {
            continue;
        }
        candidates.push(SanitizedSpan {
            start_u16,
            end_u16,
            end_byte,
            kind: kind.to_string(),
            target,
        });
    }

    candidates.sort_by(|a, b| {
        a.start_u16
            .cmp(&b.start_u16)
            .then(a.end_u16.cmp(&b.end_u16))
    });
    let mut kept = Vec::new();
    let mut last_end = 0usize;
    for span in candidates {
        if span.start_u16 < last_end {
            continue;
        }
        last_end = span.end_u16;
        kept.push(span);
    }

    kept.into_iter()
        .filter_map(|span| {
            if span.kind != "attachment" {
                return None;
            }
            let idx = parse_inline_attachment_span_index(span.target.as_deref()?)?;
            Some((span.end_byte, idx))
        })
        .collect()
}

/// Interleave attachments into the single authored text block according to valid UTF-16 `attachment` spans.
pub(crate) fn try_interleave_inline_attachment_spans(
    raw_blocks: &[Value],
    slots: &[PreparedAttachmentSlot],
    prefix_parts: &[String],
    text_parts: &[String],
    untrimmed_text_prompt: &str,
    text_prompt: &str,
) -> Option<Vec<AcpPromptBlock>> {
    if slots.is_empty() || text_parts.is_empty() || text_prompt.is_empty() {
        return None;
    }
    let authored_blocks: Vec<&Value> = raw_blocks
        .iter()
        .filter(|b| {
            b.get("type").and_then(Value::as_str) == Some("text")
                && b.get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty())
        })
        .collect();
    if authored_blocks.len() != 1 {
        return None;
    }
    let authored_block = authored_blocks[0];
    let authored_text = authored_block.get("text").and_then(Value::as_str)?;
    let attachment_spans: Vec<(usize, usize)> =
        sanitize_spans_for_prompt(authored_text, authored_block.get("spans"))
            .into_iter()
            .filter(|(_, idx)| *idx < slots.len())
            .collect();
    if attachment_spans.is_empty() {
        return None;
    }

    let execution_body = text_parts.join("\n\n");
    let offset_in_body = if execution_body.starts_with(authored_text) {
        0
    } else if execution_body.ends_with(authored_text) {
        execution_body.len() - authored_text.len()
    } else {
        execution_body.find(authored_text)?
    };
    let leading_trim_bytes = untrimmed_text_prompt.len() - untrimmed_text_prompt.trim_start().len();
    let prefix_bytes = if prefix_parts.is_empty() {
        0
    } else {
        prefix_parts.join("\n\n").len() + 2
    };
    let authored_byte_offset = (prefix_bytes + offset_in_body).checked_sub(leading_trim_bytes)?;
    if text_prompt.get(authored_byte_offset..authored_byte_offset + authored_text.len())
        != Some(authored_text)
    {
        return None;
    }

    let mut prompt_blocks = Vec::new();
    let referenced: BTreeSet<usize> = attachment_spans.iter().map(|(_, idx)| *idx).collect();
    for (idx, slot) in slots.iter().enumerate() {
        if !referenced.contains(&idx) {
            prompt_blocks.extend(slot.primary_blocks.iter().cloned());
        }
    }

    let mut emitted_primary = BTreeSet::new();
    let mut cursor = 0usize;
    for (span_end_in_authored, att_idx) in attachment_spans {
        let slice_end = authored_byte_offset + span_end_in_authored;
        if slice_end > cursor {
            let text_slice = &text_prompt[cursor..slice_end];
            if !text_slice.trim().is_empty() {
                prompt_blocks.push(AcpPromptBlock::Text {
                    text: text_slice.to_string(),
                });
            }
        }
        let slot = &slots[att_idx];
        if emitted_primary.insert(att_idx) {
            prompt_blocks.extend(slot.primary_blocks.iter().cloned());
        } else {
            prompt_blocks.extend(slot.repeat_blocks.iter().cloned());
        }
        cursor = slice_end;
    }

    if cursor < text_prompt.len() {
        let tail_slice = &text_prompt[cursor..];
        if !tail_slice.trim().is_empty() {
            prompt_blocks.push(AcpPromptBlock::Text {
                text: tail_slice.to_string(),
            });
        }
    }

    if prompt_blocks.is_empty() {
        return None;
    }
    Some(prompt_blocks)
}
