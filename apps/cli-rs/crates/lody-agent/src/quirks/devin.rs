use serde_json::{Value, json};
use std::collections::HashSet;

pub const DEVIN_SUBAGENT_SUPPORT_CAP_KEY: &str = "cognition.ai/subagentSupport";
pub const DEVIN_SUBAGENT_STARTED_META_KEY: &str = "cognition.ai/subagent_started";
pub const DEVIN_SUBAGENT_COMPLETED_META_KEY: &str = "cognition.ai/subagent_completed";
pub const DEVIN_SUBAGENT_CONTEXT_META_KEY: &str = "cognition.ai/subagent_context";

pub fn client_capabilities_meta() -> Value {
    json!({
        DEVIN_SUBAGENT_SUPPORT_CAP_KEY: true
    })
}

fn parse_devin_lifecycle_task_id(meta: &Value) -> Option<&str> {
    if let Some(completed) = meta
        .get(DEVIN_SUBAGENT_COMPLETED_META_KEY)
        .and_then(Value::as_object)
        && let Some(id) = completed
            .get("agentId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    {
        return Some(id);
    }
    if let Some(started) = meta
        .get(DEVIN_SUBAGENT_STARTED_META_KEY)
        .and_then(Value::as_object)
        && let Some(id) = started
            .get("agentId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    {
        return Some(id);
    }
    None
}

fn get_subagent_context_id(meta: &Value) -> Option<&str> {
    let ctx = meta
        .get(DEVIN_SUBAGENT_CONTEXT_META_KEY)
        .and_then(Value::as_object)?;
    let parent = ctx
        .get("parentAgentId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    if parent == "root" { None } else { Some(parent) }
}

fn has_other_devin_subagent_meta(meta: &Value) -> bool {
    meta.as_object().is_some_and(|obj| {
        obj.keys()
            .any(|k| k.starts_with("cognition.ai/subagent") && k != DEVIN_SUBAGENT_CONTEXT_META_KEY)
    })
}

#[derive(Debug, Default)]
pub(crate) struct DevinSubagentFilter {
    tracked_task_ids: HashSet<String>,
}

impl DevinSubagentFilter {
    pub(crate) fn should_drop_update(&mut self, update: &Value) -> bool {
        let kind = update
            .get("sessionUpdate")
            .or_else(|| update.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let is_tool_update = matches!(kind, "tool_call" | "tool_call_update");
        let Some(meta) = update.get("_meta").filter(|v| v.is_object()) else {
            return false;
        };
        if is_tool_update
            && update
                .get("toolCallId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
            && let Some(task_id) = parse_devin_lifecycle_task_id(meta)
        {
            self.tracked_task_ids.insert(task_id.to_string());
        }
        let Some(owner_id) = get_subagent_context_id(meta) else {
            return false;
        };
        let is_internal =
            self.tracked_task_ids.contains(owner_id) && !has_other_devin_subagent_meta(meta);
        is_internal && !is_tool_update
    }
}
