//! Re-checks encrypted turns whose authorization evidence has not synced yet.

use super::*;

const PENDING_EVIDENCE_RECHECK_INITIAL_DELAY: Duration = Duration::from_secs(1);
// Cap at 30s because ledger unlock does not currently push a wake to waiting sessions.
const PENDING_EVIDENCE_RECHECK_MAX_DELAY: Duration = Duration::from_secs(30);
const META_SCAN_BACKOFF_SESSION_KEY: &str = "\0__meta_scan__";

fn pending_evidence_backoff_delay(attempt: u32) -> Duration {
    let shift = attempt.min(5);
    let factor = 1u32.checked_shl(shift).unwrap_or(u32::MAX);
    PENDING_EVIDENCE_RECHECK_INITIAL_DELAY
        .saturating_mul(factor)
        .min(PENDING_EVIDENCE_RECHECK_MAX_DELAY)
}

#[derive(Debug, Default)]
pub(super) struct PendingEvidenceBackoffState {
    turn_id: String,
    attempts: u32,
    seq: u64,
}

impl PendingEvidenceBackoffState {
    fn next_delay(&mut self, turn_id: &str) -> (Duration, u64) {
        if self.turn_id != turn_id {
            self.turn_id = turn_id.to_string();
            self.attempts = 0;
        }
        let delay = pending_evidence_backoff_delay(self.attempts);
        self.attempts = self.attempts.saturating_add(1);
        self.seq = self.seq.wrapping_add(1);
        (delay, self.seq)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TurnExecOutcome {
    Completed,
    PendingEvidence,
}

impl LoroSessionRunner {
    fn next_pending_evidence_recheck_delay(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> (Duration, u64) {
        let mut map = self.pending_evidence_backoff.lock();
        map.entry((workspace_id.0.clone(), session_id.to_string()))
            .or_default()
            .next_delay(turn_id)
    }

    pub(super) fn clear_pending_evidence_backoff(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        self.pending_evidence_backoff
            .lock()
            .remove(&(workspace_id.0.clone(), session_id.to_string()));
    }

    pub(super) fn clear_meta_scan_backoff(&self, workspace_id: &WorkspaceId) {
        self.pending_evidence_backoff.lock().remove(&(
            workspace_id.0.clone(),
            META_SCAN_BACKOFF_SESSION_KEY.to_owned(),
        ));
    }

    pub(super) fn schedule_delayed_meta_scan_retry(&self, workspace_id: WorkspaceId) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let (delay, expected_seq) = self.next_pending_evidence_recheck_delay(
            &workspace_id,
            META_SCAN_BACKOFF_SESSION_KEY,
            "meta_lifecycle_scan",
        );
        let runner = self.clone();
        let shutdown = self.shutdown_token.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            self.spawn_tracked_task(&handle, async move {
                tokio::select! {
                    () = shutdown.cancelled() => return,
                    () = tokio::time::sleep(delay) => {}
                }
                let still_current = runner
                    .pending_evidence_backoff
                    .lock()
                    .get(&(
                        workspace_id.0.clone(),
                        META_SCAN_BACKOFF_SESSION_KEY.to_owned(),
                    ))
                    .is_some_and(|e| e.seq == expected_seq);
                if still_current {
                    runner.notify_room_changed(&workspace_id, &DataPlaneRoom::Meta);
                }
            });
        }
    }

    pub(super) fn schedule_delayed_pending_evidence_recheck(
        &self,
        workspace_id: WorkspaceId,
        session_id: String,
        turn_id: String,
    ) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let (delay, expected_seq) =
            self.next_pending_evidence_recheck_delay(&workspace_id, &session_id, &turn_id);
        let runner = self.clone();
        let shutdown = self.shutdown_token.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            self.spawn_tracked_task(&handle, async move {
                tokio::select! {
                    () = shutdown.cancelled() => return,
                    () = tokio::time::sleep(delay) => {}
                }
                let still_current = runner
                    .pending_evidence_backoff
                    .lock()
                    .get(&(workspace_id.0.clone(), session_id.clone()))
                    .is_some_and(|e| e.seq == expected_seq);
                if still_current {
                    runner.schedule_session_drain(workspace_id, session_id);
                }
            });
        }
    }
}

#[cfg(test)]
mod pending_evidence_backoff_tests {
    use super::*;

    #[test]
    fn pending_evidence_backoff_doubles_from_1s_to_30s_cap_and_resets_per_turn() {
        let mut state = PendingEvidenceBackoffState::default();
        let delays: Vec<u64> = (0..7)
            .map(|_| state.next_delay("turn-1").0.as_secs())
            .collect();
        assert_eq!(delays, vec![1, 2, 4, 8, 16, 30, 30]);
        // Moving to a new turn resets backoff back to 1s and advances seq.
        let (d_new, seq_new) = state.next_delay("turn-2");
        assert_eq!(d_new, Duration::from_secs(1));
        assert_eq!(seq_new, 8);
        assert_eq!(state.next_delay("turn-2").0, Duration::from_secs(2));
        // Clearing resets back to 1s even for the same turn id.
        let mut cleared = PendingEvidenceBackoffState::default();
        assert_eq!(cleared.next_delay("turn-1").0, Duration::from_secs(1));
    }
}
