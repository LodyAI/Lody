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
        BackendNetworkPolicy, DataPlaneDelta, DataPlanePushSink, DataPlaneSyncPort,
        DataPlaneSyncResult, RemoteCatalogBootstrap, RemoteSyncContext, SequentialIdGenerator,
        VirtualClock, WorkspaceId,
    };
    use parking_lot::Mutex;
    use serde_json::Value;
    use std::collections::BTreeSet;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;
    use tokio_util::sync::CancellationToken;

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
