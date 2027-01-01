//! Publish application and completion for the Steers absorbed by a single invocation.

use super::LoroHistorySink;
use lody_ports::LoroSessionDocMutation;

impl LoroHistorySink {
    pub(crate) async fn mark_applied_steer(&self, turn_id: &str) {
        // Unlike a normal prompt this has no assistant row of its own. Let other
        // readers see the receipt, without overwriting a racing terminal write.
        if self
            .mutate_doc_checked(LoroSessionDocMutation::SetUserTurnStatusIfPendingApply {
                turn_id: turn_id.to_string(),
                status: "processing".to_string(),
            })
            .await
        {
            self.notify_doc_room();
        }
    }

    pub(crate) async fn settle_absorbed_inputs(
        &self,
        ids: &[String],
        current: &str,
        status: &str,
        budget: std::time::Duration,
    ) {
        if status == "handled" && self.has_unconfirmed_write_error() {
            return;
        }
        // Do not move lastHandledUserMsgId through intermediate inputs. The
        // ordinary finalization stage owns that pointer and the final input.
        let update = async {
            for id in ids.iter().filter(|id| id.as_str() != current) {
                if self
                    .mutate_output_doc(
                        "settle_absorbed_input",
                        LoroSessionDocMutation::SetUserTurnStatus {
                            turn_id: id.clone(),
                            status: status.to_string(),
                            mark_read: true,
                        },
                    )
                    .await
                {
                    self.sync_steer_meta_status(id, status, "settled").await;
                }
            }
        };
        if tokio::time::timeout(budget, update).await.is_err() {
            self.record_unconfirmed_write_error("settle_absorbed_input", "stage timeout".into());
        }
        self.notify_doc_room();
    }
}
