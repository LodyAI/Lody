//! ACP v2 updates patch stored messages and tool calls; each one is resolved to its full state.
//!
//! This follows the order of `v2-event-mapper.ts`, `entity-store.ts` and `v2-legacy-compat.ts`.

use super::wire::{
    PLAN_PRIORITIES, PLAN_STATUSES, ReplayUpdate, Speaker, TOOL_KINDS, TOOL_STATUSES, ToolUpdate,
    UpdateKind, chunk, content_block, one_of, plan_entries, string,
};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

const TOOL_NAME: &str = "ai.lody/tool_name";
/// v2 values the stored history format has no word for. An update carrying one is ignored.
const UNSTORED_KINDS: [&str; 4] = ["bash", "computer", "write", "mcp"];
const UNSTORED_STATUSES: [&str; 2] = ["paused", "cancelled"];

#[derive(Default)]
pub(super) struct V2Reader {
    /// Subagents run in their own sessions, which an import leaves out.
    children: HashSet<String>,
    messages: HashMap<String, Message>,
    tools: HashMap<String, Tool>,
    compactions: HashMap<String, Compaction>,
    /// Terminals that printed something or exited.
    used_terminals: HashSet<String>,
    known_terminals: HashSet<String>,
}

#[derive(Default)]
struct Message {
    speaker: String,
    blocks: Vec<Value>,
    phase: Option<&'static str>,
    meta: Map<String, Value>,
}

#[derive(Default, Clone)]
struct Tool {
    title: Option<String>,
    kind: Option<String>,
    status: Option<String>,
    content: Option<Vec<Value>>,
    locations: Option<Vec<Value>>,
    raw_input: Value,
    raw_output: Value,
    meta: Map<String, Value>,
    terminals: Vec<String>,
}

#[derive(Default)]
struct Compaction {
    status: Option<String>,
    summary: Vec<Value>,
    meta: Map<String, Value>,
}

/// `null` clears all metadata; inside an object it removes one key.
fn patch_meta(stored: &mut Map<String, Value>, patch: Option<&Value>) {
    match patch {
        Some(Value::Null) => stored.clear(),
        Some(Value::Object(patch)) => {
            for (key, value) in patch {
                if value.is_null() {
                    stored.remove(key);
                } else {
                    stored.insert(key.clone(), value.clone());
                }
            }
        }
        _ => {}
    }
}

/// An absent field keeps the stored value and `null` clears it.
fn patch<T>(stored: &mut Option<T>, field: Option<&Value>, read: impl Fn(&Value) -> Option<T>) {
    match field {
        None => {}
        Some(Value::Null) => *stored = None,
        Some(value) => {
            if let Some(value) = read(value) {
                *stored = Some(value);
            }
        }
    }
}

/// A content block in stored form. A skill has none; an unknown block counts as empty text.
fn stored_block(block: &Value) -> Option<Value> {
    match block["type"].as_str()? {
        "skill" => return Some(json!({ "type": "skill" })),
        "text" | "image" | "audio" | "resource_link" | "resource" => {}
        _ => return Some(json!({ "type": "text", "text": "" })),
    }
    let mut block = content_block(block)?;
    if let Some(fields) = block.as_object_mut() {
        fields.remove("annotations");
        fields.retain(|key, value| key == "size" || !value.is_null());
    }
    if let Some(resource) = block.get_mut("resource").and_then(Value::as_object_mut) {
        let kind = if resource.contains_key("text") {
            "text"
        } else {
            "blob"
        };
        resource.insert("kind".to_owned(), json!(kind));
        if let Some(meta) = resource.remove("_meta").filter(Value::is_object) {
            resource.insert("meta".to_owned(), meta);
        }
    }
    Some(block)
}

fn stored_blocks(content: &Value) -> Option<Vec<Value>> {
    Some(
        content
            .as_array()?
            .iter()
            .filter_map(stored_block)
            .collect(),
    )
}

fn has_embedded_blob(block: &Value) -> bool {
    block["resource"]["kind"] == "blob"
}

fn tool_block(block: &Value) -> Option<Value> {
    match block["type"].as_str()? {
        "content" => {
            Some(json!({ "type": "content", "content": stored_block(&block["content"])? }))
        }
        "diff" => block["changes"]
            .as_array()
            .map(|_| json!({ "type": "diff" })),
        "terminal" => {
            Some(json!({ "type": "terminal", "terminalId": string(&block["terminalId"])? }))
        }
        _ => None,
    }
}

fn location(value: &Value) -> Option<Value> {
    let mut out = json!({ "path": value["path"].as_str()? });
    if let Some(line) = value["line"].as_u64().filter(|line| *line > 0) {
        out["line"] = json!(line);
    }
    if value["_meta"].is_object() {
        out["meta"] = value["_meta"].clone();
    }
    Some(out)
}

fn plan_entry(value: &Value) -> Option<Value> {
    let mut out = json!({
        "content": value["content"].as_str()?,
        "priority": one_of(&value["priority"], &PLAN_PRIORITIES).unwrap_or_else(|| "medium".into()),
        "status": one_of(&value["status"], &PLAN_STATUSES).unwrap_or_else(|| "pending".into()),
    });
    if value["_meta"].is_object() {
        out["meta"] = value["_meta"].clone();
    }
    Some(out)
}

/// The text of a message that holds nothing but text.
fn plain_text(blocks: &[Value]) -> Option<String> {
    if blocks.is_empty() {
        return None;
    }
    blocks
        .iter()
        .map(|block| block["text"].as_str().filter(|_| block["type"] == "text"))
        .collect()
}

/// The edit a tool result spells out in full; v2 diffs only carry a patch.
fn exact_diff(raw_output: &Value) -> Option<Value> {
    let details = &raw_output["details"];
    let path = ["absolutePath", "path"]
        .iter()
        .filter_map(|key| details[*key].as_str())
        .find(|path| !path.is_empty())?;
    let old = details
        .get("oldText")
        .filter(|old| old.is_null() || old.is_string())?;
    let new = details["newText"].as_str()?;
    Some(json!({ "type": "diff", "path": path, "oldText": old, "newText": new }))
}

fn projected_content(tool: &Tool) -> Option<Vec<Value>> {
    let mut exact = exact_diff(&tool.raw_output);
    let Some(blocks) = &tool.content else {
        return exact.map(|diff| vec![diff]);
    };
    let mut lost_diff = false;
    let mut out = Vec::new();
    for block in blocks {
        match block["type"].as_str() {
            Some("diff") => match exact.take() {
                Some(diff) => out.push(diff),
                None => lost_diff = true,
            },
            Some("content") if block["content"]["type"] == "skill" => {}
            _ => out.push(block.clone()),
        }
    }
    if !blocks.is_empty() {
        out.extend(exact);
    }
    (!out.is_empty() || !lost_diff).then_some(out)
}

fn projected_meta(meta: &Map<String, Value>) -> Value {
    let mut out = meta.clone();
    if let Some(name) = meta
        .get(TOOL_NAME)
        .filter(|name| name.as_str().is_some_and(|name| !name.is_empty()))
    {
        let mut lody = match meta.get("lody") {
            Some(Value::Object(lody)) => lody.clone(),
            _ => Map::new(),
        };
        lody.insert("toolName".to_owned(), name.clone());
        out.insert("lody".to_owned(), Value::Object(lody));
    }
    Value::Object(out)
}

fn text_field(fields: &Value, key: &str) -> bool {
    fields[key].as_str().is_some_and(|text| !text.is_empty())
}

impl V2Reader {
    pub(super) fn read(&mut self, params: &Value) -> Vec<ReplayUpdate> {
        let update = &params["update"];
        let from_child = params["sessionId"]
            .as_str()
            .is_some_and(|id| self.children.contains(id));
        let Some(kind) = update["sessionUpdate"].as_str() else {
            return Vec::new();
        };
        if kind == "subagent_update"
            && let Some(child) = string(&update["sessionId"])
        {
            self.children.insert(child);
        }
        let with_no_meta = |kind| ReplayUpdate {
            kind,
            meta: Value::Null,
        };
        if from_child {
            let output = kind.starts_with("agent_") || kind.starts_with("tool_call");
            return output
                .then(|| with_no_meta(UpdateKind::Unkept))
                .into_iter()
                .collect();
        }
        match kind {
            "user_message" | "agent_message" | "agent_thought" => self.whole_message(kind, update),
            "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk" => {
                self.message_chunk(kind.trim_end_matches("_chunk"), update)
            }
            "tool_call_update" => self.tool(update).into_iter().collect(),
            "tool_call_content_chunk" => self.tool_text(update).into_iter().collect(),
            "terminal_update" | "terminal_output_chunk" => {
                if let Some(id) = string(&update["terminalId"]) {
                    let used = text_field(update, "data")
                        || text_field(&update["output"], "data")
                        || update["exitStatus"].is_object();
                    if used {
                        self.used_terminals.insert(id.clone());
                    }
                    self.known_terminals.insert(id);
                }
                Vec::new()
            }
            "compaction_update" | "compaction_summary_chunk" => {
                self.compaction(update).into_iter().collect()
            }
            "plan_update" => {
                let plan = &update["plan"];
                match (plan["type"].as_str(), string(&plan["planId"])) {
                    (Some("items"), Some(_)) => {
                        vec![with_no_meta(plan_entries(&plan["entries"], plan_entry))]
                    }
                    (Some("markdown"), Some(id)) => string(&plan["content"])
                        .map(|text| UpdateKind::PlanDocument {
                            id,
                            markdown: Some(text),
                        })
                        .map(with_no_meta)
                        .into_iter()
                        .collect(),
                    _ => Vec::new(),
                }
            }
            "plan_removed" => string(&update["planId"])
                .map(|id| with_no_meta(UpdateKind::PlanDocument { id, markdown: None }))
                .into_iter()
                .collect(),
            "session_info_update" => vec![ReplayUpdate {
                kind: UpdateKind::Other,
                meta: update["_meta"].clone(),
            }],
            "available_commands_update" | "config_option_update" | "usage_update" => {
                vec![with_no_meta(UpdateKind::Other)]
            }
            "subagent_update" => vec![with_no_meta(UpdateKind::Unkept)],
            _ => Vec::new(),
        }
    }

    fn message_chunk(&mut self, speaker: &str, update: &Value) -> Vec<ReplayUpdate> {
        let (Some(id), Some(block)) = (
            string(&update["messageId"]),
            stored_block(&update["content"]),
        ) else {
            return Vec::new();
        };
        let message = self.messages.entry(id).or_default();
        message.speaker = speaker.to_owned();
        message.blocks.push(block.clone());
        // Unlike a whole message, a chunk with `_meta: null` keeps earlier metadata.
        if update["_meta"].is_object() {
            patch_meta(&mut message.meta, update.get("_meta"));
        }
        if speaker == "agent_message" {
            message.phase = super::convert::message_phase(&update["_meta"]).or(message.phase);
        }
        message.emit(std::slice::from_ref(&block))
    }

    fn whole_message(&mut self, speaker: &str, update: &Value) -> Vec<ReplayUpdate> {
        let Some(id) = string(&update["messageId"]) else {
            return Vec::new();
        };
        let message = self.messages.entry(id).or_default();
        let same_speaker = message.speaker == speaker;
        let previous_phase = message.phase;
        let previous_text = plain_text(&message.blocks);
        let user_meta = (speaker == "user_message").then(|| message.meta.clone());
        speaker.clone_into(&mut message.speaker);
        patch_meta(&mut message.meta, update.get("_meta"));
        message.phase = if speaker == "agent_message" {
            super::convert::message_phase(&update["_meta"]).or(message.phase)
        } else {
            None
        };
        if let Some(content) = update.get("content") {
            message.blocks = stored_blocks(content).unwrap_or_default();
        }
        // Only a whole update for the same message can cover already streamed text.
        if same_speaker
            && previous_phase == message.phase
            && let (Some(previous), Some(text)) = (previous_text, plain_text(&message.blocks))
        {
            if let Some(meta) = user_meta {
                if meta == message.meta && previous == text {
                    return Vec::new();
                }
            } else if let Some(suffix) = text.strip_prefix(&previous) {
                if suffix.is_empty() {
                    return Vec::new();
                }
                return message.emit(&[json!({"type": "text", "text": suffix})]);
            }
        }
        message.emit(&message.blocks)
    }

    fn tool(&mut self, update: &Value) -> Option<ReplayUpdate> {
        let id = string(&update["toolCallId"])?;
        let first = !self.tools.contains_key(&id);
        let tool = self.tools.entry(id.clone()).or_default();
        let list = |read: fn(&Value) -> Option<Value>| {
            move |value: &Value| {
                value
                    .as_array()
                    .map(|items| items.iter().filter_map(read).collect::<Vec<_>>())
            }
        };
        let word = |known: &'static [&str], unstored: &'static [&str], fallback: &'static str| {
            move |value: &Value| {
                let known = one_of(value, known).or_else(|| one_of(value, unstored));
                value
                    .as_str()
                    .map(|_| known.unwrap_or_else(|| fallback.into()))
            }
        };
        patch(&mut tool.title, update.get("title"), string);
        patch(
            &mut tool.kind,
            update.get("kind"),
            word(&TOOL_KINDS, &UNSTORED_KINDS, "other"),
        );
        patch(
            &mut tool.status,
            update.get("status").filter(|status| !status.is_null()),
            word(&TOOL_STATUSES, &UNSTORED_STATUSES, "in_progress"),
        );
        patch(&mut tool.content, update.get("content"), list(tool_block));
        patch(&mut tool.locations, update.get("locations"), list(location));
        for (stored, key) in [
            (&mut tool.raw_input, "rawInput"),
            (&mut tool.raw_output, "rawOutput"),
        ] {
            if let Some(value) = update.get(key) {
                *stored = value.clone();
            }
        }
        match update.get("name") {
            Some(name) => {
                // The name becomes part of the metadata patch, so `_meta: null` clears nothing.
                if update["_meta"].is_object() {
                    patch_meta(&mut tool.meta, update.get("_meta"));
                }
                patch_meta(&mut tool.meta, Some(&json!({ TOOL_NAME: name })));
            }
            None => patch_meta(&mut tool.meta, update.get("_meta")),
        }
        for terminal in tool.content.iter().flatten() {
            if let Some(terminal) = string(&terminal["terminalId"])
                && !tool.terminals.contains(&terminal)
            {
                tool.terminals.push(terminal);
            }
        }
        let tool = tool.clone();
        // TypeScript cannot store a call whose terminal printed or exited, and ignores it.
        let terminal = tool
            .terminals
            .iter()
            .find(|terminal| self.known_terminals.contains(*terminal));
        if terminal.is_some_and(|terminal| self.used_terminals.contains(terminal)) {
            return None;
        }
        tool.emit(id, first)
    }

    fn tool_text(&mut self, update: &Value) -> Option<ReplayUpdate> {
        let id = string(&update["toolCallId"])?;
        let block = tool_block(&update["content"])?;
        let text = string(&block["content"]["text"])?;
        let first = !self.tools.contains_key(&id);
        let tool = self.tools.entry(id.clone()).or_default();
        tool.content
            .get_or_insert_default()
            .push(json!({ "type": "content", "content": { "type": "text", "text": text } }));
        tool.clone().emit(id, first)
    }

    fn compaction(&mut self, update: &Value) -> Option<ReplayUpdate> {
        let id = string(&update["compactionId"])?;
        let first = !self.compactions.contains_key(&id);
        let entry = self.compactions.entry(id.clone()).or_default();
        if update["sessionUpdate"] == "compaction_summary_chunk" {
            entry.summary.push(stored_block(&update["content"])?);
        } else {
            if let Some(status) = update.get("status") {
                let known = one_of(status, &["completed", "failed", "cancelled"]);
                entry.status = Some(known.unwrap_or_else(|| "in_progress".into()));
            }
            if let Some(summary) = update.get("summary") {
                entry.summary = stored_blocks(summary).unwrap_or_default();
            }
            patch_meta(&mut entry.meta, update.get("_meta"));
        }
        if entry.summary.iter().any(has_embedded_blob) {
            return None;
        }
        let summary: Vec<Value> = entry
            .summary
            .iter()
            .filter(|block| block["type"] != "skill")
            .map(|block| json!({ "type": "content", "content": block }))
            .collect();
        let mut meta = Value::Object(entry.meta.clone());
        if !meta["lody"].is_object() {
            meta["lody"] = json!({});
        }
        meta["lody"]["activity"] = json!({ "kind": "context_compaction" });
        let status = entry.status.as_deref().unwrap_or("in_progress");
        let tool = ToolUpdate {
            id: format!("compaction:{id}"),
            title: first.then(|| "Context compaction".to_owned()),
            status: Some(
                if status == "cancelled" {
                    "failed"
                } else {
                    status
                }
                .to_owned(),
            ),
            content: (!summary.is_empty()).then_some(summary),
            meta: meta.clone(),
            ..ToolUpdate::default()
        };
        Some(ReplayUpdate {
            kind: UpdateKind::Tool(tool),
            meta,
        })
    }
}

impl Message {
    fn emit(&self, blocks: &[Value]) -> Vec<ReplayUpdate> {
        let speaker = match self.speaker.as_str() {
            "user_message" => Speaker::User,
            "agent_thought" => Speaker::Thought,
            _ => Speaker::Agent,
        };
        blocks
            .iter()
            .filter(|block| block["type"] != "skill")
            // TypeScript cannot store an embedded file and stops reading the message there.
            .take_while(|block| !has_embedded_blob(block))
            .map(|block| ReplayUpdate {
                kind: chunk(&speaker, block),
                meta: Value::Object(self.meta.clone()),
            })
            .collect()
    }
}

impl Tool {
    fn emit(self, id: String, first: bool) -> Option<ReplayUpdate> {
        let content = projected_content(&self);
        let unstored = |value: &Option<String>, unstored: &[&str]| {
            value
                .as_deref()
                .is_some_and(|value| unstored.contains(&value))
        };
        if unstored(&self.kind, &UNSTORED_KINDS)
            || unstored(&self.status, &UNSTORED_STATUSES)
            || content
                .iter()
                .flatten()
                .any(|block| has_embedded_blob(&block["content"]))
        {
            return None;
        }
        let meta = projected_meta(&self.meta);
        let title = self.title.or_else(|| {
            let name = string(&meta[TOOL_NAME]);
            first.then(|| name.unwrap_or_else(|| "Tool call".to_owned()))
        });
        Some(ReplayUpdate {
            kind: UpdateKind::Tool(ToolUpdate {
                id,
                title,
                kind: self.kind,
                status: self.status,
                content,
                locations: self.locations,
                raw_input: self.raw_input,
                raw_output: self.raw_output,
                meta: meta.clone(),
            }),
            meta,
        })
    }
}
