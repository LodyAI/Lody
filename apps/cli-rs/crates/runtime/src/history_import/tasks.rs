//! Tool updates that describe a background task or subagent instead of a tool call.

use super::js_text::js_trim;
use serde_json::{Map, Value, json};

/// One task item. Later items of the same task are merged field by field.
pub(super) struct Task {
    pub fields: Map<String, Value>,
    /// Fields this source always reports, so an absent one erases the stored value.
    always_reported: &'static [&'static str],
}

#[derive(Clone, Copy)]
enum Kind {
    Text,
    Id,
    Flag,
    Number,
    Epoch,
    Usage,
    OneOf(&'static [&'static str]),
}

const STATUSES: Kind = Kind::OneOf(&["pending", "in_progress", "completed", "failed"]);
const TASK_KINDS: Kind = Kind::OneOf(&["subagent", "background", "scheduled"]);

/// `(source name, stored name, kind, required)`.
type Field = (&'static str, &'static str, Kind, bool);

const LODY_TASK: &[Field] = &[
    ("taskId", "taskId", Kind::Id, true),
    ("kind", "taskKind", TASK_KINDS, true),
    ("status", "status", STATUSES, true),
    ("description", "description", Kind::Text, false),
    ("actor", "actor", Kind::Text, false),
    ("parentTaskId", "parentTaskId", Kind::Text, false),
    ("parentToolCallId", "toolUseId", Kind::Text, false),
    ("modelId", "modelId", Kind::Text, false),
    (
        "startedAtEpochSeconds",
        "startedAtEpochSeconds",
        Kind::Epoch,
        false,
    ),
    (
        "endedAtEpochSeconds",
        "endedAtEpochSeconds",
        Kind::Epoch,
        false,
    ),
    ("summary", "summary", Kind::Text, false),
    ("error", "error", Kind::Text, false),
    ("lastToolName", "lastToolName", Kind::Text, false),
    ("usage", "usage", Kind::Usage, false),
    ("skipTranscript", "skipTranscript", Kind::Flag, false),
];

const STORED_TASK: &[Field] = &[
    ("taskId", "taskId", Kind::Id, true),
    ("status", "status", STATUSES, true),
    ("taskKind", "taskKind", TASK_KINDS, false),
    ("actor", "actor", Kind::Text, false),
    ("parentTaskId", "parentTaskId", Kind::Text, false),
    ("modelId", "modelId", Kind::Text, false),
    (
        "startedAtEpochSeconds",
        "startedAtEpochSeconds",
        Kind::Epoch,
        false,
    ),
    (
        "endedAtEpochSeconds",
        "endedAtEpochSeconds",
        Kind::Epoch,
        false,
    ),
    (
        "event",
        "event",
        Kind::OneOf(&[
            "task_started",
            "task_progress",
            "task_updated",
            "task_notification",
        ]),
        false,
    ),
    ("toolUseId", "toolUseId", Kind::Text, false),
    ("subagentType", "subagentType", Kind::Text, false),
    ("taskType", "taskType", Kind::Text, false),
    ("workflowName", "workflowName", Kind::Text, false),
    ("description", "description", Kind::Text, false),
    ("summary", "summary", Kind::Text, false),
    ("rawStatus", "rawStatus", Kind::Text, false),
    ("usage", "usage", Kind::Usage, false),
    ("lastToolName", "lastToolName", Kind::Text, false),
    ("isBackgrounded", "isBackgrounded", Kind::Flag, false),
    ("error", "error", Kind::Text, false),
    ("skipTranscript", "skipTranscript", Kind::Flag, false),
    ("hasOutputFile", "hasOutputFile", Kind::Flag, false),
];

const TASK_USAGE: &[Field] = &[
    ("totalTokens", "totalTokens", Kind::Number, false),
    ("toolUses", "toolUses", Kind::Number, false),
    ("durationMs", "durationMs", Kind::Number, false),
];

const DEVIN_STARTED: &[Field] = &[
    ("agentId", "taskId", Kind::Id, true),
    ("task", "description", Kind::Text, false),
    ("title", "description", Kind::Text, false),
    ("profile", "subagentType", Kind::Text, false),
    ("isBackground", "isBackgrounded", Kind::Flag, false),
    ("model", "modelId", Kind::Text, false),
];
const DEVIN_COMPLETED: &[Field] = &[
    ("agentId", "taskId", Kind::Id, true),
    ("success", "success", Kind::Flag, false),
    ("summary", "summary", Kind::Text, false),
];

/// Reads the known fields, or nothing when any of them has an unexpected type.
fn read(source: &Value, fields: &[Field]) -> Option<Map<String, Value>> {
    let source = source.as_object()?;
    let mut out = Map::new();
    for (from, to, kind, required) in fields {
        let Some(value) = source.get(*from) else {
            if *required {
                return None;
            }
            continue;
        };
        let value = match kind {
            Kind::Usage => Value::Object(read(value, TASK_USAGE)?),
            _ => value.clone(),
        };
        let valid = match kind {
            Kind::Text => value.is_string(),
            Kind::Id => value.as_str().is_some_and(|id| !id.is_empty()),
            Kind::Flag => value.is_boolean(),
            Kind::Number => value.is_number(),
            Kind::Epoch => value.as_f64().is_some_and(|at| at >= 0.0),
            Kind::Usage => true,
            Kind::OneOf(allowed) => value.as_str().is_some_and(|v| allowed.contains(&v)),
        };
        if !valid {
            return None;
        }
        out.insert((*to).to_owned(), value);
    }
    Some(out)
}

const DEVIN_CONTEXT: &str = "cognition.ai/subagent_context";

/// The Devin subagent that produced this update; `None` for the main agent.
pub(super) fn devin_owner(meta: &Value) -> Option<&str> {
    meta[DEVIN_CONTEXT]["parentAgentId"]
        .as_str()
        .filter(|id| !id.is_empty() && *id != "root")
}

/// Whether the update also carries another Devin marker, which must stay visible.
pub(super) fn has_other_devin_marker(meta: &Value) -> bool {
    meta.as_object().is_some_and(|meta| {
        meta.keys()
            .any(|key| key.starts_with("cognition.ai/subagent") && key != DEVIN_CONTEXT)
    })
}

fn devin_task(meta: &Value) -> Option<Map<String, Value>> {
    if let Some(mut task) = read(&meta["cognition.ai/subagent_completed"], DEVIN_COMPLETED) {
        let failed = task.remove("success") == Some(json!(false));
        if failed && let Some(summary) = task.get("summary").cloned() {
            task.insert("error".to_owned(), summary);
        }
        task.insert(
            "status".to_owned(),
            json!(if failed { "failed" } else { "completed" }),
        );
        task.insert("event".to_owned(), json!("task_notification"));
        task.insert("taskKind".to_owned(), json!("subagent"));
        return Some(task);
    }
    let mut task = read(&meta["cognition.ai/subagent_started"], DEVIN_STARTED)?;
    task.insert("status".to_owned(), json!("in_progress"));
    task.insert("event".to_owned(), json!("task_started"));
    task.insert("taskKind".to_owned(), json!("subagent"));
    Some(task)
}

fn lody_task(meta: &Value) -> Option<Map<String, Value>> {
    let source = &meta["lody"]["task"];
    let mut task = read(source, LODY_TASK).filter(|_| source["version"] == 1)?;
    let background = task["taskKind"] == "background";
    task.insert("isBackgrounded".to_owned(), json!(background));
    Some(task)
}

fn stored_task(raw_input: &Value) -> Option<Map<String, Value>> {
    let carrier = ["lodySubagentTaskLifecycle", "lodyClaudeTaskLifecycle"]
        .iter()
        .map(|key| &raw_input[*key])
        .find(|carrier| !carrier.is_null())?;
    read(carrier, STORED_TASK)
}

/// Codex reports its agents through ordinary tool calls, several per call.
fn codex_tasks(title: Option<&str>, input: &Value) -> Option<Vec<Task>> {
    let tool = title?;
    let event = match tool {
        "spawnAgent" => "task_started",
        "sendInput" | "wait" => "task_progress",
        "resumeAgent" | "closeAgent" => "task_updated",
        _ => return None,
    };
    let call_status = match input["status"].as_str()? {
        "inProgress" => "in_progress",
        status @ ("completed" | "failed") => status,
        _ => return None,
    };
    let prompt = input.get("prompt")?;
    if !prompt.is_null() && !prompt.is_string() || !input["senderThreadId"].is_string() {
        return None;
    }
    let states = input["agentsStates"].as_object()?;
    let mut ids: Vec<&str> = Vec::new();
    for id in input["receiverThreadIds"].as_array()? {
        ids.push(id.as_str()?);
    }
    ids.extend(states.keys().map(String::as_str));
    let trimmed = |value: &Value| {
        value
            .as_str()
            .map(js_trim)
            .filter(|text| !text.is_empty())
            .map(|text| json!(text))
    };
    let mut tasks: Vec<Task> = Vec::new();
    for id in ids {
        if id.is_empty() || tasks.iter().any(|task| task.fields["taskId"] == id) {
            continue;
        }
        let state = states.get(id);
        let status = match state {
            None => call_status,
            Some(state)
                if !matches!(state.get("message"), Some(Value::Null | Value::String(_))) =>
            {
                return None;
            }
            Some(state) => match state["status"].as_str()? {
                "pendingInit" => "pending",
                "running" => "in_progress",
                "completed" | "shutdown" => "completed",
                "interrupted" | "errored" | "notFound" => "failed",
                _ => return None,
            },
        };
        let message = state.and_then(|state| trimmed(&state["message"]));
        let raw_status = state.map_or(&input["status"], |state| &state["status"]);
        let mut fields = json!({
            "taskId": id,
            "status": status,
            "event": event,
            "subagentType": "Codex agent",
            "taskType": tool,
            "rawStatus": raw_status,
        });
        if let Some(description) = trimmed(prompt) {
            fields["description"] = description;
        }
        if let Some(message) = message {
            if status == "failed" {
                fields["error"] = message.clone();
            }
            fields["summary"] = message;
        }
        if let Value::Object(fields) = fields {
            tasks.push(Task {
                fields,
                always_reported: &["description", "summary", "error"],
            });
        }
    }
    Some(tasks)
}

pub(super) fn tasks_of(meta: &Value, title: Option<&str>, raw_input: &Value) -> Vec<Task> {
    let single = lody_task(meta)
        .or_else(|| devin_task(meta))
        .or_else(|| stored_task(raw_input));
    if let Some(mut fields) = single {
        if let Some(owner) = devin_owner(meta) {
            fields.entry("parentTaskId").or_insert_with(|| json!(owner));
        }
        return vec![Task {
            fields,
            always_reported: &[],
        }];
    }
    codex_tasks(title, raw_input).unwrap_or_default()
}

/// Later events win per field, except that a finished task never goes back to running.
pub(super) fn merge_task(stored: &mut Map<String, Value>, incoming: Task) {
    let finished = |status: Option<&Value>| {
        matches!(status.and_then(Value::as_str), Some("completed" | "failed"))
    };
    let keep_end = finished(stored.get("status")) && !finished(incoming.fields.get("status"));
    let end = (stored.get("status").cloned(), stored.get("event").cloned());
    for key in incoming.always_reported {
        stored.remove(*key);
    }
    stored.extend(incoming.fields);
    if keep_end {
        for (key, value) in [("status", end.0), ("event", end.1)] {
            match value {
                Some(value) => stored.insert(key.to_owned(), value),
                None => stored.remove(key),
            };
        }
    }
}
