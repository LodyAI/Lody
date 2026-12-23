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
    use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use crate::cloud_monitor::CloudMachineMonitor;
    use crate::convex_client::ConvexAsyncClient;
    use crate::loro_streams::StreamsHttpClient;
    use lody_ports::{
        BackendNetworkPolicy, DataPlanePushSink, RemoteCatalogBootstrap, RemoteSyncContext,
        SequentialIdGenerator, VirtualClock,
    };
    use parking_lot::Mutex;
    use serde_json::Value;
    use std::collections::BTreeSet;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;
    use tokio_util::sync::CancellationToken;

    struct NoopSink;
    impl DataPlanePushSink for NoopSink {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    fn snap(gen_num: u64) -> TokenSnapshot {
        TokenSnapshot {
            token: SecretString::new(format!("tok_synth_{gen_num}")),
            gateway_base_url: "http://127.0.0.1:1/gw".to_string(),
            generation: gen_num,
            exp_ms: 9_999_999_999,
        }
    }

    let cfg = CloudSessionConfig {
        auth_base_url: "http://127.0.0.1:1".to_string(),
        convex_base_url: "http://127.0.0.1:1".to_string(),
        api_base_url: "http://127.0.0.1:1".to_string(),
        ws_enabled: false,
        credentials: CloudCredentials {
            token: "tok_synth".to_string(),
            user_id: Some("u_synth".to_string()),
            machine_id: Some("m_synth".to_string()),
            machine_name: None,
        },
        network: BackendNetworkPolicy::default(),
    };
    let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
    let streams = StreamsHttpClient::new(&cfg.network).unwrap();
    let clock = Arc::new(VirtualClock::new(1_000));
    let root_cancel = CancellationToken::new();
    let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0_u64);
    let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0_u64);
    let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
    let roost = Arc::new(
        crate::roost_transport::RoostTransportCoordinator::new(
            Arc::new(NoopSync),
            Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
            Arc::new(|_, _| {}),
            Arc::new(NoopSink),
            streams.clone(),
            &cfg.network,
            Arc::clone(&convex),
            "m_synth".to_string(),
        )
        .unwrap(),
    );
    let coord = Arc::new(CloudCoordinator {
        ctx: RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
            data_dir: PathBuf::from("/nonexistent-synth-dir"),
            machine_id: "m_synth".to_string(),
            default_machine_name: "SynthHost".to_string(),
            cli_version: "0.0.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap: RemoteCatalogBootstrap {
                user_id: "u_synth".to_string(),
                machine_name: None,
                workspaces: Vec::new(),
            },
            sync_port: Arc::new(NoopSync),
            local_push_sink: Arc::new(NoopSink),
            room_changed_notifier: Arc::new(|_, _| {}),
            machine_monitor_sampler: None,
            clock: Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        },
        session: super::super::CloudSessionRuntime::new(
            convex,
            cfg.clone(),
            None,
            None,
            PathBuf::from("/nonexistent-synth-dir"),
        ),
        streams,
        roost,
        monitor: CloudMachineMonitor::new(
            "m_synth".to_string(),
            None,
            clock,
            StreamsHttpClient::new(&cfg.network).unwrap(),
        ),
        presence_instance_id: "inst_synth".to_string(),
        root_cancel: root_cancel.clone(),
        auth_revoked: Arc::new(AtomicBool::new(false)),
        e2ee_provider: Arc::new(parking_lot::RwLock::new(None)),
        cloud_user_id: Mutex::new("u_synth".to_string()),
        workspace_links: Mutex::new(BTreeMap::new()),
        sync_machines: Mutex::new(BTreeMap::new()),
        rooms: Mutex::new(BTreeMap::new()),
        synced_schedules: Mutex::new(BTreeSet::new()),
        room_sync_generations: Mutex::new(BTreeMap::new()),
        synced_remote_flocks: Mutex::new(BTreeSet::new()),
        session_watchers: Mutex::new(BTreeMap::new()),
        pending_offline_rooms: Mutex::new(BTreeMap::new()),
        retained_observers: Mutex::new(BTreeMap::new()),
        bootstrap_inflight: Mutex::new(BTreeSet::new()),
        known_cloud_workspaces: Mutex::new(BTreeMap::new()),
        e2ee_workspace_roles: Arc::new(parking_lot::RwLock::new(BTreeMap::new())),
        active_session_presence: Mutex::new(BTreeMap::new()),
        on_working_presence_heartbeat: Arc::new(parking_lot::RwLock::new(None)),
        presence_states: Mutex::new(BTreeMap::new()),
        registration: super::super::registration::CloudRegistrationTracker::default(),
        registration_wakeup_tx,
        _registration_wakeup_rx,
        catalog_wakeup_tx,
        _catalog_wakeup_rx,
        link_ready_tx,
        _link_ready_rx,
    });
    let handle = CloudSyncHandle {
        coordinator: Arc::clone(&coord),
        root_cancel,
        rt: tokio::runtime::Handle::current(),
    };

    // 1. Pre-existing update before wait resolves immediately.
    let pre_link = coord.get_or_create_workspace_link("ws_pre", snap(1));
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

    let link_v1 = coord.get_or_create_workspace_link("ws_rebuilt", snap(2));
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
    let link_v2 = coord.get_or_create_workspace_link("ws_rebuilt", snap(3));
    assert_ne!(link_v1.link_id, link_v2.link_id);
    assert!(Arc::ptr_eq(&h3.await.unwrap().unwrap(), &link_v2));

    // 4. Subscribe-before-update records dirty state and updates observed version once.
    let mut obs_rx = coord.link_ready_tx.subscribe();
    assert!(!obs_rx.has_changed().unwrap());
    let _direct = coord.get_or_create_workspace_link("ws_direct", snap(4));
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

#[test]
fn meta_delta_skips_owner_sync_only_for_live_last_message_at_json_entries() {
    use flock::{Flock, FormatConfig};
    use serde_json::json;

    let mut flock_v1 = Flock::create(FormatConfig::v1(), "p1").expect("flock v1");
    flock_v1
        .put(
            vec![
                json!("m"),
                json!("session-01900000-0000-7000-8000-000000000001"),
                json!("lastMessageAt"),
            ],
            json!(1_799_999_000_000_u64),
            Some(1_799_999_000_000),
        )
        .expect("put v1 lastMessageAt");
    let real_flock_v1_delta = DataPlaneDelta::FlockJson {
        bundle: serde_json::to_value(flock_v1.export_json(None, None, None)).expect("json"),
    };
    assert_eq!(
        real_flock_v1_delta,
        DataPlaneDelta::FlockJson {
            bundle: json!({
                "version": 0,
                "entries": {
                    r#"["m","session-01900000-0000-7000-8000-000000000001","lastMessageAt"]"#: {
                        "c": "1799999000000,0,p1",
                        "d": 1_799_999_000_000_u64
                    }
                }
            }),
        }
    );

    let mut flock_v2 = Flock::create(FormatConfig::v1(), "p2").expect("flock 2");
    flock_v2
        .put(
            vec![json!("m"), json!("session-s2"), json!("lastMessageAt")],
            json!("2026-12-19T00:00:00.000Z"),
            Some(1_799_999_000_100),
        )
        .expect("put v2 lastMessageAt");
    let real_flock_v2_delta = DataPlaneDelta::FlockJson {
        bundle: serde_json::to_value(flock_v2.export_json(None, None, None)).expect("json"),
    };

    assert!(meta_delta_skips_owner_sync(&real_flock_v1_delta));
    assert!(meta_delta_skips_owner_sync(&real_flock_v2_delta));
    assert!(meta_deltas_skip_owner_sync(&[
        real_flock_v1_delta.clone(),
        real_flock_v2_delta,
    ]));

    // Real Flock deletion (tombstone) of lastMessageAt must NOT skip owner sync.
    flock_v1
        .delete(
            vec![
                json!("m"),
                json!("session-01900000-0000-7000-8000-000000000001"),
                json!("lastMessageAt"),
            ],
            Some(1_799_999_000_200),
        )
        .expect("delete lastMessageAt");
    let tombstone_delta = DataPlaneDelta::FlockJson {
        bundle: serde_json::to_value(flock_v1.export_json(None, None, None)).expect("json"),
    };
    assert!(!meta_delta_skips_owner_sync(&tombstone_delta));

    // Binary and Doc formats always keep full scan path.
    assert!(!meta_delta_skips_owner_sync(&DataPlaneDelta::FlockBinary {
        data_base64: STANDARD.encode(b"FLKD\x00"),
    }));
    assert!(!meta_delta_skips_owner_sync(&DataPlaneDelta::DocUpdate {
        data_base64: STANDARD.encode(b"loro"),
    }));

    // Empty slice / empty bundle / missing or non-0 version / unknown keys / tombstones never skip.
    assert!(!meta_deltas_skip_owner_sync(&[]));
    for bundle in [
        json!({ "version": 0, "entries": {} }),
        json!({ "version": 0, "entries": { r#"["m","session-s1","lastMessageAt"]"#: { "c": "1,0,p1", "d": 1 } }, "unexpected": true }),
        json!({ "entries": { r#"["m","session-s1","lastMessageAt"]"#: { "c": "1,0,p1", "d": 1 } } }),
        json!({ "version": null, "entries": { r#"["m","session-s1","lastMessageAt"]"#: { "c": "1,0,p1", "d": 1 } } }),
        json!({ "version": "0", "entries": { r#"["m","session-s1","lastMessageAt"]"#: { "c": "1,0,p1", "d": 1 } } }),
        json!({ "version": 1, "entries": { r#"["m","session-s1","lastMessageAt"]"#: { "c": "1,0,p1", "d": 1 } } }),
        json!({ "version": 2, "entries": { r#"["m","session-s1","lastMessageAt"]"#: { "c": "1,0,p1", "d": 1 } } }),
        json!({ "version": 99, "entries": { r#"["m","session-s1","lastMessageAt"]"#: { "c": "1,0,p1", "d": 1 } } }),
        json!({ "version": 0, "entries": { r#"["m","session-s1","lastMessageAt"]"#: { "c": "1,0,p1" } } }),
        json!({ "version": 0, "entries": { r#"["m","session-s1","lastMessageAt"]"#: { "c": "1,0,p1", "d": null } } }),
        json!({ "version": 0, "entries": { r#"["m","session-","lastMessageAt"]"#: { "c": "1,0,p1", "d": 1 } } }),
        json!({ "version": 0, "entries": { r#"["m","session-s1","machineId"]"#: { "c": "1,0,p1", "d": "m1" } } }),
        json!({ "version": 0, "entries": { r#"["m","session-s1","deleted"]"#: { "c": "1,0,p1", "d": true } } }),
        json!({ "version": 0, "entries": { r#"["m","session-s1","isArchived"]"#: { "c": "1,0,p1", "d": true } } }),
        json!({ "version": 0, "entries": { r#"["m","session-s1","messageQueueUpdatedAt"]"#: { "c": "1,0,p1", "d": 1 } } }),
        json!({ "version": 0, "entries": { r#"["m","session-s1","latestUserMsgId"]"#: { "c": "1,0,p1", "d": "u1" } } }),
        json!({ "version": 0, "entries": { r#"["m","session-s1","lastCanceledTurn"]"#: { "c": "1,0,p1", "d": "t1" } } }),
        json!({ "version": 0, "entries": { r#"["e","session-s1"]"#: { "c": "1,0,p1", "d": true } } }),
        json!({ "version": 0, "entries": { r#"["m","session-s1"]"#: { "c": "1,0,p1", "d": { "lastMessageAt": 1 } } } }),
        json!({ "version": 0, "entries": { r#"["m","agent-a1","lastMessageAt"]"#: { "c": "1,0,p1", "d": 1 } } }),
        json!({ "version": 0, "entries": { "not-json": { "c": "1,0,p1", "d": 1 } } }),
    ] {
        let delta = DataPlaneDelta::FlockJson { bundle };
        assert!(
            !meta_delta_skips_owner_sync(&delta),
            "must not skip {delta:?}"
        );
    }

    // Any mixed batch disables skip for the whole batch.
    let mixed = DataPlaneDelta::FlockJson {
        bundle: json!({
            "version": 0,
            "entries": {
                r#"["m","session-s1","lastMessageAt"]"#: { "c": "1,0,p1", "d": 123 },
                r#"["m","session-s2","latestUserMsgId"]"#: { "c": "2,0,p1", "d": "u2" }
            }
        }),
    };
    assert!(!meta_deltas_skip_owner_sync(&[real_flock_v1_delta, mixed]));
}

#[tokio::test(flavor = "current_thread")]
async fn handle_remote_crdt_items_skips_owner_sync_only_when_meta_batch_is_pure_last_message_at() {
    use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use crate::cloud_monitor::CloudMachineMonitor;
    use crate::convex_client::ConvexAsyncClient;
    use crate::loro_streams::StreamsHttpClient;
    use lody_ports::{
        BackendNetworkPolicy, DataPlanePushSink, DataPlaneSyncPort, DataPlaneSyncResult,
        RemoteCatalogBootstrap, RemoteSyncContext, SequentialIdGenerator, VirtualClock,
        WorkspaceId,
    };
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    use std::collections::BTreeSet;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use tokio_util::sync::CancellationToken;

    #[derive(Default)]
    struct CountingSync {
        imports: AtomicUsize,
        owner_sync_scans: AtomicUsize,
    }
    impl DataPlaneSyncPort for CountingSync {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                payload: None,
                server_version: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            self.imports.fetch_add(1, Ordering::SeqCst);
            Ok(None)
        }
        fn list_machine_sessions_needing_dispatch(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Vec<lody_ports::LoroMetaSessionInfo>> {
            self.owner_sync_scans.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
        }
    }

    #[derive(Default)]
    struct CountingSink {
        updates: AtomicUsize,
    }
    impl DataPlanePushSink for CountingSink {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {
            self.updates.fetch_add(1, Ordering::SeqCst);
        }
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    let cfg = CloudSessionConfig {
        auth_base_url: "http://127.0.0.1:1".to_string(),
        convex_base_url: "http://127.0.0.1:1".to_string(),
        api_base_url: "http://127.0.0.1:1".to_string(),
        ws_enabled: false,
        credentials: CloudCredentials {
            token: "tok_synth".to_string(),
            user_id: Some("u_synth".to_string()),
            machine_id: Some("m_synth".to_string()),
            machine_name: None,
        },
        network: BackendNetworkPolicy::default(),
    };
    let sync = Arc::new(CountingSync::default());
    let sink = Arc::new(CountingSink::default());
    let room_changed_calls = Arc::new(AtomicUsize::new(0));
    let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
    let streams = StreamsHttpClient::new(&cfg.network).unwrap();
    let clock = Arc::new(VirtualClock::new(1_000));
    let root_cancel = CancellationToken::new();
    let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0_u64);
    let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0_u64);
    let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
    let notifier_counter = Arc::clone(&room_changed_calls);
    let notifier: lody_ports::RoomChangedNotifier = Arc::new(move |_, _| {
        notifier_counter.fetch_add(1, Ordering::SeqCst);
    });
    let roost = Arc::new(
        crate::roost_transport::RoostTransportCoordinator::new(
            Arc::clone(&sync) as Arc<dyn DataPlaneSyncPort>,
            Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
            Arc::clone(&notifier),
            Arc::clone(&sink) as Arc<dyn DataPlanePushSink>,
            streams.clone(),
            &cfg.network,
            Arc::clone(&convex),
            "m_synth".to_string(),
        )
        .unwrap(),
    );
    let coord = Arc::new(CloudCoordinator {
        ctx: RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
            data_dir: PathBuf::from("/nonexistent-synth-dir"),
            machine_id: "m_synth".to_string(),
            default_machine_name: "SynthHost".to_string(),
            cli_version: "0.0.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap: RemoteCatalogBootstrap {
                user_id: "u_synth".to_string(),
                machine_name: None,
                workspaces: Vec::new(),
            },
            sync_port: Arc::clone(&sync) as Arc<dyn DataPlaneSyncPort>,
            local_push_sink: Arc::clone(&sink) as Arc<dyn DataPlanePushSink>,
            room_changed_notifier: notifier,
            machine_monitor_sampler: None,
            clock: Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        },
        session: super::super::CloudSessionRuntime::new(
            convex,
            cfg.clone(),
            None,
            None,
            PathBuf::from("/nonexistent-synth-dir"),
        ),
        streams,
        roost,
        monitor: CloudMachineMonitor::new(
            "m_synth".to_string(),
            None,
            clock,
            StreamsHttpClient::new(&cfg.network).unwrap(),
        ),
        presence_instance_id: "inst_synth".to_string(),
        root_cancel,
        auth_revoked: Arc::new(AtomicBool::new(false)),
        e2ee_provider: Arc::new(parking_lot::RwLock::new(None)),
        cloud_user_id: Mutex::new("u_synth".to_string()),
        workspace_links: Mutex::new(BTreeMap::new()),
        sync_machines: Mutex::new(BTreeMap::new()),
        rooms: Mutex::new(BTreeMap::new()),
        synced_schedules: Mutex::new(BTreeSet::new()),
        room_sync_generations: Mutex::new(BTreeMap::new()),
        synced_remote_flocks: Mutex::new(BTreeSet::new()),
        session_watchers: Mutex::new(BTreeMap::new()),
        pending_offline_rooms: Mutex::new(BTreeMap::new()),
        retained_observers: Mutex::new(BTreeMap::new()),
        bootstrap_inflight: Mutex::new(BTreeSet::new()),
        known_cloud_workspaces: Mutex::new(BTreeMap::new()),
        e2ee_workspace_roles: Arc::new(parking_lot::RwLock::new(BTreeMap::new())),
        active_session_presence: Mutex::new(BTreeMap::new()),
        on_working_presence_heartbeat: Arc::new(parking_lot::RwLock::new(None)),
        presence_states: Mutex::new(BTreeMap::new()),
        registration: super::super::registration::CloudRegistrationTracker::default(),
        registration_wakeup_tx,
        _registration_wakeup_rx,
        catalog_wakeup_tx,
        _catalog_wakeup_rx,
        link_ready_tx,
        _link_ready_rx,
    });
    let link = coord.get_or_create_workspace_link(
        "ws_meta_skip",
        TokenSnapshot {
            token: SecretString::new("tok_synth".to_string()),
            gateway_base_url: "http://127.0.0.1:1/gw".to_string(),
            generation: 1,
            exp_ms: 9_999_999_999,
        },
    );
    let entry = Arc::new(RoomSyncEntry {
        stream_url: "http://127.0.0.1:1/streams/meta".to_string(),
        is_flock: true,
        read_only: AtomicBool::new(true),
        last_pushed_version: Mutex::new(None),
        dirty: AtomicBool::new(false),
        push_queued: AtomicBool::new(false),
        retry_scheduled: AtomicBool::new(false),
        lock: Arc::new(tokio::sync::Mutex::new(())),
    });

    use flock::{Flock, FormatConfig};

    // 1. Real Flock-exported pure lastMessageAt JSON batch (version: 0) skips owner sync scan
    // while preserving import & notifications.
    let mut flock_ts = Flock::create(FormatConfig::v1(), "p1").unwrap();
    flock_ts
        .put(
            vec![json!("m"), json!("session-s1"), json!("lastMessageAt")],
            json!(1_800_000_000_001_u64),
            Some(1_800_000_000_001),
        )
        .unwrap();
    let ts_only = serde_json::to_vec(&flock_ts.export_json(None, None, None)).unwrap();
    coord
        .handle_remote_crdt_items(
            "ws_meta_skip",
            &DataPlaneRoom::Meta,
            &entry,
            &link,
            &[ts_only],
        )
        .await
        .unwrap();
    assert_eq!(sync.imports.load(Ordering::SeqCst), 1);
    assert_eq!(sync.owner_sync_scans.load(Ordering::SeqCst), 0);
    assert_eq!(sink.updates.load(Ordering::SeqCst), 1);
    assert_eq!(room_changed_calls.load(Ordering::SeqCst), 1);

    // 2. Real Flock-exported dispatch-relevant JSON field still triggers owner sync scan.
    let mut flock_turn = Flock::create(FormatConfig::v1(), "p1").unwrap();
    flock_turn
        .put(
            vec![json!("m"), json!("session-s1"), json!("latestUserMsgId")],
            json!("turn-2"),
            Some(1_800_000_000_002),
        )
        .unwrap();
    let turn_update = serde_json::to_vec(&flock_turn.export_json(None, None, None)).unwrap();
    coord
        .handle_remote_crdt_items(
            "ws_meta_skip",
            &DataPlaneRoom::Meta,
            &entry,
            &link,
            &[turn_update],
        )
        .await
        .unwrap();
    assert_eq!(sync.imports.load(Ordering::SeqCst), 2);
    assert_eq!(sync.owner_sync_scans.load(Ordering::SeqCst), 1);
    assert_eq!(sink.updates.load(Ordering::SeqCst), 2);
    assert_eq!(room_changed_calls.load(Ordering::SeqCst), 2);

    // 3. Unknown or missing ExportBundle version keeps full owner sync scan path.
    let unknown_ver = serde_json::to_vec(&json!({
        "version": 1,
        "entries": {
            r#"["m","session-s1","lastMessageAt"]"#: { "c": "3,0,p1", "d": 1_800_000_000_003_u64 }
        }
    }))
    .unwrap();
    let missing_ver = serde_json::to_vec(&json!({
        "entries": {
            r#"["m","session-s1","lastMessageAt"]"#: { "c": "4,0,p1", "d": 1_800_000_000_004_u64 }
        }
    }))
    .unwrap();
    for raw in [unknown_ver, missing_ver] {
        coord
            .handle_remote_crdt_items("ws_meta_skip", &DataPlaneRoom::Meta, &entry, &link, &[raw])
            .await
            .unwrap();
    }
    assert_eq!(sync.imports.load(Ordering::SeqCst), 4);
    assert_eq!(sync.owner_sync_scans.load(Ordering::SeqCst), 3);
    assert_eq!(sink.updates.load(Ordering::SeqCst), 4);
    assert_eq!(room_changed_calls.load(Ordering::SeqCst), 4);

    // 4. Binary FLKD delta keeps full owner sync scan path.
    let binary_delta = b"FLKD\x00\x01\x02".to_vec();
    coord
        .handle_remote_crdt_items(
            "ws_meta_skip",
            &DataPlaneRoom::Meta,
            &entry,
            &link,
            &[binary_delta],
        )
        .await
        .unwrap();
    assert_eq!(sync.imports.load(Ordering::SeqCst), 5);
    assert_eq!(sync.owner_sync_scans.load(Ordering::SeqCst), 4);
    assert_eq!(sink.updates.load(Ordering::SeqCst), 5);
    assert_eq!(room_changed_calls.load(Ordering::SeqCst), 5);
}

use lody_ports::{DataPlaneDelta, DataPlaneSyncPort, DataPlaneSyncResult};
struct NoopSync;
impl DataPlaneSyncPort for NoopSync {
    fn export_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        Ok(DataPlaneSyncResult {
            payload: None,
            server_version: None,
        })
    }

    fn import_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }
}

#[test]
fn idle_roost_owner_pulls_unseen_queue_hints_even_with_empty_local_control() {
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use lody_ports::{LoroMetaSessionInfo, VirtualClock};
    let ws = WorkspaceId("ws".into());
    let link = WorkspaceCloudLink::new(
        "ws",
        TokenSnapshot {
            token: SecretString::new("synthetic"),
            gateway_base_url: "http://127.0.0.1:1".into(),
            generation: 1,
            exp_ms: 999999,
        },
        Arc::new(VirtualClock::new(0)),
        &tokio_util::sync::CancellationToken::new(),
    );
    let demand = |info: &LoroMetaSessionInfo| {
        CloudCoordinator::owner_sync_demand(&NoopSync, &ws, &link, info.clone())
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
