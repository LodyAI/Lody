//! Reads replayed `session/update` params of both ACP versions into one form.
//!
//! The TypeScript importer validates every update and ignores the ones it cannot read. Turn
//! identity depends on which updates count, so the same ones are ignored here.

use serde_json::{Map, Value, json};

pub(super) struct ReplayUpdate {
    pub kind: UpdateKind,
    pub meta: Value,
}

pub(super) enum UpdateKind {
    UserText(String),
    /// An image or file in a user message, which history does not keep.
    UserOther,
    AgentText {
        thought: bool,
        text: String,
    },
    Tool(ToolUpdate),
    Plan(Vec<Value>),
    /// A plan written as a document; no markdown removes it.
    PlanDocument {
        id: String,
        markdown: Option<String>,
    },
    /// An image, file or subagent run that history cannot keep.
    Unkept,
    /// Adds nothing itself, but may carry metadata and ends a run of user text.
    Other,
}

/// `None` keeps what an earlier update of the same call said.
#[derive(Default)]
pub(super) struct ToolUpdate {
    pub id: String,
    pub title: Option<String>,
    pub kind: Option<String>,
    pub status: Option<String>,
    pub content: Option<Vec<Value>>,
    pub locations: Option<Vec<Value>>,
    pub raw_input: Value,
    pub raw_output: Value,
    pub meta: Value,
}

pub(super) const TOOL_KINDS: [&str; 10] = [
    "read",
    "edit",
    "delete",
    "move",
    "search",
    "execute",
    "think",
    "fetch",
    "switch_mode",
    "other",
];
pub(super) const TOOL_STATUSES: [&str; 4] = ["pending", "in_progress", "completed", "failed"];
pub(super) const PLAN_PRIORITIES: [&str; 3] = ["high", "medium", "low"];
pub(super) const PLAN_STATUSES: [&str; 3] = ["pending", "in_progress", "completed"];

pub(super) fn string(value: &Value) -> Option<String> {
    value.as_str().map(ToOwned::to_owned)
}

pub(super) fn one_of(value: &Value, allowed: &[&str]) -> Option<String> {
    value
        .as_str()
        .filter(|value| allowed.contains(value))
        .map(ToOwned::to_owned)
}

/// Copies the string fields an object must have and the ones it may have.
fn fields(value: &Value, required: &[&str], optional: &[&str]) -> Option<Map<String, Value>> {
    let mut out = Map::new();
    for key in required {
        out.insert((*key).to_owned(), json!(value[*key].as_str()?));
    }
    for key in optional {
        if let Some(value) = value.get(*key) {
            out.insert((*key).to_owned(), value.clone());
        }
    }
    Some(out)
}

/// A content block, or nothing when it is not one ACP defines.
pub(super) fn content_block(block: &Value) -> Option<Value> {
    let optional = |keys: &[&'static str]| [keys, &["annotations", "_meta"]].concat();
    let out = match block["type"].as_str()? {
        "text" => fields(block, &["type", "text"], &optional(&[])),
        "image" => fields(block, &["type", "data", "mimeType"], &optional(&["uri"])),
        "audio" => fields(block, &["type", "data", "mimeType"], &optional(&[])),
        "resource_link" => fields(
            block,
            &["type", "name", "uri"],
            &optional(&["title", "description", "mimeType", "size"]),
        ),
        "resource" => {
            let resource = &block["resource"];
            let extra = ["mimeType", "_meta"];
            let resource = fields(resource, &["uri", "text"], &extra)
                .or_else(|| fields(resource, &["uri", "blob"], &extra))?;
            let mut out = fields(block, &["type"], &optional(&[]))?;
            out.insert("resource".to_owned(), Value::Object(resource));
            Some(out)
        }
        _ => None,
    };
    out.map(Value::Object)
}

fn tool_content(block: &Value) -> Option<Value> {
    let out = match block["type"].as_str()? {
        "content" => {
            let mut out = fields(block, &["type"], &["_meta"])?;
            out.insert("content".to_owned(), content_block(&block["content"])?);
            Some(out)
        }
        "diff" => fields(block, &["type", "path", "newText"], &["oldText", "_meta"]),
        "terminal" => fields(block, &["type", "terminalId"], &["_meta"]),
        _ => None,
    };
    out.map(Value::Object)
}

fn location(value: &Value) -> Option<Value> {
    fields(value, &["path"], &["line", "_meta"]).map(Value::Object)
}

pub(super) fn plan_entries(entries: &Value, entry: impl Fn(&Value) -> Option<Value>) -> UpdateKind {
    let entries = entries.as_array().into_iter().flatten();
    UpdateKind::Plan(entries.filter_map(entry).collect())
}

fn plan_entry(value: &Value) -> Option<Value> {
    one_of(&value["priority"], &PLAN_PRIORITIES)?;
    one_of(&value["status"], &PLAN_STATUSES)?;
    fields(value, &["content", "priority", "status"], &["_meta"]).map(Value::Object)
}

pub(super) enum Speaker {
    User,
    Agent,
    Thought,
}

pub(super) fn chunk(speaker: &Speaker, block: &Value) -> UpdateKind {
    let text = block["text"].as_str().filter(|_| block["type"] == "text");
    match (speaker, text) {
        (Speaker::User, Some(text)) => UpdateKind::UserText(text.to_owned()),
        (Speaker::User, None) => UpdateKind::UserOther,
        (Speaker::Agent, Some(text)) => UpdateKind::AgentText {
            thought: false,
            text: text.to_owned(),
        },
        (Speaker::Thought, Some(text)) => UpdateKind::AgentText {
            thought: true,
            text: text.to_owned(),
        },
        (Speaker::Agent | Speaker::Thought, None) => UpdateKind::Unkept,
    }
}

pub(super) fn read_v1(params: &Value) -> Option<ReplayUpdate> {
    let update = &params["update"];
    let list = |key: &str, read: fn(&Value) -> Option<Value>| -> Option<Vec<Value>> {
        match update.get(key)? {
            Value::Array(items) => Some(items.iter().filter_map(read).collect()),
            // In a new call anything else counts as an empty list.
            _ => (update["sessionUpdate"] == "tool_call").then(Vec::new),
        }
    };
    let kind = match update["sessionUpdate"].as_str()? {
        "user_message_chunk" => chunk(&Speaker::User, &content_block(&update["content"])?),
        "agent_message_chunk" => chunk(&Speaker::Agent, &content_block(&update["content"])?),
        "agent_thought_chunk" => chunk(&Speaker::Thought, &content_block(&update["content"])?),
        kind @ ("tool_call" | "tool_call_update") => {
            let title = string(&update["title"]);
            if kind == "tool_call" && title.is_none() {
                return None;
            }
            UpdateKind::Tool(ToolUpdate {
                id: string(&update["toolCallId"])?,
                title,
                kind: one_of(&update["kind"], &TOOL_KINDS),
                status: one_of(&update["status"], &TOOL_STATUSES),
                content: list("content", tool_content),
                locations: list("locations", location),
                raw_input: update["rawInput"].clone(),
                raw_output: update["rawOutput"].clone(),
                meta: update["_meta"].clone(),
            })
        }
        "plan" => plan_entries(&update["entries"], plan_entry),
        "plan_update" => {
            let plan = &update["plan"];
            let id = string(&plan["planId"])?;
            match plan["type"].as_str()? {
                "items" => plan_entries(&plan["entries"], plan_entry),
                "markdown" => UpdateKind::PlanDocument {
                    id,
                    markdown: Some(string(&plan["content"])?),
                },
                _ => return None,
            }
        }
        "plan_removed" => UpdateKind::PlanDocument {
            id: string(&update["planId"])?,
            markdown: None,
        },
        "available_commands_update"
        | "current_mode_update"
        | "config_option_update"
        | "session_info_update"
        | "usage_update" => UpdateKind::Other,
        _ => return None,
    };
    Some(ReplayUpdate {
        kind,
        meta: update["_meta"].clone(),
    })
}
