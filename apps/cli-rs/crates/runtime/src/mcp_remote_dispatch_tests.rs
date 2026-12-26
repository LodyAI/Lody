use super::*;

#[tokio::test]
async fn retry_coordinator_watch_retains_prior_signals_without_busy_waiting() {
    let coord = RemoteRetryCoordinator::default();
    let mut r1 = coord.reconnect_tx.subscribe();
    let mut r2 = coord.reconnect_tx.subscribe();
    let mut d1 = coord.deadline_tx.subscribe();
    let mut d2 = coord.deadline_tx.subscribe();

    // Emit before awaiting changed(): both subscribers must receive the wakeup (zero signal loss).
    coord.bump_reconnect_epoch();
    coord.bump_deadline_epoch();
    assert!(r1.changed().await.is_ok());
    assert!(r2.changed().await.is_ok());
    assert!(d1.changed().await.is_ok());
    assert!(d2.changed().await.is_ok());

    // Observing watch state prior to reading clears pending edge cleanly without busy-waiting.
    coord.bump_reconnect_epoch();
    coord.bump_deadline_epoch();
    drop(r1.borrow_and_update());
    drop(d1.borrow_and_update());
    let idle_r1 = tokio::select! {
        biased;
        _ = r1.changed() => panic!("seen reconnect epoch must not busy-wait"),
        () = tokio::task::yield_now() => true,
    };
    assert!(idle_r1);

    let idle_d1 = tokio::select! {
        biased;
        _ = d1.changed() => panic!("seen deadline epoch must not busy-wait"),
        () = tokio::task::yield_now() => true,
    };
    assert!(idle_d1);

    // Unobserved subscriber r2 still wakes immediately on the earlier bump.
    assert!(r2.changed().await.is_ok());
    assert!(d2.changed().await.is_ok());
}

#[tokio::test]
async fn subscribe_and_register_inflight_receives_concurrent_meta_bump() {
    let coord = Arc::new(RemoteRetryCoordinator::default());
    let key = ("sess-req-1".to_string(), "op-1".to_string());

    let Some(mut rx) = coord.subscribe_and_register_inflight(key.clone()) else {
        panic!("first registration should subscribe and succeed");
    };
    assert!(
        coord.subscribe_and_register_inflight(key.clone()).is_none(),
        "duplicate inflight registration must be rejected"
    );

    let inflight = coord.snapshot_inflight_and_bump_reconnect();
    assert!(inflight.contains(&key));
    assert!(
        rx.changed().await.is_ok(),
        "subscriber registered before Meta snapshot must observe bump"
    );

    let guard = InflightRetryGuard {
        state: Arc::clone(&coord),
        key: key.clone(),
    };
    drop(guard);
    assert!(coord.subscribe_and_register_inflight(key).is_some());
}

struct NoopSink;

impl DataPlanePushSink for NoopSink {
    fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
    fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
}

#[test]
fn deadline_reaper_guard_disarm_and_drop_preserve_newer_owner() {
    let coord = Arc::new(RemoteRetryCoordinator::default());
    let watch_key = ("sess-req-1".to_string(), "op-1".to_string());
    let watch = HeldRemoteWatch {
        workspace_id: WorkspaceId("ws-test".to_string()),
        target_sid: "sess-target-1".to_string(),
        is_roost: false,
        sink: std::sync::Weak::<NoopSink>::new(),
        generation: HeldWatchGeneration::Unsupported,
    };

    assert!(coord.try_acquire_deadline_reaper(false).is_none());
    coord
        .held_session_watches
        .lock()
        .insert(watch_key.clone(), watch);
    assert!(coord.try_acquire_deadline_reaper(true).is_none());

    let Some((token1, _rx1)) = coord.try_acquire_deadline_reaper(false) else {
        panic!("first reaper acquisition should succeed");
    };
    assert!(coord.try_acquire_deadline_reaper(false).is_none());

    let mut guard1 = DeadlineReaperGuard {
        state: Arc::clone(&coord),
        token: token1,
        armed: true,
    };

    // Normal empty-exit path disarms under lock before another reaper can acquire ownership.
    {
        let mut reaper = coord.deadline_reaper_state.lock();
        guard1.disarm_locked(&mut reaper);
        assert!(reaper.active_token.is_none());
    }

    // Simulate a new reaper acquiring ownership BEFORE the old guard finishes dropping.
    let Some((token2, _rx2)) = coord.try_acquire_deadline_reaper(false) else {
        panic!("new reaper acquisition after disarm should succeed");
    };
    assert_ne!(token1, token2);

    drop(guard1);
    assert_eq!(
        coord.deadline_reaper_state.lock().active_token,
        Some(token2),
        "disarmed old guard drop must not clear newer reaper ownership"
    );

    // Even an armed stale guard with an older token cannot clobber the active owner.
    let stale_armed = DeadlineReaperGuard {
        state: Arc::clone(&coord),
        token: token1,
        armed: true,
    };
    drop(stale_armed);
    assert_eq!(
        coord.deadline_reaper_state.lock().active_token,
        Some(token2),
        "stale token guard drop must not clear newer reaper ownership"
    );

    // Cancel / abnormal exit path drops armed owning guard and releases active_token.
    let guard2 = DeadlineReaperGuard {
        state: Arc::clone(&coord),
        token: token2,
        armed: true,
    };
    drop(guard2);
    assert!(coord.deadline_reaper_state.lock().active_token.is_none());
    coord.held_session_watches.lock().remove(&watch_key);
}

#[test]
fn remote_session_is_busy_matches_ts_active_assistant_contract() {
    let now_ms = 1_770_000_010_000i64;

    // 1. User-only pending or processing entries with no assistant entry -> idle (dispatched).
    assert!(!remote_session_is_busy(&[
        json!({ "role": "user", "id": "u1", "status": "pending" }),
    ]));
    assert!(!remote_session_is_busy(&[
        json!({ "role": "user", "id": "u1", "status": "processing" }),
    ]));

    // 2. Latest assistant finished === true OR numeric endedAt -> idle (dispatched).
    assert!(!remote_session_is_busy(&[
        json!({ "role": "user", "id": "u1", "status": "handled" }),
        json!({ "role": "assistant", "id": "a1", "finished": true }),
    ]));
    assert!(!remote_session_is_busy(&[
        json!({ "role": "user", "id": "u1", "status": "handled" }),
        json!({ "role": "assistant", "id": "a1", "endedAt": now_ms - 1_000 }),
    ]));

    // 3. Status strings like `failed`/`completed` without `finished: true` or numeric `endedAt`
    //    are still treated as unfinished per TS `resolveActiveAssistantTurnId` -> busy (queued).
    assert!(remote_session_is_busy(&[
        json!({ "role": "assistant", "id": "a1", "status": "failed" }),
    ]));
    assert!(remote_session_is_busy(&[
        json!({ "role": "assistant", "id": "a1", "status": "completed" }),
    ]));

    // 4. Explicit unfinished assistant entry -> busy (queued).
    assert!(remote_session_is_busy(&[
        json!({ "role": "user", "id": "u1", "status": "handled" }),
        json!({ "role": "assistant", "id": "a1", "finished": false }),
    ]));

    // 5. Earlier unfinished assistant followed by newer terminal assistant -> idle (dispatched).
    assert!(!remote_session_is_busy(&[
        json!({ "role": "assistant", "id": "a0", "finished": false }),
        json!({ "role": "user", "id": "u1", "status": "handled" }),
        json!({ "role": "assistant", "id": "a1", "endedAt": now_ms }),
    ]));
}
