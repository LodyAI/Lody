#[cfg(test)]
mod suite {
    use super::super::{
        CONTROL_PLANE_OUTAGE_GRACE_MS, ControlPlaneOutageTracker, ENCRYPTED_AUTHORITY_LIMIT_MS,
        OutagePolicyActions, SLOW_RECOVERY_BASE_MS, SLOW_RECOVERY_MAX_MS, SlowRecoveryBackoff,
    };
    use std::collections::BTreeMap;
    use std::time::Duration;

    #[test]
    fn slow_recovery_backoff_matches_ts_30s_to_5m_cap_and_resets() {
        let mut backoff = SlowRecoveryBackoff::new();
        assert_eq!(
            backoff.next_delay(),
            Duration::from_millis(SLOW_RECOVERY_BASE_MS)
        );
        assert_eq!(backoff.next_delay(), Duration::from_millis(60_000));
        assert_eq!(backoff.next_delay(), Duration::from_millis(120_000));
        assert_eq!(backoff.next_delay(), Duration::from_millis(240_000));
        assert_eq!(
            backoff.next_delay(),
            Duration::from_millis(SLOW_RECOVERY_MAX_MS)
        );
        assert_eq!(
            backoff.next_delay(),
            Duration::from_millis(SLOW_RECOVERY_MAX_MS)
        );
        backoff.reset();
        assert_eq!(
            backoff.next_delay(),
            Duration::from_millis(SLOW_RECOVERY_BASE_MS)
        );
    }

    #[test]
    fn control_plane_outage_marks_plaintext_offline_after_grace_and_keeps_encrypted_until_authority_limit()
     {
        let mut tracker = ControlPlaneOutageTracker::new(1_000);
        let mut encrypted = BTreeMap::new();
        encrypted.insert("ws-e2ee".to_string(), None);

        // First retry starts the grace window; nothing detached yet.
        let a0 = tracker.on_catalog_retry(2_000, &encrypted);
        assert_eq!(a0, OutagePolicyActions::default());

        // Still inside 15 s grace window.
        let a1 = tracker.on_catalog_retry(2_000 + CONTROL_PLANE_OUTAGE_GRACE_MS - 1, &encrypted);
        assert_eq!(a1, OutagePolicyActions::default());

        // Grace window elapsed: plaintext goes offline once, encrypted stays attached.
        let a2 = tracker.on_catalog_retry(2_000 + CONTROL_PLANE_OUTAGE_GRACE_MS, &encrypted);
        assert!(a2.mark_plaintext_offline);
        assert!(a2.suspend_encrypted.is_empty());

        // Repeated retries do not re-trigger plaintext detach while still in outage.
        let a3 =
            tracker.on_catalog_retry(2_000 + CONTROL_PLANE_OUTAGE_GRACE_MS + 5_000, &encrypted);
        assert!(!a3.mark_plaintext_offline);
        assert!(a3.suspend_encrypted.is_empty());

        // After 24 h without catalog OK or ledger confirmation, encrypted bridge suspends.
        let past_limit = 1_000 + ENCRYPTED_AUTHORITY_LIMIT_MS;
        let a4 = tracker.on_catalog_retry(past_limit, &encrypted);
        assert_eq!(a4.suspend_encrypted, vec!["ws-e2ee".to_string()]);
        assert!(a4.resume_encrypted.is_empty());

        // Background ledger confirmation during the outage resumes the encrypted bridge.
        encrypted.insert("ws-e2ee".to_string(), Some(past_limit + 500));
        let a5 = tracker.on_catalog_retry(past_limit + 1_000, &encrypted);
        assert!(a5.suspend_encrypted.is_empty());
        assert_eq!(a5.resume_encrypted, vec!["ws-e2ee".to_string()]);

        // Healthy catalog refresh resets the outage tracker completely.
        tracker.on_catalog_ok(past_limit + 2_000);
        let a6 = tracker.on_catalog_retry(past_limit + 3_000, &encrypted);
        assert_eq!(a6, OutagePolicyActions::default());
    }

    #[tokio::test]
    async fn wake_push_retries_notifies_waiting_subscribers_immediately() {
        use crate::cloud_link::{SecretString, TokenSnapshot, WorkspaceCloudLink};
        use lody_ports::{ClockPort, EpochMs, MonotonicMs};
        use std::sync::Arc;
        use tokio_util::sync::CancellationToken;

        struct FixedClock;
        impl ClockPort for FixedClock {
            fn now_epoch_ms(&self) -> EpochMs {
                EpochMs(1_000_000)
            }
            fn now_monotonic_ms(&self) -> MonotonicMs {
                MonotonicMs(1_000)
            }
            fn now_iso_utc(&self) -> String {
                "2026-01-01T00:00:00Z".to_string()
            }
        }

        let parent = CancellationToken::new();
        let link = WorkspaceCloudLink::new(
            "ws-1",
            TokenSnapshot {
                token: SecretString::new("tok"),
                exp_ms: 2_000_000,
                gateway_base_url: "https://example.test".to_string(),
                generation: 1,
            },
            Arc::new(FixedClock),
            &parent,
        );
        let mut rx = link.subscribe_push_retry_wake();
        link.wake_push_retries();
        rx.changed().await.expect("wake channel notified");
        assert_eq!(*rx.borrow(), 1);
    }
}
