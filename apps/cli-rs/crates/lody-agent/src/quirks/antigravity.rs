use serde_json::{Value, json};
use std::collections::VecDeque;

pub const ANTIGRAVITY_ACP_SERVER_NAME: &str = "Antigravity ACP Server";
const ANTIGRAVITY_UPDATE_STEPS_TOOL_NAME: &str = "update_steps";
const ANTIGRAVITY_UPDATE_STEPS_TOOL_TITLE: &str = "Run update_steps";
const MAX_TRACKED_ANTIGRAVITY_PLAN_TOOL_CALLS: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanTranslation {
    Pass(Value),
    Drop,
    Plan(Vec<Value>),
}

/// Projects Antigravity non-standard `update.name` onto `_meta.lody.toolName`.
pub fn normalize_tool_notification(update: &Value) -> Value {
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str);
    if !matches!(kind, Some("tool_call" | "tool_call_update")) {
        return update.clone();
    }
    let Some(raw_name) = update.get("name").and_then(Value::as_str) else {
        return update.clone();
    };
    let trimmed = raw_name.trim();
    if trimmed.is_empty() || trimmed.len() > 160 {
        return update.clone();
    }
    if update
        .pointer("/_meta/lody/toolName")
        .and_then(Value::as_str)
        .is_some_and(|existing| !existing.is_empty())
    {
        return update.clone();
    }
    let mut cloned = update.clone();
    if let Some(obj) = cloned.as_object_mut() {
        let meta = obj.entry("_meta").or_insert_with(|| json!({}));
        if !meta.is_object() {
            *meta = json!({});
        }
        if let Some(meta_obj) = meta.as_object_mut() {
            let lody = meta_obj.entry("lody").or_insert_with(|| json!({}));
            if !lody.is_object() {
                *lody = json!({});
            }
            if let Some(lody_obj) = lody.as_object_mut() {
                lody_obj.insert("toolName".to_string(), json!(trimmed));
            }
        }
    }
    cloned
}

pub(crate) struct AntigravityPlanTracker {
    tracked: VecDeque<(String, String)>,
}

impl AntigravityPlanTracker {
    pub(crate) fn new() -> Self {
        Self {
            tracked: VecDeque::new(),
        }
    }

    pub(crate) fn clear(&mut self) {
        self.tracked.clear();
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
        if self.tracked.len() >= MAX_TRACKED_ANTIGRAVITY_PLAN_TOOL_CALLS {
            self.tracked.pop_front();
        }
        self.tracked.push_back((tool_call_id, fingerprint));
    }

    pub(crate) fn translate(&mut self, kind: &str, update: &Value) -> PlanTranslation {
        let normalized = normalize_tool_notification(update);
        let tool_call_id = normalized
            .get("toolCallId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let is_terminal = matches!(
            normalized.get("status").and_then(Value::as_str),
            Some("completed" | "failed")
        );

        if kind == "tool_call" {
            if !is_antigravity_update_steps_call(&normalized) {
                if let Some(id) = tool_call_id {
                    self.remove(id);
                }
                return PlanTranslation::Pass(normalized);
            }
            let Some(entries) = extract_antigravity_steps(&normalized) else {
                if let Some(id) = tool_call_id {
                    self.remove(id);
                }
                return PlanTranslation::Pass(normalized);
            };
            let fingerprint = serde_json::to_string(&entries).unwrap_or_default();
            let prev = tool_call_id.and_then(|id| self.get_fingerprint(id).map(ToOwned::to_owned));
            if is_terminal {
                if let Some(id) = tool_call_id {
                    self.remove(id);
                }
            } else if let Some(id) = tool_call_id {
                self.record(id.to_string(), fingerprint.clone());
            }
            if prev.as_deref() == Some(fingerprint.as_str()) {
                return PlanTranslation::Drop;
            }
            return PlanTranslation::Plan(entries);
        }

        if kind == "tool_call_update" {
            let Some(id) = tool_call_id else {
                return PlanTranslation::Pass(normalized);
            };
            let Some(prev) = self.get_fingerprint(id).map(ToOwned::to_owned) else {
                return PlanTranslation::Pass(normalized);
            };
            let mut replacement = None;
            if let Some(entries) = extract_antigravity_steps(&normalized) {
                let fingerprint = serde_json::to_string(&entries).unwrap_or_default();
                if fingerprint != prev {
                    self.record(id.to_string(), fingerprint);
                    replacement = Some(entries);
                }
            }
            if is_terminal {
                self.remove(id);
            }
            return match replacement {
                Some(entries) => PlanTranslation::Plan(entries),
                None => PlanTranslation::Drop,
            };
        }

        PlanTranslation::Pass(normalized)
    }
}

fn extract_steps_value(update: &Value) -> Option<&Value> {
    update
        .get("rawInput")
        .and_then(|v| v.get("steps"))
        .or_else(|| update.get("args").and_then(|v| v.get("steps")))
        .or_else(|| update.get("input").and_then(|v| v.get("steps")))
        .or_else(|| update.get("steps"))
}

fn extract_antigravity_steps(update: &Value) -> Option<Vec<Value>> {
    let raw = extract_steps_value(update)?;
    let parsed_owned;
    let arr = match raw {
        Value::Array(items) => items,
        Value::String(s) => {
            parsed_owned = serde_json::from_str::<Value>(s).ok()?;
            parsed_owned.as_array()?
        }
        _ => return None,
    };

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
            "in_progress" | "running" => (title.to_string(), "medium", "in_progress"),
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
            "pending" => (title.to_string(), "medium", "pending"),
            _ => return None,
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
    if tool_name == Some(ANTIGRAVITY_UPDATE_STEPS_TOOL_NAME) {
        return true;
    }
    tool_name.is_none()
        && update.get("title").and_then(Value::as_str) == Some(ANTIGRAVITY_UPDATE_STEPS_TOOL_TITLE)
        && extract_steps_value(update).is_some()
}

pub const ANTIGRAVITY_VERIFICATION_MESSAGE: &str =
    "Verify your account to continue using Antigravity.";

/// Recognizes Antigravity's inline account-verification banner chunk so the
/// turn fails as `AuthRequired` instead of saving provider error copy as
/// assistant text. Matches TS `v1-provider-quirks.ts:141-164`.
pub fn read_verification_error(update: &Value) -> Option<&'static str> {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("agent_message_chunk") {
        return None;
    }
    let content = update.get("content")?;
    if content.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    let text = content.get("text").and_then(Value::as_str)?.trim();
    let after_warn = text.strip_prefix('⚠')?;
    let after_vs = after_warn.strip_prefix('\u{FE0F}').unwrap_or(after_warn);
    let body = after_vs.trim_start();
    let is_match = body.eq_ignore_ascii_case("verification required")
        || body.eq_ignore_ascii_case("verify your account to continue")
        || body.eq_ignore_ascii_case("verify your account to continue.")
        || body.eq_ignore_ascii_case("verify your account to continue using antigravity")
        || body.eq_ignore_ascii_case("verify your account to continue using antigravity.");
    is_match.then_some(ANTIGRAVITY_VERIFICATION_MESSAGE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_antigravity_verification_banners_without_matching_normal_text() {
        for text in [
            "\n⚠ Verification Required\n",
            "  ⚠️  Verify your account to continue using Antigravity.  ",
            "⚠ verify your account to continue",
        ] {
            let chunk = json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": text }
            });
            assert_eq!(
                read_verification_error(&chunk),
                Some(ANTIGRAVITY_VERIFICATION_MESSAGE)
            );
        }
        let normal = json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "⚠ Verification Required at https://example.com" }
        });
        assert_eq!(read_verification_error(&normal), None);
    }
}
