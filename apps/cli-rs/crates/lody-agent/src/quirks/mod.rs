use serde_json::{Value, json};
use std::collections::VecDeque;

pub(crate) struct AntigravityPlanTracker {
    tracked: VecDeque<(String, String)>,
}

impl AntigravityPlanTracker {
    pub(crate) fn new() -> Self {
        Self {
            tracked: VecDeque::new(),
        }
    }

    fn get_fingerprint(&self, tool_call_id: &str) -> Option<&str> {
        self.tracked
            .iter()
            .find(|(id, _)| id == tool_call_id)
            .map(|(_, fp)| fp.as_str())
    }

    fn remove(&mut self, tool_call_id: &str) {
        self.tracked.retain(|(id, _)| id != tool_call_id);
    }

    fn record(&mut self, tool_call_id: String, fingerprint: String) {
        self.remove(&tool_call_id);
        if self.tracked.len() >= 128 {
            self.tracked.pop_front();
        }
        self.tracked.push_back((tool_call_id, fingerprint));
    }
}

pub(crate) enum PlanTranslation {
    Pass,
    Drop,
    Plan(Vec<Value>),
}

fn extract_antigravity_steps(update: &Value) -> Option<Vec<Value>> {
    let raw = update
        .get("rawInput")
        .and_then(|v| v.get("steps"))
        .or_else(|| update.get("input").and_then(|v| v.get("steps")))
        .or_else(|| update.get("steps"))?;
    let arr = raw.as_array()?;
    let mut entries = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item.as_object()?;
        let title = obj
            .get("title")
            .or_else(|| obj.get("content"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let raw_status = obj
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("pending");
        let (content, priority, status) = match raw_status {
            "in_progress" | "running" => (title.to_string(), "high", "in_progress"),
            "done" | "completed" => (title.to_string(), "medium", "completed"),
            "failed" => (
                if title.starts_with("[failed] ") {
                    title.to_string()
                } else {
                    format!("[failed] {title}")
                },
                "high",
                "pending",
            ),
            "skipped" => (
                if title.starts_with("[skipped] ") {
                    title.to_string()
                } else {
                    format!("[skipped] {title}")
                },
                "low",
                "completed",
            ),
            _ => (title.to_string(), "medium", "pending"),
        };
        entries.push(json!({
            "content": content,
            "priority": priority,
            "status": status,
        }));
    }
    Some(entries)
}

fn is_antigravity_update_steps_call(update: &Value) -> bool {
    let tool_name = update.get("name").and_then(Value::as_str).or_else(|| {
        update
            .pointer("/_meta/lody/toolName")
            .and_then(Value::as_str)
    });
    if tool_name == Some("update_steps") {
        return true;
    }
    tool_name.is_none()
        && update.get("title").and_then(Value::as_str) == Some("Update Steps")
        && update
            .get("rawInput")
            .and_then(|v| v.get("steps"))
            .is_some()
}

pub(crate) fn translate_antigravity_plan_update(
    kind: &str,
    update: &Value,
    tracker: &mut AntigravityPlanTracker,
) -> PlanTranslation {
    let tool_call_id = update
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let is_terminal = matches!(
        update.get("status").and_then(Value::as_str),
        Some("completed" | "failed")
    );
    if kind == "tool_call" {
        if !is_antigravity_update_steps_call(update) {
            if let Some(id) = tool_call_id {
                tracker.remove(id);
            }
            return PlanTranslation::Pass;
        }
        let Some(entries) = extract_antigravity_steps(update) else {
            if let Some(id) = tool_call_id {
                tracker.remove(id);
            }
            return PlanTranslation::Pass;
        };
        let fingerprint = serde_json::to_string(&entries).unwrap_or_default();
        let prev = tool_call_id.and_then(|id| tracker.get_fingerprint(id).map(ToOwned::to_owned));
        if is_terminal {
            if let Some(id) = tool_call_id {
                tracker.remove(id);
            }
        } else if let Some(id) = tool_call_id {
            tracker.record(id.to_string(), fingerprint.clone());
        }
        if prev.as_deref() == Some(fingerprint.as_str()) {
            return PlanTranslation::Drop;
        }
        return PlanTranslation::Plan(entries);
    }
    if kind == "tool_call_update" {
        let Some(id) = tool_call_id else {
            return PlanTranslation::Pass;
        };
        let Some(prev) = tracker.get_fingerprint(id).map(ToOwned::to_owned) else {
            return PlanTranslation::Pass;
        };
        let mut replacement = None;
        if let Some(entries) = extract_antigravity_steps(update) {
            let fingerprint = serde_json::to_string(&entries).unwrap_or_default();
            if fingerprint != prev {
                tracker.record(id.to_string(), fingerprint);
                replacement = Some(entries);
            }
        }
        if is_terminal {
            tracker.remove(id);
        }
        return match replacement {
            Some(entries) => PlanTranslation::Plan(entries),
            None => PlanTranslation::Drop,
        };
    }
    PlanTranslation::Pass
}
