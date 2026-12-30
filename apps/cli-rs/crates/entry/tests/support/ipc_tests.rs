#[cfg(test)]
mod moved_tests {
    #[cfg(unix)]
    use super::super::*;
    #[cfg(unix)]
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    #[cfg(unix)]
    use std::sync::atomic::Ordering;

    #[cfg(unix)]
    #[test]
    fn x05_private_dir_and_atomic_token_file_enforce_0700_and_0600_modes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let run_dir = dir.path().join("run");
        let daemon_file = run_dir.join("daemon.json");

        write_private_file_atomic(&daemon_file, br#"{"token":"secret"}"#)
            .expect("write private daemon.json");

        let dir_mode = fs::metadata(&run_dir)
            .expect("stat run_dir")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700, "run dir must be 0700");

        let file_mode = fs::metadata(&daemon_file)
            .expect("stat daemon.json")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(file_mode, 0o600, "daemon.json must be 0600");

        // Symlinked run directory must fail closed.
        let real_target = dir.path().join("real-target");
        fs::create_dir_all(&real_target).expect("create target");
        let symlink_run = dir.path().join("sym-run");
        std::os::unix::fs::symlink(&real_target, &symlink_run).expect("symlink");
        let err = ensure_private_dir_entry(&symlink_run).expect_err("symlink dir must fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn x05_peer_cred_unix_listener_accepts_same_uid_and_enforces_0600_socket() {
        use axum::serve::Listener as _;

        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("run").join("c.sock");
        ensure_private_dir_entry(sock_path.parent().expect("parent")).expect("0700 dir");
        let listener = tokio::net::UnixListener::bind(&sock_path).expect("bind uds");
        fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).expect("0600 sock");
        let meta = fs::metadata(&sock_path).expect("stat sock");
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        let owner_uid = meta.uid();

        let mut peer_listener = PeerCredUnixListener {
            inner: listener,
            owner_uid,
        };
        let connect_path = sock_path.clone();
        let client_task =
            tokio::spawn(async move { tokio::net::UnixStream::connect(&connect_path).await });
        let (server_stream, _) =
            tokio::time::timeout(Duration::from_secs(2), peer_listener.accept())
                .await
                .expect("accept same-uid uds");
        let cred = server_stream.peer_cred().expect("peer_cred");
        assert_eq!(cred.uid(), owner_uid);
        client_task
            .await
            .expect("client join")
            .expect("client connect");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a2_1_control_router_accepts_over_3mib_json_body() {
        use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};
        use std::os::unix::fs::MetadataExt;

        struct RecordingControlService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
            recorded_prompts: parking_lot::Mutex<Vec<usize>>,
        }

        impl ApplicationService for RecordingControlService {
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                match cmd {
                    AppCommand::SendChat {
                        session_id,
                        turn_id,
                        prompt,
                        ..
                    } => {
                        self.recorded_prompts.lock().push(prompt.len());
                        Ok(AppResponse::SessionAccepted {
                            session_id,
                            turn_id,
                        })
                    }
                    _ => Err(PortError::new(PortErrorKind::Unavailable, "unused")),
                }
            }

            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                _query: AppQuery,
            ) -> PortResult<AppResponse> {
                Ok(AppResponse::TerminalAck)
            }

            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }

            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("run").join("c.sock");
        ensure_private_dir_entry(sock_path.parent().expect("parent")).expect("0700 dir");
        let listener = tokio::net::UnixListener::bind(&sock_path).expect("bind uds");
        fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).expect("0600 sock");
        let owner_uid = fs::metadata(&sock_path).expect("stat sock").uid();

        let svc = Arc::new(RecordingControlService {
            ids: Arc::new(SequentialIdGenerator::new(1)),
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
            recorded_prompts: parking_lot::Mutex::new(Vec::new()),
        });
        let shutdown = CancellationToken::new();
        let tracker = TaskTracker::new();
        let token = "tok-a2-1-control".to_string();
        let shared = Arc::new(ServerState {
            service: Arc::clone(&svc) as Arc<dyn ApplicationService>,
            mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(
                Arc::clone(&svc) as Arc<dyn ApplicationService>,
                "0.1.0",
            )),
            data_plane: None,
            machine_id: "m-local".to_string(),
            local_user_id: Arc::new(parking_lot::RwLock::new("u-local".to_string())),
            data_dir: dir.path().to_path_buf(),
            home_dir: dir.path().to_string_lossy().into_owned(),
            version: "0.1.0".to_string(),
            token: token.clone(),
            supervisor: None,
            shutdown: shutdown.clone(),
            task_tracker: tracker.clone(),
        });

        let server_shutdown = shutdown.clone();
        let server_task = tokio::spawn(async move {
            axum::serve(
                PeerCredUnixListener {
                    inner: listener,
                    owner_uid,
                },
                build_control_router(shared),
            )
            .with_graceful_shutdown(async move {
                server_shutdown.cancelled().await;
            })
            .await
            .expect("serve control");
        });

        let large_prompt = "a".repeat(3 * 1024 * 1024 + 64 * 1024);
        let body = json!({
            "type": "session/chat",
            "workspaceId": "ws-a2",
            "sessionId": "sess-a2",
            "userTurnId": "turn-a2",
            "acpSessionConfig": {
                "prompt": large_prompt,
            }
        });

        let sock_for_client = sock_path.clone();
        let token_for_client = token.clone();
        let (status, resp_body) = tokio::task::spawn_blocking(move || {
            send_unix_http(
                &sock_for_client,
                "POST",
                "/session-control",
                Some(&token_for_client),
                Some(&body),
            )
        })
        .await
        .expect("join blocking client")
        .expect("send unix http");

        assert_eq!(
            status, 200,
            "control_app should accept >3 MiB JSON without 413: {resp_body}"
        );
        assert_eq!(
            svc.recorded_prompts.lock().as_slice(),
            &[3 * 1024 * 1024 + 64 * 1024]
        );

        shutdown.cancel();
        tracker.close();
        server_task.await.expect("server join");
    }

    #[cfg(unix)]
    struct OfflineCatalogService {
        ids: Arc<lody_app::SequentialIdGenerator>,
        clock: Arc<lody_app::VirtualClock>,
        room_changes: tokio::sync::watch::Sender<String>,
    }

    #[cfg(unix)]
    impl ApplicationService for OfflineCatalogService {
        fn execute(
            &self,
            _caller: &VerifiedPrincipal,
            _cmd: AppCommand,
        ) -> PortResult<AppResponse> {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "unused test command",
            ))
        }

        fn query(&self, _caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
            match query {
                AppQuery::MachineIdentity => Ok(AppResponse::MachineIdentity {
                    machine_id: lody_ports::MachineId("machine-offline-test".to_string()),
                }),
                _ => Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "unused test query",
                )),
            }
        }

        fn clock(&self) -> Arc<dyn ClockPort> {
            Arc::clone(&self.clock) as Arc<dyn ClockPort>
        }

        fn ids(&self) -> Arc<dyn IdGeneratorPort> {
            Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
        }

        fn notify_data_plane_room_changed(
            &self,
            workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
        ) {
            let _sent = self.room_changes.send(workspace_id.0.clone()).is_ok();
        }
    }

    #[cfg(unix)]
    struct EmptyCatalogSyncPort;

    #[cfg(unix)]
    impl lody_app::DataPlaneSyncPort for EmptyCatalogSyncPort {
        fn export_room_delta(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            _have_version: Option<&str>,
        ) -> PortResult<lody_app::DataPlaneSyncResult> {
            Ok(lody_app::DataPlaneSyncResult {
                payload: None,
                server_version: Some("v1".to_string()),
            })
        }

        fn import_room_delta(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            _payload: lody_app::DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
    }

    #[cfg(unix)]
    struct EmptyRemoteHandle;

    #[cfg(unix)]
    impl DataPlanePushSink for EmptyRemoteHandle {
        fn notify_room_updated(&self, _workspace_id: &str, _room: DataPlaneRoom) {}

        fn push_session_presence(
            &self,
            _workspace_id: &str,
            _session_id: &str,
            _status: Option<Value>,
        ) {
        }
    }

    #[cfg(unix)]
    impl lody_app::RemoteSyncHandle for EmptyRemoteHandle {
        fn shutdown(&self) {}
    }

    #[cfg(unix)]
    struct OfflineRecoveringBridge {
        bootstrap_calls: std::sync::atomic::AtomicUsize,
        started_with_cached_workspace: std::sync::atomic::AtomicBool,
    }

    #[cfg(unix)]
    impl RemoteSyncBridge for OfflineRecoveringBridge {
        fn bootstrap_catalog(
            &self,
            _data_dir: &Path,
            _machine_id: &str,
        ) -> PortResult<Option<lody_app::RemoteCatalogBootstrap>> {
            let attempt = self.bootstrap_calls.fetch_add(1, Ordering::SeqCst);
            if attempt == 0 {
                return Err(PortError::retryable("mock directory network failure", None));
            }
            Ok(Some(lody_app::RemoteCatalogBootstrap {
                user_id: "user-cloud-test".to_string(),
                machine_name: Some("Offline Test Machine".to_string()),
                workspaces: vec![
                    lody_app::RemoteCatalogWorkspace {
                        workspace_id: "ws-cached".to_string(),
                        name: "Cached workspace".to_string(),
                        slug: "cached".to_string(),
                        role: "owner".to_string(),
                    },
                    lody_app::RemoteCatalogWorkspace {
                        workspace_id: "ws-new".to_string(),
                        name: "Recovered workspace".to_string(),
                        slug: "recovered".to_string(),
                        role: "member".to_string(),
                    },
                ],
            }))
        }

        fn start(
            &self,
            ctx: lody_app::RemoteSyncContext,
        ) -> PortResult<Arc<dyn lody_app::RemoteSyncHandle>> {
            self.started_with_cached_workspace.store(
                ctx.bootstrap
                    .workspaces
                    .iter()
                    .any(|workspace| workspace.workspace_id == "ws-cached"),
                Ordering::SeqCst,
            );
            Ok(Arc::new(EmptyRemoteHandle))
        }
    }

    #[cfg(unix)]
    #[test]
    fn read_local_machine_data_plane_config_accepts_ts_omitted_content_mode_and_gates_e2ee() {
        let dir = tempfile::tempdir().expect("tempdir");
        let catalog_path = dir.path().join("workspace-catalog.json");
        let bound_dir = dir.path().join("e2ee/acc-hash/ws-bound");
        fs::create_dir_all(&bound_dir).expect("mkdir bound");
        fs::write(bound_dir.join("binding.json"), "{}").expect("write binding");
        fs::write(dir.path().join("e2ee/controller-index.json"), "{}").expect("write sibling");

        fs::write(
            &catalog_path,
            serde_json::to_vec(&json!({
                "version": 1,
                "identity": { "userId": "user-cloud-1" },
                "machine": { "machineId": "m-1", "machineName": "Mac" },
                "e2ee": { "ws-map": { "genesisHash": "aa".repeat(32) } },
                "workspaces": [
                    { "workspaceId": "ws-ts-plain", "name": "TS Plain", "slug": "ts-plain", "role": "owner", "state": "active" },
                    { "workspaceId": "ws-explicit", "name": "Explicit", "slug": "explicit", "role": "owner", "contentMode": "plaintext", "state": "active" },
                    { "workspaceId": "ws-unknown", "name": "Unknown", "slug": "unknown", "role": "owner", "contentMode": "future_v2", "state": "active" },
                    { "workspaceId": "ws-num", "name": "Num", "slug": "num", "role": "owner", "contentMode": 123, "state": "active" },
                    { "workspaceId": "ws-marker", "name": "Marker", "slug": "marker", "role": "owner", "genesisHash": "bb".repeat(32), "state": "active" },
                    { "workspaceId": "ws-map", "name": "Map", "slug": "map", "role": "owner", "state": "active" },
                    { "workspaceId": "ws-bound", "name": "Bound", "slug": "bound", "role": "owner", "state": "active" }
                ]
            }))
            .expect("encode catalog"),
        )
        .expect("write catalog");

        let cfg = crate::ipc::ipc_helpers::read_local_machine_data_plane_config(
            &catalog_path,
            "m-1",
            "0.121.0",
            "local:fallback",
            "Fallback",
            None,
            false,
            Arc::new(lody_app::VirtualClock::new(1_800_000_000_000)),
            Arc::new(lody_app::SequentialIdGenerator::new(1)),
        );
        let mut keys: Vec<&str> = cfg.workspace_owners.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["ws-explicit", "ws-ts-plain"]);

        // Machine-wide unavailability (.e2ee-invalid, malformed .e2ee, non-object top-level e2ee)
        // keeps explicit plaintext while rejecting omitted cloud rows; workspace-specific evidence
        // still blocks explicit plaintext and cloud IDs spoofing slug="local".
        let bound_spoof = dir.path().join("e2ee/acc-hash/ws-spoof-local");
        fs::create_dir_all(&bound_spoof).expect("mkdir spoof");
        fs::write(bound_spoof.join("binding.json"), "{}").expect("write spoof binding");
        let bound_explicit = dir.path().join("e2ee/acc-hash/ws-explicit-bound");
        fs::create_dir_all(&bound_explicit).expect("mkdir explicit");
        fs::write(bound_explicit.join("binding.json"), "{}").expect("write explicit binding");
        fs::write(
            &catalog_path,
            serde_json::to_vec(&json!({
                "version": 1,
                "identity": { "userId": "user-cloud-1" },
                "machine": { "machineId": "m-1", "machineName": "Mac" },
                "e2ee": [],
                "workspaces": [
                    { "workspaceId": "ws-ts-plain", "role": "owner", "state": "active" },
                    { "workspaceId": "ws-explicit", "role": "owner", "contentMode": "plaintext", "state": "active" },
                    { "workspaceId": "ws-explicit-bound", "role": "owner", "contentMode": "plaintext", "state": "active" },
                    { "workspaceId": "ws-explicit-sidecar", "role": "owner", "contentMode": "plaintext", "state": "active" },
                    { "workspaceId": "ws-spoof-local", "slug": "local", "role": "owner", "state": "active" },
                    { "workspaceId": "ws-enc-str", "role": "owner", "encrypted": "true", "state": "active" }
                ]
            }))
            .expect("encode catalog"),
        )
        .expect("write catalog");
        fs::write(dir.path().join("workspace-catalog.json.e2ee-invalid"), "{}").expect("invalid");
        fs::write(
            dir.path().join("workspace-catalog.json.e2ee"),
            json!({ "workspaces": [{ "workspaceId": "ws-explicit-sidecar" }] }).to_string(),
        )
        .expect("sidecar");

        let cfg_invalid = crate::ipc::ipc_helpers::read_local_machine_data_plane_config(
            &catalog_path,
            "m-1",
            "0.121.0",
            "local:fallback",
            "Fallback",
            None,
            false,
            Arc::new(lody_app::VirtualClock::new(1_800_000_000_000)),
            Arc::new(lody_app::SequentialIdGenerator::new(1)),
        );
        let keys_invalid: Vec<&str> = cfg_invalid
            .workspace_owners
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys_invalid, vec!["ws-explicit"]);

        fs::remove_file(dir.path().join("workspace-catalog.json.e2ee-invalid")).expect("rm");
        fs::write(dir.path().join("workspace-catalog.json.e2ee"), "{bad").expect("bad");
        let cfg_bad_sidecar = crate::ipc::ipc_helpers::read_local_machine_data_plane_config(
            &catalog_path,
            "m-1",
            "0.121.0",
            "local:fallback",
            "Fallback",
            None,
            false,
            Arc::new(lody_app::VirtualClock::new(1_800_000_000_000)),
            Arc::new(lody_app::SequentialIdGenerator::new(1)),
        );
        let keys_bad_sidecar: Vec<&str> = cfg_bad_sidecar
            .workspace_owners
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys_bad_sidecar, vec!["ws-explicit", "ws-explicit-sidecar"]);
    }

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn offline_catalog_failure_keeps_healthz_live_and_refresh_mounts_new_workspace() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        let home_dir = dir.path().join("home");
        fs::create_dir_all(&data_dir).expect("data dir");
        fs::create_dir_all(&home_dir).expect("home dir");
        let catalog_path = data_dir.join("workspace-catalog.json");
        let sessions = json!([{
            "sessionId": "session-cached",
            "workspaceId": "ws-cached",
            "origin": "offline",
            "authorUserId": "user-cloud-test",
            "cachedAt": 10
        }]);
        fs::write(
            &catalog_path,
            serde_json::to_vec(&json!({
                "version": 1,
                "identity": {"userId": "user-cloud-test"},
                "machine": {"machineId": "machine-offline-test", "machineName": "Old Machine"},
                "workspaces": [{
                    "workspaceId": "ws-cached",
                    "name": "Cached workspace",
                    "slug": "cached",
                    "role": "owner",
                    "contentMode": "plaintext",
                    "state": "active",
                    "cachedAt": 10,
                    "machine": {"machineId": "machine-offline-test", "machineName": "Old Machine", "cachedAt": 10}
                }],
                "sessions": sessions
            }))
            .expect("encode cached catalog"),
        )
        .expect("seed cached catalog");

        let (room_changes_tx, mut room_changes_rx) = tokio::sync::watch::channel(String::new());
        let service = Arc::new(OfflineCatalogService {
            ids: Arc::new(lody_app::SequentialIdGenerator::new(1)),
            clock: Arc::new(lody_app::VirtualClock::new(1_800_000_000_000)),
            room_changes: room_changes_tx,
        });
        let bridge = Arc::new(OfflineRecoveringBridge {
            bootstrap_calls: std::sync::atomic::AtomicUsize::new(0),
            started_with_cached_workspace: std::sync::atomic::AtomicBool::new(false),
        });
        let entry_scope = EntryTaskScope::new();
        let cancel = entry_scope.cancel.clone();
        let data_dir_for_server = data_dir.clone();
        let home_dir_for_server = home_dir.clone();
        let service_for_server = Arc::clone(&service);
        let bridge_for_server = Arc::clone(&bridge);
        let serve_task = tokio::spawn(async move {
            let my_pid = std::process::id();
            let mut cleanup = DaemonCleanupState::new(
                &data_dir_for_server,
                my_pid,
                Arc::clone(&service_for_server) as Arc<dyn ApplicationService>,
            );
            let result = serve_local_daemon_inner(
                &data_dir_for_server,
                &home_dir_for_server,
                "offline-test",
                "0.1.0",
                false,
                service_for_server,
                Some(Arc::new(EmptyCatalogSyncPort)),
                Some(bridge_for_server),
                my_pid,
                Duration::from_secs(1),
                false,
                None,
                false,
                None,
                None,
                None,
                None,
                &entry_scope,
                &mut cleanup,
            )
            .await;
            cleanup.shutdown(entry_scope, Duration::from_secs(5)).await;
            result
        });

        tokio::time::timeout(Duration::from_secs(5), async {
            while DaemonRunMetadata::read(&data_dir).is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("daemon run metadata should be published after offline bootstrap failure");
        assert!(bridge.started_with_cached_workspace.load(Ordering::SeqCst));
        let metadata = DaemonRunMetadata::read(&data_dir).expect("daemon metadata");
        let probe = PathBuf::from(metadata.socket_path.clone());
        let token = metadata.token.expect("probe token");
        let (health, state) = tokio::task::spawn_blocking(move || {
            (
                send_unix_http(&probe, "GET", "/healthz", Some(&token), None),
                send_unix_http(&probe, "GET", "/state", Some(&token), None),
            )
        })
        .await
        .expect("probe client task");
        let (status, body) = health.expect("healthz request");
        assert_eq!(status, 200, "healthz must remain available offline: {body}");
        let (status, body) = state.expect("state request");
        assert_eq!(
            status, 200,
            "an unavailable mount query must not take down the probe"
        );
        let snapshot: Value = serde_json::from_str(&body).unwrap();
        assert!(snapshot["mountedWorkspaces"].is_null());
        assert_eq!(
            snapshot["issues"][0]["code"],
            "workspace_mount_count_unavailable"
        );

        tokio::time::advance(REMOTE_CATALOG_REFRESH_INTERVAL).await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if room_changes_rx.borrow_and_update().as_str() == "ws-new" {
                    break;
                }
                room_changes_rx
                    .changed()
                    .await
                    .expect("workspace notification");
            }
        })
        .await
        .expect("background refresh should notify newly mounted workspace");
        let refreshed: Value =
            serde_json::from_slice(&fs::read(&catalog_path).expect("read refreshed catalog"))
                .expect("parse refreshed catalog");
        assert!(
            refreshed["workspaces"]
                .as_array()
                .unwrap()
                .iter()
                .any(|workspace| {
                    workspace["workspaceId"] == "ws-new" && workspace["state"] == "active"
                })
        );
        assert_eq!(refreshed["sessions"], sessions);

        cancel.cancel();
        serve_task.await.expect("daemon join").expect("daemon stop");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn session_control_history_read_emits_page_turns_and_cursor_pagination() {
        use lody_app::{
            ClockPort, HistoryBlock, HistoryTurnRecord, IdGeneratorPort, SequentialIdGenerator,
            TurnId, TurnTerminalOutcome, VirtualClock,
        };
        use std::os::unix::fs::MetadataExt;

        struct HistoryFallbackService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
            turns: Vec<HistoryTurnRecord>,
        }

        impl ApplicationService for HistoryFallbackService {
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                _cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "unused test command",
                ))
            }

            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                query: AppQuery,
            ) -> PortResult<AppResponse> {
                match query {
                    AppQuery::GetSessionHistory { .. } => Ok(AppResponse::SessionHistory {
                        turns: self.turns.clone(),
                    }),
                    _ => Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "unused test query",
                    )),
                }
            }

            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }

            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("run").join("h.sock");
        ensure_private_dir_entry(sock_path.parent().expect("parent")).expect("0700 dir");
        let listener = tokio::net::UnixListener::bind(&sock_path).expect("bind uds");
        fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).expect("0600 sock");
        let owner_uid = fs::metadata(&sock_path).expect("stat sock").uid();

        let svc = Arc::new(HistoryFallbackService {
            ids: Arc::new(SequentialIdGenerator::new(1)),
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
            turns: vec![
                HistoryTurnRecord {
                    turn_id: TurnId("t-1".to_string()),
                    author_user_id: None,
                    user_prompt: "first".to_string(),
                    assistant_blocks: vec![HistoryBlock::Text {
                        text: "reply 1".to_string(),
                    }],
                    outcome: Some(TurnTerminalOutcome::Finished),
                },
                HistoryTurnRecord {
                    turn_id: TurnId("t-2".to_string()),
                    author_user_id: None,
                    user_prompt: "second".to_string(),
                    assistant_blocks: vec![HistoryBlock::Text {
                        text: "reply 2".to_string(),
                    }],
                    outcome: Some(TurnTerminalOutcome::Finished),
                },
            ],
        });
        let shutdown = CancellationToken::new();
        let tracker = TaskTracker::new();
        let token = "tok-history-ipc".to_string();
        let shared = Arc::new(ServerState {
            service: Arc::clone(&svc) as Arc<dyn ApplicationService>,
            mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(
                Arc::clone(&svc) as Arc<dyn ApplicationService>,
                "0.1.0",
            )),
            data_plane: None,
            machine_id: "m-local".to_string(),
            local_user_id: Arc::new(parking_lot::RwLock::new("u-local".to_string())),
            data_dir: dir.path().to_path_buf(),
            home_dir: dir.path().to_string_lossy().into_owned(),
            version: "0.1.0".to_string(),
            token: token.clone(),
            supervisor: None,
            shutdown: shutdown.clone(),
            task_tracker: tracker.clone(),
        });

        let server_shutdown = shutdown.clone();
        let server_task = tokio::spawn(async move {
            axum::serve(
                PeerCredUnixListener {
                    inner: listener,
                    owner_uid,
                },
                build_control_router(shared),
            )
            .with_graceful_shutdown(async move {
                server_shutdown.cancelled().await;
            })
            .await
            .expect("serve control");
        });

        let sock_for_req = sock_path.clone();
        let tok_for_req = token.clone();
        let (status, resp_body) = tokio::task::spawn_blocking(move || {
            send_unix_http(
                &sock_for_req,
                "POST",
                "/session-control",
                Some(&tok_for_req),
                Some(&json!({
                    "type": "session/history-read",
                    "machineId": "m-local",
                    "workspaceId": "local",
                    "sessionId": "sess-h",
                    "query": {
                        "kind": "readLatestPage",
                        "limit": 2,
                        "withCheckpoint": true,
                        "cursorAddressed": true,
                    },
                })),
            )
        })
        .await
        .expect("join client")
        .expect("send request");
        assert_eq!(status, 200, "body: {resp_body}");
        let envelope: Value = serde_json::from_str(&resp_body).expect("parse read response");
        assert_eq!(envelope["ok"], true);
        let page_resp = &envelope["responses"][0];
        assert_eq!(page_resp["type"], "session/history-read_response");
        assert_eq!(page_resp["success"], true);
        assert_eq!(page_resp["historyRevision"], 4);
        assert_eq!(page_resp["historyCount"], 4);
        let cp4 = page_resp["result"]["checkpoint"]
            .as_str()
            .expect("checkpoint")
            .to_string();
        assert!(
            cp4.starts_with("gen:") && cp4.ends_with(":rev:4"),
            "expected generation-scoped rev:4 checkpoint, got {cp4}"
        );
        assert_eq!(page_resp["result"]["hasMoreOlder"], true);

        // Same-generation fallback readChanges stays ready; legacy/foreign generation resets.
        for (req_cp, expected_state) in [
            (cp4.as_str(), "ready"),
            ("rev:4", "reset"),
            ("gen:foreign-gen:rev:4", "reset"),
        ] {
            let sock_req = sock_path.clone();
            let tok_req = token.clone();
            let cp_owned = req_cp.to_string();
            let (ch_status, ch_body) = tokio::task::spawn_blocking(move || {
                send_unix_http(
                    &sock_req,
                    "POST",
                    "/session-control",
                    Some(&tok_req),
                    Some(&json!({
                        "type": "session/history-read",
                        "machineId": "m-local",
                        "workspaceId": "local",
                        "sessionId": "sess-h",
                        "query": {
                            "kind": "readChanges",
                            "checkpoint": cp_owned,
                        },
                    })),
                )
            })
            .await
            .expect("join changes client")
            .expect("send changes request");
            assert_eq!(ch_status, 200, "body: {ch_body}");
            let ch_env: Value = serde_json::from_str(&ch_body).expect("parse changes response");
            let ch_resp = &ch_env["responses"][0];
            assert_eq!(ch_resp["success"], true);
            assert_eq!(ch_resp["result"]["state"], expected_state);
            assert_eq!(ch_resp["result"]["checkpoint"], cp4);
        }
        assert!(page_resp["result"].get("startPosition").is_none());
        assert!(page_resp["result"].get("totalCount").is_none());
        assert_eq!(
            page_resp["result"]["rows"].as_array().expect("rows").len(),
            2
        );
        let cursor = page_resp["result"]["cursor"]
            .as_str()
            .expect("older cursor")
            .to_string();
        let page_turns = page_resp["pageTurns"].as_array().expect("pageTurns");
        assert_eq!(page_turns.len(), 2);
        assert_eq!(page_turns[0]["id"], "t-2");
        assert_eq!(page_turns[1]["id"], "assistant:t-2");

        let sock_for_older = sock_path.clone();
        let tok_for_older = token.clone();
        let (older_status, older_body) = tokio::task::spawn_blocking(move || {
            send_unix_http(
                &sock_for_older,
                "POST",
                "/session-control",
                Some(&tok_for_older),
                Some(&json!({
                    "type": "session/history-read",
                    "machineId": "m-local",
                    "workspaceId": "local",
                    "sessionId": "sess-h",
                    "query": {
                        "kind": "readOlderPage",
                        "cursor": cursor,
                        "limit": 2,
                        "withCheckpoint": true,
                        "cursorAddressed": true,
                    },
                })),
            )
        })
        .await
        .expect("join older client")
        .expect("send older request");
        assert_eq!(older_status, 200, "body: {older_body}");
        let older_env: Value = serde_json::from_str(&older_body).expect("parse older response");
        let older_resp = &older_env["responses"][0];
        assert_eq!(older_resp["success"], true);
        assert_eq!(older_resp["result"]["hasMoreOlder"], false);
        assert_eq!(older_resp["result"]["cursor"], Value::Null);
        assert_eq!(older_resp["pageTurns"][0]["id"], "t-1");
        assert_eq!(older_resp["pageTurns"][1]["id"], "assistant:t-1");

        shutdown.cancel();
        tracker.close();
        server_task.await.expect("server join");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn d04_machine_rpc_and_ipc_cancel_propagate_target_fields_and_pause_inbox() {
        use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};
        use std::os::unix::fs::MetadataExt;

        #[derive(Debug, Clone, PartialEq, Eq)]
        struct RecordedCancel {
            session_id: String,
            turn_id: Option<String>,
            subagent_task_id: Option<String>,
            cancel_id: Option<String>,
            pause_inbox: bool,
        }

        struct RecordingCancelService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
            cancels: parking_lot::Mutex<Vec<RecordedCancel>>,
            fail_conflict: std::sync::atomic::AtomicBool,
        }

        impl ApplicationService for RecordingCancelService {
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                match cmd {
                    AppCommand::CancelSession {
                        session_id,
                        turn_id,
                        subagent_task_id,
                        cancel_id,
                        pause_inbox,
                        ..
                    } => {
                        self.cancels.lock().push(RecordedCancel {
                            session_id: session_id.0.clone(),
                            turn_id: turn_id.map(|t| t.0),
                            subagent_task_id,
                            cancel_id,
                            pause_inbox,
                        });
                        if self.fail_conflict.load(std::sync::atomic::Ordering::SeqCst) {
                            return Err(PortError::new(
                                PortErrorKind::Conflict,
                                "The parent turn is no longer active.",
                            ));
                        }
                        Ok(AppResponse::SessionCancelled {
                            session_id,
                            applied: true,
                        })
                    }
                    _ => Err(PortError::new(PortErrorKind::Unavailable, "unused")),
                }
            }

            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                _query: AppQuery,
            ) -> PortResult<AppResponse> {
                Ok(AppResponse::TerminalAck)
            }

            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }

            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }
        }

        let svc = Arc::new(RecordingCancelService {
            ids: Arc::new(SequentialIdGenerator::new(1)),
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
            cancels: parking_lot::Mutex::new(Vec::new()),
            fail_conflict: std::sync::atomic::AtomicBool::new(false),
        });
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: Some(1),
            account_id: None,
        };
        let app_svc = Arc::clone(&svc) as Arc<dyn ApplicationService>;

        // 1. machine-rpc (`dispatch_machine_rpc_value`) cases:
        let rpc_res_1 = crate::host::dispatch_machine_rpc_value(
            Arc::clone(&app_svc),
            "m-local",
            caller.clone(),
            lody_app::WorkspaceId("ws-d04".to_string()),
            "session/cancel",
            None,
            &json!({
                "sessionId": "s-1",
                "turnId": "turn-a",
                "subagentTaskId": "sub-1",
                "cancelId": "cid-1"
            }),
        )
        .await
        .expect("rpc cancel 1");
        assert_eq!(
            rpc_res_1,
            json!({
                "type": "session/cancel_response",
                "sessionId": "s-1",
                "success": true
            })
        );

        let _ = crate::host::dispatch_machine_rpc_value(
            Arc::clone(&app_svc),
            "m-local",
            caller.clone(),
            lody_app::WorkspaceId("ws-d04".to_string()),
            "session/cancel",
            None,
            &json!({ "sessionId": "s-1", "turnId": "turn-a" }),
        )
        .await
        .expect("rpc cancel legacy no cancelId");

        let _ = crate::host::dispatch_machine_rpc_value(
            Arc::clone(&app_svc),
            "m-local",
            caller,
            lody_app::WorkspaceId("ws-d04".to_string()),
            "session/cancel",
            None,
            &json!({ "sessionId": "s-1", "cancelId": "cid-2", "pauseInbox": false }),
        )
        .await
        .expect("rpc cancel pauseInbox false");

        // 2. HTTP `/session-control` UDS server cases:
        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("run").join("d04.sock");
        ensure_private_dir_entry(sock_path.parent().expect("parent")).expect("0700 dir");
        let listener = tokio::net::UnixListener::bind(&sock_path).expect("bind uds");
        fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).expect("0600 sock");
        let owner_uid = fs::metadata(&sock_path).expect("stat sock").uid();

        let shutdown = CancellationToken::new();
        let tracker = TaskTracker::new();
        let token = "tok-d04".to_string();
        let shared = Arc::new(ServerState {
            service: Arc::clone(&app_svc),
            mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(
                Arc::clone(&app_svc),
                "0.1.0",
            )),
            data_plane: None,
            machine_id: "m-local".to_string(),
            local_user_id: Arc::new(parking_lot::RwLock::new("u-local".to_string())),
            data_dir: dir.path().to_path_buf(),
            home_dir: dir.path().to_string_lossy().into_owned(),
            version: "0.1.0".to_string(),
            token: token.clone(),
            supervisor: None,
            shutdown: shutdown.clone(),
            task_tracker: tracker.clone(),
        });
        let server_shutdown = shutdown.clone();
        let server_task = tokio::spawn(async move {
            axum::serve(
                PeerCredUnixListener {
                    inner: listener,
                    owner_uid,
                },
                build_control_router(shared),
            )
            .with_graceful_shutdown(async move {
                server_shutdown.cancelled().await;
            })
            .await
            .expect("serve control");
        });

        let send_ctrl = |payload: Value| {
            let sock = sock_path.clone();
            let tok = token.clone();
            tokio::task::spawn_blocking(move || {
                send_unix_http(
                    &sock,
                    "POST",
                    "/session-control",
                    Some(&tok),
                    Some(&payload),
                )
            })
        };

        let (st_empty, body_empty) = send_ctrl(json!({
            "type": "session/cancel",
            "workspaceId": "ws-d04",
            "sessionId": "   "
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(st_empty, 400);
        let parsed_empty: Value = serde_json::from_str(&body_empty).unwrap();
        assert!(
            parsed_empty["error"].as_str().is_some()
                || parsed_empty["error"]["message"].as_str().is_some(),
            "empty sessionId must return error payload: {body_empty}"
        );

        let (st_ok, body_ok) = send_ctrl(json!({
            "type": "session/cancel",
            "workspaceId": "ws-d04",
            "sessionId": "s-1",
            "turnId": "assistant-turn-b",
            "pauseInbox": true
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(st_ok, 200);
        let ok_json: Value = serde_json::from_str(&body_ok).unwrap();
        assert_eq!(ok_json["ok"], true);
        assert_eq!(ok_json["responses"][0]["type"], "session/cancel_response");
        assert_eq!(ok_json["responses"][0]["success"], true);

        svc.fail_conflict
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let (st_sub, body_sub) = send_ctrl(json!({
            "type": "session/cancel",
            "workspaceId": "ws-d04",
            "sessionId": "s-1",
            "turnId": "turn-stale",
            "subagentTaskId": "sub-9"
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(st_sub, 200);
        let sub_json: Value = serde_json::from_str(&body_sub).unwrap();
        assert_eq!(sub_json["ok"], true);
        assert_eq!(sub_json["responses"][0]["type"], "session/cancel_response");
        assert_eq!(sub_json["responses"][0]["success"], false);
        assert_eq!(
            sub_json["responses"][0]["error"],
            "The parent turn is no longer active."
        );

        shutdown.cancel();
        server_task.await.expect("server join");

        let recorded = svc.cancels.lock().clone();
        assert_eq!(
            recorded,
            vec![
                RecordedCancel {
                    session_id: "s-1".into(),
                    turn_id: Some("turn-a".into()),
                    subagent_task_id: Some("sub-1".into()),
                    cancel_id: Some("cid-1".into()),
                    pause_inbox: true,
                },
                RecordedCancel {
                    session_id: "s-1".into(),
                    turn_id: Some("turn-a".into()),
                    subagent_task_id: None,
                    cancel_id: None,
                    pause_inbox: false,
                },
                RecordedCancel {
                    session_id: "s-1".into(),
                    turn_id: None,
                    subagent_task_id: None,
                    cancel_id: Some("cid-2".into()),
                    pause_inbox: false,
                },
                RecordedCancel {
                    session_id: "s-1".into(),
                    turn_id: Some("assistant-turn-b".into()),
                    subagent_task_id: None,
                    cancel_id: None,
                    pause_inbox: true,
                },
                RecordedCancel {
                    session_id: "s-1".into(),
                    turn_id: Some("turn-stale".into()),
                    subagent_task_id: Some("sub-9".into()),
                    cancel_id: None,
                    pause_inbox: false,
                },
            ]
        );
    }

    #[tokio::test]
    async fn machine_rpc_session_call_tool_uses_live_login_over_stale_registration_owner() {
        use lody_app::{
            AppCommand, AppQuery, AppResponse, ApplicationService, MachineId,
            McpSessionReadOutcome, PortError, PortErrorKind, PortResult, SessionId,
            SessionToolAccountBinding, SessionToolInvocationContext, TurnId, UserId,
            VerifiedPrincipal, WorkspaceId,
        };
        use parking_lot::Mutex;

        struct SwitchAccountRpcService {
            binding: Mutex<SessionToolAccountBinding>,
            active_turn_user: Mutex<String>,
            reported_candidates: Mutex<Vec<String>>,
        }

        impl ApplicationService for SwitchAccountRpcService {
            fn resolve_session_tool_account_binding(
                &self,
                _workspace_id: &WorkspaceId,
            ) -> PortResult<SessionToolAccountBinding> {
                Ok(self.binding.lock().clone())
            }

            fn resolve_session_tool_invocation_context(
                &self,
                caller: &VerifiedPrincipal,
                workspace_id: &WorkspaceId,
                session_id: &SessionId,
            ) -> PortResult<SessionToolInvocationContext> {
                let caller_uid = match caller {
                    VerifiedPrincipal::LocalHost { account_id, .. } => account_id
                        .as_ref()
                        .map(|u| u.0.trim().to_string())
                        .filter(|u| !u.is_empty()),
                    _ => None,
                }
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Unauthorized,
                        "Session tool requires an established daemon account",
                    )
                })?;
                let active_uid = self.active_turn_user.lock().clone();
                if caller_uid != active_uid {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Session tool caller does not match active Turn user",
                    ));
                }
                Ok(SessionToolInvocationContext {
                    workspace_id: workspace_id.clone(),
                    session_id: session_id.clone(),
                    machine_id: MachineId("m-switch".to_string()),
                    turn_id: Some(TurnId("t-switch".to_string())),
                    requester_user_id: UserId(active_uid),
                    workdir: None,
                    fallback_workdir: PathBuf::from("."),
                })
            }

            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                query: AppQuery,
            ) -> PortResult<AppResponse> {
                match query {
                    AppQuery::McpGetSessionStatuses { session_ids, .. } => {
                        let items: Vec<Value> = session_ids
                            .into_iter()
                            .map(|sid| {
                                json!({
                                    "sessionId": sid,
                                    "ok": true,
                                    "value": { "execution": { "executionState": "busy" } }
                                })
                            })
                            .collect();
                        Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
                            payload: json!({ "items": items }),
                        }))
                    }
                    _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
                }
            }

            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                match cmd {
                    AppCommand::ReportPreviewCandidate { candidate, .. } => {
                        self.reported_candidates
                            .lock()
                            .push(format!("{}:{}", candidate.session_id.0, candidate.port));
                        Ok(AppResponse::PreviewCandidateReported(candidate))
                    }
                    _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
                }
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(
            dir.path().join("workspace-catalog.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "identity": { "userId": "user-A-old-owner" },
                "machine": { "machineId": "m-switch", "machineName": "host" },
                "workspaces": [{
                    "workspaceId": "ws-1",
                    "name": "WS",
                    "slug": "ws",
                    "role": "owner",
                    "contentMode": "plaintext",
                    "state": "active"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            dir.path().join("credentials.json"),
            serde_json::to_vec(&json!({
                "token": "tok-b",
                "user": { "id": "user-B-current" }
            }))
            .unwrap(),
        )
        .unwrap();
        // `credentials.json` current user wins over stale `workspace-catalog.json` registration owner.
        assert_eq!(
            cached_or_credential_user_id(dir.path()).as_deref(),
            Some("user-B-current")
        );

        let sock_path = dir.path().join("run").join("switch.sock");
        ensure_private_dir_entry(sock_path.parent().expect("parent")).expect("0700 dir");
        let listener = tokio::net::UnixListener::bind(&sock_path).expect("bind uds");
        fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).expect("0600 sock");
        let owner_uid = fs::metadata(&sock_path).expect("stat sock").uid();

        let svc = Arc::new(SwitchAccountRpcService {
            binding: Mutex::new(SessionToolAccountBinding::Authenticated(UserId(
                "user-B-current".to_string(),
            ))),
            active_turn_user: Mutex::new("user-B-current".to_string()),
            reported_candidates: Mutex::new(Vec::new()),
        });
        let app_svc: Arc<dyn ApplicationService> = Arc::clone(&svc) as Arc<dyn ApplicationService>;
        let shutdown = CancellationToken::new();
        let tracker = TaskTracker::new();
        let token = "tok-switch".to_string();
        let shared = Arc::new(ServerState {
            service: Arc::clone(&app_svc),
            mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(app_svc, "0.1.0")),
            data_plane: None,
            machine_id: "m-switch".to_string(),
            // Simulate stale registration.owner_user_id on ServerState.
            local_user_id: Arc::new(parking_lot::RwLock::new("user-A-old-owner".to_string())),
            data_dir: dir.path().to_path_buf(),
            home_dir: dir.path().to_string_lossy().into_owned(),
            version: "0.1.0".to_string(),
            token: token.clone(),
            supervisor: None,
            shutdown: shutdown.clone(),
            task_tracker: tracker,
        });
        let server_shutdown = shutdown.clone();
        let server_task = tokio::spawn(async move {
            axum::serve(
                PeerCredUnixListener {
                    inner: listener,
                    owner_uid,
                },
                build_control_router(shared),
            )
            .with_graceful_shutdown(async move {
                server_shutdown.cancelled().await;
            })
            .await
            .expect("serve control");
        });

        let call_rpc = |name: &str, args: Value| {
            let sock = sock_path.clone();
            let tok = token.clone();
            let name = name.to_string();
            tokio::task::spawn_blocking(move || {
                send_unix_http(
                    &sock,
                    "POST",
                    "/machine-rpc",
                    Some(&tok),
                    Some(&json!({
                        "method": "session/call-tool",
                        "machineId": "m-switch",
                        "workspaceId": "ws-1",
                        "ownerSessionId": "s-switch",
                        "params": {
                            "sessionId": "s-switch",
                            "name": name,
                            "arguments": args
                        }
                    })),
                )
            })
        };

        // 1. Logged in as B: Turn driven by B succeeds even though `local_user_id` holds stale owner A.
        let (ok_code, ok_body) = call_rpc(
            "lody_session_status_many",
            json!({ "sessionIds": ["s-switch"] }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(ok_code, 200, "{ok_body}");

        // 2. Logged in as B: Turn driven by stale owner A must be rejected with zero tool side effects.
        *svc.active_turn_user.lock() = "user-A-old-owner".to_string();
        let (forbid_code, forbid_body) = call_rpc(
            "lody_report_preview_candidate",
            json!({ "targetUrl": "http://127.0.0.1:4321", "label": "stale-owner-turn" }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(forbid_code, 403, "{forbid_body}");
        assert!(svc.reported_candidates.lock().is_empty());

        // 3. Connected but unauthenticated: fails closed with 401, never falling back to stale `local_user_id` A.
        *svc.binding.lock() = SessionToolAccountBinding::Unauthenticated;
        let (unauth_code, unauth_body) = call_rpc(
            "lody_report_preview_candidate",
            json!({ "targetUrl": "http://127.0.0.1:4321", "label": "unauth-turn" }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(unauth_code, 401, "{unauth_body}");
        assert!(svc.reported_candidates.lock().is_empty());

        shutdown.cancel();
        server_task.await.expect("server join");
    }

    #[tokio::test]
    async fn schedule_control_http_routes_mutations_and_rejects_unsupported_actions() {
        use axum::http::{HeaderMap, HeaderValue};
        use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};

        struct RecordingScheduleService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
            recorded: parking_lot::Mutex<Vec<String>>,
            unavailable_create: parking_lot::Mutex<bool>,
        }

        impl ApplicationService for RecordingScheduleService {
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                match cmd {
                    AppCommand::CreateSchedule {
                        schedule_id,
                        invoking_session_id,
                        ..
                    } => {
                        if invoking_session_id.is_some() {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "Schedule enablement requires a human action",
                            ));
                        }
                        if *self.unavailable_create.lock() {
                            return Err(PortError::new(
                                PortErrorKind::Unavailable,
                                "creating TS schedules is unavailable until local TS schedule execution is supported",
                            ));
                        }
                        self.recorded.lock().push(format!("create:{schedule_id}"));
                        Ok(AppResponse::ScheduleMutated { schedule_id })
                    }
                    AppCommand::EditSchedule {
                        schedule_id,
                        invoking_session_id,
                        ..
                    } => {
                        if invoking_session_id.is_some() {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "Schedule enablement requires a human action",
                            ));
                        }
                        self.recorded.lock().push(format!("edit:{schedule_id}"));
                        Ok(AppResponse::ScheduleMutated { schedule_id })
                    }
                    AppCommand::ResumeSchedule {
                        schedule_id,
                        invoking_session_id,
                        ..
                    } => {
                        if invoking_session_id.is_some() {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "Schedule enablement requires a human action",
                            ));
                        }
                        self.recorded.lock().push(format!("resume:{schedule_id}"));
                        Ok(AppResponse::ScheduleMutated { schedule_id })
                    }
                    AppCommand::DeleteSchedule {
                        schedule_id,
                        invoking_session_id,
                        ..
                    } => {
                        if invoking_session_id.is_some() {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "Schedule enablement requires a human action",
                            ));
                        }
                        self.recorded.lock().push(format!("delete:{schedule_id}"));
                        Ok(AppResponse::ScheduleMutated { schedule_id })
                    }
                    AppCommand::RunSchedule {
                        schedule_id,
                        invoking_session_id,
                        ..
                    } => {
                        if invoking_session_id.is_some() {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "Schedule enablement requires a human action",
                            ));
                        }
                        self.recorded.lock().push(format!("run:{schedule_id}"));
                        Ok(AppResponse::ScheduleMutated { schedule_id })
                    }
                    _ => Err(PortError::new(PortErrorKind::InvalidInput, "unexpected")),
                }
            }

            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                _query: AppQuery,
            ) -> PortResult<AppResponse> {
                Err(PortError::new(PortErrorKind::InvalidInput, "unexpected"))
            }

            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }

            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let svc_concrete = Arc::new(RecordingScheduleService {
            ids: Arc::new(SequentialIdGenerator::new(1)),
            clock: Arc::new(VirtualClock::new(1_700_000_000_000)),
            recorded: parking_lot::Mutex::new(Vec::new()),
            unavailable_create: parking_lot::Mutex::new(false),
        });
        let svc: Arc<dyn ApplicationService> = Arc::clone(&svc_concrete) as _;
        let state = Arc::new(ServerState {
            service: Arc::clone(&svc),
            mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(
                Arc::clone(&svc),
                "0.1.0",
            )),
            data_plane: None,
            machine_id: "m-sched-http".to_string(),
            local_user_id: Arc::new(parking_lot::RwLock::new("u-local".to_string())),
            data_dir: dir.path().to_path_buf(),
            home_dir: dir.path().to_string_lossy().into_owned(),
            version: "0.1.0".to_string(),
            token: "tok-sched".to_string(),
            supervisor: None,
            shutdown: CancellationToken::new(),
            task_tracker: TaskTracker::new(),
        });

        let post = |body: Value| {
            let state = Arc::clone(&state);
            async move {
                let mut headers = HeaderMap::new();
                headers.insert(IPC_TOKEN_HEADER, HeaderValue::from_static("tok-sched"));
                let resp =
                    crate::controls_ipc::handle_schedule_control(State(state), headers, Json(body))
                        .await
                        .into_response();
                let status = resp.status();
                let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
                    .await
                    .unwrap();
                (status, serde_json::from_slice::<Value>(&bytes).unwrap())
            }
        };

        // Missing draft or missing requestId on `run` -> 400.
        let (st_missing, j_missing) = post(json!({
            "machineId": "m-sched-http",
            "workspaceId": "ws-1",
            "command": { "action": "create", "scheduleId": "s1", "requestId": "r1" }
        }))
        .await;
        assert_eq!(st_missing, StatusCode::BAD_REQUEST);
        assert_eq!(j_missing["ok"], false);

        let (st_run_missing, j_run_missing) = post(json!({
            "machineId": "m-sched-http",
            "workspaceId": "ws-1",
            "command": { "action": "run", "scheduleId": "s1" }
        }))
        .await;
        assert_eq!(st_run_missing, StatusCode::BAD_REQUEST);
        assert_eq!(j_run_missing["ok"], false);

        // Agent session context (`requesterSessionId`) rejects mutations with `ok: false`.
        for cmd in [
            json!({ "action": "create", "scheduleId": "s1", "requestId": "r1", "draft": {} }),
            json!({ "action": "edit", "scheduleId": "s1", "requestId": "r2", "draft": {} }),
            json!({ "action": "resume", "scheduleId": "s1", "requestId": "r3" }),
            json!({ "action": "delete", "scheduleId": "s1" }),
            json!({ "action": "run", "scheduleId": "s1", "requestId": "r4" }),
        ] {
            let (st, j) = post(json!({
                "machineId": "m-sched-http",
                "workspaceId": "ws-1",
                "requesterSessionId": "sess-agent",
                "command": cmd
            }))
            .await;
            assert_eq!(st, StatusCode::OK);
            assert_eq!(j["ok"], false);
            assert_eq!(j["error"], "Schedule enablement requires a human action");
        }
        assert!(svc_concrete.recorded.lock().is_empty());

        // Human mutations return `{ ok: true, result: { ok: true, scheduleId } }`.
        for cmd in [
            json!({ "action": "create", "scheduleId": "s1", "requestId": "r1", "draft": {} }),
            json!({ "action": "edit", "scheduleId": "s1", "requestId": "r2", "draft": {} }),
            json!({ "action": "resume", "scheduleId": "s1", "requestId": "r3" }),
            json!({ "action": "delete", "scheduleId": "s1" }),
            json!({ "action": "run", "scheduleId": "s1", "requestId": "r4" }),
        ] {
            let (st, j) = post(json!({
                "machineId": "m-sched-http",
                "workspaceId": "ws-1",
                "command": cmd
            }))
            .await;
            assert_eq!(st, StatusCode::OK);
            assert_eq!(
                j,
                json!({ "ok": true, "result": { "ok": true, "scheduleId": "s1" } })
            );
        }
        assert_eq!(
            *svc_concrete.recorded.lock(),
            vec!["create:s1", "edit:s1", "resume:s1", "delete:s1", "run:s1"]
        );

        // Unavailable local TS schedule creation returns HTTP 200 `{ ok: false, error }`.
        *svc_concrete.unavailable_create.lock() = true;
        let (st_unavail, j_unavail) = post(json!({
            "machineId": "m-sched-http",
            "workspaceId": "ws-1",
            "command": { "action": "create", "scheduleId": "s2", "requestId": "r4", "draft": {} }
        }))
        .await;
        assert_eq!(st_unavail, StatusCode::OK);
        assert_eq!(j_unavail["ok"], false);
        assert!(
            j_unavail["error"]
                .as_str()
                .unwrap_or("")
                .contains("unavailable until local TS schedule execution is supported")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bounded_shutdown_budget_aborts_stalled_http_connections_and_cleans_up() {
        use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};
        use tokio::io::AsyncWriteExt;

        struct MinimalShutdownService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
        }

        impl ApplicationService for MinimalShutdownService {
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                _cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                Ok(AppResponse::TerminalAck)
            }

            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                query: AppQuery,
            ) -> PortResult<AppResponse> {
                match query {
                    AppQuery::MachineIdentity => Ok(AppResponse::MachineIdentity {
                        machine_id: lody_ports::MachineId("m-shutdown-budget".to_string()),
                    }),
                    AppQuery::ListAttachedWorkspaces => Ok(AppResponse::AttachedWorkspacesListed {
                        workspaces: Vec::new(),
                    }),
                    AppQuery::ListTerminals { session_id } => Ok(AppResponse::TerminalsListed {
                        session_id,
                        terminals: Vec::new(),
                    }),
                    _ => Ok(AppResponse::TerminalAck),
                }
            }

            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }

            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        let home_dir = dir.path().join("home");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        fs::create_dir_all(&home_dir).expect("mkdir home");
        let svc: Arc<dyn ApplicationService> = Arc::new(MinimalShutdownService {
            ids: Arc::new(SequentialIdGenerator::new(1)),
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
        });

        let external_shutdown = CancellationToken::new();
        let data_dir_srv = data_dir.clone();
        let home_dir_srv = home_dir.clone();
        let ext_srv = external_shutdown.clone();
        let serve_task = tokio::spawn(async move {
            serve_local_daemon(
                &data_dir_srv,
                &home_dir_srv,
                "lody-oss",
                "0.1.0",
                false,
                svc,
                None,
                None,
                LocalDaemonOptions {
                    exit_on_stdin_eof: false,
                    shutdown_budget: Some(Duration::from_millis(300)),
                    external_shutdown: Some(ext_srv),
                    ..Default::default()
                },
            )
            .await
        });

        let meta = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(m) = DaemonRunMetadata::read(&data_dir) {
                    return m;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("daemon metadata published");
        assert!(
            meta.terminal_socket_path.is_some(),
            "daemon.json must publish terminalSocketPath"
        );

        // Hold an incomplete HTTP/1.1 connection open against the control socket so
        // axum's graceful shutdown would hang forever without the bounded budget.
        let mut stalled_conn = tokio::net::UnixStream::connect(&meta.control_socket_path)
            .await
            .expect("connect control uds");
        stalled_conn
            .write_all(b"POST /session-control HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1024\r\n\r\n")
            .await
            .expect("write partial request");

        external_shutdown.cancel();

        let result = tokio::time::timeout(Duration::from_secs(2), serve_task)
            .await
            .expect("daemon shutdown must finish within bounded budget despite stalled HTTP client")
            .expect("serve task join");
        result.expect("daemon exits cleanly");
        drop(stalled_conn);

        assert!(
            !DaemonRunMetadata::file_path(&data_dir).exists(),
            "daemon.json must be removed on bounded shutdown"
        );
        assert!(
            !Path::new(&meta.control_socket_path).exists(),
            "control socket must be removed on bounded shutdown"
        );
        assert!(
            !Path::new(meta.terminal_socket_path.as_deref().expect("term path")).exists(),
            "terminal socket must be removed on bounded shutdown"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn long_path_daemon_publishes_working_terminal_socket_in_daemon_json() {
        use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        struct TerminalListService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
            sinks: parking_lot::Mutex<BTreeMap<u64, Arc<dyn lody_app::TerminalEventSink>>>,
        }

        impl ApplicationService for TerminalListService {
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                _cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                Ok(AppResponse::TerminalAck)
            }

            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                query: AppQuery,
            ) -> PortResult<AppResponse> {
                match query {
                    AppQuery::MachineIdentity => Ok(AppResponse::MachineIdentity {
                        machine_id: lody_ports::MachineId("m-long-term".to_string()),
                    }),
                    AppQuery::ListAttachedWorkspaces => Ok(AppResponse::AttachedWorkspacesListed {
                        workspaces: Vec::new(),
                    }),
                    AppQuery::ListTerminals { session_id } => Ok(AppResponse::TerminalsListed {
                        session_id,
                        terminals: Vec::new(),
                    }),
                    _ => Ok(AppResponse::TerminalAck),
                }
            }

            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }

            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }

            fn register_terminal_sink(
                &self,
                sink_id: u64,
                sink: Arc<dyn lody_app::TerminalEventSink>,
            ) {
                self.sinks.lock().insert(sink_id, sink);
            }

            fn unregister_terminal_sink(&self, sink_id: u64) {
                self.sinks.lock().remove(&sink_id);
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let home_dir = dir.path().join("h");
        fs::create_dir_all(&home_dir).expect("mkdir home");
        fs::set_permissions(&home_dir, fs::Permissions::from_mode(0o755)).expect("chmod home");
        let data_dir = dir
            .path()
            .join("very-long-e2e-data-dir-segment-aaaaaaaaaaaaaaaaaaaaaaaa")
            .join("nested-segment-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        fs::create_dir_all(&data_dir).expect("mkdir deep data_dir");

        let svc: Arc<dyn ApplicationService> = Arc::new(TerminalListService {
            ids: Arc::new(SequentialIdGenerator::new(1)),
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
            sinks: parking_lot::Mutex::new(BTreeMap::new()),
        });
        let external_shutdown = CancellationToken::new();
        let data_dir_srv = data_dir.clone();
        let home_dir_srv = home_dir.clone();
        let ext_srv = external_shutdown.clone();
        let serve_task = tokio::spawn(async move {
            serve_local_daemon(
                &data_dir_srv,
                &home_dir_srv,
                "lody-oss",
                "0.1.0",
                false,
                svc,
                None,
                None,
                LocalDaemonOptions {
                    exit_on_stdin_eof: false,
                    shutdown_budget: Some(Duration::from_secs(2)),
                    external_shutdown: Some(ext_srv),
                    ..Default::default()
                },
            )
            .await
        });

        let meta = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(m) = DaemonRunMetadata::read(&data_dir) {
                    return m;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("daemon metadata published");
        let term_path = meta
            .terminal_socket_path
            .clone()
            .expect("daemon.json must publish terminalSocketPath for deep data_dir");
        assert!(
            term_path.len() <= 103,
            "published terminal socket path must fit sun_path: {term_path}"
        );
        let term_parent = Path::new(&term_path).parent().expect("term parent");
        assert_eq!(
            fs::metadata(term_parent)
                .expect("stat term parent")
                .permissions()
                .mode()
                & 0o777,
            0o700,
            "terminal socket parent directory must be 0700"
        );
        assert_eq!(
            fs::metadata(&term_path)
                .expect("stat term sock")
                .permissions()
                .mode()
                & 0o777,
            0o600,
            "terminal socket must be 0600"
        );

        let stream = tokio::net::UnixStream::connect(&term_path)
            .await
            .expect("connect published terminal socket");
        let (read_half, mut write_half) = stream.into_split();
        write_half
            .write_all(b"{\"type\":\"list\",\"requestId\":\"req-long-1\",\"sessionId\":\"s1\"}\n")
            .await
            .expect("write list frame");
        let mut reader = BufReader::new(read_half);
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut line))
            .await
            .expect("read terminal reply timeout")
            .expect("read terminal reply");
        let reply: Value = serde_json::from_str(&line).expect("parse terminal reply");
        assert_eq!(reply["type"], "terminals");
        assert_eq!(reply["requestId"], "req-long-1");

        external_shutdown.cancel();
        tokio::time::timeout(Duration::from_secs(3), serve_task)
            .await
            .expect("shutdown join")
            .expect("task join")
            .expect("daemon exit ok");
    }

    #[tokio::test]
    async fn machine_rpc_session_fork_round_trips_the_fork_response_envelope() {
        use lody_app::{
            ClockPort, IdGeneratorPort, SequentialIdGenerator, SessionForkPort,
            SessionForkResponse, SessionForkSpec, VirtualClock,
        };

        struct RecordingFork(parking_lot::Mutex<Vec<(String, SessionForkSpec)>>);
        impl SessionForkPort for RecordingFork {
            fn fork_session(
                &self,
                _caller: &VerifiedPrincipal,
                workspace_id: &lody_app::WorkspaceId,
                spec: &SessionForkSpec,
            ) -> PortResult<SessionForkResponse> {
                self.0.lock().push((workspace_id.0.clone(), spec.clone()));
                Ok(SessionForkResponse::completed(
                    &spec.source_session_id,
                    &spec.target_session_id,
                    Vec::new(),
                ))
            }
        }
        struct ForkService {
            fork: Option<Arc<RecordingFork>>,
        }
        impl ApplicationService for ForkService {
            fn execute(&self, _: &VerifiedPrincipal, _: AppCommand) -> PortResult<AppResponse> {
                Err(PortError::new(PortErrorKind::Unavailable, "unused"))
            }
            fn query(&self, _: &VerifiedPrincipal, _: AppQuery) -> PortResult<AppResponse> {
                Err(PortError::new(PortErrorKind::Unavailable, "unused"))
            }
            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::new(VirtualClock::new(1))
            }
            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::new(SequentialIdGenerator::new(1))
            }
            fn session_fork(&self) -> Option<Arc<dyn SessionForkPort>> {
                self.fork
                    .as_ref()
                    .map(|f| Arc::clone(f) as Arc<dyn SessionForkPort>)
            }
        }

        async fn call(svc: Arc<dyn ApplicationService>, params: Value) -> (u16, Value) {
            let dir = tempfile::tempdir().expect("tempdir");
            let shared = Arc::new(ServerState {
                mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(
                    Arc::clone(&svc),
                    "0.1.0",
                )),
                service: svc,
                data_plane: None,
                supervisor: None,
                machine_id: "m-local".to_string(),
                local_user_id: Arc::new(parking_lot::RwLock::new("u-local".to_string())),
                data_dir: dir.path().to_path_buf(),
                home_dir: dir.path().to_string_lossy().into_owned(),
                version: "0.1.0".to_string(),
                token: "tok".to_string(),
                shutdown: CancellationToken::new(),
                task_tracker: TaskTracker::new(),
            });
            let mut headers = HeaderMap::new();
            headers.insert(IPC_TOKEN_HEADER, "tok".parse().expect("header"));
            let raw_body = serde_json::to_vec(&json!({
                "machineId": "m-local",
                "workspaceId": "ws-fork",
                "method": "session/fork",
                "params": params,
            }))
            .expect("serialize request");
            let resp = crate::machine_rpc_ipc::handle_machine_rpc(
                State(shared),
                headers,
                axum::body::Bytes::from(raw_body),
            )
            .await
            .into_response();
            let status = resp.status().as_u16();
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .expect("body");
            (status, serde_json::from_slice(&bytes).expect("json body"))
        }

        let params = json!({
            "sourceSessionId": "src",
            "sourceTurnId": "a1",
            "targetSessionId": "dst",
            "requestedByUserId": "u-local",
            "targetContext": { "kind": "new-worktree", "acknowledgeDirtySource": true },
        });
        let fork = Arc::new(RecordingFork(parking_lot::Mutex::new(Vec::new())));
        let (status, body) = call(
            Arc::new(ForkService {
                fork: Some(Arc::clone(&fork)),
            }),
            params.clone(),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["ok"], true, "{body}");
        assert_eq!(body["result"]["type"], "session/fork_response");
        assert_eq!(body["result"]["disposition"], "completed");
        assert_eq!(body["result"]["targetSessionId"], "dst");
        let recorded = fork.0.lock().clone();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].0, "ws-fork");
        assert!(recorded[0].1.is_new_worktree());

        let (_, unavailable) = call(Arc::new(ForkService { fork: None }), params).await;
        assert_eq!(unavailable["result"]["success"], false);
        assert_eq!(unavailable["result"]["error"]["code"], "FORK_UNAVAILABLE");

        let (bad_status, _) = call(
            Arc::new(ForkService { fork: None }),
            json!({ "sourceSessionId": "src" }),
        )
        .await;
        assert_eq!(bad_status, 400, "invalid fork params are rejected");
    }

    #[tokio::test]
    async fn machine_rpc_serves_session_terminate_and_edit_and_resend() {
        use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};

        struct ControlService;
        impl ApplicationService for ControlService {
            fn execute(&self, _: &VerifiedPrincipal, _: AppCommand) -> PortResult<AppResponse> {
                Err(PortError::new(PortErrorKind::Unavailable, "unused"))
            }
            fn query(&self, _: &VerifiedPrincipal, _: AppQuery) -> PortResult<AppResponse> {
                Err(PortError::new(PortErrorKind::Unavailable, "unused"))
            }
            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::new(VirtualClock::new(1))
            }
            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::new(SequentialIdGenerator::new(1))
            }
            fn verified_session_control(
                &self,
                _: &VerifiedPrincipal,
                workspace_id: &lody_app::WorkspaceId,
                method: &str,
                params: Value,
            ) -> PortResult<Value> {
                Ok(json!([workspace_id.0, method, params]))
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let svc: Arc<dyn ApplicationService> = Arc::new(ControlService);
        let shared = Arc::new(ServerState {
            mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(
                Arc::clone(&svc),
                "0.1.0",
            )),
            service: svc,
            data_plane: None,
            supervisor: None,
            machine_id: "m-local".to_string(),
            local_user_id: Arc::new(parking_lot::RwLock::new("u-local".to_string())),
            data_dir: dir.path().to_path_buf(),
            home_dir: dir.path().to_string_lossy().into_owned(),
            version: "0.1.0".to_string(),
            token: "tok".to_string(),
            shutdown: CancellationToken::new(),
            task_tracker: TaskTracker::new(),
        });
        let mut headers = HeaderMap::new();
        headers.insert(IPC_TOKEN_HEADER, "tok".parse().expect("header"));
        for method in ["session/terminate", "session/edit-and-resend"] {
            let raw_body = serde_json::to_vec(&json!({
                "machineId": "m-local",
                "workspaceId": "ws-control",
                "method": method,
                "params": { "sessionId": "s1" },
            }))
            .expect("serialize request");
            let resp = crate::machine_rpc_ipc::handle_machine_rpc(
                State(Arc::clone(&shared)),
                headers.clone(),
                axum::body::Bytes::from(raw_body),
            )
            .await
            .into_response();
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .expect("body");
            let body: Value = serde_json::from_slice(&bytes).expect("json body");
            assert_eq!(body["ok"], true, "{body}");
            assert_eq!(
                body["result"],
                json!(["ws-control", method, { "sessionId": "s1" }])
            );
        }
    }

    #[tokio::test]
    async fn disable_racing_deferred_cloud_bridge_start_shuts_down_handle_and_releases_lock() {
        use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        struct BarrierAppService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
        }
        impl ApplicationService for BarrierAppService {
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                _cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                Ok(AppResponse::TerminalAck)
            }
            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                query: AppQuery,
            ) -> PortResult<AppResponse> {
                match query {
                    AppQuery::MachineIdentity => Ok(AppResponse::MachineIdentity {
                        machine_id: lody_ports::MachineId("m-barrier-test".to_string()),
                    }),
                    _ => Ok(AppResponse::TerminalAck),
                }
            }
            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }
            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }
        }

        struct NoopSyncPort;
        impl lody_app::DataPlaneSyncPort for NoopSyncPort {
            fn export_room_delta(
                &self,
                _ws: &WorkspaceId,
                _room: &DataPlaneRoom,
                _have_version: Option<&str>,
            ) -> PortResult<lody_app::DataPlaneSyncResult> {
                Ok(lody_app::DataPlaneSyncResult {
                    payload: None,
                    server_version: None,
                })
            }
            fn import_room_delta(
                &self,
                _ws: &WorkspaceId,
                _room: &DataPlaneRoom,
                _delta: lody_app::DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                Ok(None)
            }
        }

        struct BarrierHandle {
            shutdown_called: Arc<AtomicBool>,
            cancel: CancellationToken,
            _ctx: lody_app::RemoteSyncContext,
        }
        impl lody_app::DataPlanePushSink for BarrierHandle {
            fn notify_room_updated(&self, _ws: &str, _room: DataPlaneRoom) {}
            fn push_session_presence(&self, _ws: &str, _sid: &str, _st: Option<Value>) {}
        }
        impl lody_app::RemoteSyncHandle for BarrierHandle {
            fn shutdown(&self) {
                self.shutdown_called.store(true, Ordering::SeqCst);
                self.cancel.cancel();
            }
        }

        struct BarrierBridge {
            start_entered_tx: parking_lot::Mutex<Option<std::sync::mpsc::Sender<()>>>,
            start_release_rx: parking_lot::Mutex<Option<std::sync::mpsc::Receiver<()>>>,
            shutdown_called: Arc<AtomicBool>,
            catalog_polls: Arc<AtomicUsize>,
        }
        impl lody_app::RemoteSyncBridge for BarrierBridge {
            fn bootstrap_catalog(
                &self,
                _data_dir: &Path,
                _machine_id: &str,
            ) -> PortResult<Option<lody_app::RemoteCatalogBootstrap>> {
                Ok(Some(lody_app::RemoteCatalogBootstrap {
                    user_id: "user-barrier".to_string(),
                    machine_name: Some("barrier-host".to_string()),
                    workspaces: Vec::new(),
                }))
            }
            fn start(
                &self,
                ctx: lody_app::RemoteSyncContext,
            ) -> PortResult<Arc<dyn lody_app::RemoteSyncHandle>> {
                if let Some(tx) = self.start_entered_tx.lock().take() {
                    tx.send(()).expect("notify bridge.start entered");
                }
                if let Some(rx) = self.start_release_rx.lock().take() {
                    rx.recv_timeout(Duration::from_secs(5))
                        .expect("release bridge.start barrier");
                }
                let cancel = CancellationToken::new();
                let cancel_loop = cancel.clone();
                let polls = Arc::clone(&self.catalog_polls);
                tokio::spawn(async move {
                    while !cancel_loop.is_cancelled() {
                        polls.fetch_add(1, Ordering::SeqCst);
                        tokio::select! {
                            _ = cancel_loop.cancelled() => break,
                            _ = tokio::time::sleep(Duration::from_millis(15)) => {}
                        }
                    }
                });
                Ok(Arc::new(BarrierHandle {
                    shutdown_called: Arc::clone(&self.shutdown_called),
                    cancel,
                    _ctx: ctx,
                }))
            }
        }

        struct BarrierResolver {
            bridge: Arc<dyn lody_app::RemoteSyncBridge>,
        }
        impl DeferredRemoteSyncResolver for BarrierResolver {
            fn resolve(
                &self,
                _machine_id: String,
            ) -> std::pin::Pin<
                Box<dyn std::future::Future<Output = DeferredRemoteSyncOutcome> + Send + '_>,
            > {
                let b = Arc::clone(&self.bridge);
                Box::pin(async move {
                    DeferredRemoteSyncOutcome::Attached {
                        bridge: b,
                        authenticated_user_id: Some("user-barrier".to_string()),
                    }
                })
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        let home_dir = dir.path().join("home");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&home_dir).unwrap();

        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let shutdown_called = Arc::new(AtomicBool::new(false));
        let catalog_polls = Arc::new(AtomicUsize::new(0));
        let bridge: Arc<dyn lody_app::RemoteSyncBridge> = Arc::new(BarrierBridge {
            start_entered_tx: parking_lot::Mutex::new(Some(entered_tx)),
            start_release_rx: parking_lot::Mutex::new(Some(release_rx)),
            shutdown_called: Arc::clone(&shutdown_called),
            catalog_polls: Arc::clone(&catalog_polls),
        });
        let resolver: Arc<dyn DeferredRemoteSyncResolver> = Arc::new(BarrierResolver { bridge });
        let sync_port: Arc<dyn lody_app::DataPlaneSyncPort> = Arc::new(NoopSyncPort);
        let sync_port_weak = Arc::downgrade(&sync_port);

        let external_shutdown = CancellationToken::new();
        let ext_srv = external_shutdown.clone();
        let dd_srv = data_dir.clone();
        let hd_srv = home_dir.clone();
        let svc: Arc<dyn ApplicationService> = Arc::new(BarrierAppService {
            ids: Arc::new(SequentialIdGenerator::new(1)),
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
        });
        let serve_task = tokio::spawn(async move {
            serve_local_daemon(
                &dd_srv,
                &hd_srv,
                "lody-oss",
                "0.1.0",
                false,
                svc,
                Some(sync_port),
                None,
                LocalDaemonOptions {
                    exit_on_stdin_eof: false,
                    shutdown_budget: Some(Duration::from_secs(2)),
                    external_shutdown: Some(ext_srv),
                    skip_signal_handlers: true,
                    desktop_host_managed: true,
                    deferred_remote_sync: Some(resolver),
                    ..Default::default()
                },
            )
            .await
        });

        // Wait until bridge.start() is actively executing on spawn_blocking
        tokio::task::spawn_blocking(move || entered_rx.recv_timeout(Duration::from_secs(5)))
            .await
            .unwrap()
            .expect("bridge.start entered");

        // Trigger disable/shutdown WHILE bridge.start() is still in progress.
        // Pause briefly before releasing the barrier so `tokio::select!` observes cancellation
        // while `bridge.start()` is still blocked on spawn_blocking.
        external_shutdown.cancel();
        tokio::time::sleep(Duration::from_millis(50)).await;
        release_tx.send(()).expect("send bridge.start release");

        tokio::time::timeout(Duration::from_secs(4), serve_task)
            .await
            .expect("serve shutdown join")
            .expect("join ok")
            .expect("serve ok");

        assert!(
            shutdown_called.load(Ordering::SeqCst),
            "bridge handle returned during cancellation MUST be shut down before disable finishes"
        );
        // Re-acquiring the data dir lock (online-host.lock) must succeed with zero Conflict
        let _relock = DaemonDataDirLock::acquire(&data_dir)
            .expect("online-host.lock must be released after shutdown");
        // SyncPort (EngineHub) held by RemoteSyncContext must be released
        assert!(
            sync_port_weak.upgrade().is_none(),
            "sync_port (EngineHub) must be dropped after shutdown"
        );
        // Zero catalog polls after shutdown completes
        let polls_at_shutdown = catalog_polls.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            catalog_polls.load(Ordering::SeqCst),
            polls_at_shutdown,
            "no background catalog polls may run after shutdown"
        );
    }

    #[tokio::test]
    async fn deferred_remote_sync_only_provisions_default_local_workspace_when_unauthenticated() {
        use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};

        struct StubService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
        }
        impl ApplicationService for StubService {
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                _cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                Ok(AppResponse::TerminalAck)
            }
            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                query: AppQuery,
            ) -> PortResult<AppResponse> {
                match query {
                    AppQuery::MachineIdentity => Ok(AppResponse::MachineIdentity {
                        machine_id: lody_ports::MachineId("m-deferred-local".to_string()),
                    }),
                    _ => Ok(AppResponse::TerminalAck),
                }
            }
            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }
            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }
        }

        struct NoopSyncPort;
        impl lody_app::DataPlaneSyncPort for NoopSyncPort {
            fn export_room_delta(
                &self,
                _ws: &WorkspaceId,
                _room: &DataPlaneRoom,
                _have_version: Option<&str>,
            ) -> PortResult<lody_app::DataPlaneSyncResult> {
                Ok(lody_app::DataPlaneSyncResult {
                    payload: None,
                    server_version: None,
                })
            }
            fn import_room_delta(
                &self,
                _ws: &WorkspaceId,
                _room: &DataPlaneRoom,
                _delta: lody_app::DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                Ok(None)
            }
        }

        struct StaticHandle;
        impl lody_app::DataPlanePushSink for StaticHandle {
            fn notify_room_updated(&self, _ws: &str, _room: DataPlaneRoom) {}
            fn push_session_presence(&self, _ws: &str, _sid: &str, _st: Option<Value>) {}
        }
        impl lody_app::RemoteSyncHandle for StaticHandle {
            fn shutdown(&self) {}
        }

        struct StaticBridge;
        impl lody_app::RemoteSyncBridge for StaticBridge {
            fn bootstrap_catalog(
                &self,
                _data_dir: &Path,
                _machine_id: &str,
            ) -> PortResult<Option<lody_app::RemoteCatalogBootstrap>> {
                Ok(Some(lody_app::RemoteCatalogBootstrap {
                    user_id: "user-cloud-1".to_string(),
                    machine_name: Some("CloudMac".to_string()),
                    workspaces: vec![lody_app::RemoteCatalogWorkspace {
                        workspace_id: "ws_cloud_1".to_string(),
                        name: "Cloud".to_string(),
                        slug: "cloud".to_string(),
                        role: "owner".to_string(),
                    }],
                }))
            }
            fn start(
                &self,
                _ctx: lody_app::RemoteSyncContext,
            ) -> PortResult<Arc<dyn lody_app::RemoteSyncHandle>> {
                Ok(Arc::new(StaticHandle))
            }
        }

        enum Case {
            Attached,
            Unavailable,
            Unauthenticated,
        }

        struct CaseResolver(Case);
        impl DeferredRemoteSyncResolver for CaseResolver {
            fn resolve(
                &self,
                _machine_id: String,
            ) -> std::pin::Pin<
                Box<dyn std::future::Future<Output = DeferredRemoteSyncOutcome> + Send + '_>,
            > {
                let outcome = match self.0 {
                    Case::Attached => DeferredRemoteSyncOutcome::Attached {
                        bridge: Arc::new(StaticBridge),
                        authenticated_user_id: Some("user-cloud-1".to_string()),
                    },
                    Case::Unavailable => DeferredRemoteSyncOutcome::Unavailable,
                    Case::Unauthenticated => DeferredRemoteSyncOutcome::Unauthenticated,
                };
                Box::pin(async move { outcome })
            }
        }

        for (label, case, expect_local) in [
            ("attached", Case::Attached, false),
            ("unavailable", Case::Unavailable, false),
            ("unauthenticated", Case::Unauthenticated, true),
        ] {
            let dir = tempfile::tempdir().expect("tempdir");
            let data_dir = dir.path().join("data");
            let home_dir = dir.path().join("home");
            fs::create_dir_all(&data_dir).unwrap();
            fs::create_dir_all(&home_dir).unwrap();
            // Seed an existing cloud workspace catalog (matching TS -> Rust cutover).
            fs::write(
                data_dir.join("workspace-catalog.json"),
                serde_json::to_vec(&serde_json::json!({
                    "version": 1,
                    "identity": { "userId": "user-cloud-1" },
                    "machine": { "machineId": "m-deferred-local", "machineName": "CloudMac" },
                    "workspaces": [{
                        "workspaceId": "ws_cloud_1",
                        "name": "Cloud",
                        "slug": "cloud",
                        "role": "owner",
                        "contentMode": "plaintext",
                        "state": "active",
                        "cachedAt": 1
                    }],
                    "sessions": []
                }))
                .unwrap(),
            )
            .unwrap();

            let (settled_tx, mut settled_rx) = tokio::sync::watch::channel(false);
            let shutdown = CancellationToken::new();
            let ext_srv = shutdown.clone();
            let dd_srv = data_dir.clone();
            let hd_srv = home_dir.clone();
            let svc: Arc<dyn ApplicationService> = Arc::new(StubService {
                ids: Arc::new(SequentialIdGenerator::new(1)),
                clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
            });
            let sync_port: Arc<dyn lody_app::DataPlaneSyncPort> = Arc::new(NoopSyncPort);
            let resolver: Arc<dyn DeferredRemoteSyncResolver> = Arc::new(CaseResolver(case));

            let serve_task = tokio::spawn(async move {
                serve_local_daemon(
                    &dd_srv,
                    &hd_srv,
                    "lody-test",
                    "0.1.0",
                    false,
                    svc,
                    Some(sync_port),
                    None,
                    LocalDaemonOptions {
                        exit_on_stdin_eof: false,
                        shutdown_budget: Some(Duration::from_secs(2)),
                        external_shutdown: Some(ext_srv),
                        skip_signal_handlers: true,
                        desktop_host_managed: true,
                        deferred_remote_sync: Some(resolver),
                        cloud_sync_settled_tx: Some(settled_tx),
                        ..Default::default()
                    },
                )
                .await
            });

            tokio::time::timeout(
                Duration::from_secs(5),
                settled_rx.wait_for(|settled| *settled),
            )
            .await
            .unwrap_or_else(|_| panic!("{label}: deferred resolver timed out"))
            .expect("settled channel alive");

            let catalog: serde_json::Value = serde_json::from_str(
                &fs::read_to_string(data_dir.join("workspace-catalog.json")).unwrap(),
            )
            .unwrap();
            let local_rows: Vec<&serde_json::Value> = catalog["workspaces"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|row| {
                    row["workspaceId"]
                        .as_str()
                        .is_some_and(|id| id.starts_with("lw_"))
                })
                .collect();
            if expect_local {
                assert_eq!(
                    local_rows.len(),
                    1,
                    "{label}: unauthenticated deferred startup must provision default local workspace, got {catalog}"
                );
                assert_eq!(local_rows[0]["slug"], "local");
            } else {
                assert!(
                    local_rows.is_empty(),
                    "{label}: must NEVER fabricate default local workspace, got {catalog}"
                );
            }

            shutdown.cancel();
            tokio::time::timeout(Duration::from_secs(4), serve_task)
                .await
                .expect("shutdown join")
                .expect("join ok")
                .expect("serve ok");
        }
    }

    #[tokio::test]
    async fn local_machine_rpc_serves_probe_local_member_and_pi_extensions_with_scope_checks() {
        use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};
        use lody_ports::{ProjectLocalMemberProbe, ProjectSubmoduleProbe};

        struct ProbeAndPiService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
        }

        impl ApplicationService for ProbeAndPiService {
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                _cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                Err(PortError::capability_unavailable("execute"))
            }

            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                query: AppQuery,
            ) -> PortResult<AppResponse> {
                match query {
                    AppQuery::ProbeLocalProjectMember {
                        local_project_id, ..
                    } => {
                        if local_project_id.0 == "local-project-known" {
                            Ok(AppResponse::ProjectLocalMemberProbe(
                                ProjectLocalMemberProbe {
                                    is_git: true,
                                    repo_full_name: Some("lodyai/lody".to_string()),
                                    submodules: vec![ProjectSubmoduleProbe {
                                        path: "sub/ext".to_string(),
                                        url: "https://github.com/lodyai/ext.git".to_string(),
                                        repo_full_name: Some("lodyai/ext".to_string()),
                                    }],
                                },
                            ))
                        } else {
                            Err(PortError::new(
                                PortErrorKind::NotFound,
                                "Project group member is unavailable",
                            ))
                        }
                    }
                    _ => Err(PortError::capability_unavailable("query")),
                }
            }

            fn list_machine_pi_extensions(
                &self,
                _caller: &VerifiedPrincipal,
                _workspace_id: &WorkspaceId,
                config_id: Option<&str>,
            ) -> PortResult<Value> {
                Ok(json!({
                    "success": true,
                    "discovery": {
                        "version": 1,
                        "agentDir": config_id.unwrap_or("/tmp/pi-agent"),
                        "extensions": [{
                            "path": "/tmp/pi-agent/ext.ts",
                            "name": "ext",
                            "source": "directory"
                        }],
                        "warnings": []
                    }
                }))
            }

            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }

            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("control.sock");
        let token = "probe-pi-token".to_string();
        let listener = tokio::net::UnixListener::bind(&sock_path).expect("bind unix");
        let owner_uid = fs::metadata(&sock_path).expect("stat sock").uid();
        let shutdown = CancellationToken::new();
        let tracker = TaskTracker::new();
        let app_svc: Arc<dyn ApplicationService> = Arc::new(ProbeAndPiService {
            ids: Arc::new(SequentialIdGenerator::new(1)),
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
        });
        let shared = Arc::new(ServerState {
            service: Arc::clone(&app_svc),
            mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(app_svc, "0.1.0")),
            data_plane: None,
            machine_id: "m-a3".to_string(),
            local_user_id: Arc::new(parking_lot::RwLock::new("user-owner".to_string())),
            token: token.clone(),
            data_dir: dir.path().to_path_buf(),
            home_dir: dir.path().display().to_string(),
            version: "0.1.0".to_string(),
            supervisor: None,
            shutdown: shutdown.clone(),
            task_tracker: tracker,
        });
        let server_shutdown = shutdown.clone();
        let server_task = tokio::spawn(async move {
            axum::serve(
                PeerCredUnixListener {
                    inner: listener,
                    owner_uid,
                },
                build_control_router(shared),
            )
            .with_graceful_shutdown(async move {
                server_shutdown.cancelled().await;
            })
            .await
            .expect("serve control");
        });

        let post = |body: Value| {
            let sock = sock_path.clone();
            let tok = token.clone();
            tokio::task::spawn_blocking(move || {
                send_unix_http(&sock, "POST", "/machine-rpc", Some(&tok), Some(&body))
            })
        };

        // 1. project/probe-local-member succeeds for known project
        let (code, body) = post(json!({
            "method": "project/probe-local-member",
            "machineId": "m-a3",
            "workspaceId": "ws-1",
            "params": { "localProjectId": "local-project-known" }
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(code, 200, "{body}");
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["result"]["type"], "project/probe-local-member");
        assert_eq!(parsed["result"]["isGit"], true);
        assert_eq!(parsed["result"]["repoFullName"], "lodyai/lody");
        assert_eq!(parsed["result"]["submodules"][0]["path"], "sub/ext");

        // 2. project/probe-local-member rejects ownerSessionId
        let (code, body) = post(json!({
            "method": "project/probe-local-member",
            "machineId": "m-a3",
            "workspaceId": "ws-1",
            "ownerSessionId": "s-1",
            "params": { "localProjectId": "local-project-known" }
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(code, 403, "{body}");

        // 3. machine/pi-extensions succeeds for owner and forwards configId
        let (code, body) = post(json!({
            "method": "machine/pi-extensions",
            "machineId": "m-a3",
            "workspaceId": "ws-1",
            "params": { "configId": "cfg-pi" }
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(code, 200, "{body}");
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["result"]["success"], true);
        assert_eq!(parsed["result"]["discovery"]["agentDir"], "cfg-pi");
        assert_eq!(
            parsed["result"]["discovery"]["extensions"][0]["source"],
            "directory"
        );

        // 4. machine/pi-extensions rejects ownerSessionId and foreign requestedByUserId
        let (code, body) = post(json!({
            "method": "machine/pi-extensions",
            "machineId": "m-a3",
            "workspaceId": "ws-1",
            "ownerSessionId": "s-1",
            "params": {}
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(code, 403, "{body}");

        let (code, body) = post(json!({
            "method": "machine/pi-extensions",
            "machineId": "m-a3",
            "workspaceId": "ws-1",
            "params": { "requestedByUserId": "user-other" }
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(code, 403, "{body}");

        shutdown.cancel();
        server_task.await.expect("server join");
    }

    #[tokio::test]
    async fn local_machine_rpc_proxy_validates_identity_enforces_verified_session_control_and_forwards()
     {
        use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};

        struct ProxyTestService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
            proxied: parking_lot::Mutex<Vec<(String, String, bool, String)>>,
        }

        impl ApplicationService for ProxyTestService {
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                _cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                Err(PortError::capability_unavailable("execute"))
            }

            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                _query: AppQuery,
            ) -> PortResult<AppResponse> {
                Err(PortError::capability_unavailable("query"))
            }

            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }

            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("proxy.sock");
        let token = "proxy-tok".to_string();
        let listener = tokio::net::UnixListener::bind(&sock_path).expect("bind unix");
        let owner_uid = fs::metadata(&sock_path).expect("stat sock").uid();
        let shutdown = CancellationToken::new();
        let tracker = TaskTracker::new();
        let svc = Arc::new(ProxyTestService {
            ids: Arc::new(SequentialIdGenerator::new(1)),
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
            proxied: parking_lot::Mutex::new(Vec::new()),
        });
        let app_svc: Arc<dyn ApplicationService> = Arc::clone(&svc) as Arc<dyn ApplicationService>;
        let shared = Arc::new(ServerState {
            service: Arc::clone(&app_svc),
            mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(app_svc, "0.1.0")),
            data_plane: None,
            machine_id: "m-local".to_string(),
            local_user_id: Arc::new(parking_lot::RwLock::new("user-owner".to_string())),
            token: token.clone(),
            data_dir: dir.path().to_path_buf(),
            home_dir: dir.path().display().to_string(),
            version: "0.1.0".to_string(),
            supervisor: None,
            shutdown: shutdown.clone(),
            task_tracker: tracker,
        });
        let server_shutdown = shutdown.clone();
        let server_task = tokio::spawn(async move {
            axum::serve(
                PeerCredUnixListener {
                    inner: listener,
                    owner_uid,
                },
                build_control_router(shared),
            )
            .with_graceful_shutdown(async move {
                server_shutdown.cancelled().await;
            })
            .await
            .expect("serve control");
        });

        let post = |body: Value| {
            let sock = sock_path.clone();
            let tok = token.clone();
            tokio::task::spawn_blocking(move || {
                send_unix_http(&sock, "POST", "/machine-rpc-proxy", Some(&tok), Some(&body))
            })
        };

        // 1. Requester machine mismatch -> 200 daemon_identity_mismatch
        let (code, body) = post(json!({
            "requesterMachineId": "m-wrong",
            "requesterUserId": "user-owner",
            "request": {
                "machineId": "m-remote",
                "workspaceId": "ws-1",
                "method": "machine/ping",
                "params": {}
            }
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(code, 200, "{body}");
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["ok"], false);
        assert_eq!(parsed["code"], "daemon_identity_mismatch");

        // 2. Code Collab v3 rejected with 501 method_unavailable
        let (code, body) = post(json!({
            "requesterMachineId": "m-local",
            "requesterUserId": "user-owner",
            "request": {
                "machineId": "m-remote",
                "workspaceId": "ws-1",
                "method": "code-collab/v3-query",
                "params": {}
            }
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(code, 501, "{body}");

        // 3. verifiedSessionControl rejects local target and non-(cancel|steer) methods
        let (code, body) = post(json!({
            "requesterMachineId": "m-local",
            "requesterUserId": "user-owner",
            "verifiedSessionControl": true,
            "request": {
                "machineId": "m-local",
                "workspaceId": "ws-1",
                "method": "session/cancel",
                "params": { "sessionId": "s-1" }
            }
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(code, 200, "{body}");
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["ok"], false);
        assert_eq!(parsed["error"], "session_control_denied");

        // 4. Local target non-verified dispatches locally (machine/ping)
        let (code, body) = post(json!({
            "requesterMachineId": "m-local",
            "requesterUserId": "user-owner",
            "request": {
                "machineId": "m-local",
                "workspaceId": "ws-1",
                "method": "machine/ping",
                "params": { "requestId": "ping-1" }
            }
        }))
        .await
        .unwrap()
        .unwrap();
        assert_eq!(code, 200, "{body}");
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["result"]["type"], "machine/ping_response");

        let _ = svc.proxied.lock().len();
        shutdown.cancel();
        server_task.await.expect("server join");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_machine_rpc_serves_mcp_list_tools_and_mcp_authentication_lifecycle() {
        use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};
        use std::os::unix::fs::MetadataExt;

        struct McpStubService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
        }
        impl ApplicationService for McpStubService {
            fn execute(
                &self,
                _: &VerifiedPrincipal,
                _: AppCommand,
            ) -> PortResult<lody_app::AppResponse> {
                Err(PortError::capability_unavailable("unused"))
            }
            fn query(
                &self,
                _: &VerifiedPrincipal,
                _: AppQuery,
            ) -> PortResult<lody_app::AppResponse> {
                Err(PortError::capability_unavailable("unused"))
            }
            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }
            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("run").join("c.sock");
        ensure_private_dir_entry(sock_path.parent().expect("parent")).expect("0700");
        let listener = tokio::net::UnixListener::bind(&sock_path).expect("bind");
        fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).expect("0600");
        let owner_uid = fs::metadata(&sock_path).expect("meta").uid();

        let svc: Arc<dyn ApplicationService> = Arc::new(McpStubService {
            ids: Arc::new(SequentialIdGenerator::new(1)),
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
        });
        let shutdown = CancellationToken::new();
        let tracker = TaskTracker::new();
        let token = "test-tok".to_string();
        let shared = Arc::new(ServerState {
            service: Arc::clone(&svc),
            mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(
                Arc::clone(&svc),
                "0.1.0",
            )),
            data_plane: None,
            machine_id: "machine-test".to_string(),
            local_user_id: Arc::new(parking_lot::RwLock::new("u-local".to_string())),
            data_dir: dir.path().to_path_buf(),
            home_dir: dir.path().to_string_lossy().into_owned(),
            version: "0.1.0".to_string(),
            token: token.clone(),
            supervisor: None,
            shutdown: shutdown.clone(),
            task_tracker: tracker.clone(),
        });
        let server_shutdown = shutdown.clone();
        let server_task = tokio::spawn(async move {
            axum::serve(
                PeerCredUnixListener {
                    inner: listener,
                    owner_uid,
                },
                build_control_router(shared),
            )
            .with_graceful_shutdown(async move {
                server_shutdown.cancelled().await;
            })
            .await
            .expect("serve");
        });

        let server = json!({
            "id": "mcp-http-1",
            "name": "Local OAuth MCP",
            "transport": "http",
            "createdAt": 1700000000000_i64,
            "updatedAt": 1700000000000_i64,
            "connection": {
                "transport": "http",
                "url": "http://127.0.0.1:9/mcp",
                "authentication": "local"
            }
        });

        let post = |body: Value| {
            let sock = sock_path.clone();
            let tok = token.clone();
            tokio::task::spawn_blocking(move || {
                let (status, text) =
                    send_unix_http(&sock, "POST", "/machine-rpc", Some(&tok), Some(&body))
                        .expect("http");
                let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                (status, parsed)
            })
        };

        // 1. mcp/authentication status must be dispatched (not rejected as unsupported).
        let (status, parsed) = post(json!({
            "machineId": "machine-test",
            "workspaceId": "ws-test",
            "method": "mcp/authentication",
            "params": {
                "server": server,
                "requesterUserId": "u-local",
                "action": "status"
            }
        }))
        .await
        .unwrap();
        assert!(
            !parsed
                .to_string()
                .contains("unsupported machine-rpc method"),
            "mcp/authentication must be routed, got status={status} body={parsed}"
        );

        // 2. ownerSessionId must be rejected for mcp/authentication.
        let (status, parsed) = post(json!({
            "machineId": "machine-test",
            "workspaceId": "ws-test",
            "ownerSessionId": "sess-1",
            "method": "mcp/authentication",
            "params": {
                "server": server,
                "requesterUserId": "u-local",
                "action": "status"
            }
        }))
        .await
        .unwrap();
        assert_ne!(status, 200, "ownerSessionId must fail: {parsed}");

        // 3. Foreign requesterUserId must be rejected.
        let (status, parsed) = post(json!({
            "machineId": "machine-test",
            "workspaceId": "ws-test",
            "method": "mcp/authentication",
            "params": {
                "server": server,
                "requesterUserId": "foreign-user",
                "action": "status"
            }
        }))
        .await
        .unwrap();
        assert_ne!(status, 200, "foreign requester must fail: {parsed}");

        // 4. mcp/list-tools must be dispatched (not rejected as unsupported).
        let (status, parsed) = post(json!({
            "machineId": "machine-test",
            "workspaceId": "ws-test",
            "method": "mcp/list-tools",
            "params": {
                "server": server,
                "requesterUserId": "u-local"
            }
        }))
        .await
        .unwrap();
        assert!(
            !parsed
                .to_string()
                .contains("unsupported machine-rpc method"),
            "mcp/list-tools must be routed, got status={status} body={parsed}"
        );

        shutdown.cancel();
        server_task.await.unwrap();
    }
}
