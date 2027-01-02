//! Pure session item, entry, metadata, composer, execution, and usage projection.
//!
//! Aligns byte-for-byte with `packages/cloud-runtime/src/runtime/project.ts`,
//! `execution.ts`, `operation-presentation.ts`, `protocol/message-references.ts`,
//! `protocol/message-quotes.ts`, `protocol/message-author.ts`,
//! `protocol/turnMetadata.ts`, `protocol/permissionQuestions.ts`,
//! `protocol/session-composer.ts`, and `protocol/session-usage.ts`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};

const WORKTREE_OUTPUT_TAIL: usize = 8000;
const MESSAGE_QUOTE_VERSION: u64 = 1;
const QUOTE_HEADER: &str = "<message-quote>\nQuoted message (context):\n";
const QUOTE_FOOTER: &str = "\n</message-quote>";

/// Tracks monotonic per-entry, per-item, and snapshot revisions across updates.
#[derive(Debug, Clone, Default)]
pub struct SessionProjectionTracker {
    pub(crate) revision: u64,
    revs: HashMap<String, (u64, u64)>,
    // Populated only by the Loro display cache. Ordinals are stable until
    // the owning row or list is replaced.
    tool_summaries: HashMap<usize, HashMap<usize, Value>>,
}

impl SessionProjectionTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn current_revision(&self) -> u64 {
        self.revision
    }

    pub fn next_revision(&mut self) -> u64 {
        self.revision = self.revision.saturating_add(1);
        self.revision
    }

    pub fn item_rev(&self, entry_id: &str, item_id: &str) -> u64 {
        self.revs
            .get(&format!("{entry_id}/{item_id}"))
            .map_or(0, |(rev, _)| *rev)
    }

    /// Drop positional summaries when installing a new history baseline.
    pub fn clear_loro_tools(&mut self) {
        self.tool_summaries.clear();
    }

    /// Drop summaries for rows that left the display window.
    pub fn release_loro_tools_before(&mut self, end: usize) {
        self.tool_summaries.retain(|index, _| *index >= end);
    }

    /// A detail request for this row needs the original local Loro data.
    pub fn has_loro_tools(&self, row: usize) -> bool {
        self.tool_summaries
            .get(&row)
            .is_some_and(|items| !items.is_empty())
    }

    /// Prepare a newly loaded normalized row. The display keeps tool summaries
    /// and execution fields. The local document remains the source for details.
    pub fn prepare_loro_row(&mut self, index: usize, row: &mut Value) {
        self.tool_summaries.remove(&index);
        if row.get("role").and_then(Value::as_str) != Some("assistant") {
            return;
        }
        let len = row
            .get("items")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        for j in 0..len {
            self.prepare_loro_item(index, row, j);
        }
    }

    /// Replace a single item after a path update, preserving sibling revisions.
    pub fn prepare_loro_item(&mut self, index: usize, row: &mut Value, j: usize) {
        if let Some(cached) = self.tool_summaries.get_mut(&index) {
            cached.remove(&j);
        }
        if row.get("role").and_then(Value::as_str) != Some("assistant") {
            return;
        }
        let Some(item) = row.get("items").and_then(|items| items.get(j)) else {
            return;
        };
        if item.get("type").and_then(Value::as_str) != Some("tool_call")
            || !["content", "rawInput", "rawOutput"]
                .iter()
                .any(|k| item.get(k).is_some_and(|v| !v.is_null()))
        {
            return;
        }
        let id = row
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("idx:{index}"));
        let summary = summarize_item(self, item, &id, &format!("idx:{index}:{j}"), None);
        self.tool_summaries
            .entry(index)
            .or_default()
            .insert(j, summary);
        if let Some(tool) = row["items"][j].as_object_mut() {
            for field in ["rawInput", "rawOutput", "content"] {
                tool.remove(field);
            }
        }
    }

    // A revision is a UI change hint. Never retain a second copy of tool
    // results or conversation text as the previous revision's fingerprint.
    fn bump(&mut self, key: String, data: impl Hash) -> u64 {
        let mut hasher = DefaultHasher::new();
        data.hash(&mut hasher);
        let fingerprint = hasher.finish();
        if let Some((prev_rev, prev_fp)) = self.revs.get(&key)
            && *prev_fp == fingerprint
        {
            return *prev_rev;
        }
        let rev = self.revs.get(&key).map_or(1, |(r, _)| r.saturating_add(1));
        self.revs.insert(key, (rev, fingerprint));
        rev
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageReference {
    pub start: usize,
    pub end: usize,
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mark: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote_version: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageQuote {
    pub id: String,
    pub text: String,
    pub comment: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsage {
    pub context: Option<ContextWindowUsageSummary>,
    pub is_context_compacting: bool,
    pub quota_eligible: bool,
    pub quota: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextWindowUsageSummary {
    pub used: u64,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionComposerProjection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_agent_config_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_option_values: Option<BTreeMap<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_role_id: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_server_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SteerReceipt {
    pub target_id: String,
    pub state: String,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct ExecutionMeta {
    pub execution_id: Option<String>,
    pub execution_finished: Option<bool>,
    pub steer_count: Option<usize>,
    pub delivery: Option<String>,
    pub hold_open: Option<bool>,
}

pub(crate) fn trimmed_non_empty(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn finite_number(val: Option<&Value>) -> Option<f64> {
    val.and_then(Value::as_f64).filter(|v| v.is_finite())
}

fn non_neg_number(val: Option<&Value>) -> Option<f64> {
    finite_number(val).filter(|v| *v >= 0.0)
}

fn is_sensitive_option_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("apikey")
        || lower.contains("auth")
        || lower.contains("bearer")
        || lower.contains("credential")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("secret")
        || lower.contains("token")
}

pub(crate) fn sanitize_config_option_values(raw: Option<&Value>) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    let Some(obj) = raw.and_then(Value::as_object) else {
        return out;
    };
    for (k, v) in obj {
        if out.len() >= 64 {
            break;
        }
        if k.is_empty() || k.len() > 128 || is_sensitive_option_key(k) {
            continue;
        }
        let valid = v.is_boolean() || v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 512);
        if valid {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn slice_utf16(s: &str, start_u16: usize, end_u16: usize) -> Option<String> {
    if start_u16 > end_u16 {
        return None;
    }
    let mut u16_pos = 0usize;
    let mut start_byte = None;
    let mut end_byte = None;
    for (byte_idx, ch) in s.char_indices() {
        if u16_pos == start_u16 {
            start_byte = Some(byte_idx);
        }
        if u16_pos == end_u16 {
            end_byte = Some(byte_idx);
            break;
        }
        u16_pos += ch.len_utf16();
    }
    if u16_pos == end_u16 && end_byte.is_none() {
        end_byte = Some(s.len());
    }
    if u16_pos == start_u16 && start_byte.is_none() {
        start_byte = Some(s.len());
    }
    s.get(start_byte?..end_byte?).map(ToOwned::to_owned)
}

fn read_message_quote(text: &str, version: Option<u64>) -> Option<String> {
    if version != Some(MESSAGE_QUOTE_VERSION) {
        return None;
    }
    let inner = text
        .strip_prefix(QUOTE_HEADER)
        .and_then(|s| s.strip_suffix(QUOTE_FOOTER))?;
    let mut lines = Vec::new();
    for line in inner.split('\n') {
        let stripped = line.strip_prefix("> ")?;
        lines.push(stripped);
    }
    Some(lines.join("\n"))
}

fn message_quote_spans(
    text: &str,
    input: Option<&Value>,
) -> Vec<(usize, usize, String, Option<String>, String)> {
    let Some(arr) = input.and_then(Value::as_array) else {
        return Vec::new();
    };
    let text_u16_len = utf16_len(text);
    let mut candidates = Vec::new();
    for span in arr {
        let Some(obj) = span.as_object() else {
            continue;
        };
        if obj.get("kind").and_then(Value::as_str) != Some("message_quote") {
            continue;
        }
        let Some(start) = obj
            .get("start")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
        else {
            continue;
        };
        let Some(end) = obj
            .get("end")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
        else {
            continue;
        };
        if end <= start || end > text_u16_len {
            continue;
        }
        let Some(label) = obj
            .get("label")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let target = obj
            .get("target")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let version = obj.get("quoteVersion").and_then(Value::as_u64);
        let Some(slice) = slice_utf16(text, start, end) else {
            continue;
        };
        let Some(quote) = read_message_quote(&slice, version) else {
            continue;
        };
        candidates.push((start, end, label.to_string(), target, quote));
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    let mut out = Vec::new();
    let mut last_end = 0usize;
    for item in candidates {
        if item.0 < last_end {
            continue;
        }
        last_end = item.1;
        out.push(item);
    }
    out
}

pub fn split_message_quotes(text: &str, spans: Option<&Value>) -> (String, Vec<MessageQuote>) {
    let quotes = message_quote_spans(text, spans);
    if quotes.is_empty() {
        return (text.to_string(), Vec::new());
    }
    let main_text = slice_utf16(text, 0, quotes[0].0)
        .unwrap_or_default()
        .trim()
        .to_string();
    let mut out = Vec::with_capacity(quotes.len());
    for (idx, (_, end, _, target, quote)) in quotes.iter().enumerate() {
        let next_start = quotes.get(idx + 1).map_or_else(|| utf16_len(text), |q| q.0);
        let comment = slice_utf16(text, *end, next_start)
            .unwrap_or_default()
            .trim()
            .to_string();
        out.push(MessageQuote {
            id: target.clone().unwrap_or_else(|| format!("quote-{idx}")),
            text: quote.clone(),
            comment,
        });
    }
    (main_text, out)
}

fn reference_label(kind: &str, label: &str, mark: Option<&str>) -> String {
    if kind == "agent_role" {
        let emoji = mark.filter(|m| m.chars().count() <= 32).unwrap_or("🪼");
        return format!("{emoji} {label}");
    }
    let sigil = match kind {
        "skill" => "$",
        "issue" | "pr" => "#",
        "command" | "prompt_shortcut" => "/",
        _ => "@",
    };
    if label.starts_with(sigil) {
        label.to_string()
    } else {
        format!("{sigil}{label}")
    }
}

/// Presents a user message text with valid reference/quote spans resolved.
pub fn present_message_text(
    text: &str,
    spans_input: Option<&Value>,
) -> (String, Vec<MessageReference>, Option<String>) {
    let quotes = message_quote_spans(text, spans_input);
    let mut valid_spans: Vec<MessageReference> = Vec::new();
    let valid_kinds = [
        "file",
        "dir",
        "skill",
        "session",
        "command",
        "prompt_shortcut",
        "agent_role",
        "issue",
        "pr",
        "mention",
    ];
    let text_u16_len = utf16_len(text);
    if let Some(arr) = spans_input.and_then(Value::as_array) {
        let mut sorted: Vec<MessageReference> = arr
            .iter()
            .filter_map(|v| serde_json::from_value::<MessageReference>(v.clone()).ok())
            .collect();
        sorted.sort_by_key(|s| s.start);
        let mut cursor_end = 0usize;
        for span in sorted {
            if span.start < cursor_end
                || span.end <= span.start
                || span.end > text_u16_len
                || !valid_kinds.contains(&span.kind.as_str())
                || span.label.trim().is_empty()
                || span.label.len() > 2048
                || span.label.contains(['\r', '\n'])
                || quotes.iter().any(|q| span.start < q.1 && span.end > q.0)
            {
                continue;
            }
            if slice_utf16(text, span.start, span.end).is_none() {
                continue;
            }
            cursor_end = span.end;
            valid_spans.push(span);
        }
    }

    if valid_spans.is_empty() && quotes.is_empty() {
        return (text.to_string(), Vec::new(), None);
    }

    enum SpanOrQuote {
        Ref(MessageReference),
        Quote(usize, usize, String, Option<String>, String),
    }
    let mut ordered: Vec<(usize, SpanOrQuote)> = Vec::new();
    for s in valid_spans {
        ordered.push((s.start, SpanOrQuote::Ref(s)));
    }
    for q in quotes {
        ordered.push((q.0, SpanOrQuote::Quote(q.0, q.1, q.2, q.3, q.4)));
    }
    ordered.sort_by_key(|(start, _)| *start);

    let mut cursor_u16 = 0usize;
    let mut result = String::new();
    let mut out_refs = Vec::with_capacity(ordered.len());
    for (_, entry) in ordered {
        match entry {
            SpanOrQuote::Quote(start, end, label, target, quote) => {
                if let Some(prefix) = slice_utf16(text, cursor_u16, start) {
                    result.push_str(&prefix);
                }
                let out_start = utf16_len(&result);
                result.push_str(&quote);
                let out_end = utf16_len(&result);
                out_refs.push(MessageReference {
                    start: out_start,
                    end: out_end,
                    kind: "message_quote".to_string(),
                    label,
                    target,
                    mark: None,
                    quote_version: Some(MESSAGE_QUOTE_VERSION),
                    quote: Some(quote),
                });
                cursor_u16 = end;
            }
            SpanOrQuote::Ref(mut span) => {
                if let Some(prefix) = slice_utf16(text, cursor_u16, span.start) {
                    result.push_str(&prefix);
                }
                let out_start = utf16_len(&result);
                let display = reference_label(&span.kind, &span.label, span.mark.as_deref());
                result.push_str(&display);
                let out_end = utf16_len(&result);
                cursor_u16 = span.end;
                span.start = out_start;
                span.end = out_end;
                out_refs.push(span);
            }
        }
    }
    if let Some(tail) = slice_utf16(text, cursor_u16, text_u16_len) {
        result.push_str(&tail);
    }
    let copy_text = (result != text).then(|| text.to_string());
    (result, out_refs, copy_text)
}

fn present_user_text_item(item: &Value) -> Value {
    if item.get("type").and_then(Value::as_str) != Some("text") {
        return item.clone();
    }
    let text = item.get("text").and_then(Value::as_str).unwrap_or("");
    let (presented, refs, copy_text) = present_message_text(text, item.get("spans"));
    let mut obj = item.as_object().cloned().unwrap_or_default();
    obj.remove("copyText");
    obj.insert("text".to_string(), Value::String(presented));
    if let Some(ct) = copy_text {
        obj.insert("copyText".to_string(), Value::String(ct));
    }
    if !refs.is_empty()
        && let Ok(refs_val) = serde_json::to_value(refs)
    {
        obj.insert("references".to_string(), refs_val);
    }
    Value::Object(obj)
}

fn normalize_attachment_encryption(raw: Option<&Value>) -> Option<Value> {
    let obj = raw?.as_object()?;
    if obj.get("v").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let key = obj.get("key").and_then(Value::as_str)?;
    let resource_id = obj.get("resourceId").and_then(Value::as_str)?;
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .filter(|k| *k == "file" || *k == "image")?;
    let size_bytes = obj
        .get("sizeBytes")
        .and_then(Value::as_u64)
        .filter(|s| *s > 0)?;
    let file_name = obj.get("fileName").and_then(Value::as_str)?;
    let mime_type = obj.get("mimeType").and_then(Value::as_str)?;
    let parts = obj.get("parts").and_then(Value::as_array)?;
    if parts.is_empty()
        || !parts
            .iter()
            .all(|p| p.as_str().is_some_and(|s| !s.is_empty()))
    {
        return None;
    }
    Some(json!({
        "v": 1,
        "key": key,
        "resourceId": resource_id,
        "kind": kind,
        "sizeBytes": size_bytes,
        "fileName": file_name,
        "mimeType": mime_type,
        "parts": parts,
    }))
}

fn parse_question_meta(meta: Option<&Value>) -> Option<Value> {
    let root = meta?.as_object()?;
    let candidates: [(&str, Option<&Map<String, Value>>); 3] = [
        (
            "lody",
            root.get("lody")
                .and_then(Value::as_object)
                .and_then(|o| o.get("elicitation"))
                .and_then(Value::as_object),
        ),
        (
            "claude",
            root.get("claudeCode")
                .and_then(Value::as_object)
                .and_then(|o| o.get("askUserQuestion"))
                .and_then(Value::as_object),
        ),
        (
            "codex",
            root.get("codex")
                .and_then(Value::as_object)
                .and_then(|o| o.get("requestUserInput"))
                .and_then(Value::as_object),
        ),
    ];
    for (source, raw_opt) in candidates {
        let Some(raw) = raw_opt else {
            continue;
        };
        if source == "lody" && raw.get("version").and_then(Value::as_u64) != Some(1) {
            continue;
        }
        let Some(raw_questions) = raw.get("questions").and_then(Value::as_array) else {
            continue;
        };
        if raw_questions.is_empty() {
            continue;
        }
        let mut questions = Vec::with_capacity(raw_questions.len());
        let mut valid_all = true;
        for q_val in raw_questions {
            let Some(q) = q_val.as_object() else {
                valid_all = false;
                break;
            };
            let Some(q_text) = q.get("question").and_then(Value::as_str) else {
                valid_all = false;
                break;
            };
            let Some(header) = q.get("header").and_then(Value::as_str) else {
                valid_all = false;
                break;
            };
            if source == "codex" && !q.get("id").is_some_and(Value::is_string) {
                valid_all = false;
                break;
            }
            let opts_arr = if source == "codex" && q.get("options").is_none() {
                Vec::new()
            } else if let Some(arr) = q.get("options").and_then(Value::as_array) {
                arr.clone()
            } else {
                valid_all = false;
                break;
            };
            let mut options = Vec::with_capacity(opts_arr.len());
            for opt_val in &opts_arr {
                let Some(o) = opt_val.as_object() else {
                    valid_all = false;
                    break;
                };
                let Some(lbl) = o.get("label").and_then(Value::as_str) else {
                    valid_all = false;
                    break;
                };
                let mut opt_map = Map::new();
                opt_map.insert("label".to_string(), json!(lbl));
                if let Some(desc) = o.get("description").and_then(Value::as_str) {
                    opt_map.insert("description".to_string(), json!(desc));
                }
                if let Some(prev) = o.get("preview").and_then(Value::as_str) {
                    opt_map.insert("preview".to_string(), json!(prev));
                }
                options.push(Value::Object(opt_map));
            }
            if !valid_all {
                break;
            }
            let mut q_map = Map::new();
            q_map.insert("header".to_string(), json!(header));
            q_map.insert("question".to_string(), json!(q_text));
            q_map.insert("options".to_string(), Value::Array(options));
            q_map.insert(
                "multiSelect".to_string(),
                json!(
                    source != "codex"
                        && q.get("multiSelect").and_then(Value::as_bool) == Some(true)
                ),
            );
            if source != "claude" {
                if let Some(id) = q.get("id").and_then(Value::as_str) {
                    q_map.insert("id".to_string(), json!(id));
                }
                let allow_custom = if source == "codex" {
                    q.get("allowCustomAnswer").and_then(Value::as_bool) == Some(true)
                        || q.get("isOther").and_then(Value::as_bool) == Some(true)
                        || q.get("is_other").and_then(Value::as_bool) == Some(true)
                } else {
                    q.get("allowCustomAnswer").and_then(Value::as_bool) == Some(true)
                };
                if allow_custom {
                    q_map.insert("allowCustomAnswer".to_string(), json!(true));
                }
                let is_secret = q.get("isSecret").and_then(Value::as_bool) == Some(true)
                    || (source == "codex"
                        && q.get("is_secret").and_then(Value::as_bool) == Some(true));
                q_map.insert("isSecret".to_string(), json!(is_secret));
            }
            questions.push(Value::Object(q_map));
        }
        if !valid_all || questions.len() != raw_questions.len() {
            continue;
        }
        let allow_custom_answer = if source == "claude" {
            raw.get("allowCustomAnswer").and_then(Value::as_bool) == Some(true)
        } else {
            questions
                .iter()
                .any(|q| q.get("allowCustomAnswer").and_then(Value::as_bool) == Some(true))
        };
        let version = if source == "claude" {
            raw.get("version").and_then(Value::as_u64).unwrap_or(1)
        } else {
            1
        };
        let mut out = Map::new();
        out.insert("source".to_string(), json!(source));
        out.insert("version".to_string(), json!(version));
        out.insert("questions".to_string(), Value::Array(questions));
        out.insert("allowCustomAnswer".to_string(), json!(allow_custom_answer));
        if source == "lody"
            && let Some(secs) = finite_number(raw.get("autoResolveAtEpochSeconds"))
        {
            out.insert("autoResolveAt".to_string(), json!(secs * 1000.0));
        } else if source != "claude"
            && let Some(ms) = finite_number(raw.get("autoResolveAt"))
        {
            out.insert("autoResolveAt".to_string(), json!(ms));
        }
        return Some(Value::Object(out));
    }
    None
}

fn plan_exit_markdown(raw: &Value) -> Option<String> {
    if let Some(plan) = raw
        .get("rawInput")
        .and_then(|r| r.get("plan"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(plan.to_string());
    }
    let blocks = raw.get("content").and_then(Value::as_array)?;
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("content")
            && block.pointer("/content/type").and_then(Value::as_str) == Some("text")
            && let Some(txt) = block
                .pointer("/content/text")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            return Some(txt.to_string());
        }
    }
    None
}

fn count_diff(content: Option<&Value>) -> Option<(Option<String>, usize, usize)> {
    let arr = content?.as_array()?;
    let mut added = 0usize;
    let mut removed = 0usize;
    let mut path: Option<String> = None;
    for block in arr {
        if block.get("type").and_then(Value::as_str) != Some("diff") {
            continue;
        }
        if path.is_none() {
            path = block
                .get("path")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
        }
        let old_text = block.get("oldText").and_then(Value::as_str).unwrap_or("");
        let new_text = block.get("newText").and_then(Value::as_str).unwrap_or("");
        let before_lines: Vec<&str> = old_text.split('\n').collect();
        let after_lines: Vec<&str> = new_text.split('\n').collect();
        let shared: HashSet<&str> = before_lines.iter().copied().collect();
        for line in &after_lines {
            if !shared.contains(line) {
                added += 1;
            }
        }
        let target: HashSet<&str> = after_lines.iter().copied().collect();
        for line in &before_lines {
            if !target.contains(line) {
                removed += 1;
            }
        }
    }
    if path.is_none() && added == 0 && removed == 0 {
        None
    } else {
        Some((path, added, removed))
    }
}

fn operation_presentation(raw: &Value) -> Value {
    let mut cards: Vec<Value> = Vec::new();
    let mut notices: Vec<Value> = Vec::new();
    let op_kind = raw
        .get("operationKind")
        .and_then(Value::as_str)
        .unwrap_or("");
    let creates = matches!(op_kind, "session_create" | "session_create_many");
    let chats = matches!(op_kind, "session_chat" | "session_chat_many");
    let item_type = raw.get("type").and_then(Value::as_str).unwrap_or("");

    if item_type == "operation_progress" {
        if !creates && !chats {
            return json!({ "cards": cards, "notices": notices });
        }
        if let Some(items) = raw.get("items").and_then(Value::as_array) {
            for (idx, item) in items.iter().enumerate() {
                let Some(sid) = item
                    .pointer("/target/sessionId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let mut card = Map::new();
                card.insert("id".to_string(), json!(idx.to_string()));
                card.insert(
                    "kind".to_string(),
                    json!(if creates { "created" } else { "reply" }),
                );
                card.insert("sessionId".to_string(), json!(sid));
                if let Some(lbl) = item.get("label").and_then(Value::as_str) {
                    card.insert("label".to_string(), json!(lbl));
                }
                let st = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                card.insert("status".to_string(), json!(st));
                cards.push(Value::Object(card));
            }
        }
        return json!({ "cards": cards, "notices": notices });
    }

    if item_type == "operation_completion_batch" {
        let mut seen_card_ids = HashSet::new();
        let members = raw
            .get("members")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for (member_idx, member) in members.iter().enumerate() {
            let pres = operation_presentation(member);
            let delivery_prefix = member
                .get("deliveryId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("member-{member_idx}"));
            if let Some(m_cards) = pres.get("cards").and_then(Value::as_array) {
                for card in m_cards {
                    let orig_id = card.get("id").and_then(Value::as_str).unwrap_or("0");
                    let mut card_id = format!("{delivery_prefix}/{orig_id}");
                    if seen_card_ids.contains(&card_id) {
                        card_id = format!("{delivery_prefix}/{member_idx}/{orig_id}");
                        let mut suffix = 1usize;
                        while seen_card_ids.contains(&card_id) {
                            card_id = format!("{delivery_prefix}/{member_idx}/{orig_id}#{suffix}");
                            suffix += 1;
                        }
                    }
                    seen_card_ids.insert(card_id.clone());
                    let mut cloned = card.clone();
                    if let Some(obj) = cloned.as_object_mut() {
                        obj.insert("id".to_string(), json!(card_id));
                    }
                    cards.push(cloned);
                }
            }
            if let Some(m_notices) = pres.get("notices").and_then(Value::as_array) {
                notices.extend(m_notices.iter().cloned());
            }
        }
        let member_count = raw.get("memberCount").and_then(Value::as_u64);
        let delivery_unknown = raw.get("deliveryStatus").and_then(Value::as_str) == Some("unknown");
        if delivery_unknown
            || member_count.is_some_and(|mc| (members.len() as u64) < mc)
            || !cards.is_empty()
            || !notices.is_empty()
        {
            let mut batch_notice = Map::new();
            batch_notice.insert(
                "kind".to_string(),
                json!(if delivery_unknown {
                    "batchUnknown"
                } else {
                    "batch"
                }),
            );
            if let Some(mc) = member_count {
                batch_notice.insert("count".to_string(), json!(mc));
            }
            notices.insert(0, Value::Object(batch_notice));
        }
        return json!({ "cards": cards, "notices": notices });
    }

    let Some(completion) = raw.get("completion") else {
        return json!({ "cards": cards, "notices": notices });
    };
    let comp_type = completion.get("type").and_then(Value::as_str).unwrap_or("");
    let results = if comp_type == "result" {
        completion
            .pointer("/value/items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    } else {
        completion
            .pointer("/partial/items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let failed = results
        .iter()
        .filter(|it| it.get("status").and_then(Value::as_str) == Some("failed"))
        .count();
    let cancelled = results
        .iter()
        .filter(|it| it.get("status").and_then(Value::as_str) == Some("cancelled"))
        .count();
    if comp_type == "error" || (failed > 0 && failed == results.len()) {
        let mut n = Map::new();
        n.insert("kind".to_string(), json!("failed"));
        if let Some(msg) = completion.pointer("/error/message").and_then(Value::as_str) {
            n.insert("detail".to_string(), json!(msg));
        }
        notices.push(Value::Object(n));
    } else if comp_type == "cancelled" || (cancelled > 0 && cancelled == results.len()) {
        notices.push(json!({ "kind": "cancelled" }));
    } else if failed + cancelled > 0 {
        notices.push(json!({ "kind": "partial" }));
    }

    let has_progress = raw.get("progressMessageId").is_some_and(|v| !v.is_null());
    for (idx, item) in results.iter().enumerate() {
        let st = item
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        if creates && has_progress && st != "failed" && st != "cancelled" {
            continue;
        }
        let sid = item
            .pointer("/target/sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let Some(sid) = sid else {
            if st == "failed" || st == "cancelled" {
                let mut detail_parts = Vec::new();
                if let Some(lbl) = item
                    .get("label")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    detail_parts.push(lbl);
                }
                if let Some(msg) = item
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    detail_parts.push(msg);
                }
                notices.push(json!({
                    "kind": st,
                    "detail": detail_parts.join(": "),
                }));
            }
            continue;
        };
        let mut card = Map::new();
        card.insert("id".to_string(), json!(idx.to_string()));
        card.insert(
            "kind".to_string(),
            json!(if creates { "created" } else { "reply" }),
        );
        card.insert("sessionId".to_string(), json!(sid));
        if let Some(lbl) = item.get("label").and_then(Value::as_str) {
            card.insert("label".to_string(), json!(lbl));
        }
        card.insert(
            "status".to_string(),
            json!(if st == "active" { "running" } else { st }),
        );
        if st == "failed"
            && let Some(msg) = item.pointer("/error/message").and_then(Value::as_str)
        {
            card.insert("detail".to_string(), json!(msg));
        }
        if st == "succeeded" {
            if let Some(txt) = item.pointer("/output/text").and_then(Value::as_str) {
                card.insert("reply".to_string(), json!(txt));
            }
            if let Some(trunc) = item.pointer("/output/truncated").and_then(Value::as_bool) {
                card.insert("replyTruncated".to_string(), json!(trunc));
            }
        }
        cards.push(Value::Object(card));
    }

    json!({ "cards": cards, "notices": notices })
}

fn task_group(raw: &Value) -> &'static str {
    if raw.get("taskKind").and_then(Value::as_str) == Some("scheduled") {
        return "tasks";
    }
    if raw
        .get("subagentType")
        .is_some_and(|v| !v.is_null() && v != "")
        || raw.get("run").is_some_and(|v| !v.is_null())
    {
        return "subagents";
    }
    let kind = raw
        .get("taskType")
        .or_else(|| raw.get("actor"))
        .and_then(Value::as_str);
    if matches!(kind, Some("local_bash" | "mcp_task" | "monitor_mcp")) {
        "tasks"
    } else {
        "subagents"
    }
}

fn unique_item_id(
    seen: &mut HashSet<String>,
    candidate: &str,
    fallback_identity: &str,
    index: usize,
) -> String {
    let base = if !candidate.is_empty() {
        candidate.to_string()
    } else {
        fallback_identity.to_string()
    };
    if seen.insert(base.clone()) {
        return base;
    }
    let with_identity = format!("{base}#{fallback_identity}");
    if seen.insert(with_identity.clone()) {
        return with_identity;
    }
    let mut seq = index;
    loop {
        let next = format!("{base}#{seq}");
        if seen.insert(next.clone()) {
            return next;
        }
        seq += 1;
    }
}

fn deduplicate_item_ids(mut items: Vec<Value>, identities: &[String]) -> Vec<Value> {
    let mut seen = HashSet::with_capacity(items.len());
    for (idx, item) in items.iter_mut().enumerate() {
        let fallback = identities.get(idx).map(String::as_str).unwrap_or("idx:0");
        let cur = item
            .get("itemId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let next = unique_item_id(&mut seen, &cur, fallback, idx);
        if next != cur
            && let Some(obj) = item.as_object_mut()
        {
            obj.insert("itemId".to_string(), Value::String(next));
        }
    }
    items
}

pub(crate) fn summarize_item(
    tracker: &mut SessionProjectionTracker,
    raw: &Value,
    entry_id: &str,
    identity: &str,
    parent_item_id: Option<&str>,
) -> Value {
    let item_type = raw.get("type").and_then(Value::as_str).unwrap_or("unknown");
    let local_id = if matches!(item_type, "tool_call" | "permission_request")
        && let Some(tcid) = raw
            .get("toolCallId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    {
        tcid.to_string()
    } else {
        identity.to_string()
    };
    let item_id = if let Some(parent) = parent_item_id {
        json!([parent, local_id]).to_string()
    } else {
        local_id
    };
    let key = format!("{entry_id}/{item_id}");

    match item_type {
        "operation_progress" | "operation_completion" | "operation_completion_batch" => {
            let op = operation_presentation(raw);
            let rev = tracker.bump(key, op.to_string());
            json!({
                "itemId": item_id,
                "rev": rev,
                "type": item_type,
                "operation": op,
            })
        }
        "system_notice" => {
            let name = raw.get("name").and_then(Value::as_str).unwrap_or("");
            let mut meta_map = Map::new();
            let raw_meta_obj = raw.get("meta").and_then(Value::as_object);
            if let Some(raw_meta) = raw_meta_obj {
                for k in [
                    "reason",
                    "code",
                    "message",
                    "source",
                    "sourceSessionId",
                    "sourceTitle",
                ] {
                    if let Some(s) = raw_meta.get(k).and_then(Value::as_str) {
                        meta_map.insert(k.to_string(), json!(s));
                    }
                }
                if raw_meta.get("truncated").and_then(Value::as_bool) == Some(true) {
                    meta_map.insert("truncated".to_string(), json!(true));
                }
            }
            let proposal = raw_meta_obj.and_then(|rm| project_system_notice_proposal(name, rm));
            let meta_val = Value::Object(meta_map);
            let rev = tracker.bump(
                key,
                json!({ "name": name, "meta": meta_val, "proposal": proposal }).to_string(),
            );
            let mut out = Map::new();
            out.insert("itemId".to_string(), json!(item_id));
            out.insert("rev".to_string(), json!(rev));
            out.insert("type".to_string(), json!("system_notice"));
            out.insert("name".to_string(), json!(name));
            out.insert("meta".to_string(), meta_val);
            if let Some(p) = proposal {
                out.insert("proposal".to_string(), p);
            }
            Value::Object(out)
        }
        "worktree_script"
            if matches!(
                raw.get("phase").and_then(Value::as_str),
                Some("setup" | "cleanup")
            ) && matches!(
                raw.get("status").and_then(Value::as_str),
                Some("in_progress" | "completed" | "failed")
            ) =>
        {
            let phase = raw.get("phase").and_then(Value::as_str).unwrap_or("setup");
            let status = raw
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("in_progress");
            let mut steps = Vec::new();
            if let Some(raw_steps) = raw.get("steps").and_then(Value::as_array) {
                for step in raw_steps {
                    let Some(cmd) = step.get("command").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(st) = step
                        .get("status")
                        .and_then(Value::as_str)
                        .filter(|s| matches!(*s, "in_progress" | "completed" | "failed"))
                    else {
                        continue;
                    };
                    let output_raw = step.get("output").and_then(Value::as_str).unwrap_or("");
                    let tail = if output_raw.chars().count() > WORKTREE_OUTPUT_TAIL {
                        let skip = output_raw.chars().count() - WORKTREE_OUTPUT_TAIL;
                        output_raw.chars().skip(skip).collect::<String>()
                    } else {
                        output_raw.to_string()
                    };
                    steps.push(json!({
                        "command": cmd,
                        "status": st,
                        "output": tail,
                    }));
                }
            }
            let fp = json!({ "phase": phase, "status": status, "steps": steps }).to_string();
            let rev = tracker.bump(key, fp);
            json!({
                "itemId": item_id,
                "rev": rev,
                "type": "worktree_script",
                "phase": phase,
                "status": status,
                "steps": steps,
            })
        }
        "text" => {
            let text = raw.get("text").and_then(Value::as_str).unwrap_or("");
            let copy_text = raw
                .get("copyText")
                .and_then(Value::as_str)
                .filter(|c| *c != text);
            let rev = tracker.bump(key, (item_type, text, copy_text, raw.get("references")));
            let mut out = Map::new();
            out.insert("itemId".to_string(), json!(item_id));
            out.insert("rev".to_string(), json!(rev));
            out.insert("type".to_string(), json!("text"));
            out.insert("text".to_string(), json!(text));
            if let Some(ct) = copy_text {
                out.insert("copyText".to_string(), json!(ct));
            }
            if let Some(refs) = raw
                .get("references")
                .and_then(Value::as_array)
                .filter(|a| !a.is_empty())
            {
                out.insert("references".to_string(), Value::Array(refs.clone()));
            }
            Value::Object(out)
        }
        "thought" => {
            let text = raw.get("text").and_then(Value::as_str).unwrap_or("");
            let rev = tracker.bump(key, (item_type, text));
            json!({
                "itemId": item_id,
                "rev": rev,
                "type": "thought",
                "text": text,
            })
        }
        "proposed_plan" => {
            let turn_id = raw.get("turnId").and_then(Value::as_str).unwrap_or("");
            let markdown = raw.get("markdown").and_then(Value::as_str).unwrap_or("");
            let status = match raw.get("status").and_then(Value::as_str) {
                Some("delta") => "delta",
                Some("completed") => "completed",
                _ => "cleared",
            };
            let is_latest = raw.get("isLatest").and_then(Value::as_bool) == Some(true);
            let fp = json!({
                "turnId": turn_id,
                "markdown": markdown,
                "status": status,
                "isLatest": is_latest,
            })
            .to_string();
            let rev = tracker.bump(key, fp);
            json!({
                "itemId": item_id,
                "rev": rev,
                "type": "proposed_plan",
                "turnId": turn_id,
                "markdown": markdown,
                "status": status,
                "isLatest": is_latest,
            })
        }
        "image" | "image_group" => {
            let raw_sources = if item_type == "image" {
                vec![raw.clone()]
            } else {
                raw.get("images")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
            };
            let images: Vec<Value> = raw_sources
                .iter()
                .filter(|img| {
                    img.get("imageId")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                })
                .map(|img| {
                    let mut m = Map::new();
                    m.insert(
                        "id".to_string(),
                        json!(img.get("imageId").and_then(Value::as_str).unwrap_or("")),
                    );
                    m.insert(
                        "fileName".to_string(),
                        json!(
                            img.get("fileName")
                                .and_then(Value::as_str)
                                .unwrap_or("图片")
                        ),
                    );
                    if let Some(ssid) = img.get("storageSessionId").and_then(Value::as_str) {
                        m.insert("storageSessionId".to_string(), json!(ssid));
                    }
                    if let Some(w) = finite_number(img.get("width")).filter(|v| *v > 0.0) {
                        m.insert("width".to_string(), json!(w));
                    }
                    if let Some(h) = finite_number(img.get("height")).filter(|v| *v > 0.0) {
                        m.insert("height".to_string(), json!(h));
                    }
                    if let Some(enc) = normalize_attachment_encryption(img.get("encryption")) {
                        m.insert("encryption".to_string(), enc);
                    }
                    Value::Object(m)
                })
                .collect();
            let fp = json!(&images).to_string();
            let rev = tracker.bump(key, fp);
            let mut out = Map::new();
            out.insert("itemId".to_string(), json!(item_id));
            out.insert("rev".to_string(), json!(rev));
            out.insert("type".to_string(), json!(item_type));
            if item_type == "image" {
                if let Some(first) = images.first() {
                    out.insert("image".to_string(), first.clone());
                }
            } else {
                out.insert("images".to_string(), Value::Array(images));
            }
            Value::Object(out)
        }
        "file" => {
            let mut file_map = Map::new();
            file_map.insert(
                "id".to_string(),
                json!(raw.get("fileId").and_then(Value::as_str).unwrap_or("")),
            );
            file_map.insert(
                "fileName".to_string(),
                json!(
                    raw.get("fileName")
                        .and_then(Value::as_str)
                        .unwrap_or("附件")
                ),
            );
            if let Some(mime) = raw
                .get("mimeType")
                .and_then(Value::as_str)
                .filter(|s| s.len() <= 255)
            {
                file_map.insert("mimeType".to_string(), json!(mime));
            }
            if let Some(tr) = raw.get("transport").and_then(Value::as_str) {
                file_map.insert("transport".to_string(), json!(tr));
            }
            if let Some(sz) = raw.get("sizeBytes").and_then(Value::as_u64) {
                file_map.insert("sizeBytes".to_string(), json!(sz));
            }
            if let Some(ssid) = raw.get("storageSessionId").and_then(Value::as_str) {
                file_map.insert("storageSessionId".to_string(), json!(ssid));
            }
            if let Some(enc) = normalize_attachment_encryption(raw.get("encryption")) {
                file_map.insert("encryption".to_string(), enc);
            }
            let file_val = Value::Object(file_map);
            let rev = tracker.bump(key, file_val.to_string());
            json!({
                "itemId": item_id,
                "rev": rev,
                "type": "file",
                "file": file_val,
            })
        }
        "tool_call" | "permission_request" => {
            let diff = count_diff(raw.get("content"));
            let kind = raw
                .get("kind")
                .or_else(|| raw.get("toolKind"))
                .and_then(Value::as_str)
                .filter(|s| *s != "tool_call" && *s != "permission_request")
                .unwrap_or("other");
            let plan = if kind == "switch_mode" {
                plan_exit_markdown(raw)
            } else {
                None
            };
            let activity_kind = raw
                .get("activityKind")
                .and_then(Value::as_str)
                .filter(|s| matches!(*s, "context_compaction" | "codex_retry"));
            let pr = if item_type == "permission_request" {
                Some(raw)
            } else {
                raw.get("permissionRequest").filter(|v| v.is_object())
            };
            let permission = if parent_item_id.is_none()
                && let Some(pr_val) = pr
            {
                let question_meta = parse_question_meta(pr_val.get("_meta"));
                let is_question = question_meta.is_some()
                    || (item_type != "permission_request"
                        && pr_val.get("kind").and_then(Value::as_str) == Some("ask_user_question"))
                    || kind == "ask_user_question";
                let outcome = pr_val.get("outcome").filter(|v| !v.is_null());
                let mut pm = Map::new();
                pm.insert(
                    "requestId".to_string(),
                    json!(
                        pr_val
                            .get("requestId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                    ),
                );
                pm.insert("pending".to_string(), json!(outcome.is_none()));
                if let Some(opts) = pr_val.get("options").and_then(Value::as_array) {
                    let valid_opts: Vec<Value> =
                        opts.iter().filter(|o| o.is_object()).cloned().collect();
                    pm.insert("options".to_string(), Value::Array(valid_opts));
                }
                pm.insert(
                    "kind".to_string(),
                    json!(if is_question {
                        "ask_user_question"
                    } else {
                        "permission"
                    }),
                );
                if let Some(qm) = question_meta {
                    pm.insert("questionMeta".to_string(), qm);
                }
                if let Some(oc) = outcome {
                    if oc.get("outcome").and_then(Value::as_str) == Some("selected")
                        && let Some(opt_id) = oc.get("optionId").and_then(Value::as_str)
                    {
                        pm.insert("chosenOptionId".to_string(), json!(opt_id));
                    } else if oc.get("outcome").and_then(Value::as_str) == Some("cancelled") {
                        pm.insert("withdrawn".to_string(), json!(true));
                    }
                }
                Some(Value::Object(pm))
            } else {
                None
            };
            let title = raw
                .get("title")
                .or_else(|| raw.get("toolName"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let status = raw
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("pending");
            let has_detail = raw
                .get("content")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty())
                || raw.get("rawInput").is_some_and(|v| !v.is_null())
                || raw.get("rawOutput").is_some_and(|v| !v.is_null());

            let mut summary = Map::new();
            summary.insert("itemId".to_string(), json!(item_id));
            summary.insert("rev".to_string(), json!(0));
            summary.insert("type".to_string(), json!("tool_call"));
            summary.insert("kind".to_string(), json!(kind));
            summary.insert("title".to_string(), json!(title));
            summary.insert("status".to_string(), json!(status));
            if let Some((path, added, removed)) = diff {
                if let Some(p) = path {
                    summary.insert("path".to_string(), json!(p));
                }
                summary.insert("added".to_string(), json!(added));
                summary.insert("removed".to_string(), json!(removed));
            }
            summary.insert("hasDetail".to_string(), json!(has_detail));
            if let Some(p) = plan {
                summary.insert("plan".to_string(), json!(p));
            }
            if let Some(ak) = activity_kind {
                summary.insert("activityKind".to_string(), json!(ak));
            }
            if let Some(perm) = permission {
                summary.insert("permission".to_string(), perm);
            }

            let rev = tracker.bump(
                key,
                (
                    &summary,
                    raw.get("content"),
                    raw.get("rawInput"),
                    raw.get("rawOutput"),
                ),
            );
            summary.insert("rev".to_string(), json!(rev));
            Value::Object(summary)
        }
        "plan" => {
            let entries: Vec<Value> = raw
                .get("entries")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(|e| {
                            let mut m = Map::new();
                            m.insert(
                                "content".to_string(),
                                json!(e.get("content").and_then(Value::as_str).unwrap_or("")),
                            );
                            m.insert(
                                "status".to_string(),
                                json!(e.get("status").and_then(Value::as_str).unwrap_or("pending")),
                            );
                            if let Some(prio) = e.get("priority").and_then(Value::as_str) {
                                m.insert("priority".to_string(), json!(prio));
                            }
                            Value::Object(m)
                        })
                        .collect()
                })
                .unwrap_or_default();
            let rev = tracker.bump(key, Value::Array(entries.clone()).to_string());
            json!({
                "itemId": item_id,
                "rev": rev,
                "type": "plan",
                "entries": entries,
            })
        }
        "subagent_task" => {
            let task_id = raw
                .get("taskId")
                .and_then(Value::as_str)
                .unwrap_or(item_id.as_str());
            let status = raw
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("pending");
            let snapshot = raw.get("run").and_then(|r| r.get("snapshot"));
            let progress = raw.get("run").and_then(|r| r.get("progress"));
            let raw_actor = trimmed_non_empty(raw.get("actor"));
            let raw_task_type = trimmed_non_empty(raw.get("taskType"));
            let actor = if raw_actor.as_deref() == Some("local_bash")
                || raw_task_type.as_deref() == Some("local_bash")
            {
                Some("Bash".to_string())
            } else {
                raw_actor
                    .or_else(|| trimmed_non_empty(raw.get("subagentType")))
                    .or_else(|| trimmed_non_empty(raw.get("workflowName")))
            };
            let model_id = if snapshot.is_some() {
                trimmed_non_empty(snapshot.and_then(|s| s.get("modelId")))
            } else {
                trimmed_non_empty(raw.get("modelId"))
            };
            let reasoning_effort =
                snapshot.and_then(|s| trimmed_non_empty(s.get("reasoningEffort")));
            let started_at_epoch_seconds = non_neg_number(raw.get("startedAtEpochSeconds"))
                .or_else(|| non_neg_number(snapshot.and_then(|s| s.get("startedAtEpochSeconds"))));
            let ended_at_epoch_seconds = non_neg_number(raw.get("endedAtEpochSeconds"))
                .or_else(|| non_neg_number(snapshot.and_then(|s| s.get("endedAtEpochSeconds"))));
            let progress_summary = trimmed_non_empty(progress.and_then(|p| p.get("summary")));
            let last_tool_name = trimmed_non_empty(progress.and_then(|p| p.get("lastToolName")))
                .or_else(|| trimmed_non_empty(raw.get("lastToolName")));
            let total_tokens = non_neg_number(progress.and_then(|p| p.get("totalTokens")))
                .or_else(|| non_neg_number(raw.pointer("/usage/totalTokens")));
            let tool_call_count = non_neg_number(progress.and_then(|p| p.get("toolCallCount")))
                .or_else(|| non_neg_number(raw.pointer("/usage/toolUses")));

            let run_val = raw
                .pointer("/run/items")
                .and_then(Value::as_array)
                .map(|run_items| {
                    let mut run_identities = Vec::new();
                    let mut child_summaries = Vec::new();
                    for (idx, child) in run_items.iter().enumerate() {
                        let c_type = child.get("type").and_then(Value::as_str).unwrap_or("");
                        if !matches!(c_type, "text" | "thought" | "tool_call" | "plan") {
                            continue;
                        }
                        let cid = format!("run:{idx}");
                        run_identities.push(cid.clone());
                        child_summaries.push(summarize_item(
                            tracker,
                            child,
                            entry_id,
                            &cid,
                            Some(&item_id),
                        ));
                    }
                    let deduped = deduplicate_item_ids(child_summaries, &run_identities);
                    let run_sid = raw
                        .pointer("/run/sessionId")
                        .and_then(Value::as_str)
                        .unwrap_or(task_id);
                    let run_state = snapshot
                        .and_then(|s| s.get("state"))
                        .and_then(Value::as_str)
                        .unwrap_or(status);
                    json!({
                        "sessionId": run_sid,
                        "state": run_state,
                        "items": deduped,
                    })
                });

            let mut summary = Map::new();
            summary.insert("itemId".to_string(), json!(item_id));
            summary.insert("rev".to_string(), json!(0));
            summary.insert("type".to_string(), json!("subagent_task"));
            summary.insert("taskId".to_string(), json!(task_id));
            summary.insert("status".to_string(), json!(status));
            if let Some(a) = actor {
                summary.insert("actor".to_string(), json!(a));
            }
            if let Some(d) = raw.get("description").and_then(Value::as_str) {
                summary.insert("description".to_string(), json!(d));
            }
            if let Some(ltn) = last_tool_name {
                summary.insert("lastToolName".to_string(), json!(ltn));
            }
            if let Some(s) = raw.get("summary").and_then(Value::as_str) {
                summary.insert("summary".to_string(), json!(s));
            }
            if let Some(ps) = progress_summary {
                summary.insert("progressSummary".to_string(), json!(ps));
            }
            if let Some(err) = raw.get("error").and_then(Value::as_str) {
                summary.insert("error".to_string(), json!(err));
            }
            if let Some(bg) = raw.get("isBackgrounded").and_then(Value::as_bool) {
                summary.insert("isBackgrounded".to_string(), json!(bg));
            }
            if let Some(st) = raw.get("skipTranscript").and_then(Value::as_bool) {
                summary.insert("skipTranscript".to_string(), json!(st));
            }
            if let Some(sa) = started_at_epoch_seconds {
                summary.insert("startedAtEpochSeconds".to_string(), json!(sa));
            }
            if let Some(ea) = ended_at_epoch_seconds {
                summary.insert("endedAtEpochSeconds".to_string(), json!(ea));
            }
            if let Some(mid) = model_id {
                summary.insert("modelId".to_string(), json!(mid));
            }
            if let Some(re) = reasoning_effort {
                summary.insert("reasoningEffort".to_string(), json!(re));
            }
            if let Some(tt) = total_tokens {
                summary.insert("totalTokens".to_string(), json!(tt));
            }
            if let Some(tcc) = tool_call_count {
                summary.insert("toolCallCount".to_string(), json!(tcc));
            }
            summary.insert("group".to_string(), json!(task_group(raw)));
            if let Some(r) = run_val {
                summary.insert("run".to_string(), r);
            }
            let rev = tracker.bump(key, Value::Object(summary.clone()).to_string());
            summary.insert("rev".to_string(), json!(rev));
            Value::Object(summary)
        }
        other => {
            let rev = tracker.bump(key, other.to_string());
            json!({
                "itemId": item_id,
                "rev": rev,
                "type": other,
            })
        }
    }
}

fn read_turn_metadata(entry: &Value) -> (Option<Value>, Option<Value>) {
    let token_keys = [
        "inputTokens",
        "outputTokens",
        "cacheReadInputTokens",
        "cacheCreationInputTokens",
        "reasoningOutputTokens",
    ];
    let token_usage = entry
        .get("tokenUsage")
        .and_then(Value::as_object)
        .and_then(|u| {
            if token_keys
                .iter()
                .all(|k| u.get(*k).and_then(Value::as_u64).is_some())
            {
                let mut m = Map::new();
                for k in token_keys {
                    if let Some(v) = u.get(k) {
                        m.insert(k.to_string(), v.clone());
                    }
                }
                Some(Value::Object(m))
            } else {
                None
            }
        });

    let input = entry.get("inputConfig");
    let mode_id = input
        .and_then(|i| i.get("modeId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let config_options = input
        .and_then(|i| i.get("configOptionValues"))
        .and_then(Value::as_object)
        .map(|opts| {
            let mut m = Map::new();
            for (k, v) in opts {
                if k.len() <= 160
                    && !is_sensitive_option_key(k)
                    && (v.is_boolean() || v.as_str().is_some_and(|s| s.len() <= 512))
                {
                    m.insert(k.clone(), v.clone());
                }
            }
            m
        });
    let input_config = if mode_id.is_some() || config_options.is_some() {
        let mut m = Map::new();
        if let Some(mid) = mode_id {
            m.insert("modeId".to_string(), json!(mid));
        }
        if let Some(co) = config_options {
            m.insert("configOptionValues".to_string(), Value::Object(co));
        }
        Some(Value::Object(m))
    } else {
        None
    };

    (token_usage, input_config)
}

fn read_agent_message_author(value: Option<&Value>) -> Option<Value> {
    let obj = value?.as_object()?;
    if obj.get("v").and_then(Value::as_u64) != Some(1)
        || obj.get("kind").and_then(Value::as_str) != Some("agent")
    {
        return None;
    }
    let parse_bounded = |k: &str| {
        obj.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .map(ToOwned::to_owned)
    };
    let session_id = parse_bounded("sessionId")?;
    let turn_id = parse_bounded("turnId")?;
    let name = parse_bounded("name")?;
    let mut out = Map::new();
    out.insert("kind".to_string(), json!("agent"));
    out.insert("sessionId".to_string(), json!(session_id));
    out.insert("turnId".to_string(), json!(turn_id));
    out.insert("name".to_string(), json!(name));
    for opt_k in [
        "agentConfigId",
        "cliType",
        "agentType",
        "brandId",
        "reasoningEffort",
    ] {
        if let Some(v) = parse_bounded(opt_k) {
            out.insert(opt_k.to_string(), json!(v));
        }
    }
    if let Some(role) = obj.get("role")
        && role.is_object()
    {
        out.insert("role".to_string(), role.clone());
    }
    if let Some(model) = obj.get("model").and_then(Value::as_object)
        && let Some(mid) = model
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        let mut m = model.clone();
        if !m.contains_key("displayName") {
            let disp = m
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != mid)
                .unwrap_or(mid)
                .to_string();
            m.insert("displayName".to_string(), json!(disp));
        }
        out.insert("model".to_string(), Value::Object(m));
    }
    if let Some(fm) = obj.get("fastMode").and_then(Value::as_bool) {
        out.insert("fastMode".to_string(), json!(fm));
    }
    if let Some(pm) = obj.get("planMode").and_then(Value::as_bool) {
        out.insert("planMode".to_string(), json!(pm));
    }
    Some(Value::Object(out))
}

pub(crate) fn summarize_entry(
    tracker: &mut SessionProjectionTracker,
    entry: &Value,
    entry_index: usize,
    use_roost_identity: bool,
) -> Value {
    let id = entry
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("idx:{entry_index}"));
    let role = entry
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("assistant");
    let status = entry
        .get("status")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            if entry.get("read").and_then(Value::as_bool) == Some(true) {
                "seen".to_string()
            } else {
                "pending".to_string()
            }
        });
    let finished = entry.get("finished").and_then(Value::as_bool) == Some(true);
    let raw_items = entry
        .get("items")
        .and_then(Value::as_array)
        .or_else(|| {
            (role == "user")
                .then(|| {
                    entry
                        .get("inputConfig")
                        .and_then(|c| c.get("inputBlocks"))
                        .and_then(Value::as_array)
                })
                .flatten()
        })
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut item_identities = Vec::with_capacity(raw_items.len());
    let mut summarized_items = Vec::with_capacity(raw_items.len());
    for (item_idx, item) in raw_items.iter().enumerate() {
        let identity = if use_roost_identity {
            format!("idx:{id}:{item_idx}")
        } else {
            format!("idx:{entry_index}:{item_idx}")
        };
        item_identities.push(identity.clone());
        if !use_roost_identity
            && let Some(summary) = tracker
                .tool_summaries
                .get(&entry_index)
                .and_then(|items| items.get(&item_idx))
        {
            summarized_items.push(summary.clone());
            continue;
        }
        let user_item = (role == "user").then(|| present_user_text_item(item));
        summarized_items.push(summarize_item(
            tracker,
            user_item.as_ref().unwrap_or(item),
            &id,
            &identity,
            None,
        ));
    }
    let items = deduplicate_item_ids(summarized_items, &item_identities);

    let file_diffs: Vec<Value> = entry
        .get("fileDiff")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|diff| {
                    let path = diff.get("filePath").and_then(Value::as_str)?;
                    let add = diff.get("add").and_then(Value::as_i64).unwrap_or(0);
                    let del = diff.get("del").and_then(Value::as_i64).unwrap_or(0);
                    Some(json!({ "path": path, "add": add, "del": del }))
                })
                .collect()
        })
        .unwrap_or_default();

    let model_info = entry.get("modelInfo").and_then(|m| {
        let model_id = trimmed_non_empty(m.get("modelId"));
        let name = trimmed_non_empty(m.get("name"));
        let thought_level = trimmed_non_empty(m.pointer("/_meta/lodyThoughtLevel"));
        if model_id.is_some() || name.is_some() {
            let mut mm = Map::new();
            if let Some(mid) = model_id {
                mm.insert("modelId".to_string(), json!(mid));
            }
            if let Some(n) = name {
                mm.insert("name".to_string(), json!(n));
            }
            if let Some(tl) = thought_level {
                mm.insert("thoughtLevel".to_string(), json!(tl));
            }
            Some(Value::Object(mm))
        } else {
            None
        }
    });

    let (token_usage, input_config) = read_turn_metadata(entry);
    let author = read_agent_message_author(entry.get("author"));
    let item_sigs: String = items
        .iter()
        .map(|i| {
            let iid = i.get("itemId").and_then(Value::as_str).unwrap_or("");
            let r = i.get("rev").and_then(Value::as_u64).unwrap_or(0);
            format!("{iid}:{r}")
        })
        .collect::<Vec<_>>()
        .join(",");
    let revision = entry
        .get("queueRevisionId")
        .and_then(Value::as_str)
        .filter(|rev| role == "user" && rev.starts_with("qr1:"));
    let entry_fp = format!(
        "{item_sigs}|{revision:?}|{status}|{finished}|{}|{}|{}|{}|{}",
        Value::Array(file_diffs.clone()),
        model_info.as_ref().unwrap_or(&Value::Null),
        token_usage.as_ref().unwrap_or(&Value::Null),
        input_config.as_ref().unwrap_or(&Value::Null),
        author.as_ref().unwrap_or(&Value::Null)
    );
    let rev = tracker.bump(format!("entry/{id}"), entry_fp);

    let mut out = Map::new();
    out.insert("id".to_string(), json!(id));
    out.insert("rev".to_string(), json!(rev));
    out.insert("role".to_string(), json!(role));
    if let Some(revision) = revision {
        out.insert("inputRevision".into(), json!(revision));
    }
    out.insert("status".to_string(), json!(status));
    out.insert("finished".to_string(), json!(finished));
    if let Some(tu) = token_usage {
        out.insert("tokenUsage".to_string(), tu);
    }
    if let Some(ic) = input_config {
        out.insert("inputConfig".to_string(), ic);
    }
    if let Some(ts) = entry.get("timestamp").and_then(Value::as_str) {
        out.insert("timestamp".to_string(), json!(ts));
    }
    if let Some(sa) = finite_number(entry.get("startedAt")) {
        out.insert("startedAt".to_string(), json!(sa));
    }
    if let Some(ea) = finite_number(entry.get("endedAt")) {
        out.insert("endedAt".to_string(), json!(ea));
    }
    if let Some(pw) = finite_number(entry.get("permissionWaitMs")) {
        out.insert("permissionWaitMs".to_string(), json!(pw));
    }
    if let Some(mi) = model_info {
        out.insert("modelInfo".to_string(), mi);
    }
    if let Some(utid) = entry
        .get("userTurnId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        out.insert("userTurnId".to_string(), json!(utid));
    }
    if let Some(uid) = entry.get("userId").and_then(Value::as_str) {
        out.insert("userId".to_string(), json!(uid));
    }
    if let Some(au) = author {
        out.insert("author".to_string(), au);
    }
    out.insert("items".to_string(), Value::Array(items));
    if !file_diffs.is_empty() {
        out.insert("fileDiffs".to_string(), Value::Array(file_diffs));
    }
    Value::Object(out)
}

fn entry_has_segment_blocker(entry: &Value) -> bool {
    entry
        .get("items")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items.iter().any(|i| {
                i.get("name").and_then(Value::as_str) == Some("chat_failed")
                    || i.get("permissionRequest")
                        .filter(|pr| pr.is_object())
                        .is_some_and(|pr| pr.get("outcome").is_none_or(Value::is_null))
                    || (i.get("type").and_then(Value::as_str) == Some("permission_request")
                        && i.get("outcome").is_none_or(Value::is_null))
            })
        })
}

pub(crate) fn native_steer_target<'a>(links: &'a Map<String, Value>, id: &str) -> Option<&'a str> {
    let link = links.get(id)?;
    if link.get("mode")?.as_str()? != "native" {
        return None;
    }
    link.get("targetId")?.as_str()
}

pub(crate) fn execution_projection<'a>(
    raw: impl Iterator<Item = &'a Value> + Clone,
    live: bool,
    steer_receipts: &HashMap<String, SteerReceipt>,
    links: &Map<String, Value>,
) -> HashMap<String, ExecutionMeta> {
    let mut result: HashMap<String, ExecutionMeta> = HashMap::new();
    let mut users: HashMap<String, &Value> = HashMap::new();
    let mut assistants: Vec<&Value> = Vec::new();
    for entry in raw.clone() {
        match entry.get("role").and_then(Value::as_str) {
            Some("user") => {
                if let Some(id) = entry.get("id").and_then(Value::as_str) {
                    users.insert(id.to_string(), entry);
                }
            }
            Some("assistant") => assistants.push(entry),
            _ => {}
        }
    }
    let has_active_assistant = assistants.last().is_some_and(|last| {
        last.get("finished").and_then(Value::as_bool) != Some(true)
            && !last.get("endedAt").is_some_and(Value::is_number)
    });

    for (id, entry) in &users {
        let receipt = steer_receipts.get(id);
        let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
        let delivery_kind = entry
            .pointer("/inputConfig/_lodyDeliveryKind")
            .and_then(Value::as_str);
        let native = native_steer_target(links, id);
        let intent =
            status == "pending_apply" || delivery_kind == Some("steer") || native.is_some();
        let target_id = receipt
            .map(|r| r.target_id.clone())
            .or_else(|| native.map(str::to_owned))
            .or_else(|| {
                entry
                    .pointer("/inputConfig/_lodySteerTarget")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            });
        if receipt.is_some() || intent {
            let mut delivery = Some(
                receipt
                    .map(|r| r.state.clone())
                    .unwrap_or_else(|| "confirming".to_string()),
            );
            let has_reply = assistants
                .iter()
                .any(|e| e.get("userTurnId").and_then(Value::as_str) == Some(id.as_str()));
            if matches!(status, "processing" | "handled") || has_reply {
                delivery = Some("accepted".to_string());
            } else if matches!(status, "pending" | "seen")
                && receipt.is_none_or(|r| r.state != "accepted")
            {
                delivery = Some("waiting".to_string());
            } else if status == "delivery_unknown" {
                delivery = Some("unknown".to_string());
            } else if matches!(status, "canceled" | "failed") {
                delivery = None;
            } else if status == "pending_apply" && receipt.is_none() && !has_active_assistant {
                delivery = Some("unknown".to_string());
            }
            if let Some(ref deliv) = delivery {
                result.entry(id.clone()).or_default().delivery = Some(deliv.clone());
                if let Some(ref tid) = target_id
                    && (deliv == "accepted"
                        || (has_active_assistant && (deliv == "confirming" || deliv == "unknown")))
                    && !has_reply
                {
                    result.entry(tid.clone()).or_default().hold_open = Some(true);
                }
            }
        }
    }

    let mut providers: HashMap<String, Vec<&Value>> = HashMap::new();
    for entry in raw {
        if entry.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(acp_turn_id) = entry
            .get("acpTurnId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(utid) = entry.get("userTurnId").and_then(Value::as_str) else {
            continue;
        };
        if !users.contains_key(utid) {
            continue;
        }
        providers
            .entry(acp_turn_id.to_string())
            .or_default()
            .push(entry);
    }

    for segments in providers.values() {
        if segments.len() < 2 {
            continue;
        }
        let root = segments[0]
            .get("userTurnId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let guides_ok = segments[1..].iter().all(|seg| {
            let utid = seg.get("userTurnId").and_then(Value::as_str).unwrap_or("");
            users.get(utid).is_some_and(|u| {
                (native_steer_target(links, utid).is_some()
                    || u.pointer("/inputConfig/_lodyDeliveryKind")
                        .and_then(Value::as_str)
                        == Some("steer"))
                    && matches!(
                        u.get("status").and_then(Value::as_str),
                        Some("processing" | "handled")
                    )
            })
        });
        if !guides_ok {
            continue;
        }
        let unique_user_turns: HashSet<&str> = segments
            .iter()
            .filter_map(|s| s.get("userTurnId").and_then(Value::as_str))
            .collect();
        if unique_user_turns.len() != segments.len() {
            continue;
        }
        let last_utid = segments
            .last()
            .and_then(|s| s.get("userTurnId"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let finished =
            live && segments.iter().all(|e| {
                let eid = e.get("id").and_then(Value::as_str).unwrap_or("");
                e.get("finished").and_then(Value::as_bool) == Some(true)
                    && result.get(eid).and_then(|m| m.hold_open) != Some(true)
            }) && users
                .get(last_utid)
                .is_some_and(|u| u.get("status").and_then(Value::as_str) == Some("handled"))
                && !segments.iter().any(|e| entry_has_segment_blocker(e));
        let steer_count = segments.len() - 1;
        for seg in segments {
            let eid = seg.get("id").and_then(Value::as_str).unwrap_or("");
            let utid = seg.get("userTurnId").and_then(Value::as_str).unwrap_or("");
            for target in [eid, utid] {
                if !target.is_empty() {
                    let meta = result.entry(target.to_string()).or_default();
                    meta.execution_id = Some(root.to_string());
                    meta.execution_finished = Some(finished);
                    meta.steer_count = Some(steer_count);
                }
            }
        }
    }

    result
}

pub fn resolve_session_composer_state(
    history: &[Value],
    message_queue: &[Value],
    acp_runtime_config: Option<&Value>,
) -> (Option<SessionComposerProjection>, Option<String>) {
    resolve_session_composer_state_with_fallback(history, message_queue, acp_runtime_config, None)
}

pub fn resolve_session_composer_state_with_fallback(
    history: &[Value],
    message_queue: &[Value],
    acp_runtime_config: Option<&Value>,
    last_known_user_mcp_server_ids: Option<&[String]>,
) -> (Option<SessionComposerProjection>, Option<String>) {
    let mut landed_user_ids = HashSet::new();
    let mut latest_landed_user_turn: Option<&Value> = None;
    for entry in history {
        if entry.get("role").and_then(Value::as_str) == Some("user")
            && let Some(id) = entry
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        {
            landed_user_ids.insert(id.to_string());
            latest_landed_user_turn = Some(entry);
        }
    }

    struct Source<'a> {
        turn_key: String,
        input_config: Option<&'a Map<String, Value>>,
        blocks_runtime: bool,
    }
    let mut sources: Vec<Source<'_>> = Vec::new();
    let mut pending_agent_config_id: Option<String> = None;

    for (idx, item) in message_queue.iter().enumerate().rev() {
        let turn_id = trimmed_non_empty(item.get("userTurnId"));
        if let Some(ref tid) = turn_id
            && landed_user_ids.contains(tid)
        {
            continue;
        }
        if item.get("paused").and_then(Value::as_bool) != Some(true)
            && pending_agent_config_id.is_none()
        {
            pending_agent_config_id =
                trimmed_non_empty(item.pointer("/acpSessionConfig/agentConfigId"));
        }
        let cid = trimmed_non_empty(item.get("$cid")).unwrap_or_else(|| idx.to_string());
        sources.push(Source {
            turn_key: format!(
                "turn:{}",
                turn_id.unwrap_or_else(|| format!("queued-{cid}"))
            ),
            input_config: item.get("acpSessionConfig").and_then(Value::as_object),
            blocks_runtime: true,
        });
    }

    for (idx, entry) in history.iter().enumerate().rev() {
        if entry.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        let turn_id = trimmed_non_empty(entry.get("id"));
        sources.push(Source {
            turn_key: turn_id
                .map(|t| format!("turn:{t}"))
                .unwrap_or_else(|| format!("history:{idx}")),
            input_config: entry.get("inputConfig").and_then(Value::as_object),
            blocks_runtime: false,
        });
    }

    if let Some(latest) = latest_landed_user_turn
        && matches!(
            latest.get("status").and_then(Value::as_str),
            Some("pending" | "seen" | "processing")
        )
        && pending_agent_config_id.is_none()
    {
        pending_agent_config_id = trimmed_non_empty(latest.pointer("/inputConfig/agentConfigId"));
    }

    let latest_source = sources.first();
    let turn_prev = latest_source.and_then(|s| s.input_config);

    let mut agent_role_id: Option<Option<String>> = None;
    for source in &sources {
        if let Some(cfg) = source.input_config
            && let Some(cand) = cfg.get("agentRoleId")
        {
            if let Some(s) = cand.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                agent_role_id = Some(Some(s.to_string()));
                break;
            }
            if cand.is_null() {
                agent_role_id = Some(None);
                break;
            }
        }
    }

    let mut mcp_server_ids: Option<Vec<String>> = None;
    for source in &sources {
        if let Some(cfg) = source.input_config
            && let Some(arr) = cfg.get("mcpServerIds").and_then(Value::as_array)
        {
            let mut seen = HashSet::new();
            let mut ids = Vec::new();
            for v in arr {
                if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty())
                    && seen.insert(s.to_string())
                {
                    ids.push(s.to_string());
                }
            }
            mcp_server_ids = Some(ids);
            break;
        }
    }
    if mcp_server_ids.is_none() {
        if latest_landed_user_turn.is_none()
            && let Some(fallback) = last_known_user_mcp_server_ids
        {
            let mut seen = HashSet::new();
            let mut ids = Vec::new();
            for s in fallback {
                let trimmed = s.trim();
                if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                    ids.push(trimmed.to_string());
                }
            }
            mcp_server_ids = Some(ids);
        } else if !sources.is_empty() {
            mcp_server_ids = Some(Vec::new());
        }
    }

    let runtime_raw = acp_runtime_config.and_then(Value::as_object);
    let blocks_runtime = sources.iter().any(|s| s.blocks_runtime);
    let runtime_valid = !blocks_runtime
        && runtime_raw.is_some_and(|rt| {
            let has_acp = trimmed_non_empty(rt.get("acpSessionId")).is_some();
            let based_on = trimmed_non_empty(rt.get("basedOnUserTurnId"));
            let has_rev = rt.get("revision").and_then(Value::as_u64).is_some();
            let matches_latest = match latest_landed_user_turn {
                Some(u) => based_on.as_deref() == u.get("id").and_then(Value::as_str),
                None => sources.is_empty(),
            };
            has_acp && based_on.is_some() && has_rev && matches_latest
        });

    let turn_mode_id = turn_prev.and_then(|c| trimmed_non_empty(c.get("modeId")));
    let turn_model_id = turn_prev.and_then(|c| trimmed_non_empty(c.get("modelId")));
    let runtime_mode_id = if runtime_valid {
        runtime_raw.and_then(|r| trimmed_non_empty(r.get("modeId")))
    } else {
        None
    };
    let runtime_model_id = if runtime_valid {
        runtime_raw.and_then(|r| trimmed_non_empty(r.get("modelId")))
    } else {
        None
    };
    let has_runtime_opts = runtime_valid
        && runtime_raw.is_some_and(|r| r.get("configOptionValues").is_some_and(Value::is_object));
    let raw_opts = if has_runtime_opts {
        runtime_raw.and_then(|r| r.get("configOptionValues"))
    } else {
        turn_prev.and_then(|c| c.get("configOptionValues"))
    };
    let sanitized_opts = sanitize_config_option_values(raw_opts);
    let mode_id = runtime_mode_id.or(turn_mode_id);
    let model_id = runtime_model_id.or(turn_model_id).or_else(|| {
        sanitized_opts
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    });
    let effort = sanitized_opts
        .get("reasoning_effort")
        .or_else(|| sanitized_opts.get("effort"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let composer_values: BTreeMap<String, Value> = sanitized_opts
        .into_iter()
        .filter(|(k, _)| k != "effort" && k != "reasoning_effort")
        .collect();

    let composer_turn_key = latest_source.map(|s| s.turn_key.clone()).or_else(|| {
        if runtime_valid {
            runtime_raw
                .and_then(|r| r.get("acpSessionId"))
                .and_then(Value::as_str)
                .map(|id| format!("runtime:{id}"))
        } else {
            None
        }
    });

    let has_composer_source = turn_prev.is_some() || runtime_valid || mcp_server_ids.is_some();
    let composer = if has_composer_source {
        Some(SessionComposerProjection {
            pending_agent_config_id,
            model_id,
            mode_id,
            effort,
            config_option_values: (!composer_values.is_empty()).then_some(composer_values),
            agent_role_id,
            mcp_server_ids,
        })
    } else {
        None
    };

    (composer, composer_turn_key)
}

pub(crate) fn summarize_queued_item(item: &Value) -> Value {
    let cid = item.get("$cid").and_then(Value::as_str).unwrap_or("idx:0");
    let id = trimmed_non_empty(item.get("userTurnId")).unwrap_or_else(|| cid.to_string());
    let config = item.get("acpSessionConfig");
    let raw_blocks = config
        .and_then(|c| c.get("inputBlocks"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let text_blocks: Vec<&Value> = raw_blocks
        .iter()
        .filter(|b| {
            b.get("type").and_then(Value::as_str) == Some("text")
                && b.get("text").and_then(Value::as_str).is_some()
        })
        .collect();
    let mut raw_text = String::new();
    let mut text_spans: Option<&Value> = None;
    if text_blocks.len() == 1 {
        raw_text = text_blocks[0]
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        text_spans = text_blocks[0].get("spans");
    } else if text_blocks.len() > 1 {
        raw_text = text_blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
    } else if let Some(prompt) = config
        .and_then(|c| c.get("prompt"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        raw_text = prompt.to_string();
    } else if config.is_none()
        && let Some(task) = item.get("task").and_then(Value::as_str)
    {
        raw_text = task.to_string();
    }

    let (edit_text, quotes) = split_message_quotes(&raw_text, text_spans);
    let (presented_text, references, _) = present_message_text(&raw_text, text_spans);
    let task =
        trimmed_non_empty(item.get("task")).unwrap_or_else(|| presented_text.trim().to_string());
    let display_text = if presented_text.is_empty() {
        task.clone()
    } else {
        presented_text
    };

    let attachments: Vec<Value> = raw_blocks
        .iter()
        .filter(|b| b.is_object() && b.get("type").and_then(Value::as_str) != Some("text"))
        .enumerate()
        .map(|(idx, block)| {
            let raw_t = block.get("type").and_then(Value::as_str).unwrap_or("file");
            let t = if matches!(
                raw_t,
                "image"
                    | "file"
                    | "comment_reference"
                    | "visual_annotation_reference"
                    | "local_attachment"
            ) {
                raw_t
            } else {
                "file"
            };
            let mut m = Map::new();
            m.insert("editId".to_string(), json!(format!("kept:{idx}")));
            m.insert("type".to_string(), json!(t));
            for k in [
                "fileName",
                "imageId",
                "fileId",
                "mimeType",
                "storageSessionId",
                "path",
            ] {
                if let Some(s) = block
                    .get(k)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    m.insert(k.to_string(), json!(s));
                }
            }
            for k in ["sizeBytes", "width", "height", "lineNumber"] {
                if let Some(n) = finite_number(block.get(k)) {
                    m.insert(k.to_string(), json!(n));
                }
            }
            if let Some(enc) = normalize_attachment_encryption(block.get("encryption")) {
                m.insert("encryption".to_string(), enc);
            }
            Value::Object(m)
        })
        .collect();

    let is_editing = item.get("isEditing").and_then(Value::as_bool) == Some(true);
    let mut out = Map::new();
    out.insert("cid".to_string(), json!(cid));
    if let Some(revision) = item.get("$queueRevision") {
        out.insert("revision".into(), revision.clone());
    }
    if !references.is_empty() {
        out.insert("references".into(), json!(references));
    }
    out.insert("id".to_string(), json!(id));
    out.insert("task".to_string(), json!(task));
    out.insert("displayText".to_string(), json!(display_text));
    out.insert("editText".to_string(), json!(edit_text));
    if !quotes.is_empty()
        && let Ok(qv) = serde_json::to_value(quotes)
    {
        out.insert("quotes".to_string(), qv);
    }
    out.insert("attachments".to_string(), Value::Array(attachments));
    for k in ["userId", "userName", "timestamp"] {
        if let Some(s) = item
            .get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            out.insert(k.to_string(), json!(s));
        }
    }
    if item.get("paused").and_then(Value::as_bool) == Some(true) {
        out.insert("paused".to_string(), json!(true));
    }
    if item.get("steering").and_then(Value::as_bool) == Some(true) {
        out.insert("steering".to_string(), json!(true));
    }
    if is_editing {
        out.insert("isEditing".to_string(), json!(true));
    }
    if let Some(es) = finite_number(item.get("editingStartedAt")) {
        out.insert("editingStartedAt".to_string(), json!(es));
    }
    if let Some(rc) = config.and_then(project_queued_run_config) {
        out.insert("runConfig".to_string(), rc);
    }
    let claimed = cid.starts_with("qr1:") && item.get("claim").is_some();
    if claimed {
        out.insert("steering".into(), json!(true));
    }
    out.insert("canSteer".to_string(), json!(!is_editing && !claimed));
    Value::Object(out)
}

fn project_queued_run_config(config: &Value) -> Option<Value> {
    let map = config.as_object()?;
    let mut rc = Map::new();
    for k in [
        "modelId",
        "modeId",
        "effort",
        "agentRoleId",
        "agentRoleName",
    ] {
        if let Some(s) = trimmed_non_empty(map.get(k)) {
            rc.insert(k.to_string(), json!(s));
        }
    }
    if let Some(cov) = map.get("configOptionValues").and_then(Value::as_object)
        && !cov.is_empty()
    {
        if !rc.contains_key("effort")
            && let Some(e) = trimmed_non_empty(cov.get("reasoning_effort"))
        {
            rc.insert("effort".to_string(), json!(e));
        }
        rc.insert("configOptionValues".to_string(), Value::Object(cov.clone()));
    }
    (!rc.is_empty()).then_some(Value::Object(rc))
}

fn project_system_notice_proposal(name: &str, rm: &Map<String, Value>) -> Option<Value> {
    match name {
        "agent_role_proposal" => {
            let cmd = rm.get("command").and_then(Value::as_object)?;
            let action = trimmed_non_empty(cmd.get("action"))?;
            let role_id = trimmed_non_empty(rm.get("roleId"))?;
            let requester_user_id = trimmed_non_empty(rm.get("requesterUserId"))?;
            let fields = if action == "update" {
                cmd.get("patch")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default()
            } else {
                let mut f = Map::new();
                for k in ["name", "description", "promptPrefix"] {
                    if let Some(v) = cmd.get(k)
                        && !v.is_null()
                    {
                        f.insert(k.to_string(), v.clone());
                    }
                }
                f
            };
            let mut out = Map::new();
            out.insert("kind".to_string(), json!("agent_role"));
            out.insert("action".to_string(), json!(action));
            out.insert("roleId".to_string(), json!(role_id));
            out.insert("requesterUserId".to_string(), json!(requester_user_id));
            out.insert("fields".to_string(), Value::Object(fields));
            if let Some(before) = rm.get("before").filter(|v| !v.is_null()) {
                out.insert("before".to_string(), before.clone());
            }
            if let Some(outcome) = trimmed_non_empty(rm.get("outcome")) {
                out.insert("outcome".to_string(), json!(outcome));
            }
            Some(Value::Object(out))
        }
        "schedule_proposal" => {
            let proposal_id = trimmed_non_empty(rm.get("proposalId"))?;
            let mut out = Map::new();
            out.insert("kind".to_string(), json!("schedule"));
            out.insert("proposalId".to_string(), json!(proposal_id));
            for k in ["title", "prompt", "scheduleId", "outcome"] {
                if let Some(s) = trimmed_non_empty(rm.get(k)) {
                    out.insert(k.to_string(), json!(s));
                }
            }
            if let Some(rule) = rm.get("rule").filter(|v| !v.is_null()) {
                out.insert("rule".to_string(), rule.clone());
            }
            if let Some(dest) = rm.get("destination") {
                if let Some(s) = dest.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    out.insert("destination".to_string(), json!(s));
                } else if let Some(kind) = dest
                    .get("kind")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    out.insert("destination".to_string(), json!(kind));
                }
            }
            Some(Value::Object(out))
        }
        "schedule_edit_proposal" => {
            let proposal_id = trimmed_non_empty(rm.get("proposalId"))?;
            let schedule_id = trimmed_non_empty(rm.get("scheduleId"))?;
            let mut patch = Map::new();
            if let Some(raw_patch) = rm.get("patch").and_then(Value::as_object) {
                for k in ["title", "prompt", "rule"] {
                    if let Some(v) = raw_patch.get(k)
                        && !v.is_null()
                    {
                        patch.insert(k.to_string(), v.clone());
                    }
                }
            } else {
                for k in ["title", "prompt", "rule"] {
                    if let Some(v) = rm.get(k)
                        && !v.is_null()
                    {
                        patch.insert(k.to_string(), v.clone());
                    }
                }
            }
            let mut out = Map::new();
            out.insert("kind".to_string(), json!("schedule_edit"));
            out.insert("proposalId".to_string(), json!(proposal_id));
            out.insert("scheduleId".to_string(), json!(schedule_id));
            if let Some(title) = trimmed_non_empty(rm.get("title")) {
                out.insert("title".to_string(), json!(title));
            }
            out.insert("patch".to_string(), Value::Object(patch));
            if let Some(base) = trimmed_non_empty(rm.get("baseActivityId")) {
                out.insert("baseActivityId".to_string(), json!(base));
            }
            if let Some(outcome) = trimmed_non_empty(rm.get("outcome")) {
                out.insert("outcome".to_string(), json!(outcome));
            }
            Some(Value::Object(out))
        }
        _ => None,
    }
}

pub(crate) fn project_session_usage(
    history: &[Value],
    context_window: Option<(u64, u64)>,
    model_id: Option<String>,
    model_label: Option<String>,
) -> SessionUsage {
    let mut is_compacting = false;
    'outer: for entry in history.iter().rev() {
        if let Some(items) = entry.get("items").and_then(Value::as_array) {
            for item in items.iter().rev() {
                if item.get("type").and_then(Value::as_str) == Some("tool_call")
                    && item.get("activityKind").and_then(Value::as_str)
                        == Some("context_compaction")
                {
                    let st = item.get("status").and_then(Value::as_str).unwrap_or("");
                    is_compacting = matches!(st, "pending" | "in_progress");
                    break 'outer;
                }
            }
        }
    }
    let context = context_window
        .filter(|(_, size)| *size > 0)
        .map(|(used, size)| ContextWindowUsageSummary { used, size });
    SessionUsage {
        context,
        is_context_compacting: is_compacting,
        quota_eligible: false,
        quota: None,
        model_id,
        model_label,
    }
}

pub(crate) fn preview_summary(session_doc: &Value) -> Option<Value> {
    let preview = session_doc.get("preview")?;
    let target = {
        let cand = preview.get("candidate");
        let conn = preview.get("connection");
        if cand
            .and_then(|c| c.get("status"))
            .and_then(Value::as_str)
            .is_some_and(|s| matches!(s, "reported" | "validating" | "available"))
        {
            cand.and_then(|c| c.get("target"))
        } else if conn
            .and_then(|c| c.get("status"))
            .and_then(Value::as_str)
            .is_some_and(|s| matches!(s, "creating" | "active"))
        {
            conn.and_then(|c| c.get("target"))
        } else {
            None
        }
    }?;

    let proto = target.get("protocol").and_then(Value::as_str)?;
    if proto != "http" && proto != "https" {
        return None;
    }
    let host = target.get("host").and_then(Value::as_str)?;
    let lower_host = host.trim().to_ascii_lowercase();
    if !matches!(
        lower_host.as_str(),
        "localhost" | "127.0.0.1" | "::1" | "[::1]"
    ) {
        return None;
    }
    let port = target.get("port").and_then(Value::as_u64)?;
    if !(1..=65535).contains(&port) {
        return None;
    }
    let conn_status = preview
        .pointer("/connection/status")
        .and_then(Value::as_str)
        .unwrap_or("");
    Some(json!({
        "label": format!("{host}:{port}"),
        "active": matches!(conn_status, "active" | "creating"),
    }))
}
