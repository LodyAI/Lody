//! Lody `_lody/subagents/event` extension validation and per-session run tracker.

use serde_json::{Value, json};
use std::collections::BTreeMap;

const TERMINAL_STATES: &[&str] = &["completed", "failed", "cancelled"];
const VALID_STATES: &[&str] = &[
    "pending",
    "running",
    "completed",
    "failed",
    "cancelled",
    "unknown",
];

fn is_terminal_state(state: &str) -> bool {
    TERMINAL_STATES.contains(&state)
}

/// Tracks active subagent run snapshots for a single ACP session to enforce
/// terminal-state monotonicity and emit disconnect snapshots on process exit.
#[derive(Debug, Default)]
pub(crate) struct SubagentTracker {
    snapshots: BTreeMap<String, Value>,
}

impl SubagentTracker {
    pub(crate) fn snapshot_for(&self, run_id: &str) -> Option<&Value> {
        self.snapshots.get(run_id)
    }

    /// Validates an inbound `_lody/subagents/event` notification and updates
    /// tracked snapshot state. Returns the accepted event JSON if valid.
    pub(crate) fn accept(&mut self, params: &Value, expected_session_id: &str) -> Option<Value> {
        let obj = params.as_object()?;
        if obj.get("version").and_then(Value::as_u64) != Some(1) {
            return None;
        }
        let session_id = obj.get("sessionId").and_then(Value::as_str)?;
        if session_id != expected_session_id {
            return None;
        }
        let run_id = obj
            .get("runId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let event_type = obj.get("type").and_then(Value::as_str)?;

        match event_type {
            "snapshot" => {
                let snapshot = obj.get("snapshot")?;
                let state = snapshot.get("state").and_then(Value::as_str)?;
                if !VALID_STATES.contains(&state) {
                    return None;
                }
                if let Some(prev) = self.snapshots.get(run_id)
                    && let Some(prev_state) = prev.get("state").and_then(Value::as_str)
                    && is_terminal_state(prev_state)
                    && state != prev_state
                {
                    return None;
                }
                self.snapshots.insert(run_id.to_string(), snapshot.clone());
                Some(params.clone())
            }
            "progress" => {
                if !obj.get("progress").is_some_and(Value::is_object) {
                    return None;
                }
                let prev = self.snapshots.get(run_id)?;
                let prev_state = prev.get("state").and_then(Value::as_str)?;
                if is_terminal_state(prev_state) {
                    return None;
                }
                Some(params.clone())
            }
            "output" => {
                let update = obj.get("update")?.as_object()?;
                let kind = update.get("sessionUpdate").and_then(Value::as_str)?;
                if !matches!(
                    kind,
                    "plan"
                        | "agent_message_chunk"
                        | "agent_thought_chunk"
                        | "tool_call"
                        | "tool_call_update"
                ) {
                    return None;
                }
                let prev = self.snapshots.get(run_id)?;
                let prev_state = prev.get("state").and_then(Value::as_str)?;
                if is_terminal_state(prev_state) {
                    return None;
                }
                Some(params.clone())
            }
            _ => None,
        }
    }

    /// Records a replayed `snapshot` during `ConnPhase::Opening` without emitting
    /// an inbound event, so still-running subagents remain tracked after load/resume
    /// while replayed output is never duplicated.
    pub(crate) fn seed_replayed_snapshot(&mut self, params: &Value) {
        let Some(obj) = params.as_object() else {
            return;
        };
        if obj.get("version").and_then(Value::as_u64) != Some(1)
            || obj.get("type").and_then(Value::as_str) != Some("snapshot")
        {
            return;
        }
        let Some(run_id) = obj
            .get("runId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        let Some(snapshot) = obj.get("snapshot") else {
            return;
        };
        let Some(state) = snapshot.get("state").and_then(Value::as_str) else {
            return;
        };
        if !VALID_STATES.contains(&state) {
            return;
        }
        self.snapshots.insert(run_id.to_string(), snapshot.clone());
    }

    /// Transitions any still-pending or running subagents to `unknown`
    /// (`reason: { code: "disconnected" }`, `outputIncomplete: true`) when the
    /// agent process exits unexpectedly.
    pub(crate) fn mark_disconnected(&mut self, session_id: &str) -> Vec<Value> {
        let mut events = Vec::new();
        for (run_id, prev) in &mut self.snapshots {
            let state = prev.get("state").and_then(Value::as_str).unwrap_or("");
            if state != "pending" && state != "running" {
                continue;
            }
            if let Some(map) = prev.as_object_mut() {
                map.insert("state".to_string(), json!("unknown"));
                map.insert("outputIncomplete".to_string(), json!(true));
                map.insert("reason".to_string(), json!({ "code": "disconnected" }));
            }
            events.push(json!({
                "version": 1,
                "sessionId": session_id,
                "runId": run_id,
                "type": "snapshot",
                "snapshot": prev.clone(),
            }));
        }
        events
    }
}
