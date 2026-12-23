//! Coalesces consecutive `_lody/subagents/event` text/thought output chunks so
//! streaming subagents flush on the same interval/byte budget as parent output.

use crate::session_history_sink::{STREAM_FLUSH_BYTES, ToolCallDetailInput};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Matches TS `RUNNING_TOOL_TEXT_HISTORY_BUDGET` (`apps/cli/src/lib/acp/history.ts`):
/// bounds total intermediate replaced running-tool text snapshots written to CRDT history
/// per tool call before deferring remaining snapshots in memory until terminal/turn-end.
pub(crate) const RUNNING_TOOL_TEXT_HISTORY_BUDGET: usize = 64 * 1024;

#[derive(Default)]
struct PendingToolDetailEntry {
    written_bytes: usize,
    pending: Option<(String, ToolCallDetailInput)>,
}

/// Coalesces non-terminal content-only `ToolCallDetailInput` snapshots per `tool_call_id`
/// for `LoroHistorySink` so streamed `tool_call_content_chunk` updates flush on the
/// stream timer within `RUNNING_TOOL_TEXT_HISTORY_BUDGET` and always preserve full text
/// on terminal updates or turn end.
#[derive(Default)]
pub(crate) struct PendingToolDetailBuffer {
    entries: BTreeMap<String, PendingToolDetailEntry>,
}

fn is_coalescable_content_detail(detail: &ToolCallDetailInput) -> bool {
    !matches!(detail.status.as_str(), "completed" | "failed")
        && detail.content.is_some()
        && detail.raw_input.is_none()
        && detail.raw_output.is_none()
        && detail.meta.is_none()
        && detail.locations.is_empty()
        && detail.kind.is_none()
}

fn tool_content_text_len(content: Option<&Value>) -> usize {
    let Some(blocks) = content.and_then(Value::as_array) else {
        return 0;
    };
    blocks
        .iter()
        .filter_map(|b| {
            if b.get("type").and_then(Value::as_str) == Some("content") {
                b.pointer("/content/text")
                    .and_then(Value::as_str)
                    .map(str::len)
            } else {
                None
            }
        })
        .sum()
}

impl PendingToolDetailBuffer {
    /// Buffers a coalescable content-only update (`None`), or merges/clears any pending
    /// state and returns the detail that must be written immediately (`Some`).
    pub(crate) fn push(
        &mut self,
        assistant_id: &str,
        mut detail: ToolCallDetailInput,
    ) -> Option<ToolCallDetailInput> {
        if is_coalescable_content_detail(&detail) {
            let entry = self.entries.entry(detail.tool_call_id.clone()).or_default();
            entry.pending = Some((assistant_id.to_string(), detail));
            return None;
        }
        if matches!(detail.status.as_str(), "completed" | "failed") {
            if let Some(prev) = self.entries.remove(&detail.tool_call_id)
                && detail.content.is_none()
                && let Some((_, prev_detail)) = prev.pending
            {
                detail.content = prev_detail.content;
            }
        } else if detail.content.is_some()
            && let Some(prev) = self.entries.get_mut(&detail.tool_call_id)
        {
            prev.pending = None;
        }
        Some(detail)
    }

    pub(crate) fn drain_ready(&mut self, force: bool) -> Vec<(String, ToolCallDetailInput)> {
        if force {
            return std::mem::take(&mut self.entries)
                .into_values()
                .filter_map(|st| st.pending)
                .collect();
        }
        let mut out = Vec::new();
        for st in self.entries.values_mut() {
            let Some((_, ref detail)) = st.pending else {
                continue;
            };
            let len = tool_content_text_len(detail.content.as_ref());
            if st.written_bytes.saturating_add(len) <= RUNNING_TOOL_TEXT_HISTORY_BUDGET {
                st.written_bytes = st.written_bytes.saturating_add(len);
                if let Some(item) = st.pending.take() {
                    out.push(item);
                }
            }
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ChunkKey {
    session_id: String,
    run_id: String,
    session_update: String,
    native_turn_id: Option<String>,
    message_id: Option<String>,
    message_phase: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PendingKey {
    Text(ChunkKey),
    ToolContent {
        session_id: String,
        run_id: String,
        tool_call_id: String,
    },
}

struct PendingChunk {
    key: PendingKey,
    event: Value,
    bytes: usize,
}

#[derive(Default)]
pub(crate) struct SubagentEventBatcher {
    pending: Option<PendingChunk>,
}

fn parse_tool_content_key(event: &Value) -> Option<(String, String, String)> {
    let obj = event.as_object()?;
    if obj.get("type").and_then(Value::as_str) != Some("output") {
        return None;
    }
    let update = obj.get("update")?.as_object()?;
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call_update") {
        return None;
    }
    let is_content_only = update.get("content").and_then(Value::as_array).is_some()
        && update.get("status").is_none()
        && update.get("rawInput").is_none()
        && update.get("rawOutput").is_none()
        && update.get("_meta").is_none()
        && update.get("locations").is_none()
        && update.get("kind").is_none();
    if !is_content_only {
        return None;
    }
    let session_id = obj.get("sessionId").and_then(Value::as_str)?.to_string();
    let run_id = obj.get("runId").and_then(Value::as_str)?.to_string();
    let tool_call_id = update
        .get("toolCallId")
        .and_then(Value::as_str)?
        .to_string();
    Some((session_id, run_id, tool_call_id))
}

fn is_terminal_tool_update_with_content(
    event: &Value,
    session_id: &str,
    run_id: &str,
    tool_call_id: &str,
) -> bool {
    let Some(obj) = event.as_object() else {
        return false;
    };
    if obj.get("type").and_then(Value::as_str) != Some("output")
        || obj.get("sessionId").and_then(Value::as_str) != Some(session_id)
        || obj.get("runId").and_then(Value::as_str) != Some(run_id)
    {
        return false;
    }
    let Some(update) = obj.get("update").and_then(Value::as_object) else {
        return false;
    };
    update.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call_update")
        && update.get("toolCallId").and_then(Value::as_str) == Some(tool_call_id)
        && matches!(
            update.get("status").and_then(Value::as_str),
            Some("completed" | "failed")
        )
        && update.get("content").is_some_and(|v| !v.is_null())
}

fn parse_text_chunk_key(event: &Value) -> Option<(ChunkKey, &str)> {
    let obj = event.as_object()?;
    if obj.get("type").and_then(Value::as_str) != Some("output") {
        return None;
    }
    let update = obj.get("update")?.as_object()?;
    let session_update = update.get("sessionUpdate").and_then(Value::as_str)?;
    if !matches!(
        session_update,
        "agent_message_chunk" | "agent_thought_chunk"
    ) {
        return None;
    }
    let content = update.get("content")?.as_object()?;
    if content.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    let text = content.get("text").and_then(Value::as_str)?;
    let session_id = obj.get("sessionId").and_then(Value::as_str)?.to_string();
    let run_id = obj.get("runId").and_then(Value::as_str)?.to_string();
    let native_turn_id = obj
        .get("nativeTurnId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let message_id = obj
        .get("messageId")
        .and_then(Value::as_str)
        .or_else(|| update.get("messageId").and_then(Value::as_str))
        .map(ToOwned::to_owned);
    let message_phase = if session_update == "agent_message_chunk" {
        update
            .get("_meta")
            .and_then(Value::as_object)
            .and_then(|m| {
                m.get("ai.lody/message_phase")
                    .or_else(|| m.get("lody").and_then(|l| l.get("messagePhase")))
            })
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    } else {
        None
    };
    Some((
        ChunkKey {
            session_id,
            run_id,
            session_update: session_update.to_string(),
            native_turn_id,
            message_id,
            message_phase,
        },
        text,
    ))
}

impl SubagentEventBatcher {
    /// Buffers consecutive matching text/thought chunks and content-only
    /// `tool_call_update` snapshots, returning any events that must be flushed
    /// immediately (byte budget exceeded, key changed, or non-coalescable event).
    pub(crate) fn push(&mut self, event: Value) -> Vec<Value> {
        if let Some((key, text)) = parse_text_chunk_key(&event) {
            let chunk_len = text.len();
            let pending_key = PendingKey::Text(key);
            if let Some(pending) = self.pending.as_mut()
                && pending.key == pending_key
            {
                if let Some(existing) = pending
                    .event
                    .get_mut("update")
                    .and_then(|u| u.get_mut("content"))
                    .and_then(Value::as_object_mut)
                {
                    let prev = existing.get("text").and_then(Value::as_str).unwrap_or("");
                    existing.insert("text".to_string(), json!(format!("{prev}{text}")));
                }
                pending.bytes += chunk_len;
                if pending.bytes >= STREAM_FLUSH_BYTES {
                    return self.pending.take().map(|p| p.event).into_iter().collect();
                }
                return Vec::new();
            }

            let mut out = Vec::new();
            if let Some(prev) = self.pending.take() {
                out.push(prev.event);
            }
            if chunk_len >= STREAM_FLUSH_BYTES {
                out.push(event);
            } else {
                self.pending = Some(PendingChunk {
                    key: pending_key,
                    event,
                    bytes: chunk_len,
                });
            }
            return out;
        }

        if let Some((session_id, run_id, tool_call_id)) = parse_tool_content_key(&event) {
            let pending_key = PendingKey::ToolContent {
                session_id,
                run_id,
                tool_call_id,
            };
            if let Some(pending) = self.pending.as_mut()
                && pending.key == pending_key
            {
                pending.event = event;
                return Vec::new();
            }
            let mut out = Vec::new();
            if let Some(prev) = self.pending.take() {
                out.push(prev.event);
            }
            self.pending = Some(PendingChunk {
                key: pending_key,
                event,
                bytes: 0,
            });
            return out;
        }

        let mut out = Vec::new();
        if let Some(prev) = self.pending.take() {
            let superseded = matches!(
                &prev.key,
                PendingKey::ToolContent {
                    session_id,
                    run_id,
                    tool_call_id,
                } if is_terminal_tool_update_with_content(&event, session_id, run_id, tool_call_id)
            );
            if !superseded {
                out.push(prev.event);
            }
        }
        out.push(event);
        out
    }

    pub(crate) fn flush(&mut self) -> Option<Value> {
        self.pending.take().map(|p| p.event)
    }

    pub(crate) fn has_pending(&self) -> bool {
        self.pending.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_consecutive_chunks_and_flushes_before_snapshot_or_phase_change() {
        let mut batcher = SubagentEventBatcher::default();
        let c1 = json!({
            "version": 1,
            "sessionId": "s1",
            "runId": "r1",
            "type": "output",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "_meta": { "lody": { "messagePhase": "commentary" } },
                "content": { "type": "text", "text": "Hello " }
            }
        });
        let c2 = json!({
            "version": 1,
            "sessionId": "s1",
            "runId": "r1",
            "type": "output",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "_meta": { "lody": { "messagePhase": "commentary" } },
                "content": { "type": "text", "text": "world" }
            }
        });
        let c3 = json!({
            "version": 1,
            "sessionId": "s1",
            "runId": "r1",
            "type": "output",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "_meta": { "lody": { "messagePhase": "final_answer" } },
                "content": { "type": "text", "text": "Done" }
            }
        });
        let snap = json!({
            "version": 1,
            "sessionId": "s1",
            "runId": "r1",
            "type": "snapshot",
            "snapshot": { "state": "completed" }
        });

        assert!(batcher.push(c1).is_empty());
        assert!(batcher.push(c2).is_empty());
        // Phase change flushes the merged commentary chunk.
        let flushed = batcher.push(c3);
        assert_eq!(flushed.len(), 1);
        assert_eq!(flushed[0]["update"]["content"]["text"], "Hello world");
        // Snapshot flushes pending final_answer chunk BEFORE snapshot.
        let flushed2 = batcher.push(snap);
        assert_eq!(flushed2.len(), 2);
        assert_eq!(flushed2[0]["update"]["content"]["text"], "Done");
        assert_eq!(flushed2[1]["type"], "snapshot");
        assert!(batcher.flush().is_none());
    }

    #[test]
    fn coalesces_consecutive_tool_call_content_chunks_and_preserves_final_output() {
        let mut batcher = SubagentEventBatcher::default();
        let mut blocks = Vec::new();
        let mut immediate_writes = 0usize;
        for i in 0..50 {
            blocks.push(json!({
                "type": "content",
                "content": { "type": "text", "text": format!("line-{i}\n") }
            }));
            let ev = json!({
                "version": 1,
                "sessionId": "s1",
                "runId": "r1",
                "type": "output",
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "tc-child",
                    "content": blocks.clone()
                }
            });
            immediate_writes += batcher.push(ev).len();
        }
        assert_eq!(
            immediate_writes, 0,
            "consecutive tool_call_update content chunks must coalesce in memory until flush/terminal"
        );
        // Terminal update without content flushes the latest coalesced chunk first, then emits terminal.
        let out = batcher.push(json!({
            "version": 1,
            "sessionId": "s1",
            "runId": "r1",
            "type": "output",
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-child",
                "status": "completed"
            }
        }));
        assert_eq!(out.len(), 2);
        assert_eq!(
            out[0]["update"]["content"].as_array().unwrap().len(),
            50,
            "coalesced chunk must hold all 50 blocks"
        );
        assert_eq!(out[1]["update"]["status"], json!("completed"));

        // Second tool: terminal update WITH explicit content supersedes pending chunk-only update.
        let _ = batcher.push(json!({
            "version": 1,
            "sessionId": "s1",
            "runId": "r1",
            "type": "output",
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-child-2",
                "content": [{ "type": "content", "content": { "type": "text", "text": "part 1" } }]
            }
        }));
        let out2 = batcher.push(json!({
            "version": 1,
            "sessionId": "s1",
            "runId": "r1",
            "type": "output",
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-child-2",
                "status": "completed",
                "content": [{ "type": "content", "content": { "type": "text", "text": "part 1 part 2" } }]
            }
        }));
        assert_eq!(
            out2.len(),
            1,
            "terminal update with explicit content must supersede pending chunk-only update"
        );
        assert_eq!(
            out2[0]["update"]["content"][0]["content"]["text"],
            json!("part 1 part 2")
        );
    }
}
