#![expect(clippy::disallowed_methods, reason = "test helper task")]
#[cfg(test)]
mod tests {
    use crate::wake_resume::{SleepWakeDetector, TonboResumeTracker};
    use std::fs;

    #[test]
    fn sleep_wake_detector_fires_only_on_forward_jump_past_threshold() {
        let mut detector = SleepWakeDetector::new(20_000);
        // First observation seeds the baseline without firing.
        assert!(!detector.observe(1_000_000));
        // Normal 5s tick does not fire.
        assert!(!detector.observe(1_005_000));
        // Backward NTP adjustment does not fire.
        assert!(!detector.observe(1_002_000));
        // Jump of 19.999s is below threshold.
        assert!(!detector.observe(1_021_999));
        // Jump of 30s (machine slept) fires once.
        assert!(detector.observe(1_051_999));
        // Subsequent normal 5s tick does not re-fire.
        assert!(!detector.observe(1_056_999));
    }

    #[test]
    fn tonbo_resume_tracker_treats_startup_marker_as_historical_and_consumes_each_wake_once() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker = dir.path().join("resumed");
        fs::write(&marker, r#"{"wake_gen": 3}"#).expect("seed marker");

        let mut tracker = TonboResumeTracker::new(marker.clone());
        // Generation 3 was already present at startup -> must not fire.
        assert!(!tracker.poll());

        // Advancing to generation 4 fires exactly once.
        fs::write(&marker, r#"{"wake_gen": 4}"#).expect("write gen 4");
        assert!(tracker.poll());
        assert!(!tracker.poll());

        // Stale or malformed markers never fire.
        fs::write(&marker, r#"{"wake_gen": 2}"#).expect("write stale gen");
        assert!(!tracker.poll());
        fs::write(&marker, "not-json").expect("write corrupt");
        assert!(!tracker.poll());

        // Next newer generation fires once.
        fs::write(&marker, r#"{"wake_gen": 5}"#).expect("write gen 5");
        assert!(tracker.poll());
        assert!(!tracker.poll());
    }

    #[tokio::test]
    async fn wake_immediately_wakes_waiting_workspace_supervisor_for_reconnect() {
        use crate::tonbo_hold::TonboHoldManager;
        use crate::wake_resume::trigger_wake_reconnect;
        use crate::workspace::FleetWorkspaceTable;
        use lody_ports::{VirtualClock, WorkspaceId, WorkspaceSecurityMode};
        use parking_lot::RwLock;
        use std::sync::Arc;
        use tokio_util::sync::CancellationToken;

        let root_cancel = CancellationToken::new();
        let workspaces = Arc::new(RwLock::new(FleetWorkspaceTable::default()));
        let ws = WorkspaceId("ws-wake-test".to_string());
        workspaces
            .write()
            .attach(&ws, WorkspaceSecurityMode::Plaintext, &root_cancel)
            .expect("attach workspace");

        let supervisor_wake = Arc::clone(
            workspaces
                .read()
                .get(&ws)
                .expect("mounted")
                .supervisor_wake()
                .expect("active supervisor wake"),
        );

        let waiter = tokio::spawn(async move {
            supervisor_wake.notified().await;
            true
        });
        tokio::task::yield_now().await;

        let tonbo_hold = Arc::new(TonboHoldManager::noop(Arc::new(VirtualClock::default())));
        trigger_wake_reconnect(&workspaces, &tonbo_hold);

        let woke = waiter.await.expect("join supervisor waiter");
        assert!(woke, "waiting workspace supervisor must wake immediately");
    }
}
