//! Coalesces consecutive `_lody/subagents/event` text/thought output chunks so
//! streaming subagents flush on the same interval/byte budget as parent output.

use crate::session_history_sink::STREAM_FLUSH_BYTES;
use serde_json::{Value, json};

#[derive(Debug, Clone, PartialEq, Eq)]
struct ChunkKey {
    session_id: String,
    run_id: String,
    session_update: String,
    native_turn_id: Option<String>,
    message_id: Option<String>,
    message_phase: Option<String>,
}

struct PendingChunk {
    key: ChunkKey,
    event: Value,
    bytes: usize,
}

#[derive(Default)]
pub(crate) struct SubagentEventBatcher {
    pending: Option<PendingChunk>,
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
    /// Buffers consecutive matching text/thought chunks and returns any events
    /// that must be flushed immediately (byte budget exceeded, key changed, or
    /// non-text event such as snapshot/tool/plan).
    pub(crate) fn push(&mut self, event: Value) -> Vec<Value> {
        if let Some((key, text)) = parse_text_chunk_key(&event) {
            let chunk_len = text.len();
            if let Some(pending) = self.pending.as_mut()
                && pending.key == key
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
                    key,
                    event,
                    bytes: chunk_len,
                });
            }
            return out;
        }

        let mut out = Vec::new();
        if let Some(prev) = self.pending.take() {
            out.push(prev.event);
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
}
