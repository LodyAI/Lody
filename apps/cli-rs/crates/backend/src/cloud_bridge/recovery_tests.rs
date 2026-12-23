#[cfg(test)]
mod suite {
    use super::super::super::{CloudCoordinator, CloudSessionRuntime, RoomSyncEntry};
    use super::super::{
        CONTROL_PLANE_OUTAGE_GRACE_MS, ControlPlaneOutageTracker, ENCRYPTED_AUTHORITY_LIMIT_MS,
        OutagePolicyActions, SLOW_RECOVERY_BASE_MS, SLOW_RECOVERY_MAX_MS, SlowRecoveryBackoff,
    };
    use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
    use crate::cloud_link::{SecretString, TokenSnapshot, WorkspaceCloudLink};
    use crate::cloud_monitor::CloudMachineMonitor;
    use crate::convex_client::ConvexAsyncClient;
    use crate::loro_streams::StreamsHttpClient;
    use crate::roost_transport::RoostTransportCoordinator;
    use lody_ports::{
        BackendNetworkPolicy, ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom,
        DataPlaneSyncPort, DataPlaneSyncResult, PortResult, RemoteCatalogBootstrap,
        RemoteSyncContext, SequentialIdGenerator, VirtualClock, WorkspaceId,
    };
    use parking_lot::{Mutex, RwLock};
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;
    use tokio_util::sync::CancellationToken;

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

    /// A coordinator with one live workspace link and no network.
    fn linked_coordinator(
        ws: &str,
    ) -> (
        Arc<CloudCoordinator>,
        Arc<RoostTransportCoordinator>,
        Arc<WorkspaceCloudLink>,
    ) {
        struct NoopSyncPort;
        impl DataPlaneSyncPort for NoopSyncPort {
            fn export_room_delta(
                &self,
                _ws: &WorkspaceId,
                _room: &DataPlaneRoom,
                _since: Option<&str>,
            ) -> PortResult<DataPlaneSyncResult> {
                Ok(DataPlaneSyncResult {
                    server_version: None,
                    payload: None,
                })
            }

            fn import_room_delta(
                &self,
                _ws: &WorkspaceId,
                _room: &DataPlaneRoom,
                _delta: DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                Ok(None)
            }
        }

        struct NoopSink;
        impl DataPlanePushSink for NoopSink {
            fn notify_room_updated(&self, _ws: &str, _room: DataPlaneRoom) {}
            fn push_session_presence(
                &self,
                _ws: &str,
                _sid: &str,
                _state: Option<serde_json::Value>,
            ) {
            }
        }

        let clock = Arc::new(VirtualClock::default());
        let cfg = CloudSessionConfig {
            auth_base_url: "https://auth.example.test".to_string(),
            convex_base_url: "https://convex.example.test".to_string(),
            api_base_url: "https://api.example.test".to_string(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok_test".to_string(),
                user_id: Some("u1".to_string()),
                machine_id: Some("m1".to_string()),
                machine_name: Some("TestHost".to_string()),
            },
            network: BackendNetworkPolicy::default(),
        };
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).expect("convex"));
        let streams = StreamsHttpClient::new(&cfg.network).expect("streams");
        let notifier: lody_ports::RoomChangedNotifier = Arc::new(|_, _| {});
        let roost = Arc::new(
            RoostTransportCoordinator::new(
                Arc::new(NoopSyncPort),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
                Arc::clone(&notifier),
                Arc::new(NoopSink),
                streams.clone(),
                &cfg.network,
                Arc::clone(&convex),
                "m1".to_string(),
            )
            .expect("roost"),
        );
        let root_cancel = CancellationToken::new();
        let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
        let coord = Arc::new(CloudCoordinator {
            ctx: RemoteSyncContext {
                host_type: lody_ports::MachineHostType::User,
                session_control: None,
                on_workspace_access_revoked: None,
                preview_control: None,
                provider_check: None,
                code_collab_rpc: None,
                code_collab_streams_auth: None,
                data_dir: PathBuf::from("/nonexistent-outage-test"),
                machine_id: "m1".to_string(),
                default_machine_name: "TestHost".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "macos".to_string(),
                bootstrap: RemoteCatalogBootstrap {
                    user_id: "u1".to_string(),
                    machine_name: None,
                    workspaces: Vec::new(),
                },
                sync_port: Arc::new(NoopSyncPort),
                local_push_sink: Arc::new(NoopSink),
                room_changed_notifier: notifier,
                machine_monitor_sampler: None,
                clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
                ids: Arc::new(SequentialIdGenerator::new(1)),
            },
            session: CloudSessionRuntime::new(
                convex,
                cfg.clone(),
                None,
                None,
                PathBuf::from("/nonexistent-outage-test"),
            ),
            streams,
            roost: Arc::clone(&roost),
            monitor: CloudMachineMonitor::new(
                "m1".to_string(),
                None,
                Arc::clone(&clock) as Arc<dyn ClockPort>,
                StreamsHttpClient::new(&cfg.network).expect("monitor streams"),
            ),
            presence_instance_id: "inst-1".to_string(),
            root_cancel: root_cancel.clone(),
            auth_revoked: Arc::new(AtomicBool::new(false)),
            e2ee_provider: Arc::new(RwLock::new(None)),
            cloud_user_id: Mutex::new("u1".to_string()),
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
            e2ee_workspace_roles: Arc::new(RwLock::new(BTreeMap::new())),
            active_session_presence: Mutex::new(BTreeMap::new()),
            presence_states: Mutex::new(BTreeMap::new()),
            registration: super::super::super::registration::CloudRegistrationTracker::default(),
            registration_wakeup_tx,
            _registration_wakeup_rx,
            catalog_wakeup_tx,
            _catalog_wakeup_rx,
            link_ready_tx,
            _link_ready_rx,
            on_working_presence_heartbeat: Arc::new(RwLock::new(None)),
        });

        let link = WorkspaceCloudLink::new(
            ws,
            TokenSnapshot {
                token: SecretString::new("tok"),
                exp_ms: 2_000_000,
                gateway_base_url: "https://example.test".to_string(),
                generation: 1,
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            &root_cancel,
        );
        coord
            .workspace_links
            .lock()
            .insert(ws.to_string(), Arc::clone(&link));
        (coord, roost, link)
    }

    /// The daemon reads the workspace catalog but must upload it when a user imports a bundle.
    #[tokio::test]
    async fn explicit_push_opens_the_catalog_and_task_rooms_for_upload() {
        let ws = "ws-import";
        let (coord, _roost, _link) = linked_coordinator(ws);
        let catalog = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{ws}:wf:workspace"),
        };
        let entry = coord.register_room_entry(
            ws,
            catalog.clone(),
            "https://example.test/catalog".to_string(),
            true,
            true,
        );
        coord.open_room_for_push(ws, &catalog).expect("catalog");
        assert!(!entry.read_only.load(Ordering::SeqCst));

        for doc_id in ["task-t1", "preview-comment-p1"] {
            let room = DataPlaneRoom::Doc {
                doc_id: doc_id.to_string(),
            };
            assert!(coord.mark_room_dirty(ws, &room).is_none());
            coord.open_room_for_push(ws, &room).expect("doc");
            assert!(coord.mark_room_dirty(ws, &room).is_some(), "{doc_id}");
        }
    }

    #[tokio::test]
    async fn outage_detach_preserves_dirty_session_doc_and_roost_session_while_real_remove_clears_them()
     {
        let ws = "ws-outage";
        let (coord, roost, link) = linked_coordinator(ws);
        let dirty_doc = DataPlaneRoom::Doc {
            doc_id: "sess-1".to_string(),
        };
        let inflight_doc = DataPlaneRoom::Doc {
            doc_id: "sess-inflight".to_string(),
        };
        let inflight_entry = Arc::new(RoomSyncEntry {
            stream_url: "https://example.test/doc-inflight".to_string(),
            is_flock: false,
            read_only: AtomicBool::new(false),
            last_pushed_version: Mutex::new(None),
            dirty: AtomicBool::new(false),
            push_queued: AtomicBool::new(false),
            retry_scheduled: AtomicBool::new(false),
            lock: Arc::new(tokio::sync::Mutex::new(())),
        });
        let _inflight_push_guard = inflight_entry.lock.lock().await;
        coord.rooms.lock().insert(
            (ws.to_string(), dirty_doc.clone()),
            Arc::new(RoomSyncEntry {
                stream_url: "https://example.test/doc".to_string(),
                is_flock: false,
                read_only: AtomicBool::new(false),
                last_pushed_version: Mutex::new(None),
                dirty: AtomicBool::new(true),
                push_queued: AtomicBool::new(false),
                retry_scheduled: AtomicBool::new(false),
                lock: Arc::new(tokio::sync::Mutex::new(())),
            }),
        );
        coord.rooms.lock().insert(
            (ws.to_string(), inflight_doc.clone()),
            Arc::clone(&inflight_entry),
        );
        roost.notify_session_dirty(ws, "sess-roost-1", None);

        // Outage detach tears down the link after collecting dirty and in-flight rooms + Roost sessions.
        coord.detach_workspace_for_outage(ws);
        assert!(link.cancel.is_cancelled());
        assert!(coord.workspace_links.lock().get(ws).is_none());
        let pending_rooms = coord
            .pending_offline_rooms
            .lock()
            .get(ws)
            .cloned()
            .unwrap_or_default();
        assert!(pending_rooms.contains(&dirty_doc));
        assert!(
            pending_rooms.contains(&inflight_doc),
            "in-flight push with lock held must be preserved across outage detach"
        );
        assert_eq!(
            roost.take_offline_sessions(ws),
            vec!["sess-roost-1".to_string()]
        );

        // Re-queue and verify real removal (workspace gone / access lost) clears all pending work.
        coord.queue_offline_room(ws, &dirty_doc);
        roost.notify_session_dirty(ws, "sess-roost-1", None);
        coord.remove_workspace(ws);
        assert!(coord.pending_offline_rooms.lock().get(ws).is_none());
        assert!(roost.take_offline_sessions(ws).is_empty());
        assert!(coord.rooms.lock().is_empty());
        assert!(
            !coord.auth_revoked.load(Ordering::SeqCst),
            "outage detach must not mark auth revoked"
        );
    }
}
