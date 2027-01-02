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
        let remote_sync = Arc::new(RwLock::new(None));
        let host_hook = Arc::new(RwLock::new(None));
        trigger_wake_reconnect(&workspaces, &tonbo_hold, &remote_sync, &host_hook);

        let woke = waiter.await.expect("join supervisor waiter");
        assert!(woke, "waiting workspace supervisor must wake immediately");
    }

    #[tokio::test(start_paused = true)]
    async fn item56_wake_resume_monitor_restarts_after_panic_and_stops_on_shutdown() {
        use crate::DaemonRuntime;
        use crate::test_support::noop_deps;
        use lody_ports::{
            ClockPort, EpochMs, MachineId, MonotonicMs, WorkspaceId, WorkspaceSecurityMode,
        };
        use std::sync::Arc;
        use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
        use std::time::Duration;

        struct PanicOnceWakeClock {
            calls: AtomicUsize,
            epoch_ms: AtomicU64,
        }
        impl ClockPort for PanicOnceWakeClock {
            fn now_epoch_ms(&self) -> EpochMs {
                let n = self.calls.fetch_add(1, Ordering::SeqCst);
                if n == 1 {
                    panic!("synthetic wake monitor panic");
                }
                EpochMs(self.epoch_ms.load(Ordering::SeqCst))
            }
            fn now_monotonic_ms(&self) -> MonotonicMs {
                MonotonicMs(self.epoch_ms.load(Ordering::SeqCst))
            }
            fn now_iso_utc(&self) -> String {
                "2027-01-02T00:00:00.000Z".to_string()
            }
        }

        let clock = Arc::new(PanicOnceWakeClock {
            calls: AtomicUsize::new(0),
            epoch_ms: AtomicU64::new(1_760_000_000_000),
        });
        let mut deps = noop_deps(MachineId("m-item56-wake".into()));
        deps.clock = Arc::clone(&clock) as Arc<dyn ClockPort>;
        let runtime = DaemonRuntime::new(deps);
        let ws = WorkspaceId("ws-item56-wake".into());
        runtime
            .workspaces
            .write()
            .attach(&ws, WorkspaceSecurityMode::Plaintext, &runtime.root_cancel)
            .expect("attach workspace");
        let wake = Arc::clone(
            runtime
                .workspaces
                .read()
                .get(&ws)
                .expect("mounted")
                .supervisor_wake()
                .expect("supervisor wake"),
        );

        runtime.start_wake_resume_monitor(&tokio::runtime::Handle::current());
        // Seed initial baseline (call 0), then advance 5s to trigger panic on call 1.
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(6)).await;
        tokio::task::yield_now().await;
        assert!(clock.calls.load(Ordering::SeqCst) >= 2);

        // Allow backoff restart, then simulate a 30s sleep jump and verify wake fires.
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        clock.epoch_ms.fetch_add(30_000, Ordering::SeqCst);

        let woken = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let woken_flag = Arc::clone(&woken);
        let waiter = tokio::spawn(async move {
            wake.notified().await;
            woken_flag.store(true, Ordering::SeqCst);
        });
        for _ in 0..20 {
            tokio::time::advance(Duration::from_secs(5)).await;
            tokio::task::yield_now().await;
            if woken.load(Ordering::SeqCst) {
                break;
            }
        }
        assert!(
            woken.load(Ordering::SeqCst),
            "wake monitor must restart after unexpected panic and detect subsequent sleep jump"
        );
        waiter.abort();

        // Cancellation stops the service permanently without further ticks.
        runtime.shutdown().await;
        let calls_after_shutdown = clock.calls.load(Ordering::SeqCst);
        for _ in 0..5 {
            tokio::time::advance(Duration::from_secs(10)).await;
            tokio::task::yield_now().await;
        }
        assert_eq!(clock.calls.load(Ordering::SeqCst), calls_after_shutdown);
    }

    #[tokio::test(start_paused = true)]
    async fn item56_workspace_supervisor_restarts_after_panic_and_stops_on_detach() {
        use crate::DaemonRuntime;
        use crate::test_support::noop_deps;
        use crate::workspace::{SupervisorResources, spawn_workspace_supervisor};
        use lody_ports::{
            ClockPort, EpochMs, MachineId, MonotonicMs, WorkspaceId, WorkspaceSecurityMode,
        };
        use std::sync::Arc;
        use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
        use std::time::Duration;

        struct PanicOnceSupervisorClock {
            calls: AtomicUsize,
            epoch_ms: AtomicU64,
            tick_notify: tokio::sync::Notify,
        }
        impl ClockPort for PanicOnceSupervisorClock {
            fn now_epoch_ms(&self) -> EpochMs {
                let n = self.calls.fetch_add(1, Ordering::SeqCst);
                self.tick_notify.notify_waiters();
                if n == 0 {
                    panic!("synthetic workspace supervisor panic");
                }
                EpochMs(self.epoch_ms.load(Ordering::SeqCst))
            }
            fn now_monotonic_ms(&self) -> MonotonicMs {
                MonotonicMs(self.epoch_ms.load(Ordering::SeqCst))
            }
            fn now_iso_utc(&self) -> String {
                "2027-01-02T00:00:00.000Z".to_string()
            }
        }

        let clock = Arc::new(PanicOnceSupervisorClock {
            calls: AtomicUsize::new(0),
            epoch_ms: AtomicU64::new(1_760_000_000_000),
            tick_notify: tokio::sync::Notify::new(),
        });
        let mut deps = noop_deps(MachineId("m-item56-sup".into()));
        deps.clock = Arc::clone(&clock) as Arc<dyn ClockPort>;
        let runtime = DaemonRuntime::new(deps);
        let ws = WorkspaceId("ws-item56-sup".into());
        let res: SupervisorResources = {
            let mut table = runtime.workspaces.write();
            table
                .attach(&ws, WorkspaceSecurityMode::Plaintext, &runtime.root_cancel)
                .expect("attach workspace");
            table
                .get(&ws)
                .expect("mounted")
                .supervisor_resources()
                .expect("resources")
        };
        let supervisor_wake = Arc::clone(&res.wake);
        let _abort = spawn_workspace_supervisor(runtime.clone(), ws.clone(), res);

        // Wait for the initial panic (call #0) deterministically.
        while clock.calls.load(Ordering::SeqCst) < 1 {
            let notified = clock.tick_notify.notified();
            tokio::task::yield_now().await;
            if clock.calls.load(Ordering::SeqCst) < 1 {
                notified.await;
            }
        }

        // Advance past the 100ms service restart backoff so the supervisor restarts and runs tick #1
        // (calls #1 and #2: start of tick + end of tick).
        tokio::time::advance(Duration::from_millis(150)).await;
        while clock.calls.load(Ordering::SeqCst) < 3 {
            let notified = clock.tick_notify.notified();
            tokio::task::yield_now().await;
            if clock.calls.load(Ordering::SeqCst) < 3 {
                notified.await;
            }
        }

        // Wake the restarted supervisor once more and verify it handles subsequent ticks.
        supervisor_wake.notify_one();
        while clock.calls.load(Ordering::SeqCst) < 5 {
            let notified = clock.tick_notify.notified();
            tokio::task::yield_now().await;
            if clock.calls.load(Ordering::SeqCst) < 5 {
                notified.await;
            }
        }
        assert!(
            clock.calls.load(Ordering::SeqCst) >= 5,
            "workspace supervisor must restart after panic and keep ticking, got {} clock calls",
            clock.calls.load(Ordering::SeqCst)
        );

        // Detaching / cancelling workspace stops the supervisor permanently.
        let (drained, _) = runtime.workspaces.write().drain_all();
        for d in drained {
            assert!(d.scope.shutdown(Duration::from_secs(1)).await.completed);
        }
        let calls_after_detach = clock.calls.load(Ordering::SeqCst);
        for _ in 0..5 {
            tokio::time::advance(Duration::from_secs(60)).await;
            tokio::task::yield_now().await;
        }
        assert_eq!(clock.calls.load(Ordering::SeqCst), calls_after_detach);
        runtime.shutdown().await;
    }

    #[tokio::test(start_paused = true)]
    async fn item57_wake_resume_invokes_cloud_reconnect_on_remote_sync() {
        use crate::DaemonRuntime;
        use crate::test_support::noop_deps;
        use lody_ports::{
            ClockPort, DataPlanePushSink, DataPlaneRoom, EpochMs, MachineId, MonotonicMs,
            RemoteSyncHandle,
        };
        use std::sync::Arc;
        use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
        use std::time::Duration;

        struct JumpClock(AtomicU64);
        impl ClockPort for JumpClock {
            fn now_epoch_ms(&self) -> EpochMs {
                EpochMs(self.0.load(Ordering::SeqCst))
            }
            fn now_monotonic_ms(&self) -> MonotonicMs {
                MonotonicMs(self.0.load(Ordering::SeqCst))
            }
            fn now_iso_utc(&self) -> String {
                "2027-01-02T00:00:00.000Z".to_string()
            }
        }

        struct CountingSyncHandle {
            reconnects: AtomicUsize,
        }
        impl DataPlanePushSink for CountingSyncHandle {
            fn notify_room_updated(&self, _workspace_id: &str, _room: DataPlaneRoom) {}
            fn push_session_presence(
                &self,
                _workspace_id: &str,
                _session_id: &str,
                _status: Option<serde_json::Value>,
            ) {
            }
        }
        impl RemoteSyncHandle for CountingSyncHandle {
            fn shutdown(&self) {}
            fn reconnect_cloud_now(&self) -> bool {
                self.reconnects.fetch_add(1, Ordering::SeqCst);
                true
            }
        }

        let clock = Arc::new(JumpClock(AtomicU64::new(1_760_000_000_000)));
        let mut deps = noop_deps(MachineId("m-item57-wake".into()));
        deps.clock = Arc::clone(&clock) as Arc<dyn ClockPort>;
        let runtime = DaemonRuntime::new(deps);
        let sync_handle = Arc::new(CountingSyncHandle {
            reconnects: AtomicUsize::new(0),
        });
        runtime.attach_remote_sync_handle(Arc::clone(&sync_handle) as Arc<dyn RemoteSyncHandle>);
        runtime.start_wake_resume_monitor(&tokio::runtime::Handle::current());

        // Normal 5s tick must not trigger reconnect.
        clock.0.fetch_add(5_000, Ordering::SeqCst);
        tokio::time::advance(Duration::from_secs(5)).await;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        assert_eq!(sync_handle.reconnects.load(Ordering::SeqCst), 0);

        // Simulate 60s OS sleep jump -> wake monitor must immediately invoke reconnect_cloud_now().
        clock.0.fetch_add(60_000, Ordering::SeqCst);
        tokio::time::advance(Duration::from_secs(5)).await;
        for _ in 0..6 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            sync_handle.reconnects.load(Ordering::SeqCst),
            1,
            "OS sleep/wake jump must invoke RemoteSyncHandle::reconnect_cloud_now"
        );
        runtime.shutdown().await;
    }
}
