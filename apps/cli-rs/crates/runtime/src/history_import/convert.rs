//! Turns replayed updates into history turns, as `history-replay-import.ts` does.

use super::js_text::{bound_tool_text, next_tag_block, stream_suffix, strip_internal_prompt};
use super::tasks::{Task, devin_owner, has_other_devin_marker, merge_task, tasks_of};
use super::tools::apply_tool_update;
use super::wire::{ReplayUpdate, UpdateKind};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

pub(super) struct Conversion<'a> {
    pub cli_type: &'a str,
    pub agent_type: &'a str,
    pub user_id: &'a str,
    pub now_iso: &'a str,
    pub now_ms: i64,
    /// Prefix of the placeholder ids; a proposed plan keeps the one of its turn.
    pub temporary_id: &'a str,
}

struct Turn {
    is_user: bool,
    items: Vec<Value>,
    plan: Option<Vec<Value>>,
    acp_turn_id: Option<String>,
}

struct Converter<'a> {
    options: &'a Conversion<'a>,
    turns: Vec<Turn>,
    /// Turn of each tool call and task; later updates may arrive in another turn.
    tools: HashMap<String, usize>,
    tasks: HashMap<String, usize>,
}

/// Returns history turns without their final ids, and whether some update left no trace in them.
pub(super) fn convert(updates: Vec<ReplayUpdate>, options: &Conversion<'_>) -> (Vec<Value>, bool) {
    let mut converter = Converter {
        options,
        turns: Vec::new(),
        tools: HashMap::new(),
        tasks: HashMap::new(),
    };
    let mut continues_user_message = false;
    let mut dropped = false;
    for update in updates {
        continues_user_message = match update.kind {
            UpdateKind::UserText(text) => {
                converter.user_text(text, continues_user_message);
                true
            }
            UpdateKind::UserOther => {
                dropped = true;
                false
            }
            kind => {
                let informational = matches!(kind, UpdateKind::Other);
                let changed = converter.agent_update(kind, &update.meta);
                dropped |= !changed && !informational;
                false
            }
        };
    }
    let turns = converter.turns.into_iter();
    (
        turns.map(|turn| turn.into_value(options)).collect(),
        dropped,
    )
}

impl Turn {
    fn into_value(self, options: &Conversion<'_>) -> Value {
        if self.is_user {
            return json!({
                "role": "user",
                "timestamp": options.now_iso,
                "status": "handled",
                "read": true,
                "userId": options.user_id,
                "finished": true,
                "fileDiff": [],
                "inputConfig": {
                    "prompt": self.items[0]["text"],
                    "cliType": options.cli_type,
                    "agentType": options.agent_type,
                },
                "items": self.items,
            });
        }
        let mut turn = json!({
            "role": "assistant",
            "items": self.items,
            "timestamp": options.now_iso,
            "fileDiff": [],
            "finished": true,
        });
        if let Some(plan) = self.plan {
            turn["plan"] = json!(plan);
        }
        if let Some(id) = self.acp_turn_id {
            turn["acpTurnId"] = json!(id);
        }
        turn
    }
}

fn is(item: &Value, kind: &str) -> bool {
    item["type"] == kind
}

fn same_run(a: &Value, b: &Value) -> bool {
    a["type"] == b["type"] && a.get("messagePhase") == b.get("messagePhase")
}

fn append_text(item: &mut Value, text: &str) {
    if let Some(Value::String(current)) = item.get_mut("text") {
        current.push_str(text);
    }
}

fn text_item(kind: &str, text: &str, phase: Option<&str>) -> Value {
    let mut item = json!({ "type": kind, "text": text });
    if let Some(phase) = phase {
        item["messagePhase"] = json!(phase);
    }
    item
}

/// Whether two plans show the same entries.
fn same_plan(a: &[Value], b: &[Value]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(a, b)| {
            ["content", "priority", "status"]
                .iter()
                .all(|key| a[*key] == b[*key])
        })
}

impl Converter<'_> {
    fn user_text(&mut self, text: String, continues: bool) {
        if continues && let Some(turn) = self.turns.last_mut().filter(|turn| turn.is_user) {
            append_text(&mut turn.items[0], &text);
            return;
        }
        self.turns.push(Turn {
            is_user: true,
            items: vec![json!({ "type": "text", "text": text })],
            plan: None,
            acp_turn_id: None,
        });
    }

    /// Index of the turn new agent output belongs to.
    fn agent_turn(&mut self) -> usize {
        if self.turns.last().is_none_or(|turn| turn.is_user) {
            self.turns.push(Turn {
                is_user: false,
                items: Vec::new(),
                plan: None,
                acp_turn_id: None,
            });
        }
        self.turns.len() - 1
    }

    /// Returns whether history changed.
    fn agent_update(&mut self, kind: UpdateKind, meta: &Value) -> bool {
        let known_tool = match &kind {
            UpdateKind::Tool(tool) => self.tools.contains_key(&tool.id),
            _ => false,
        };
        // A Devin subagent's own output stays out of the main conversation.
        if devin_owner(meta).is_some_and(|owner| self.tasks.contains_key(owner))
            && !has_other_devin_marker(meta)
            && !known_tool
        {
            return false;
        }
        let turns_before = self.turns.len();
        let mut changed = false;
        if let Some(id) = meta["lody"]["turnId"].as_str().filter(|id| !id.is_empty()) {
            let turn = self.agent_turn();
            let stored = &mut self.turns[turn].acp_turn_id;
            changed = stored.as_deref() != Some(id);
            *stored = Some(id.to_owned());
        }
        changed |= match kind {
            UpdateKind::AgentText { thought, text } => {
                let kind = if thought { "thought" } else { "text" };
                let phase = if thought { None } else { message_phase(meta) };
                self.agent_text(kind, text, phase)
            }
            UpdateKind::Tool(tool) => {
                let tasks = tasks_of(meta, tool.title.as_deref(), &tool.raw_input);
                if !tasks.is_empty() {
                    tasks.into_iter().for_each(|task| self.task(task));
                    return true;
                }
                let turn = match self.tools.get(&tool.id) {
                    Some(turn) => *turn,
                    None => self.agent_turn(),
                };
                let items = &mut self.turns[turn].items;
                let stored = items
                    .iter_mut()
                    .find(|item| is(item, "tool_call") && item["toolCallId"] == tool.id);
                if let Some(item) = apply_tool_update(&tool, stored, self.options.now_ms) {
                    items.push(item);
                    self.tools.insert(tool.id, turn);
                }
                true
            }
            UpdateKind::Plan(entries) => {
                let turn = self.agent_turn();
                let plan = &mut self.turns[turn].plan;
                let same = plan.as_ref().is_some_and(|plan| same_plan(plan, &entries));
                if !same {
                    *plan = Some(entries);
                }
                !same
            }
            UpdateKind::PlanDocument { id, markdown } => self.plan_document(json!({
                "type": "proposed_plan",
                "turnId": id,
                "status": if markdown.is_some() { "delta" } else { "cleared" },
                "isLatest": markdown.is_some(),
                "markdown": markdown.map(|text| bound_tool_text(&text)).unwrap_or_default(),
            })),
            UpdateKind::UserText(_)
            | UpdateKind::UserOther
            | UpdateKind::Unkept
            | UpdateKind::Other => false,
        };
        changed || self.turns.len() > turns_before
    }

    fn agent_text(&mut self, kind: &str, mut text: String, phase: Option<&str>) -> bool {
        strip_internal_prompt(&mut text, 0);
        if text.is_empty() {
            return false;
        }
        let turn = self.agent_turn();
        let incoming = text_item(kind, &text, phase);
        let items = &mut self.turns[turn].items;
        if let Some(last) = items.last_mut().filter(|last| same_run(last, &incoming)) {
            if let Some(Value::String(current)) = last.get_mut("text") {
                let clean = current.len();
                current.push_str(stream_suffix(current, &text));
                strip_internal_prompt(current, clean);
                if current.is_empty() {
                    items.pop();
                }
            }
        } else if kind == "thought" && super::js_text::js_trim(&text).is_empty() {
            return false;
        } else {
            items.push(incoming);
        }
        self.split_tags(turn);
        true
    }

    /// Splits `<thinking>` and `<proposed_plan>` blocks once their closing tag arrived.
    fn split_tags(&mut self, turn: usize) {
        let temporary_id = format!("{}{turn}", self.options.temporary_id);
        let items = &mut self.turns[turn].items;
        let has_tags = |item: &Value| {
            is(item, "text")
                && item["text"].as_str().is_some_and(|text| {
                    (text.contains("</thinking>") || text.contains("</proposed_plan>"))
                        && (text.contains("<thinking>") || text.contains("<proposed_plan>"))
                })
        };
        if !items.iter().any(has_tags) {
            return;
        }
        let mut split_any = false;
        let mut out = Vec::with_capacity(items.len());
        for item in items.iter() {
            let split = has_tags(item)
                .then(|| split_tagged_text(item, &temporary_id))
                .filter(|parts| parts.len() != 1 || parts[0] != *item);
            match split {
                Some(parts) => {
                    split_any = true;
                    out.extend(parts);
                }
                None => out.push(item.clone()),
            }
        }
        if split_any {
            *items = join_adjacent_text(out);
        }
    }

    fn plan_document(&mut self, plan: Value) -> bool {
        let turn = self.agent_turn();
        let items = &mut self.turns[turn].items;
        let stored = items
            .iter_mut()
            .find(|item| is(item, "proposed_plan") && item["turnId"] == plan["turnId"]);
        if let Some(stored) = stored {
            let changed = *stored != plan;
            *stored = plan;
            return changed;
        }
        items.push(plan);
        *items = join_adjacent_text(std::mem::take(items));
        true
    }

    fn task(&mut self, task: Task) {
        let id = task.fields["taskId"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let turn = match self.tasks.get(&id) {
            Some(turn) => *turn,
            None => self.agent_turn(),
        };
        let items = &mut self.turns[turn].items;
        let stored = items
            .iter_mut()
            .find(|item| is(item, "subagent_task") && item["taskId"] == id.as_str());
        if let Some(Value::Object(stored)) = stored {
            merge_task(stored, task);
        } else {
            let mut item: Map<String, Value> = task.fields;
            item.insert("type".to_owned(), json!("subagent_task"));
            items.push(Value::Object(item));
        }
        self.tasks.insert(id, turn);
    }
}

pub(super) fn message_phase(meta: &Value) -> Option<&'static str> {
    [&meta["lody"]["messagePhase"], &meta["codex"]["phase"]]
        .into_iter()
        .find_map(|phase| match phase.as_str() {
            Some("commentary") => Some("commentary"),
            Some("final_answer") => Some("final_answer"),
            _ => None,
        })
}

/// Cuts a text at its `<tag>` blocks; the flag marks the body of a block.
fn pieces<'a>(text: &'a str, tag: &str, body_on_own_lines: bool) -> Vec<(bool, &'a str)> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(block) = next_tag_block(text, from, tag, body_on_own_lines) {
        if block.line_start > from {
            out.push((false, &text[from..block.line_start]));
        }
        out.push((true, block.body));
        from = block.end;
    }
    if from < text.len() {
        out.push((false, &text[from..]));
    }
    out
}

fn split_tagged_text(item: &Value, turn_id: &str) -> Vec<Value> {
    let phase = item["messagePhase"].as_str();
    let mut parts = Vec::new();
    for (is_thought, text) in pieces(item["text"].as_str().unwrap_or_default(), "thinking", false) {
        if !is_thought {
            parts.extend(split_plan(text, phase, turn_id));
        } else if !text.is_empty() {
            parts.push(text_item("thought", text, None));
        }
    }
    parts
}

/// All plan blocks of one text become a single plan at the position of the first.
fn split_plan(text: &str, phase: Option<&str>, turn_id: &str) -> Vec<Value> {
    let mut parts = Vec::new();
    let mut markdown = String::new();
    let mut plan_at = None;
    for (is_plan, text) in pieces(text, "proposed_plan", true) {
        if is_plan {
            plan_at.get_or_insert(parts.len());
            markdown.push_str(text);
        } else {
            parts.push(text_item("text", text, phase));
        }
    }
    if let Some(at) = plan_at
        && !super::js_text::js_trim(&markdown).is_empty()
    {
        parts.insert(
            at,
            json!({
                "type": "proposed_plan",
                "turnId": turn_id,
                "markdown": bound_tool_text(&markdown),
                "status": "completed",
                "isLatest": true,
            }),
        );
    }
    parts
}

fn join_adjacent_text(items: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::with_capacity(items.len());
    for item in items {
        let text = match item["type"].as_str() {
            Some("text") => item["text"].as_str().filter(|text| !text.is_empty()),
            Some("thought") => item["text"]
                .as_str()
                .filter(|text| !super::js_text::js_trim(text).is_empty()),
            _ => {
                out.push(item);
                continue;
            }
        };
        let Some(text) = text else { continue };
        match out.last_mut().filter(|last| same_run(last, &item)) {
            Some(last) => append_text(last, text),
            None => out.push(item),
        }
    }
    out
}
