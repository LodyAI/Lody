//! Keeps a session usable after its drain loop fails: retry a failed read later, release a panic.

use super::*;

impl LoroSessionRunner {
    pub(super) fn release_after_drain_panic(
        &self,
        workspace_id: &str,
        session_id: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        payload: &(dyn std::any::Any + Send),
    ) {
        let reason = payload
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
            .unwrap_or("non-string panic payload");
        lody_telemetry::tracing::error!(
            workspace_id = %workspace_id,
            session_id = %session_id,
            reason,
            "session drain loop panicked; releasing busy state"
        );
        let warm = {
            let mut guard = slot.lock();
            if guard.state.is_busy() {
                let _actions = self.step_locked(
                    &mut guard,
                    session_id,
                    KernelEvent::ShutdownRequested,
                    "drain_loop_panic",
                );
            }
            guard.set_drain_active(false);
            guard.in_flight_turn_id = None;
            guard.in_flight_turn_settled = false;
            guard.in_flight_human_requester = None;
            guard.input_owner = None;
            guard.turn_cancel.cancel();
            guard.resolve_cancel_waiters();
            guard.sync_work_hold(session_id);
            guard.warm.take()
        };
        if let Some(w) = warm {
            w.active_generation.store(0, Ordering::SeqCst);
            let port = Arc::clone(&w.port);
            drop(tokio::task::spawn_blocking(move || {
                port.terminate()
                    .log_debug_if_err("loro_runner.drain_panic_terminate");
            }));
        }
    }

    pub(super) fn reschedule_after_drain_retry(
        &self,
        workspace_id: WorkspaceId,
        session_id: String,
        rescan_req: bool,
        retry_key: String,
    ) {
        if rescan_req && !self.shutdown_token.is_cancelled() {
            self.schedule_session_drain(workspace_id, session_id);
        } else {
            self.schedule_delayed_pending_evidence_recheck(workspace_id, session_id, retry_key);
        }
    }

    pub(super) async fn promote_for_drain(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        slot: &Arc<Mutex<SessionSlot>>,
    ) -> Option<bool> {
        match self
            .promote_first_queued(workspace_id, session_id, is_roost, slot, None)
            .await
        {
            Ok(promoted) => Some(promoted),
            Err(err) => {
                log_turn_warn(
                    &workspace_id.0,
                    session_id,
                    "",
                    None,
                    "drain_promote_failed",
                    &err.to_string(),
                );
                None
            }
        }
    }
}
