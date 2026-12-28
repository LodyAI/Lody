//! What a worktree script writes to its conversation.

use super::LoroHistorySink;
use lody_ports::LoroSessionDocMutation;
use serde_json::{Value, json};

impl LoroHistorySink {
    pub(crate) async fn upsert_worktree_script(
        &self,
        entry: Value,
        before_turn_id: Option<String>,
    ) {
        if self
            .mutate_doc_checked(LoroSessionDocMutation::UpsertWorktreeScript {
                entry,
                before_turn_id,
            })
            .await
        {
            self.notify_doc_room();
        }
    }

    pub(crate) fn publish_worktree_script_presence(&self, detail: &str) {
        self.push_presence(Some(json!({
            "type": "initializing",
            "stage": "git-clone",
            "detail": detail,
        })));
    }

    /// Shows an `agent_warning` notice; `source` selects the copy the UI has for it.
    pub(crate) async fn record_agent_warning(&self, source: &str, message: &str) {
        let notice_id = format!("agent-warning-{}", uuid::Uuid::new_v4());
        let entry = json!({
            "id": notice_id,
            "role": "system",
            "timestamp": self.clock.now_iso_utc(),
            "fileDiff": [],
            "items": [{
                "type": "system_notice",
                "name": "agent_warning",
                "meta": { "message": message, "source": source },
            }],
        });
        self.upsert_system_notice_checked(notice_id, entry, None)
            .await;
    }
}
