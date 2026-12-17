use serde_json::{Value, json};

pub fn uses_legacy_set_mode_only(config_id: &str) -> bool {
    matches!(config_id, "mode" | "permission")
}

#[derive(Debug, Default)]
pub(crate) struct CodexRetryTracker {
    active: Option<(String, String)>,
}

impl CodexRetryTracker {
    pub(crate) fn handle_session_info_retry(
        &mut self,
        session_id: &str,
        update: &Value,
    ) -> (bool, Option<Value>) {
        if update.get("sessionUpdate").and_then(Value::as_str) != Some("session_info_update") {
            return (false, None);
        }
        let Some(error) = update
            .get("_meta")
            .and_then(|m| m.get("codex"))
            .and_then(|c| c.get("error"))
            .and_then(Value::as_object)
        else {
            return (false, None);
        };
        let Some(turn_id) = error
            .get("turnId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return (false, None);
        };
        if error.get("willRetry").and_then(Value::as_bool) != Some(true)
            || error.get("message").and_then(Value::as_str).is_none()
        {
            return (false, None);
        }

        let tool_call_id = format!("codex-retry:{turn_id}");
        if self
            .active
            .as_ref()
            .is_some_and(|(_, active_id)| active_id == &tool_call_id)
        {
            return (true, None);
        }

        drop(self.complete_active());
        self.active = Some((session_id.to_string(), tool_call_id.clone()));
        let synthetic = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": tool_call_id,
            "title": "Codex retrying",
            "kind": "other",
            "status": "in_progress",
            "_meta": {
                "lody": {
                    "activity": {
                        "version": 1,
                        "kind": "retry"
                    }
                }
            }
        });
        (true, Some(synthetic))
    }

    pub(crate) fn check_recovery(&mut self, update: &Value) -> Option<(String, Value)> {
        self.active.as_ref()?;
        let kind = update
            .get("sessionUpdate")
            .or_else(|| update.get("type"))
            .and_then(Value::as_str)?;
        if matches!(
            kind,
            "agent_message_chunk" | "agent_thought_chunk" | "tool_call" | "tool_call_update"
        ) {
            return self.complete_active();
        }
        None
    }

    pub(crate) fn complete_active(&mut self) -> Option<(String, Value)> {
        let (session_id, tool_call_id) = self.active.take()?;
        let synthetic = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": tool_call_id,
            "status": "completed",
            "_meta": {
                "lody": {
                    "activity": {
                        "version": 1,
                        "kind": "retry"
                    }
                }
            }
        });
        Some((session_id, synthetic))
    }
}
