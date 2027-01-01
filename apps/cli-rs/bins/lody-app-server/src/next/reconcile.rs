//! Async `Host` entry points for durable pending-submission reconciliation.

use super::Host;
use super::pending::PendingScope;
use lody_app_protocol::next::{Error, InputId, MachineId, Receipt, SessionId};
use std::sync::Arc;

impl Host {
    pub(super) fn pending_scope(&self, sid: &SessionId) -> Result<PendingScope, Error> {
        self.pending_scope_for(sid, &self.owner.machine)
    }

    pub(super) fn pending_scope_for(
        &self,
        sid: &SessionId,
        machine: &MachineId,
    ) -> Result<PendingScope, Error> {
        PendingScope::new(
            self.owner.user.clone(),
            self.owner.ws.clone(),
            machine.clone(),
            sid.clone(),
        )
    }

    /// Records the observed receipt for a tracked `id` without downgrading an
    /// already-confirmed receipt or creating rows for untracked probes.
    pub(super) async fn settle_pending_for_machine(
        &self,
        sid: &SessionId,
        machine: &MachineId,
        id: &InputId,
        result: Receipt,
    ) -> Result<(), Error> {
        let scope = self.pending_scope_for(sid, machine)?;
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
        self.record_receipt_for_machine(sid, &self.owner.machine, id, receipt)
            .await;
    }

    pub(super) async fn record_receipt_for_machine(
        &self,
        sid: &SessionId,
        machine: &MachineId,
        id: &InputId,
        receipt: Receipt,
    ) {
        if let Err(error) = self
            .settle_pending_for_machine(sid, machine, id, receipt)
            .await
        {
            lody_telemetry::tracing::warn!(?error, "Next receipt reconciliation deferred");
        }
    }
}
