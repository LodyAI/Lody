//! Async `Host` entry points for durable pending-submission reconciliation.

use super::pending::{DismissOutcome, PendingPageQuery, PendingScope};
use super::{Host, parse, wire};
use lody_app_protocol::next::{Error, InputId, Receipt, SessionId};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum PendingAction {
    List {
        session_id: SessionId,
        #[serde(default)]
        limit: Option<usize>,
        #[serde(default)]
        cursor: Option<String>,
    },
    Dismiss {
        session_id: SessionId,
        input_id: InputId,
    },
}

impl Host {
    pub(super) fn pending_scope(&self, sid: &SessionId) -> Result<PendingScope, Error> {
        PendingScope::new(
            self.owner.user.clone(),
            self.owner.ws.clone(),
            self.owner.machine.clone(),
            sid.clone(),
        )
    }

    /// Records the observed receipt for a tracked `id` without downgrading an
    /// already-confirmed receipt or creating rows for untracked probes.
    pub(super) async fn settle_pending(
        &self,
        sid: &SessionId,
        id: &InputId,
        result: Receipt,
    ) -> Result<(), Error> {
        let scope = self.pending_scope(sid)?;
        let store = Arc::clone(&self.server.next_pending);
        let input_id = id.0.clone();
        let now_ms = self.server.ports.clock.now_epoch_ms().as_u64();
        let dir = self.server.data_dir.clone();
        tokio::task::spawn_blocking(move || {
            store.settle(&scope, &input_id, result, now_ms)?;
            if result != Receipt::Unknown {
                super::attachments::release(&dir, &store, &scope, &input_id, now_ms)?;
            }
            Ok(())
        })
        .await
        .map_err(|_| Error::Unconfirmed)?
    }

    // The original receipt is authoritative. A failed local cleanup must not
    // downgrade a confirmed delivery, or cause the renderer to submit it again.
    pub(super) async fn record_receipt(&self, sid: &SessionId, id: &InputId, receipt: Receipt) {
        if let Err(error) = self.settle_pending(sid, id, receipt).await {
            lody_telemetry::tracing::warn!(?error, "Next receipt reconciliation deferred");
        }
    }

    /// Handles `nextPending` `list` (unresolved only) and `dismiss` (explicit
    /// user abandonment of tracking; refuses to remove confirmed receipts).
    pub(super) async fn pending(&self, data: Value) -> Result<Value, Error> {
        let action: PendingAction = parse(data)?;
        self.verify().await?;
        match action {
            PendingAction::List {
                session_id,
                limit,
                cursor,
            } => {
                self.session(&session_id)?;
                let scope = self.pending_scope(&session_id)?;
                let store = Arc::clone(&self.server.next_pending);
                let query = PendingPageQuery { limit, cursor };
                let page =
                    tokio::task::spawn_blocking(move || store.list_unresolved(&scope, &query))
                        .await
                        .map_err(|_| Error::Unconfirmed)??;
                self.verify().await?;
                self.session(&session_id)?;
                wire(page)
            }
            PendingAction::Dismiss {
                session_id,
                input_id,
            } => {
                self.session(&session_id)?;
                let scope = self.pending_scope(&session_id)?;
                let store = Arc::clone(&self.server.next_pending);
                let raw_id = input_id.0;
                let dir = self.server.data_dir.clone();
                let now_ms = self.server.ports.clock.now_epoch_ms().as_u64();
                let outcome = tokio::task::spawn_blocking(move || {
                    let outcome = store.dismiss_at(&scope, &raw_id, now_ms)?;
                    if outcome == DismissOutcome::Removed {
                        super::attachments::release(&dir, &store, &scope, &raw_id, now_ms)?;
                    }
                    Ok::<_, Error>(outcome)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??;
                self.verify().await?;
                self.session(&session_id)?;
                match outcome {
                    DismissOutcome::Removed => wire(json!({ "removed": true, "receipt": null })),
                    DismissOutcome::NotFound => wire(json!({ "removed": false, "receipt": null })),
                    DismissOutcome::AlreadyConfirmed(receipt) => {
                        wire(json!({ "removed": false, "receipt": receipt }))
                    }
                }
            }
        }
    }
}
