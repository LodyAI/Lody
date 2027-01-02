#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use std::collections::{BTreeMap, HashMap};

fn encode_machine_presence(machine_id: &str, updated_at_ms: i64) -> String {
    let store = EphemeralStore::new(LODY_PRESENCE_TTL_MS as i64);
    let mut entry = HashMap::new();
    entry.insert("kind", LoroValue::String("machine".into()));
    entry.insert("machineId", LoroValue::String(machine_id.into()));
    entry.insert("instanceId", LoroValue::String("inst-1".into()));
    entry.insert("updatedAt", LoroValue::I64(updated_at_ms));
    store.set(
        &format!("machine:{machine_id}:inst-1"),
        LoroValue::from(entry),
    );
    STANDARD.encode(store.encode_all())
}

#[test]
fn presence_transitions_between_unknown_offline_online_and_ttl_expired() {
    let mut states = BTreeMap::new();
    assert_eq!(
        read_machine_presence_from_states(&states, "ws_1", "m_local", "m_remote", 10_000),
        RemoteMachinePresence::Unknown
    );
    assert_eq!(
        read_machine_presence_from_states(&states, "ws_1", "m_local", "m_local", 10_000),
        RemoteMachinePresence::Online
    );

    apply_presence_sse_event(
        &mut states,
        "ws_1",
        &SseEvent {
            event_type: "bootstrap".to_string(),
            data: String::new(),
        },
    );
    assert_eq!(
        read_machine_presence_from_states(&states, "ws_1", "m_local", "m_remote", 10_000),
        RemoteMachinePresence::Offline
    );

    apply_presence_sse_event(
        &mut states,
        "ws_1",
        &SseEvent {
            event_type: "data".to_string(),
            data: encode_machine_presence("m_remote", 10_000),
        },
    );
    assert_eq!(
        read_machine_presence_from_states(&states, "ws_1", "m_local", "m_remote", 99_999),
        RemoteMachinePresence::Online
    );
    assert_eq!(
        read_machine_presence_from_states(&states, "ws_1", "m_local", "m_remote", 100_000),
        RemoteMachinePresence::Offline
    );
}

#[tokio::test(flavor = "current_thread")]
async fn wait_for_workspace_link_preserves_preupdate_concurrent_rebuild_and_shutdown() {
    use super::super::CloudSyncHandle;
    use super::super::test_support::{NoData, context, coordinator, token};

    let coord = coordinator(
        context(Arc::new(NoData)),
        &crate::fake_rooms::FakeRooms::default(),
    );
    let handle = CloudSyncHandle {
        coordinator: Arc::clone(&coord),
        root_cancel: coord.root_cancel.clone(),
        rt: tokio::runtime::Handle::current(),
    };

    // 1. Pre-existing update before wait resolves immediately.
    let pre_link = coord.get_or_create_workspace_link("ws_pre", token(1));
    let got_pre = coord.wait_for_workspace_link("ws_pre").await.unwrap();
    assert!(Arc::ptr_eq(&got_pre, &pre_link));

    // 2. Concurrent waiters + non-matching watch bump + link creation wake all waiters.
    let (tx1, rx1) = tokio::sync::oneshot::channel();
    let (tx2, rx2) = tokio::sync::oneshot::channel();
    let h1 = tokio::spawn({
        let c = Arc::clone(&coord);
        async move {
            let _sent = tx1.send(()).is_ok();
            c.wait_for_workspace_link("ws_rebuilt").await
        }
    });
    let h2 = tokio::spawn({
        let c = Arc::clone(&coord);
        async move {
            let _sent = tx2.send(()).is_ok();
            c.wait_for_workspace_link("ws_rebuilt").await
        }
    });
    rx1.await.unwrap();
    rx2.await.unwrap();
    tokio::task::yield_now().await;

    // Unrelated/removal state bump keeps both parked on updated observed version without busy spin.
    coord.remove_workspace("ws_rebuilt");
    tokio::task::yield_now().await;
    assert!(!h1.is_finished());
    assert!(!h2.is_finished());

    let link_v1 = coord.get_or_create_workspace_link("ws_rebuilt", token(2));
    let (r1, r2) = tokio::join!(h1, h2);
    assert!(Arc::ptr_eq(&r1.unwrap().unwrap(), &link_v1));
    assert!(Arc::ptr_eq(&r2.unwrap().unwrap(), &link_v1));

    // 3. Rebuild replaces old link cleanly for subsequent waiter.
    coord.remove_workspace("ws_rebuilt");
    let (tx3, rx3) = tokio::sync::oneshot::channel();
    let h3 = tokio::spawn({
        let c = Arc::clone(&coord);
        async move {
            let _sent = tx3.send(()).is_ok();
            c.wait_for_workspace_link("ws_rebuilt").await
        }
    });
    rx3.await.unwrap();
    tokio::task::yield_now().await;
    let link_v2 = coord.get_or_create_workspace_link("ws_rebuilt", token(3));
    assert_ne!(link_v1.link_id, link_v2.link_id);
    assert!(Arc::ptr_eq(&h3.await.unwrap().unwrap(), &link_v2));

    // 4. Subscribe-before-update records dirty state and updates observed version once.
    let mut obs_rx = coord.link_ready_tx.subscribe();
    assert!(!obs_rx.has_changed().unwrap());
    let _direct = coord.get_or_create_workspace_link("ws_direct", token(4));
    assert!(obs_rx.has_changed().unwrap());
    obs_rx.changed().await.unwrap();
    assert!(!obs_rx.has_changed().unwrap());

    // 5. Shutdown wakes all concurrent waiters with Unavailable.
    let (stx1, srx1) = tokio::sync::oneshot::channel();
    let (stx2, srx2) = tokio::sync::oneshot::channel();
    let s1 = tokio::spawn({
        let c = Arc::clone(&coord);
        async move {
            let _sent = stx1.send(()).is_ok();
            c.wait_for_workspace_link("ws_never").await
        }
    });
    let s2 = tokio::spawn({
        let c = Arc::clone(&coord);
        async move {
            let _sent = stx2.send(()).is_ok();
            c.wait_for_workspace_link("ws_never").await
        }
    });
    srx1.await.unwrap();
    srx2.await.unwrap();
    tokio::task::yield_now().await;

    handle.shutdown();
    let (sr1, sr2) = tokio::join!(s1, s2);
    let Err(e1) = sr1.unwrap() else {
        panic!("waiter 1 should fail with Unavailable on shutdown");
    };
    assert_eq!(e1.kind, PortErrorKind::Unavailable);
    assert_eq!(e1.code, lody_ports::ErrorCode::UpstreamUnavailable);
    let Err(e2) = sr2.unwrap() else {
        panic!("waiter 2 should fail with Unavailable on shutdown");
    };
    assert_eq!(e2.kind, PortErrorKind::Unavailable);
    assert_eq!(e2.code, lody_ports::ErrorCode::UpstreamUnavailable);
}

#[tokio::test]
async fn idle_roost_owner_pulls_unseen_queue_hints_even_with_empty_local_control() {
    use lody_ports::{LoroMetaSessionInfo, VirtualClock};
    let ws = WorkspaceId("ws".into());
    let link = WorkspaceCloudLink::new(
        "ws",
        super::super::test_support::token(1),
        Arc::new(VirtualClock::new(0)),
        &tokio_util::sync::CancellationToken::new(),
        &crate::fake_rooms::FakeRooms::default(),
        crate::cloud_link::no_refresher(),
    );
    let demand = |info: &LoroMetaSessionInfo| {
        CloudCoordinator::owner_sync_demand(
            &super::super::test_support::NoData,
            &ws,
            &link,
            info.clone(),
        )
    };
    let mut info: LoroMetaSessionInfo = serde_json::from_value(serde_json::json!({
        "sessionId":"s", "machineId":"m", "cliType":"cli", "agentType":"agent",
        "isArchived":false, "historyBackend":"roost",
        "latestUserMsgId":"handled", "lastHandledUserMsgId":"handled"
    }))
    .unwrap();
    assert_eq!(demand(&info), None);
    info.message_queue_updated_at = Some(7);
    assert_eq!(demand(&info), Some(("s".into(), true, Some(7))));
    link.queue_bootstraps.write().insert("s".into(), 7);
    assert_eq!(demand(&info), None);
    info.message_queue_updated_at = Some(8);
    assert_eq!(demand(&info), Some(("s".into(), true, Some(8))));
    info.is_archived = true;
    assert_eq!(demand(&info), None);
    info.is_archived = false;
    info.latest_user_msg_id = Some("pending".into());
    assert_eq!(demand(&info), Some(("s".into(), true, None)));
}

#[test]
fn desktop_foreground_presence_matches_fresh_synced_entry_across_workspaces() {
    use loro::LoroValue;
    use std::collections::{BTreeMap, HashMap};

    let now_ms: i128 = 1_800_000_000_000;
    let mut map = BTreeMap::new();

    // Unsynced workspace with a fresh entry must NOT suppress (positive evidence only).
    let mut unsynced = WorkspacePresenceState::default();
    let mut fields: HashMap<String, LoroValue> = HashMap::new();
    fields.insert(
        "kind".to_string(),
        LoroValue::String("desktop-foreground".into()),
    );
    fields.insert("userId".to_string(), LoroValue::String("user-1".into()));
    fields.insert(
        "updatedAt".to_string(),
        LoroValue::I64(now_ms as i64 - 1_000),
    );
    unsynced.store.set("desktop:1", LoroValue::from(fields));
    unsynced.synced = false;
    map.insert("ws-unsynced".to_string(), unsynced);
    assert!(!has_fresh_desktop_foreground_presence(
        &map, "user-1", now_ms
    ));

    // Synced workspace with a stale entry must NOT suppress.
    let mut stale = WorkspacePresenceState::default();
    let mut stale_fields: HashMap<String, LoroValue> = HashMap::new();
    stale_fields.insert(
        "kind".to_string(),
        LoroValue::String("desktop-foreground".into()),
    );
    stale_fields.insert("userId".to_string(), LoroValue::String("user-1".into()));
    stale_fields.insert(
        "updatedAt".to_string(),
        LoroValue::I64((now_ms - LODY_PRESENCE_TTL_MS - 1) as i64),
    );
    stale.store.set("desktop:2", LoroValue::from(stale_fields));
    stale.synced = true;
    map.insert("ws-stale".to_string(), stale);
    assert!(!has_fresh_desktop_foreground_presence(
        &map, "user-1", now_ms
    ));

    // Synced workspace with a fresh entry for user-1 suppresses for user-1 only.
    let mut fresh = WorkspacePresenceState::default();
    let mut fresh_fields: HashMap<String, LoroValue> = HashMap::new();
    fresh_fields.insert(
        "kind".to_string(),
        LoroValue::String("desktop-foreground".into()),
    );
    fresh_fields.insert("userId".to_string(), LoroValue::String("user-1".into()));
    fresh_fields.insert(
        "updatedAt".to_string(),
        LoroValue::I64(now_ms as i64 - 2_000),
    );
    fresh.store.set("desktop:3", LoroValue::from(fresh_fields));
    fresh.synced = true;
    map.insert("ws-other".to_string(), fresh);

    assert!(has_fresh_desktop_foreground_presence(
        &map, "user-1", now_ms
    ));
    assert!(!has_fresh_desktop_foreground_presence(
        &map, "user-2", now_ms
    ));
}
