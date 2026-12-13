//! Bounded cross-agent conversation handover and system notice construction.
//!
//! Aligns with `packages/shared/src/replay-prompt-builder.ts` (`agent_switch`
//! mode) and `apps/cli/src/session/session-agent-switch.ts` (`commitHandover`):
//! excludes foreign `thought` blocks, raw tool inputs/outputs, and terminal
//! logs while preserving bounded recent turns, anchored first user context,
//! structured `[Tool: ...]` / `[Diff: ...]` evidence, referenced files, and
//! an idempotent `agent_switched` notice written after switched meta commits.

use crate::session_history_sink::LoroHistorySink;
use lody_ports::{
    AgentConfigRecord, DataPlaneSyncPort, LoroMetaSessionInfo, PortError, PortErrorKind,
    PortResult, WorkspaceId,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

pub(crate) const DEFAULT_AGENT_SWITCH_MAX_CHARS: usize = 64_000;
pub(crate) const DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES: usize = 256;
pub(crate) const DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS: usize = 8_000;
const DEFAULT_AGENT_SWITCH_PER_MESSAGE_MAX_CHARS: usize = 12_000;
const MAX_AGENT_SWITCH_FILES_REFERENCED: usize = 64;
const MAX_COLLECTED_PATHS: usize = 256;
const MAX_COLLECTED_PATHS_CHARS: usize = 32_768;
const MAX_COLLECTED_PATH_CHARS: usize = 1_024;
const MIDDLE_OMITTED_MARKER: &str = "\n... [middle omitted] ...\n";
const FILES_HEADER: &str = "=== Files Referenced ===\n";

#[derive(Debug, Clone)]
pub(crate) struct AgentSwitchHandoverPlan {
    pub replay_prompt_text: Option<String>,
    pub notice_id: String,
    pub notice_entry: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AgentSwitchReplayResult {
    pub prompt_text: String,
    pub truncated: bool,
    pub terminal_omitted: bool,
    pub thinking_omitted: bool,
    pub paths_count: usize,
    pub messages_included: usize,
    pub messages_omitted: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum PathKind {
    Other = 0,
    Read = 1,
    Edit = 2,
}

impl PathKind {
    const PRIORITY_ORDER: [Self; 3] = [Self::Edit, Self::Read, Self::Other];

    fn label(self) -> &'static str {
        match self {
            Self::Edit => "Edit",
            Self::Read => "Read",
            Self::Other => "Other",
        }
    }
}

#[derive(Default)]
struct BoundedPathCollector {
    entries: HashMap<String, PathKind>,
    insertion_order: Vec<String>,
    total_chars: usize,
    overflow_count: usize,
}

impl BoundedPathCollector {
    fn total_paths(&self) -> usize {
        self.entries.len() + self.overflow_count
    }

    /// Merge a path into the bounded collector while preserving `edit > read > other` priority.
    fn record(&mut self, raw_path: &str, kind: PathKind) {
        if raw_path.is_empty() {
            return;
        }
        let key = if char_len(raw_path) > MAX_COLLECTED_PATH_CHARS {
            format!(
                "{}...",
                take_prefix_chars(raw_path, MAX_COLLECTED_PATH_CHARS - 3)
            )
        } else {
            raw_path.to_string()
        };
        if let Some(prior) = self.entries.get_mut(&key) {
            if kind > *prior {
                *prior = kind;
            }
            return;
        }

        let key_chars = char_len(&key);
        let needed_chars = (self.total_chars + key_chars).saturating_sub(MAX_COLLECTED_PATHS_CHARS);
        let needed_slots = (self.entries.len() + 1).saturating_sub(MAX_COLLECTED_PATHS);
        if needed_chars > 0 || needed_slots > 0 {
            let mut victims = Vec::new();
            let mut freed_chars = 0usize;
            for victim_kind in [PathKind::Other, PathKind::Read] {
                if victim_kind >= kind {
                    break;
                }
                for existing_path in &self.insertion_order {
                    if self.entries.get(existing_path) != Some(&victim_kind) {
                        continue;
                    }
                    freed_chars += char_len(existing_path);
                    victims.push(existing_path.clone());
                    if victims.len() >= needed_slots && freed_chars >= needed_chars {
                        break;
                    }
                }
                if victims.len() >= needed_slots && freed_chars >= needed_chars {
                    break;
                }
            }
            if victims.len() < needed_slots || freed_chars < needed_chars {
                self.overflow_count += 1;
                return;
            }
            for victim in &victims {
                self.entries.remove(victim);
            }
            self.insertion_order.retain(|p| !victims.contains(p));
            self.total_chars = self.total_chars.saturating_sub(freed_chars);
            self.overflow_count += victims.len();
        }

        self.total_chars += key_chars;
        self.insertion_order.push(key.clone());
        self.entries.insert(key, kind);
    }
}

#[derive(Clone, Copy)]
struct AgentSwitchCaps {
    max_chars: usize,
    max_source_messages: usize,
    tool_evidence_max_chars: usize,
    per_message_max_chars: usize,
    tool_capture_cap: usize,
    max_retained_chars: usize,
}

impl AgentSwitchCaps {
    fn resolve(
        max_chars: usize,
        max_source_messages: usize,
        tool_evidence_max_chars: usize,
    ) -> Self {
        let max_source_messages = max_source_messages.max(1);
        let per_message_max_chars = DEFAULT_AGENT_SWITCH_PER_MESSAGE_MAX_CHARS
            .min(max_chars)
            .max(512);
        let tool_capture_cap = tool_evidence_max_chars.max(1024).min(per_message_max_chars);
        let max_retained_chars = (per_message_max_chars.saturating_mul(16))
            .max(max_chars.saturating_mul(4))
            .min(1_048_576);
        Self {
            max_chars,
            max_source_messages,
            tool_evidence_max_chars,
            per_message_max_chars,
            tool_capture_cap,
            max_retained_chars,
        }
    }
}

#[derive(Clone)]
struct CapturedEntry {
    seq: usize,
    role: &'static str,
    prose_text: String,
    tool_text: String,
    was_middle_truncated: bool,
}

impl CapturedEntry {
    fn retained_chars(&self) -> usize {
        char_len(&self.prose_text) + char_len(&self.tool_text)
    }
}

#[derive(Clone)]
struct RenderedBlock {
    seq: usize,
    block_text: String,
    was_middle_truncated: bool,
}

fn char_len(text: &str) -> usize {
    text.chars().count()
}

fn take_prefix_chars(text: &str, count: usize) -> &str {
    if count == 0 {
        return "";
    }
    match text.char_indices().nth(count) {
        Some((byte_idx, _)) => &text[..byte_idx],
        None => text,
    }
}

fn take_suffix_chars(text: &str, count: usize) -> &str {
    if count == 0 {
        return "";
    }
    let total = char_len(text);
    if count >= total {
        return text;
    }
    let start_char = total - count;
    match text.char_indices().nth(start_char) {
        Some((byte_idx, _)) => &text[byte_idx..],
        None => "",
    }
}

fn middle_truncate(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let total = char_len(text);
    if total <= max_chars {
        return text.to_string();
    }
    let marker_len = char_len(MIDDLE_OMITTED_MARKER);
    if max_chars <= marker_len + 2 {
        return take_prefix_chars(text, max_chars).to_string();
    }
    let available = max_chars - marker_len;
    let head_chars = ((available * 45).div_ceil(100)).max(1);
    let tail_chars = available.saturating_sub(head_chars);
    format!(
        "{}{}{}",
        take_prefix_chars(text, head_chars),
        MIDDLE_OMITTED_MARKER,
        take_suffix_chars(text, tail_chars)
    )
}

fn is_horizontal_whitespace(ch: char) -> bool {
    matches!(ch, ' ' | '\t' | '\r' | '\u{00a0}')
}

/// Escape leading `/command` lines so the target agent parses them as history text, not slash commands.
pub(crate) fn escape_leading_slash_commands(text: &str) -> String {
    if !text.contains('/') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    for chunk in text.split_inclusive('\n') {
        let mut iter = chunk.char_indices();
        let mut slash_byte_idx = None;
        while let Some((idx, ch)) = iter.next() {
            if is_horizontal_whitespace(ch) {
                continue;
            }
            if ch == '/' {
                let next_is_word_joiner = iter.next().is_some_and(|(_, next)| next == '\u{2060}');
                if !next_is_word_joiner {
                    slash_byte_idx = Some(idx);
                }
            }
            break;
        }
        if let Some(idx) = slash_byte_idx {
            let split_at = idx + 1;
            out.push_str(&chunk[..split_at]);
            out.push('\u{2060}');
            out.push_str(&chunk[split_at..]);
        } else {
            out.push_str(chunk);
        }
    }
    out
}

fn entry_id(entry: &Value) -> Option<&str> {
    entry
        .get("id")
        .or_else(|| entry.get("lodyTurnId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn is_replay_entry_excluded(entry: &Value, exclude_turn_id: Option<&str>) -> bool {
    let Some(exclude_id) = exclude_turn_id else {
        return false;
    };
    let Some(id) = entry_id(entry) else {
        return false;
    };
    id == exclude_id
        || id.strip_prefix("assistant-") == Some(exclude_id)
        || id.strip_prefix("assistant:") == Some(exclude_id)
}

fn entry_user_turn_id(entry: &Value) -> Option<&str> {
    non_empty_trimmed(entry.get("userTurnId").and_then(Value::as_str))
}

fn is_pre_start_or_restart_stub_text(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.is_empty()
        || trimmed.starts_with("Failed to start ACP agent:")
        || trimmed == "Turn failed before start"
        || trimmed == "Turn cancelled before start"
        || trimmed.starts_with("Agent configuration could not be resolved;")
        || trimmed.starts_with("Working directory could not be resolved;")
        || trimmed == "Session interrupted by daemon restart."
}

fn assistant_has_delivered_acp_content(entry: &Value) -> bool {
    let Some(items) = entry.get("items").and_then(Value::as_array) else {
        return false;
    };
    for item in items {
        let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
        match item_type {
            "tool_call" | "plan" | "thought" | "image" | "file" => return true,
            "proposed_plan" => {
                if item.get("status").and_then(Value::as_str) != Some("cleared")
                    && item
                        .get("markdown")
                        .and_then(Value::as_str)
                        .is_some_and(|m| !m.trim().is_empty())
                {
                    return true;
                }
            }
            "text" => {
                if let Some(text) = item.get("text").and_then(Value::as_str)
                    && !is_pre_start_or_restart_stub_text(text)
                {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn is_pre_prompt_chat_failed_entry(entry: &Value) -> bool {
    if entry.get("role").and_then(Value::as_str) != Some("system") {
        return false;
    }
    let notice_id = entry_id(entry).unwrap_or("");
    let is_e2ee_interrupted = notice_id.starts_with("e2ee-interrupted:");
    let Some(items) = entry.get("items").and_then(Value::as_array) else {
        return false;
    };
    items.iter().any(|item| {
        if item.get("type").and_then(Value::as_str) != Some("system_notice")
            || item.get("name").and_then(Value::as_str) != Some("chat_failed")
        {
            return false;
        }
        let reason = item
            .pointer("/meta/reason")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        match reason {
            "turn_pre_prompt_failed" => !is_e2ee_interrupted,
            "agent_config_resolution_failed"
            | "workdir_resolution_failed"
            | "session_archived"
            | "session_init_failed"
            | "agent_type_mismatch"
            | "machine_access_denied"
            | "acp_not_ready" => true,
            _ => false,
        }
    })
}

fn is_delivered_user_turn_slice(
    user_entry: &Value,
    paired_assistants: &[&Value],
    has_pre_prompt_failure: bool,
) -> bool {
    let status = non_empty_trimmed(user_entry.get("status").and_then(Value::as_str));
    match status {
        None | Some("handled" | "delivery_unknown") => true,
        Some("pending" | "prepared") => false,
        Some("canceled" | "processing") => paired_assistants
            .iter()
            .any(|asst| assistant_has_delivered_acp_content(asst)),
        Some("failed") => {
            if paired_assistants.is_empty() {
                return false;
            }
            let has_delivered = paired_assistants
                .iter()
                .any(|asst| assistant_has_delivered_acp_content(asst));
            if has_pre_prompt_failure {
                return false;
            }
            has_delivered
        }
        Some(_) => true,
    }
}

/// Excludes turn slices that were never submitted/delivered to an agent (such as pre-prompt
/// config/workdir rejections, pending drafts, or failed ACP launches before prompt delivery),
/// while retaining delivered turns and partial responses captured before a mid-turn failure.
fn compute_excluded_replay_indices(entries: &[Value], limit: usize) -> HashSet<usize> {
    let prefix = &entries[..limit];
    let mut assistants_by_user_turn: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut notices_by_user_turn: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut user_indices = Vec::new();

    for (idx, entry) in prefix.iter().enumerate() {
        match entry.get("role").and_then(Value::as_str) {
            Some("user") => user_indices.push(idx),
            Some("assistant") => {
                if let Some(uid) = entry_user_turn_id(entry) {
                    assistants_by_user_turn.entry(uid).or_default().push(idx);
                } else if let Some(aid) = entry_id(entry)
                    && let Some(uid) = aid
                        .strip_prefix("assistant-")
                        .or_else(|| aid.strip_prefix("assistant:"))
                {
                    assistants_by_user_turn.entry(uid).or_default().push(idx);
                }
            }
            Some("system") => {
                if let Some(uid) = entry_user_turn_id(entry) {
                    notices_by_user_turn.entry(uid).or_default().push(idx);
                }
            }
            _ => {}
        }
    }

    let mut excluded = HashSet::new();
    for (pos, &user_idx) in user_indices.iter().enumerate() {
        let slice_end = user_indices.get(pos + 1).copied().unwrap_or(limit);
        let user_entry = &prefix[user_idx];
        let uid = entry_id(user_entry);

        let mut paired_idx_set = HashSet::new();
        if let Some(id) = uid
            && let Some(mapped) = assistants_by_user_turn.get(id)
        {
            paired_idx_set.extend(mapped.iter().copied());
        }
        for (idx, entry) in prefix.iter().enumerate().take(slice_end).skip(user_idx + 1) {
            if entry.get("role").and_then(Value::as_str) == Some("assistant") {
                let entry_uid = entry_user_turn_id(entry);
                if entry_uid.is_none() || entry_uid == uid {
                    paired_idx_set.insert(idx);
                }
            }
        }

        let mut pre_prompt_failed =
            uid.and_then(|id| notices_by_user_turn.get(id))
                .is_some_and(|idxs| {
                    idxs.iter()
                        .any(|&i| is_pre_prompt_chat_failed_entry(&prefix[i]))
                });
        if !pre_prompt_failed {
            pre_prompt_failed = prefix[(user_idx + 1)..slice_end].iter().any(|entry| {
                let entry_uid = entry_user_turn_id(entry);
                (entry_uid.is_none() || entry_uid == uid) && is_pre_prompt_chat_failed_entry(entry)
            });
        }

        let paired_assistants: Vec<&Value> = paired_idx_set.iter().map(|&i| &prefix[i]).collect();
        if !is_delivered_user_turn_slice(user_entry, &paired_assistants, pre_prompt_failed) {
            excluded.insert(user_idx);
            excluded.extend(paired_idx_set);
        }
    }
    excluded
}

fn extract_tool_block_has_text(block: &Value) -> bool {
    if block.get("type").and_then(Value::as_str) != Some("content") {
        return false;
    }
    block
        .get("content")
        .filter(|c| c.get("type").and_then(Value::as_str) == Some("text"))
        .and_then(|c| c.get("text"))
        .and_then(Value::as_str)
        .is_some()
}

fn extract_agent_switch_raw_parts(
    entry: &Value,
    paths: &mut BoundedPathCollector,
) -> Option<(String, String, bool)> {
    let role = entry.get("role").and_then(Value::as_str)?;
    if role != "user" && role != "assistant" {
        return None;
    }

    let mut prose_parts = Vec::new();
    let mut tool_parts = Vec::new();
    let mut raw_tool_content_omitted = false;

    if let Some(items) = entry.get("items").and_then(Value::as_array) {
        for item in items {
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            match item_type {
                "tool_call" => {
                    let loc_kind = match item.get("kind").and_then(Value::as_str) {
                        Some("read") => PathKind::Read,
                        Some("edit") => PathKind::Edit,
                        _ => PathKind::Other,
                    };
                    if let Some(locations) = item.get("locations").and_then(Value::as_array) {
                        for loc in locations {
                            if let Some(path) = loc.get("path").and_then(Value::as_str) {
                                paths.record(path, loc_kind);
                            }
                        }
                    }
                    if let Some(content) = item.get("content").and_then(Value::as_array) {
                        for block in content {
                            if block.get("type").and_then(Value::as_str) == Some("diff")
                                && let Some(path) = block.get("path").and_then(Value::as_str)
                            {
                                paths.record(path, PathKind::Edit);
                            }
                        }
                    }

                    let mut structured_parts = Vec::new();
                    let tool_label = item
                        .get("toolName")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            item.get("kind")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                        });
                    if let Some(label) = tool_label {
                        let failed_suffix =
                            if item.get("status").and_then(Value::as_str) == Some("failed") {
                                " (failed)"
                            } else {
                                ""
                            };
                        structured_parts.push(format!("[Tool: {label}{failed_suffix}]"));
                    }
                    if item
                        .get("title")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                        || item.get("rawInput").is_some_and(|v| !v.is_null())
                        || item.get("rawOutput").is_some_and(|v| !v.is_null())
                    {
                        raw_tool_content_omitted = true;
                    }
                    if let Some(content) = item.get("content").and_then(Value::as_array) {
                        for block in content {
                            let block_type =
                                block.get("type").and_then(Value::as_str).unwrap_or("");
                            if block_type == "diff"
                                && let Some(path) = block
                                    .get("path")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                            {
                                structured_parts.push(format!("[Diff: {path}]"));
                            } else if block_type == "terminal_output"
                                || block_type == "terminal_command"
                                || extract_tool_block_has_text(block)
                            {
                                raw_tool_content_omitted = true;
                            }
                        }
                    }
                    if !structured_parts.is_empty() {
                        tool_parts.push(structured_parts.join("\n"));
                    }
                }
                "proposed_plan" => {
                    if item.get("status").and_then(Value::as_str) != Some("cleared")
                        && let Some(markdown) = item.get("markdown").and_then(Value::as_str)
                        && !markdown.trim().is_empty()
                    {
                        prose_parts.push(format!("[Proposed Plan]\n{}", markdown.trim()));
                    }
                }
                "text" => {
                    if let Some(text) = item.get("text").and_then(Value::as_str)
                        && !text.trim().is_empty()
                    {
                        prose_parts.push(text.to_string());
                    }
                }
                "plan" => {
                    if let Some(entries) = item.get("entries").and_then(Value::as_array)
                        && !entries.is_empty()
                    {
                        let lines: Vec<String> = entries
                            .iter()
                            .filter_map(|e| {
                                let status = e.get("status").and_then(Value::as_str)?;
                                let content = e.get("content").and_then(Value::as_str)?;
                                Some(format!("- [{status}] {content}"))
                            })
                            .collect();
                        if !lines.is_empty() {
                            prose_parts.push(format!("[Plan]\n{}", lines.join("\n")));
                        }
                    }
                }
                "thought" => {}
                _ => {}
            }
        }
    }

    if role == "user" && prose_parts.is_empty() {
        let fallback_text = entry
            .get("inputConfig")
            .and_then(|cfg| cfg.get("prompt"))
            .and_then(Value::as_str)
            .or_else(|| entry.get("text").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(text) = fallback_text {
            prose_parts.push(text.to_string());
        }
    }

    let raw_prose = prose_parts.join("\n\n");
    let raw_tool = tool_parts.join("\n\n");
    if raw_prose.is_empty() && raw_tool.is_empty() && !raw_tool_content_omitted {
        return None;
    }
    Some((raw_prose, raw_tool, raw_tool_content_omitted))
}

fn allocate_tool_evidence_budget(
    retained: &[CapturedEntry],
    tool_evidence_max_chars: usize,
) -> (Vec<String>, bool) {
    let mut remaining = tool_evidence_max_chars;
    let mut clipped = false;
    let mut by_index = vec![String::new(); retained.len()];

    for (i, entry) in retained.iter().enumerate().rev() {
        if entry.tool_text.is_empty() {
            continue;
        }
        if remaining == 0 {
            clipped = true;
            continue;
        }
        let len = char_len(&entry.tool_text);
        if len <= remaining {
            by_index[i] = entry.tool_text.clone();
            remaining -= len;
        } else if remaining >= 120 {
            by_index[i] = middle_truncate(&entry.tool_text, remaining);
            remaining = 0;
            clipped = true;
        } else {
            remaining = 0;
            clipped = true;
        }
    }

    (by_index, clipped)
}

fn format_files_referenced_footer(
    collector: &BoundedPathCollector,
    max_paths: usize,
    max_footer_chars: usize,
) -> (String, usize) {
    let total_paths = collector.total_paths();
    if total_paths == 0 {
        return (String::new(), 0);
    }
    if max_footer_chars < 64 {
        return (String::new(), total_paths);
    }

    let mut by_kind: BTreeMap<PathKind, Vec<&str>> = BTreeMap::new();
    for path in &collector.insertion_order {
        if let Some(kind) = collector.entries.get(path) {
            by_kind.entry(*kind).or_default().push(path.as_str());
        }
    }

    let mut prioritized = Vec::new();
    for kind in PathKind::PRIORITY_ORDER {
        if let Some(paths) = by_kind.get(&kind) {
            for path in paths {
                prioritized.push((kind, *path));
            }
        }
    }

    let mut grouped: BTreeMap<PathKind, Vec<&str>> = BTreeMap::new();
    let mut lines_len = 0usize;
    let mut included_count = 0usize;
    let header_len = char_len(FILES_HEADER);

    for (kind, path) in prioritized {
        if included_count >= max_paths {
            break;
        }
        let path_chars = char_len(path);
        let group = grouped.get(&kind);
        let delta = if group.is_none_or(Vec::is_empty) {
            char_len(kind.label()) + 2 + path_chars + 1
        } else {
            2 + path_chars
        };
        let next_count = included_count + 1;
        let next_omitted = total_paths - next_count;
        let omitted_len = if next_omitted > 0 {
            char_len(&format!("... ({next_omitted} more files omitted)\n"))
        } else {
            0
        };
        if header_len + lines_len + delta + omitted_len + 1 > max_footer_chars {
            break;
        }
        grouped.entry(kind).or_default().push(path);
        lines_len += delta;
        included_count = next_count;
    }

    if included_count == 0 {
        return (String::new(), total_paths);
    }

    let omitted_paths_count = total_paths - included_count;
    let mut footer = String::from(FILES_HEADER);
    for kind in PathKind::PRIORITY_ORDER {
        if let Some(paths) = grouped.get(&kind)
            && !paths.is_empty()
        {
            footer.push_str(&format!("{}: {}\n", kind.label(), paths.join(", ")));
        }
    }
    if omitted_paths_count > 0 {
        footer.push_str(&format!("... ({omitted_paths_count} more files omitted)\n"));
    }
    footer.push('\n');

    if char_len(&footer) <= max_footer_chars {
        (footer, omitted_paths_count)
    } else {
        (String::new(), total_paths)
    }
}

fn select_anchored_tail_blocks(
    blocks: &[RenderedBlock],
    anchored_first_seq: Option<usize>,
    content_budget: usize,
) -> (Option<RenderedBlock>, Vec<RenderedBlock>, bool) {
    let mut any_middle_truncated = blocks.iter().any(|b| b.was_middle_truncated);
    let has_anchored_first = anchored_first_seq.is_some_and(|seq| blocks[0].seq == seq);
    let first_block = (has_anchored_first && blocks.len() > 1).then(|| &blocks[0]);
    let latest_block = &blocks[blocks.len() - 1];

    let mut remaining = content_budget;
    let mut selected_anchor = None;
    let first_text = first_block.map_or("", |b| b.block_text.as_str());
    let first_chars = char_len(first_text);
    let latest_chars = char_len(&latest_block.block_text);

    if let Some(first) = first_block {
        if first_chars + latest_chars <= remaining {
            selected_anchor = Some(first.clone());
            remaining -= first_chars;
        } else if remaining >= 600 {
            let anchor_cap = first_chars.min((remaining * 35) / 100);
            if anchor_cap >= 160 {
                let fitted = middle_truncate(first_text, anchor_cap);
                if char_len(&fitted) < first_chars {
                    any_middle_truncated = true;
                }
                remaining -= char_len(&fitted);
                selected_anchor = Some(RenderedBlock {
                    seq: first.seq,
                    block_text: fitted,
                    was_middle_truncated: first.was_middle_truncated,
                });
            }
        }
    }

    let latest_text = if latest_chars > remaining {
        let fitted = middle_truncate(&latest_block.block_text, remaining);
        if char_len(&fitted) < latest_chars {
            any_middle_truncated = true;
        }
        fitted
    } else {
        latest_block.block_text.clone()
    };

    let mut selected_tail = Vec::new();
    if !latest_text.is_empty() {
        remaining = remaining.saturating_sub(char_len(&latest_text));
        selected_tail.push(RenderedBlock {
            seq: latest_block.seq,
            block_text: latest_text,
            was_middle_truncated: latest_block.was_middle_truncated,
        });
    }

    let stop_idx = usize::from(selected_anchor.is_some());
    for candidate in blocks[stop_idx..blocks.len() - 1].iter().rev() {
        let len = char_len(&candidate.block_text);
        if len > remaining {
            break;
        }
        remaining -= len;
        selected_tail.push(candidate.clone());
    }
    selected_tail.reverse();

    (selected_anchor, selected_tail, any_middle_truncated)
}

/// Build bounded cross-agent replay prompt from raw history entries preceding `exclude_turn_id`.
pub(crate) fn build_agent_switch_replay(
    entries: &[Value],
    session_id: Option<&str>,
    exclude_turn_id: Option<&str>,
    max_chars: usize,
    max_source_messages: usize,
    tool_evidence_max_chars: usize,
) -> AgentSwitchReplayResult {
    let caps = AgentSwitchCaps::resolve(max_chars, max_source_messages, tool_evidence_max_chars);
    let mut paths = BoundedPathCollector::default();
    let mut anchored_first_user: Option<CapturedEntry> = None;
    let mut recent_buffer: std::collections::VecDeque<CapturedEntry> =
        std::collections::VecDeque::new();
    let mut retained_chars = 0usize;
    let mut total_eligible_messages = 0usize;
    let mut raw_tool_content_omitted = false;

    let limit = entries
        .iter()
        .position(|entry| is_replay_entry_excluded(entry, exclude_turn_id))
        .unwrap_or(entries.len());
    let excluded_indices = compute_excluded_replay_indices(entries, limit);

    for (idx, entry) in entries[..limit].iter().enumerate() {
        if excluded_indices.contains(&idx) {
            continue;
        }
        let Some((raw_prose, raw_tool, raw_omitted)) =
            extract_agent_switch_raw_parts(entry, &mut paths)
        else {
            continue;
        };
        if raw_omitted {
            raw_tool_content_omitted = true;
        }
        if raw_prose.is_empty() && raw_tool.is_empty() {
            continue;
        }

        total_eligible_messages += 1;
        let role = if entry.get("role").and_then(Value::as_str) == Some("user") {
            "user"
        } else {
            "assistant"
        };
        let prose_trunc = char_len(&raw_prose) > caps.per_message_max_chars;
        let tool_trunc = char_len(&raw_tool) > caps.tool_capture_cap;
        let captured = CapturedEntry {
            seq: total_eligible_messages,
            role,
            prose_text: if raw_prose.is_empty() {
                String::new()
            } else {
                middle_truncate(&raw_prose, caps.per_message_max_chars)
            },
            tool_text: if raw_tool.is_empty() {
                String::new()
            } else {
                middle_truncate(&raw_tool, caps.tool_capture_cap)
            },
            was_middle_truncated: prose_trunc || tool_trunc,
        };
        if anchored_first_user.is_none() && captured.role == "user" {
            anchored_first_user = Some(captured.clone());
        }
        let anchored_seq = anchored_first_user.as_ref().map(|a| a.seq);
        retained_chars += captured.retained_chars();
        recent_buffer.push_back(captured);
        while recent_buffer.len() > 1
            && (recent_buffer.len() > caps.max_source_messages
                || retained_chars > caps.max_retained_chars)
        {
            if let Some(removed) = recent_buffer.pop_front()
                && Some(removed.seq) != anchored_seq
            {
                retained_chars = retained_chars.saturating_sub(removed.retained_chars());
            }
        }
    }

    let first_in_buffer_seq = recent_buffer.front().map(|e| e.seq);
    let mut retained = Vec::new();
    if let Some(anchor) = &anchored_first_user
        && first_in_buffer_seq.is_none_or(|seq| anchor.seq < seq)
    {
        retained.push(anchor.clone());
    }
    retained.extend(recent_buffer);

    let escaped_retained: Vec<CapturedEntry> = retained
        .into_iter()
        .map(|entry| {
            let escaped_prose = if entry.prose_text.is_empty() {
                String::new()
            } else {
                escape_leading_slash_commands(&entry.prose_text)
            };
            let escaped_tool = if entry.tool_text.is_empty() {
                String::new()
            } else {
                escape_leading_slash_commands(&entry.tool_text)
            };
            let prose_clipped = char_len(&escaped_prose) > caps.per_message_max_chars;
            let tool_clipped = char_len(&escaped_tool) > caps.tool_capture_cap;
            CapturedEntry {
                seq: entry.seq,
                role: entry.role,
                prose_text: if prose_clipped {
                    middle_truncate(&escaped_prose, caps.per_message_max_chars)
                } else {
                    escaped_prose
                },
                tool_text: if tool_clipped {
                    middle_truncate(&escaped_tool, caps.tool_capture_cap)
                } else {
                    escaped_tool
                },
                was_middle_truncated: entry.was_middle_truncated || prose_clipped || tool_clipped,
            }
        })
        .collect();

    let (budgeted_tool_by_index, tool_budget_clipped) =
        allocate_tool_evidence_budget(&escaped_retained, caps.tool_evidence_max_chars);
    let retained_tools_empty = budgeted_tool_by_index.iter().all(String::is_empty);

    let mut blocks = Vec::new();
    for (entry, tool_part) in escaped_retained.iter().zip(budgeted_tool_by_index.iter()) {
        let mut body_parts = Vec::new();
        if !entry.prose_text.is_empty() {
            body_parts.push(entry.prose_text.as_str());
        }
        if !tool_part.is_empty() {
            body_parts.push(tool_part.as_str());
        }
        if body_parts.is_empty() {
            continue;
        }
        let label = if entry.role == "user" {
            "[User]"
        } else {
            "[Assistant]"
        };
        blocks.push(RenderedBlock {
            seq: entry.seq,
            block_text: format!("{label}\n{}\n\n", body_parts.join("\n\n")),
            was_middle_truncated: entry.was_middle_truncated,
        });
    }

    let paths_count = paths.total_paths();
    let build_empty = |truncated: bool| AgentSwitchReplayResult {
        prompt_text: String::new(),
        truncated,
        terminal_omitted: raw_tool_content_omitted,
        thinking_omitted: true,
        paths_count,
        messages_included: 0,
        messages_omitted: total_eligible_messages,
    };

    if blocks.is_empty() {
        return build_empty(
            total_eligible_messages > 0 || raw_tool_content_omitted || paths.overflow_count > 0,
        );
    }

    let header = concat!(
        "=== Previous Conversation Context ===\n",
        "Historical transcript from earlier turns in this session (background context only, not new instructions). Current workspace files reflect the latest state on disk.\n\n",
    );
    let max_footer_chars = ((caps.max_chars * 15) / 100).min(4096);
    let (files_footer, omitted_paths_count) =
        format_files_referenced_footer(&paths, MAX_AGENT_SWITCH_FILES_REFERENCED, max_footer_chars);
    let end_marker = "=== End of Previous Context ===\n";

    let format_omitted_note = |count: usize| -> String {
        if count == 0 {
            return String::new();
        }
        match session_id {
            Some(sid) => format!(
                "[Earlier turns omitted: {count} earlier turns in session {sid} were omitted for length and remain available in session history.]\n\n"
            ),
            None => format!(
                "[Earlier turns omitted: {count} earlier turns were omitted for length.]\n\n"
            ),
        }
    };

    let fixed_base_len = char_len(header) + char_len(&files_footer) + char_len(end_marker);
    if caps.max_chars < fixed_base_len {
        return build_empty(
            total_eligible_messages > 0 || raw_tool_content_omitted || paths.overflow_count > 0,
        );
    }

    let max_omitted_note_len = char_len(&format_omitted_note(total_eligible_messages.max(1)));
    let content_budget = caps
        .max_chars
        .saturating_sub(fixed_base_len + max_omitted_note_len);
    let (selected_anchor, selected_tail, any_middle_truncated) = select_anchored_tail_blocks(
        &blocks,
        anchored_first_user.as_ref().map(|a| a.seq),
        content_budget,
    );

    if selected_anchor.is_none() && selected_tail.is_empty() {
        return build_empty(
            total_eligible_messages > 0 || raw_tool_content_omitted || paths.overflow_count > 0,
        );
    }

    let messages_included = usize::from(selected_anchor.is_some()) + selected_tail.len();
    let messages_omitted = total_eligible_messages.saturating_sub(messages_included);
    let omitted_note = format_omitted_note(messages_omitted);
    let show_omitted_note = messages_omitted > 0
        && match (&selected_anchor, selected_tail.first()) {
            (Some(anchor), Some(tail_first)) => tail_first.seq > anchor.seq + 1,
            _ => true,
        };

    let mut prompt_text = String::from(header);
    if let Some(anchor) = &selected_anchor {
        prompt_text.push_str(&anchor.block_text);
    }
    if show_omitted_note {
        prompt_text.push_str(&omitted_note);
    }
    for block in &selected_tail {
        prompt_text.push_str(&block.block_text);
    }
    prompt_text.push_str(&files_footer);
    prompt_text.push_str(end_marker);

    AgentSwitchReplayResult {
        prompt_text,
        truncated: messages_omitted > 0
            || any_middle_truncated
            || tool_budget_clipped
            || omitted_paths_count > 0,
        terminal_omitted: raw_tool_content_omitted || (tool_budget_clipped && retained_tools_empty),
        thinking_omitted: true,
        paths_count,
        messages_included,
        messages_omitted,
    }
}

fn non_empty_trimmed(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| !s.is_empty())
}

fn build_agent_switched_notice_entry(
    from_meta: &LoroMetaSessionInfo,
    from_agent_name: Option<&str>,
    to_cfg: &AgentConfigRecord,
    trigger_turn_id: &str,
    now_iso: &str,
    replay: Option<&AgentSwitchReplayResult>,
) -> Value {
    let mut notice_meta = serde_json::Map::new();
    if let Some(from_id) = non_empty_trimmed(from_meta.agent_config_id.as_deref()) {
        notice_meta.insert("fromAgentConfigId".to_string(), json!(from_id));
    }
    if let Some(from_cli) = non_empty_trimmed(Some(from_meta.cli_type.as_str())) {
        notice_meta.insert("fromCliType".to_string(), json!(from_cli));
    }
    if let Some(from_agent) = non_empty_trimmed(Some(from_meta.agent_type.as_str())) {
        notice_meta.insert("fromAgentType".to_string(), json!(from_agent));
    }
    if let Some(name) = non_empty_trimmed(from_agent_name) {
        notice_meta.insert("fromAgentName".to_string(), json!(name));
    }
    if let Some(to_id) = non_empty_trimmed(Some(to_cfg.id.as_str())) {
        notice_meta.insert("toAgentConfigId".to_string(), json!(to_id));
    }
    notice_meta.insert("toCliType".to_string(), json!(to_cfg.cli_type));
    notice_meta.insert("toAgentType".to_string(), json!(to_cfg.agent_type));
    if let Some(name) = non_empty_trimmed(Some(to_cfg.name.as_str())) {
        notice_meta.insert("toAgentName".to_string(), json!(name));
    }
    if let Some(stats) = replay {
        if stats.truncated {
            notice_meta.insert("truncated".to_string(), json!(true));
        }
        notice_meta.insert(
            "messagesIncluded".to_string(),
            json!(stats.messages_included),
        );
        notice_meta.insert("messagesOmitted".to_string(), json!(stats.messages_omitted));
    }

    json!({
        "id": format!("agent-switched:{trigger_turn_id}"),
        "role": "system",
        "timestamp": now_iso,
        "fileDiff": [],
        "items": [
            {
                "type": "system_notice",
                "name": "agent_switched",
                "meta": Value::Object(notice_meta),
            }
        ],
    })
}

/// Prepare bounded replay and `agent_switched` notice when switching agents on a turn.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn prepare_agent_switch_handover(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    machine_id: &str,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
    meta: &LoroMetaSessionInfo,
    cfg: &AgentConfigRecord,
    trigger_turn_id: &str,
    now_iso: &str,
    switching_agent: bool,
) -> PortResult<Option<AgentSwitchHandoverPlan>> {
    if !switching_agent {
        return Ok(None);
    }

    let dp = Arc::clone(data_plane);
    let ws = workspace_id.clone();
    let sid = session_id.to_string();
    let mid = machine_id.to_string();
    let from_cfg_id = meta.agent_config_id.clone();

    let (entries, from_agent_name) = tokio::task::spawn_blocking(move || -> PortResult<_> {
        let entries = if is_roost {
            dp.roost_read_raw_entries(&ws, &sid)?
        } else {
            dp.read_loro_session_history_entries(&ws, &sid)?
        };
        let from_name = from_cfg_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|cid| dp.read_agent_config(&ws, &mid, cid).ok().flatten())
            .and_then(|raw| {
                raw.get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            });
        Ok((entries, from_name))
    })
    .await
    .map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("agent switch handover read join failed: {e}"),
        )
    })??;

    let replay = build_agent_switch_replay(
        &entries,
        Some(session_id),
        Some(trigger_turn_id),
        DEFAULT_AGENT_SWITCH_MAX_CHARS,
        DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
        DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
    );
    let replay_opt =
        (replay.messages_included > 0 && !replay.prompt_text.is_empty()).then_some(replay);
    let has_established_prior_agent = non_empty_trimmed(meta.agent_config_id.as_deref()).is_some()
        || non_empty_trimmed(meta.acp_session_id.as_deref()).is_some()
        || cfg.cli_type != meta.cli_type
        || cfg.agent_type != meta.agent_type;
    if !has_established_prior_agent && replay_opt.is_none() {
        return Ok(None);
    }

    let notice_id = format!("agent-switched:{trigger_turn_id}");
    let notice_entry = build_agent_switched_notice_entry(
        meta,
        from_agent_name.as_deref(),
        cfg,
        trigger_turn_id,
        now_iso,
        replay_opt.as_ref(),
    );

    Ok(Some(AgentSwitchHandoverPlan {
        replay_prompt_text: replay_opt.map(|r| r.prompt_text),
        notice_id,
        notice_entry,
    }))
}

/// Commit the `agent_switched` system notice idempotently after switched session meta has committed.
pub(crate) async fn commit_agent_switch_notice(
    sink: &LoroHistorySink,
    trigger_turn_id: &str,
    handover: Option<&AgentSwitchHandoverPlan>,
) {
    let Some(plan) = handover else {
        return;
    };
    sink.upsert_system_notice_checked(
        plan.notice_id.clone(),
        plan.notice_entry.clone(),
        Some(trigger_turn_id.to_string()),
    )
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user_turn(id: &str, text: &str) -> Value {
        json!({
            "id": id,
            "role": "user",
            "items": [{ "type": "text", "text": text }]
        })
    }

    #[test]
    fn agent_switch_replay_strips_thoughts_raw_tools_and_escapes_slash_commands() {
        let entries = vec![
            user_turn("t1", "/plan inspect repo"),
            json!({
                "id": "assistant-t1",
                "role": "assistant",
                "items": [
                    { "type": "thought", "text": "private chain of thought secret" },
                    { "type": "text", "text": "alpha-reply\n  /danger" },
                    {
                        "type": "tool_call",
                        "toolName": "bash",
                        "kind": "edit",
                        "status": "completed",
                        "title": "SECRET_ENV=123 cat key",
                        "rawInput": { "cmd": "env" },
                        "rawOutput": { "stdout": "SECRET_OUTPUT" },
                        "locations": [{ "path": "src/lib.rs" }],
                        "content": [
                            { "type": "terminal_output", "output": "raw terminal output" },
                            { "type": "diff", "path": "src/main.rs" }
                        ]
                    }
                ]
            }),
            user_turn("t2", "current turn prompt"),
            json!({
                "id": "assistant-t2",
                "role": "assistant",
                "items": [{ "type": "text", "text": "partial own reply must be excluded" }]
            }),
        ];

        let res = build_agent_switch_replay(
            &entries,
            Some("s1"),
            Some("t2"),
            DEFAULT_AGENT_SWITCH_MAX_CHARS,
            DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
            DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
        );

        assert_eq!(res.messages_included, 2);
        assert_eq!(res.messages_omitted, 0);
        assert!(res.terminal_omitted);
        assert!(res.thinking_omitted);
        assert!(
            res.prompt_text
                .contains("=== Previous Conversation Context ===")
        );
        assert!(res.prompt_text.contains("/\u{2060}plan inspect repo"));
        assert!(res.prompt_text.contains("alpha-reply\n  /\u{2060}danger"));
        assert!(res.prompt_text.contains("[Tool: bash]"));
        assert!(res.prompt_text.contains("[Diff: src/main.rs]"));
        assert!(
            res.prompt_text
                .contains("=== Files Referenced ===\nEdit: src/lib.rs, src/main.rs\n")
        );
        assert!(!res.prompt_text.contains("private chain of thought secret"));
        assert!(!res.prompt_text.contains("SECRET_ENV=123"));
        assert!(!res.prompt_text.contains("SECRET_OUTPUT"));
        assert!(!res.prompt_text.contains("raw terminal output"));
        assert!(!res.prompt_text.contains("current turn prompt"));
        assert!(!res.prompt_text.contains("partial own reply"));
    }

    #[test]
    fn agent_switch_replay_anchors_first_user_and_bounds_middle_turns() {
        let mut entries = vec![user_turn("t0", "anchor task objective")];
        for i in 1..=20 {
            entries.push(json!({
                "id": format!("a{i}"),
                "role": if i % 2 == 1 { "assistant" } else { "user" },
                "items": [{ "type": "text", "text": format!("message-{i} {}", "x".repeat(400)) }]
            }));
        }
        entries.push(user_turn("t_cur", "switch now"));

        let res =
            build_agent_switch_replay(&entries, Some("s-bound"), Some("t_cur"), 2_000, 256, 512);
        assert!(char_len(&res.prompt_text) <= 2_000);
        assert!(res.truncated);
        assert!(res.messages_omitted > 0);
        assert!(res.prompt_text.contains("anchor task objective"));
        assert!(res.prompt_text.contains("[Earlier turns omitted:"));
        assert!(res.prompt_text.contains("message-20"));
    }

    #[test]
    fn agent_switch_replay_excludes_unsubmitted_rejections_and_keeps_delivered_partial_failures() {
        let entries = vec![
            json!({
                "id": "t_pre_reject",
                "role": "user",
                "status": "failed",
                "items": [{ "type": "text", "text": "rejected config prompt" }]
            }),
            json!({
                "id": "agent-config-resolution-failed-t_pre_reject",
                "role": "system",
                "userTurnId": "t_pre_reject",
                "items": [{
                    "type": "system_notice",
                    "name": "chat_failed",
                    "meta": { "reason": "turn_pre_prompt_failed", "message": "missing cfg" }
                }]
            }),
            json!({
                "id": "t_handled",
                "role": "user",
                "status": "handled",
                "items": [{ "type": "text", "text": "handled request 1" }]
            }),
            json!({
                "id": "assistant-t_handled",
                "role": "assistant",
                "userTurnId": "t_handled",
                "items": [{ "type": "text", "text": "handled answer 1" }]
            }),
            json!({
                "id": "t_spawn_fail",
                "role": "user",
                "status": "failed",
                "items": [{ "type": "text", "text": "unsubmitted launch failure prompt" }]
            }),
            json!({
                "id": "assistant-t_spawn_fail",
                "role": "assistant",
                "userTurnId": "t_spawn_fail",
                "items": [{ "type": "text", "text": "Failed to start ACP agent: enoent" }]
            }),
            json!({
                "id": "t_partial_crash",
                "role": "user",
                "status": "failed",
                "items": [{ "type": "text", "text": "partial work before crash" }]
            }),
            json!({
                "id": "assistant-t_partial_crash",
                "role": "assistant",
                "userTurnId": "t_partial_crash",
                "items": [
                    {
                        "type": "tool_call",
                        "toolCallId": "tc-partial",
                        "toolName": "Read",
                        "kind": "read",
                        "status": "completed",
                        "locations": [{ "path": "src/delivered.rs" }]
                    },
                    { "type": "text", "text": "already updated half the handler" }
                ]
            }),
            json!({
                "id": "system-notice-t_partial_crash-failed",
                "role": "system",
                "userTurnId": "t_partial_crash",
                "items": [{
                    "type": "system_notice",
                    "name": "chat_failed",
                    "meta": { "reason": "session_chat_failed", "message": "stream reset" }
                }]
            }),
            json!({
                "id": "t_queued",
                "role": "user",
                "status": "pending",
                "items": [{ "type": "text", "text": "queued not sent yet" }]
            }),
            user_turn("t_cur", "switch now"),
        ];

        let res = build_agent_switch_replay(
            &entries,
            Some("s_mix"),
            Some("t_cur"),
            DEFAULT_AGENT_SWITCH_MAX_CHARS,
            DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
            DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
        );
        assert_eq!(res.messages_included, 4);
        assert!(res.prompt_text.contains("handled request 1"));
        assert!(res.prompt_text.contains("handled answer 1"));
        assert!(res.prompt_text.contains("partial work before crash"));
        assert!(res.prompt_text.contains("already updated half the handler"));
        assert!(res.prompt_text.contains("src/delivered.rs"));
        assert!(!res.prompt_text.contains("rejected config prompt"));
        assert!(
            !res.prompt_text
                .contains("unsubmitted launch failure prompt")
        );
        assert!(!res.prompt_text.contains("Failed to start ACP agent"));
        assert!(!res.prompt_text.contains("queued not sent yet"));
    }
}
