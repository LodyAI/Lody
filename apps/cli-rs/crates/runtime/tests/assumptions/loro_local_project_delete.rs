use super::*;
use lody_app::ApplicationService;
use lody_ports::{
    AcpInboundEvent, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    DataPlaneSyncResult, LoroMetaSessionInfo, LoroPendingUserTurn, LoroSessionControlSnapshot,
    LoroSessionDocMutation, RpcTurnState, SessionDocReadSnapshot, WorkspaceCatalogBaselineStatus,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::watch;

struct WatchSignal {
    tx: watch::Sender<u64>,
}

impl Default for WatchSignal {
    fn default() -> Self {
        Self {
            tx: watch::channel(0).0,
        }
    }
}

impl WatchSignal {
    fn signal(&self) {
        self.tx.send_modify(|n| *n += 1);
    }

    fn subscribe(&self) -> watch::Receiver<u64> {
        self.tx.subscribe()
    }
}

#[derive(Default)]
struct RoomPushSink {
    mf_notify: WatchSignal,
    meta_notify: WatchSignal,
}

impl DataPlanePushSink for RoomPushSink {
    fn notify_room_updated(&self, _workspace_id: &str, room: DataPlaneRoom) {
        match room {
            DataPlaneRoom::FlockDoc { flock_doc_id } if flock_doc_id.contains(":mf:") => {
                self.mf_notify.signal();
            }
            DataPlaneRoom::Meta => {
                self.meta_notify.signal();
            }
            _ => {}
        }
    }

    fn push_session_presence(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _status: Option<Value>,
    ) {
    }
}

struct FailMetaArchiveDataPlane {
    inner: Arc<lody_engine::LoroEngineHub>,
    fail_archive_meta: AtomicBool,
}

impl DataPlaneSyncPort for FailMetaArchiveDataPlane {
    fn export_room_delta(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        self.inner.export_room_delta(ws, room, have_version)
    }

    fn import_room_delta(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        payload: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        self.inner.import_room_delta(ws, room, payload)
    }

    fn flock_get_value(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        key: &[&str],
    ) -> PortResult<Option<Value>> {
        self.inner.flock_get_value(ws, room, key)
    }

    fn flock_put_batch(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        entries: &[(&[&str], &Value)],
    ) -> PortResult<()> {
        self.inner.flock_put_batch(ws, room, entries)
    }

    fn flock_scan_prefix(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        prefix: &[&str],
    ) -> PortResult<Vec<(Vec<String>, Value)>> {
        DataPlaneSyncPort::flock_scan_prefix(&*self.inner, ws, room, prefix)
    }

    fn flock_delete_key(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        key: &[&str],
    ) -> PortResult<()> {
        DataPlaneSyncPort::flock_delete_key(&*self.inner, ws, room, key)
    }

    fn mark_remote_room_sync_pending(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        DataPlaneSyncPort::mark_remote_room_sync_pending(&*self.inner, ws, room)
    }

    fn mark_remote_room_bootstrapped(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        DataPlaneSyncPort::mark_remote_room_bootstrapped(&*self.inner, ws, room)
    }

    fn clear_remote_workspace_bootstrap(&self, ws: &WorkspaceId) -> PortResult<()> {
        DataPlaneSyncPort::clear_remote_workspace_bootstrap(&*self.inner, ws)
    }

    fn inspect_workspace_catalog_baseline(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<WorkspaceCatalogBaselineStatus> {
        DataPlaneSyncPort::inspect_workspace_catalog_baseline(&*self.inner, ws)
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<Vec<LoroMetaSessionInfo>> {
        self.inner.list_machine_sessions_needing_dispatch(ws, mid)
    }

    fn read_pending_loro_session_turns(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Vec<LoroPendingUserTurn>> {
        self.inner.read_pending_loro_session_turns(ws, sid)
    }

    fn rpc_turn_state(&self, ws: &WorkspaceId, sid: &str, tid: &str) -> PortResult<RpcTurnState> {
        self.inner.rpc_turn_state(ws, sid, tid)
    }

    fn read_loro_session_control(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<LoroSessionControlSnapshot> {
        self.inner.read_loro_session_control(ws, sid)
    }

    fn update_loro_session_meta_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        if self.fail_archive_meta.load(Ordering::SeqCst)
            && fields.get("isArchived").and_then(Value::as_bool) == Some(true)
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated archive meta write failure",
            ));
        }
        self.inner.update_loro_session_meta_fields(ws, sid, fields)
    }

    fn mutate_loro_session_doc(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        is_roost: bool,
        mutation: &LoroSessionDocMutation,
    ) -> PortResult<Option<String>> {
        self.inner
            .mutate_loro_session_doc(ws, sid, is_roost, mutation)
    }

    fn read_session_meta_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<LoroMetaSessionInfo>> {
        self.inner.read_session_meta_entry(ws, sid)
    }

    fn list_workspace_session_meta_fields(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
        self.inner.list_workspace_session_meta_fields(ws)
    }

    fn read_session_meta_fields_map(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<serde_json::Map<String, Value>>> {
        self.inner.read_session_meta_fields_map(ws, sid)
    }

    fn read_session_doc_snapshot_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<SessionDocReadSnapshot>> {
        self.inner.read_session_doc_snapshot_fields(ws, sid)
    }
}

struct StubArtifacts;

impl ArtifactRegistryPort for StubArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }

    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<lody_ports::McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: cfg.agent_type.clone(),
            command: PathBuf::from("true"),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: cwd.to_path_buf(),
            mcp_mounts,
            resume_session_id: None,
        })
    }

    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "stub"))
    }
}

struct BlockingAcpLauncher {
    terminate_count: Arc<AtomicUsize>,
    launched: Arc<WatchSignal>,
}

struct BlockingAcpSession {
    terminate_count: Arc<AtomicUsize>,
}

impl AcpSessionPort for BlockingAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp_block"
    }
    fn send_prompt(&self, _: &str) -> PortResult<()> {
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }
    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        self.terminate_count.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

impl AcpLauncherPort for BlockingAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        2
    }
    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "working".to_string(),
        });
        self.launched.signal();
        Ok(Box::new(BlockingAcpSession {
            terminate_count: Arc::clone(&self.terminate_count),
        }))
    }
}

fn build_delete_runtime(
    data_dir: &Path,
    mid: &MachineId,
    dp_override: Option<Arc<dyn DataPlaneSyncPort>>,
    acp_controls: Option<(Arc<AtomicUsize>, Arc<WatchSignal>)>,
) -> (
    DaemonRuntime,
    Arc<lody_engine::LoroEngineHub>,
    Arc<RoomPushSink>,
) {
    let hub =
        lody_engine::LoroEngineHub::open_dir(data_dir, mid.clone()).expect("open LoroEngineHub");
    let repo = Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub)));
    let push_sink = Arc::new(RoomPushSink::default());
    let acp: Arc<dyn AcpLauncherPort> = match acp_controls {
        Some((count, launched)) => Arc::new(BlockingAcpLauncher {
            terminate_count: count,
            launched,
        }),
        None => Arc::new(FakeAcpLauncher {
            cancel_calls: Arc::new(AtomicUsize::new(0)),
        }),
    };
    let dp = dp_override.unwrap_or_else(|| Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: data_dir.to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: repo as Arc<dyn EnginePort>,
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(lody_engine::FlockProjectStore::local(Arc::clone(&hub))),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubArtifacts),
            acp,
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(40),
    )
    .with_data_dir(data_dir.to_path_buf())
    .with_permission_timeout(Duration::from_secs(60))
    .with_data_plane(dp);
    runtime.set_data_plane_push_sink(Arc::clone(&push_sink) as Arc<dyn DataPlanePushSink>);
    (runtime, hub, push_sink)
}

fn write_ordinary_local_catalog(data_dir: &Path, ws_id: &str, mid: &str, owner_uid: &str) {
    let catalog = json!({
        "version": 1,
        "identity": { "userId": owner_uid },
        "machine": { "machineId": mid, "machineName": "Local Machine" },
        "workspaces": [{
            "workspaceId": ws_id,
            "name": "Lody",
            "slug": "local",
            "role": "owner",
            "contentMode": "plaintext",
            "state": "active",
        }]
    });
    std::fs::write(
        data_dir.join("workspace-catalog.json"),
        serde_json::to_vec_pretty(&catalog).expect("catalog json"),
    )
    .expect("write workspace-catalog.json");
}

fn register_machine_in_meta(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    mid: &str,
    owner_uid: &str,
) {
    let mroom = format!("machine-{mid}");
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", &mroom], &json!(true)),
            (&["m", &mroom, "id"], &json!(mid)),
            (&["m", &mroom, "ownerUserId"], &json!(owner_uid)),
        ],
    )
    .expect("register machine in meta");
}

fn seed_local_project(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    mid: &str,
    project_id: &str,
    root_path: &Path,
    created_at_ms: u64,
    extra: Value,
) {
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", ws.0),
    };
    let mut val = json!({
        "id": project_id,
        "name": "Repo",
        "rootPath": root_path.to_string_lossy().to_string(),
        "createdAtMs": created_at_ms,
        "history": {
            "builtin:codex": {
                "lastListedAt": 55,
                "sessions": { "ext-1": { "acpSessionId": "ext-1", "title": "Saved history" } }
            }
        },
        "annotations": { "plugin-a": { "pinned": true } }
    });
    if let (Some(dst), Some(src)) = (val.as_object_mut(), extra.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    hub.flock_put_batch(ws, &mf_room, &[(&["localProject", project_id], &val)])
        .expect("seed localProject");
}

fn seed_delete_command(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    mid: &str,
    project_id: &str,
    command: Value,
) {
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", ws.0),
    };
    hub.flock_put_batch(
        ws,
        &mf_room,
        &[(&["cmd", "deleteLocalProject", project_id], &command)],
    )
    .expect("seed deleteLocalProject command");
}

fn seed_local_project_session(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    mid: &str,
    sid: &str,
    project_id: &str,
    parent_sid: Option<&str>,
    is_archived: bool,
) {
    let room_id = format!("session-{sid}");
    let mut owned: Vec<(Vec<&str>, Value)> = vec![
        (vec!["e", &room_id], json!(true)),
        (vec!["m", &room_id, "id"], json!(sid)),
        (vec!["m", &room_id, "machineId"], json!(mid)),
        (vec!["m", &room_id, "userId"], json!("local:owner-1")),
        (vec!["m", &room_id, "cliType"], json!("custom")),
        (vec!["m", &room_id, "agentType"], json!("ok")),
        (vec!["m", &room_id, "isArchived"], json!(is_archived)),
        (vec!["m", &room_id, "status"], json!({ "type": "idle" })),
        (
            vec!["m", &room_id, "project"],
            json!({ "kind": "local", "localProjectId": project_id }),
        ),
    ];
    if let Some(p) = parent_sid {
        owned.push((vec!["m", &room_id, "parentSessionId"], json!(p)));
    }
    let batch: Vec<(&[&str], &Value)> = owned.iter().map(|(k, v)| (k.as_slice(), v)).collect();
    hub.flock_put_batch(ws, &DataPlaneRoom::Meta, &batch)
        .expect("seed session meta");
}

async fn wait_for_mf_condition<F>(push_sink: &RoomPushSink, label: &str, mut predicate: F)
where
    F: FnMut() -> bool,
{
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut rx = push_sink.mf_notify.subscribe();
        loop {
            if predicate() {
                return;
            }
            if rx.changed().await.is_err() {
                panic!("mf notify closed while waiting for {label}");
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {label}"));
}

#[tokio::test]
async fn delete_local_project_unreferenced_archives_sessions_confirms_and_preserves_disk_files() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let project_root = tmp.path().join("my-repo");
    let worktree_dir = data_dir.join("worktrees").join("s-root");
    let setup_dir = data_dir.join("local-project-setup").join("lp-1");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    std::fs::create_dir_all(&project_root).expect("mkdir repo");
    std::fs::create_dir_all(&worktree_dir).expect("mkdir wt");
    std::fs::create_dir_all(&setup_dir).expect("mkdir setup");
    let repo_file = project_root.join("README.md");
    let wt_file = worktree_dir.join("uncommitted.txt");
    let setup_file = setup_dir.join("setup.json");
    std::fs::write(&repo_file, "keep repo\n").expect("write repo file");
    std::fs::write(&wt_file, "keep worktree\n").expect("write wt file");
    std::fs::write(&setup_file, "{}\n").expect("write setup file");

    let mid = MachineId("m-local-1".to_string());
    let ws = WorkspaceId("lw_local_1".to_string());
    let owner_uid = "local:owner-1";
    write_ordinary_local_catalog(&data_dir, &ws.0, &mid.0, owner_uid);

    let term_count = Arc::new(AtomicUsize::new(0));
    let launched = Arc::new(WatchSignal::default());
    let mut launched_rx = launched.subscribe();
    let (runtime, hub, push_sink) = build_delete_runtime(
        &data_dir,
        &mid,
        None,
        Some((Arc::clone(&term_count), Arc::clone(&launched))),
    );
    register_machine_in_meta(&hub, &ws, &mid.0, owner_uid);

    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    seed_local_project(&hub, &ws, &mid.0, "lp-1", &project_root, 100, json!({}));
    seed_local_project_session(&hub, &ws, &mid.0, "s-root", "lp-1", None, false);
    seed_local_project_session(&hub, &ws, &mid.0, "s-child", "lp-1", Some("s-root"), false);
    // Sibling project session and another machine's session for same project ID must stay intact.
    seed_local_project_session(&hub, &ws, &mid.0, "s-other-proj", "lp-other", None, false);
    seed_local_project_session(&hub, &ws, "m-other", "s-other-machine", "lp-1", None, false);

    // Seed an active slot for s-root to ensure runtime release runs on archival.
    let agent_cfg = json!({
        "id": "cfg-1",
        "machineId": mid.0,
        "cliType": "custom",
        "agentType": "ok",
        "name": "Ok"
    });
    hub.flock_put_batch(&ws, &mf_room, &[(&["agentConfig", "cfg-1"], &agent_cfg)])
        .expect("seed agentConfig");
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(&["m", "session-s-root", "agentConfigId"], &json!("cfg-1"))],
    )
    .expect("bind agentConfig");
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let disp = runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &SessionId("s-root".to_string()),
            LoroPendingUserTurn {
                turn_id: "t-1".to_string(),
                user_id: Some(owner_uid.to_string()),
                prompt: "hold slot".to_string(),
                input_blocks: Vec::new(),
                mcp_server_ids: Vec::new(),
                agent_config_id: None,
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect("dispatch turn");
    assert_eq!(disp, "accepted");
    tokio::time::timeout(Duration::from_secs(3), async {
        while *launched_rx.borrow() == 0 {
            launched_rx.changed().await.expect("launch watch closed");
        }
    })
    .await
    .expect("acp session launched before delete command");

    seed_delete_command(
        &hub,
        &ws,
        &mid.0,
        "lp-1",
        json!({
            "v": 1,
            "requestedAt": 200,
            "requestedBy": owner_uid,
            "projectName": "Repo",
            "originalRootPath": project_root.to_string_lossy().to_string(),
        }),
    );
    runtime.notify_data_plane_room_changed(&ws, &mf_room);

    wait_for_mf_condition(&push_sink, "unreferenced delete confirmation", || {
        hub.flock_get_value(&ws, &mf_room, &["cmd", "deleteLocalProject", "lp-1"])
            .expect("read cmd")
            .is_none()
            && hub
                .flock_get_value(&ws, &mf_room, &["localProject", "lp-1"])
                .expect("read project")
                .is_none()
    })
    .await;

    assert!(
        hub.read_session_meta_entry(&ws, "s-root")
            .expect("read root")
            .expect("root exists")
            .is_archived
    );
    assert!(
        hub.read_session_meta_entry(&ws, "s-child")
            .expect("read child")
            .expect("child exists")
            .is_archived
    );
    assert!(
        !hub.read_session_meta_entry(&ws, "s-other-proj")
            .expect("read other proj")
            .expect("other proj exists")
            .is_archived
    );
    assert!(
        !hub.read_session_meta_entry(&ws, "s-other-machine")
            .expect("read other machine")
            .expect("other machine exists")
            .is_archived
    );
    assert_eq!(
        runtime
            .session_live_status(&caller, &ws, &SessionId("s-root".to_string()), false)
            .expect("live status")
            .state,
        "unknown"
    );
    assert!(term_count.load(Ordering::SeqCst) >= 1);

    // Disk files are never deleted or cleaned up.
    assert_eq!(std::fs::read_to_string(&repo_file).unwrap(), "keep repo\n");
    assert_eq!(
        std::fs::read_to_string(&wt_file).unwrap(),
        "keep worktree\n"
    );
    assert_eq!(std::fs::read_to_string(&setup_file).unwrap(), "{}\n");
}

#[tokio::test]
async fn delete_local_project_referenced_by_catalog_or_group_run_only_hides_and_preserves_history()
{
    let tmp = tempfile::tempdir().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let root_a = tmp.path().join("repo-a");
    let root_b = tmp.path().join("repo-b");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&root_a).unwrap();
    std::fs::create_dir_all(&root_b).unwrap();

    let mid = MachineId("m-ref-1".to_string());
    let ws = WorkspaceId("lw_ref_1".to_string());
    let owner_uid = "local:owner-ref";
    write_ordinary_local_catalog(&data_dir, &ws.0, &mid.0, owner_uid);

    let (runtime, hub, push_sink) = build_delete_runtime(&data_dir, &mid, None, None);
    register_machine_in_meta(&hub, &ws, &mid.0, owner_uid);

    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws.0),
    };

    // lp-cat referenced by WorkspaceProject in wf:workspace.
    seed_local_project(
        &hub,
        &ws,
        &mid.0,
        "lp-cat",
        &root_a,
        100,
        json!({ "standaloneVisible": true }),
    );
    seed_local_project_session(&hub, &ws, &mid.0, "s-cat", "lp-cat", None, false);
    hub.flock_put_batch(
        &ws,
        &wf_room,
        &[(
            &["project", "grp-1"],
            &json!({
                "v": 1,
                "id": "grp-1",
                "name": "Group",
                "ownerUserId": owner_uid,
                "createdAtMs": 1,
                "revision": 1,
                "members": [{
                    "id": "m1",
                    "source": { "kind": "local", "machineId": mid.0, "localProjectId": "lp-cat" },
                    "placement": { "kind": "root", "dir": "repo-a" }
                }]
            }),
        )],
    )
    .expect("seed wf project");

    // lp-gh-run referenced by SessionMeta.projectRun via github preferLocal=true.
    seed_local_project(
        &hub,
        &ws,
        &mid.0,
        "lp-gh-run",
        &root_b,
        100,
        json!({ "githubRepoFullName": "team/repo-b" }),
    );
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "session-s-run"], &json!(true)),
            (&["m", "session-s-run", "id"], &json!("s-run")),
            (&["m", "session-s-run", "machineId"], &json!(mid.0)),
            (&["m", "session-s-run", "isArchived"], &json!(false)),
            (
                &["m", "session-s-run", "projectRun"],
                &json!({
                    "id": "grp-run",
                    "name": "Run",
                    "root": "/tmp/run",
                    "members": {
                        "repo": {
                            "o": 0,
                            "src": { "kind": "github", "repoFullName": "Team/Repo-B", "preferLocal": true },
                            "placement": { "kind": "root", "dir": "repo-b" },
                            "path": "repo-b",
                            "base": "main"
                        }
                    }
                }),
            ),
        ],
    )
    .expect("seed projectRun session");

    for pid in ["lp-cat", "lp-gh-run"] {
        seed_delete_command(
            &hub,
            &ws,
            &mid.0,
            pid,
            json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
        );
    }
    runtime.notify_data_plane_room_changed(&ws, &mf_room);

    wait_for_mf_condition(&push_sink, "referenced hide confirmation", || {
        hub.flock_get_value(&ws, &mf_room, &["cmd", "deleteLocalProject", "lp-cat"])
            .expect("read cmd")
            .is_none()
            && hub
                .flock_get_value(&ws, &mf_room, &["cmd", "deleteLocalProject", "lp-gh-run"])
                .expect("read cmd")
                .is_none()
    })
    .await;

    let cat_proj = hub
        .flock_get_value(&ws, &mf_room, &["localProject", "lp-cat"])
        .expect("read cat project")
        .expect("referenced project retained");
    assert_eq!(cat_proj["standaloneVisible"], json!(false));
    assert_eq!(
        cat_proj["history"]["builtin:codex"]["sessions"]["ext-1"]["title"],
        json!("Saved history")
    );
    assert_eq!(cat_proj["annotations"]["plugin-a"]["pinned"], json!(true));

    let run_proj = hub
        .flock_get_value(&ws, &mf_room, &["localProject", "lp-gh-run"])
        .expect("read run project")
        .expect("projectRun referenced project retained");
    assert_eq!(run_proj["standaloneVisible"], json!(false));

    // Referenced session must NOT be archived.
    assert!(
        !hub.read_session_meta_entry(&ws, "s-cat")
            .expect("read s-cat")
            .expect("s-cat exists")
            .is_archived
    );
}

#[tokio::test]
async fn delete_local_project_protects_readded_duplicate_stale_and_recovers_after_restart() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&repo_dir).unwrap();

    let mid = MachineId("m-rec-1".to_string());
    let ws = WorkspaceId("lw_rec_1".to_string());
    let owner_uid = "local:owner-rec";
    write_ordinary_local_catalog(&data_dir, &ws.0, &mid.0, owner_uid);
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws.0),
    };

    // Part 1: Pending command persisted before restart + initial archive failure -> retries & recovers.
    {
        let hub = lody_engine::LoroEngineHub::open_dir(&data_dir, mid.clone()).expect("open hub");
        let dp = Arc::new(FailMetaArchiveDataPlane {
            inner: Arc::clone(&hub),
            fail_archive_meta: AtomicBool::new(true),
        });
        let (runtime, _, push_sink) =
            build_delete_runtime(&data_dir, &mid, Some(Arc::clone(&dp) as _), None);
        register_machine_in_meta(&hub, &ws, &mid.0, owner_uid);
        seed_local_project(&hub, &ws, &mid.0, "lp-retry", &repo_dir, 100, json!({}));
        seed_local_project_session(&hub, &ws, &mid.0, "s-retry", "lp-retry", None, false);
        seed_delete_command(
            &hub,
            &ws,
            &mid.0,
            "lp-retry",
            json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
        );

        // First attempt fails archive -> command & project remain queued.
        runtime.notify_data_plane_room_changed(&ws, &mf_room);
        // Re-enable archive and trigger Meta recovery (simulating restart / retry).
        dp.fail_archive_meta.store(false, Ordering::SeqCst);
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
        wait_for_mf_condition(&push_sink, "retry recovery completed", || {
            hub.flock_get_value(&ws, &mf_room, &["cmd", "deleteLocalProject", "lp-retry"])
                .expect("read cmd")
                .is_none()
                && hub
                    .flock_get_value(&ws, &mf_room, &["localProject", "lp-retry"])
                    .expect("read project")
                    .is_none()
        })
        .await;
    }

    // Part 2: Seed a pending command while offline, restart DaemonRuntime, and verify Meta startup recovers it.
    {
        let hub = lody_engine::LoroEngineHub::open_dir(&data_dir, mid.clone()).expect("reopen hub");
        seed_local_project(
            &hub,
            &ws,
            &mid.0,
            "lp-restart",
            &repo_dir,
            250,
            json!({ "standaloneVisible": true }),
        );
        // Referenced so lp-restart stays with standaloneVisible=false (keeping createdAtMs=250).
        hub.flock_put_batch(
            &ws,
            &wf_room,
            &[(
                &["project", "grp-restart"],
                &json!({
                    "v": 1,
                    "id": "grp-restart",
                    "name": "Group",
                    "ownerUserId": owner_uid,
                    "createdAtMs": 1,
                    "revision": 1,
                    "members": [{
                        "id": "m1",
                        "source": { "kind": "local", "machineId": mid.0, "localProjectId": "lp-restart" },
                        "placement": { "kind": "root", "dir": "repo" }
                    }]
                }),
            )],
        )
        .expect("seed wf");
        seed_delete_command(
            &hub,
            &ws,
            &mid.0,
            "lp-restart",
            json!({ "v": 1, "requestedAt": 300, "requestedBy": owner_uid }),
        );
        drop(hub);

        // Fresh process startup: Meta notification triggers restart recovery.
        let (runtime2, hub2, push_sink2) = build_delete_runtime(&data_dir, &mid, None, None);
        runtime2.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
        wait_for_mf_condition(&push_sink2, "startup Meta recovery", || {
            hub2.flock_get_value(&ws, &mf_room, &["cmd", "deleteLocalProject", "lp-restart"])
                .expect("read cmd")
                .is_none()
        })
        .await;
        let hidden = hub2
            .flock_get_value(&ws, &mf_room, &["localProject", "lp-restart"])
            .expect("read proj")
            .expect("proj retained");
        assert_eq!(hidden["standaloneVisible"], json!(false));
    }

    // Part 3: After restart, re-add lp-restart (standaloneVisible=true, keeping createdAtMs=250)
    // AND re-add lp-retry (new createdAtMs=350). Duplicate (300) and older (299) commands must be
    // rejected; stale command (250) on lp-retry must be rejected; newer (400) must apply.
    {
        let (runtime3, hub3, push_sink3) = build_delete_runtime(&data_dir, &mid, None, None);
        // Re-add lp-restart by flipping standaloneVisible back to true (createdAtMs stays 250).
        let mut proj = hub3
            .flock_get_value(&ws, &mf_room, &["localProject", "lp-restart"])
            .expect("read")
            .expect("exists");
        proj.as_object_mut()
            .unwrap()
            .insert("standaloneVisible".to_string(), json!(true));
        hub3.flock_put_batch(&ws, &mf_room, &[(&["localProject", "lp-restart"], &proj)])
            .expect("re-add standaloneVisible=true");

        // Re-add lp-retry with newer createdAtMs=350.
        seed_local_project(&hub3, &ws, &mid.0, "lp-retry", &repo_dir, 350, json!({}));

        // Replay duplicate requestedAt=300 on lp-restart and stale requestedAt=250 on lp-retry.
        seed_delete_command(
            &hub3,
            &ws,
            &mid.0,
            "lp-restart",
            json!({ "v": 1, "requestedAt": 300, "requestedBy": owner_uid }),
        );
        seed_delete_command(
            &hub3,
            &ws,
            &mid.0,
            "lp-retry",
            json!({ "v": 1, "requestedAt": 250, "requestedBy": owner_uid }),
        );
        runtime3.notify_data_plane_room_changed(&ws, &mf_room);

        wait_for_mf_condition(&push_sink3, "duplicate & stale commands cleared", || {
            hub3.flock_get_value(&ws, &mf_room, &["cmd", "deleteLocalProject", "lp-restart"])
                .expect("read")
                .is_none()
                && hub3
                    .flock_get_value(&ws, &mf_room, &["cmd", "deleteLocalProject", "lp-retry"])
                    .expect("read")
                    .is_none()
        })
        .await;

        let readded_restart = hub3
            .flock_get_value(&ws, &mf_room, &["localProject", "lp-restart"])
            .expect("read")
            .expect("re-added lp-restart preserved");
        assert_eq!(readded_restart["standaloneVisible"], json!(true));

        let readded_retry = hub3
            .flock_get_value(&ws, &mf_room, &["localProject", "lp-retry"])
            .expect("read")
            .expect("re-added lp-retry preserved");
        assert_eq!(readded_retry["createdAtMs"], json!(350));

        // Older command requestedAt=150 is also rejected.
        seed_delete_command(
            &hub3,
            &ws,
            &mid.0,
            "lp-restart",
            json!({ "v": 1, "requestedAt": 150, "requestedBy": owner_uid }),
        );
        runtime3.notify_data_plane_room_changed(&ws, &mf_room);
        wait_for_mf_condition(&push_sink3, "older command cleared", || {
            hub3.flock_get_value(&ws, &mf_room, &["cmd", "deleteLocalProject", "lp-restart"])
                .expect("read")
                .is_none()
        })
        .await;
        assert_eq!(
            hub3.flock_get_value(&ws, &mf_room, &["localProject", "lp-restart"])
                .expect("read")
                .expect("still visible")["standaloneVisible"],
            json!(true)
        );

        // Newer authorized command requestedAt=400 applies.
        seed_delete_command(
            &hub3,
            &ws,
            &mid.0,
            "lp-restart",
            json!({ "v": 1, "requestedAt": 400, "requestedBy": owner_uid }),
        );
        runtime3.notify_data_plane_room_changed(&ws, &mf_room);
        wait_for_mf_condition(&push_sink3, "newer command applied", || {
            hub3.flock_get_value(&ws, &mf_room, &["cmd", "deleteLocalProject", "lp-restart"])
                .expect("read")
                .is_none()
                && hub3
                    .flock_get_value(&ws, &mf_room, &["localProject", "lp-restart"])
                    .expect("read")
                    .is_some_and(|v| v["standaloneVisible"] == json!(false))
        })
        .await;
    }
}

#[tokio::test]
async fn delete_local_project_refuses_unconfirmed_organizer_requester_encrypted_or_other_machine() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&repo_dir).unwrap();

    let mid = MachineId("m-auth-1".to_string());
    let other_mid = "m-other-2";
    let ws = WorkspaceId("lw_auth_1".to_string());
    let ws_enc = WorkspaceId("ws_enc_1".to_string());
    let owner_uid = "local:owner-auth";
    write_ordinary_local_catalog(&data_dir, &ws.0, &mid.0, owner_uid);

    let (runtime, hub, _push_sink) = build_delete_runtime(&data_dir, &mid, None, None);

    // 1. Missing Meta machine owner -> refuse.
    let ws_unowned = WorkspaceId("lw_unowned".to_string());
    let mf_unowned = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws_unowned.0, mid.0),
    };
    seed_local_project(
        &hub,
        &ws_unowned,
        &mid.0,
        "lp-unowned",
        &repo_dir,
        100,
        json!({}),
    );
    seed_delete_command(
        &hub,
        &ws_unowned,
        &mid.0,
        "lp-unowned",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );

    // Register machine owner on ws, and test missing/wrong requestedBy + cross-machine + encrypted.
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    register_machine_in_meta(&hub, &ws, &mid.0, owner_uid);

    // 2. Missing requestedBy & wrong requestedBy in owned workspace.
    seed_local_project(
        &hub,
        &ws,
        &mid.0,
        "lp-missing-req",
        &repo_dir,
        100,
        json!({}),
    );
    seed_delete_command(
        &hub,
        &ws,
        &mid.0,
        "lp-missing-req",
        json!({ "v": 1, "requestedAt": 200 }),
    );

    seed_local_project(&hub, &ws, &mid.0, "lp-wrong-req", &repo_dir, 100, json!({}));
    seed_delete_command(
        &hub,
        &ws,
        &mid.0,
        "lp-wrong-req",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": "local:attacker" }),
    );

    // 3. Cross-machine command in {ws}:mf:{other_mid}.
    let other_mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{other_mid}", ws.0),
    };
    seed_local_project(
        &hub,
        &ws,
        other_mid,
        "lp-foreign",
        &repo_dir,
        100,
        json!({}),
    );
    seed_delete_command(
        &hub,
        &ws,
        other_mid,
        "lp-foreign",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );

    // 4. Encrypted workspace.
    hub.configure_workspace_e2ee(&ws_enc, [0x11u8; 32], [0x22u8; 32], &[])
        .expect("configure e2ee");
    register_machine_in_meta(&hub, &ws_enc, &mid.0, owner_uid);
    let enc_mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws_enc.0, mid.0),
    };
    seed_local_project(&hub, &ws_enc, &mid.0, "lp-enc", &repo_dir, 100, json!({}));
    seed_delete_command(
        &hub,
        &ws_enc,
        &mid.0,
        "lp-enc",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );

    // Trigger all rooms, plus a sentinel authorized command on ws so we have a deterministic barrier
    // proving the runner completed its serialized workspace drain.
    seed_local_project(&hub, &ws, &mid.0, "lp-sentinel", &repo_dir, 100, json!({}));
    seed_delete_command(
        &hub,
        &ws,
        &mid.0,
        "lp-sentinel",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );

    let (_rt_unused, _, push_sink_barrier) = (&runtime, &hub, &_push_sink);
    runtime.notify_data_plane_room_changed(&ws_unowned, &mf_unowned);
    runtime.notify_data_plane_room_changed(&ws, &other_mf_room);
    runtime.notify_data_plane_room_changed(&ws_enc, &enc_mf_room);
    runtime.notify_data_plane_room_changed(&ws, &mf_room);

    wait_for_mf_condition(push_sink_barrier, "sentinel authorized command", || {
        hub.flock_get_value(&ws, &mf_room, &["localProject", "lp-sentinel"])
            .expect("read sentinel")
            .is_none()
    })
    .await;

    // All unconfirmed / unauthorized / encrypted / foreign-machine projects and commands remain intact.
    assert!(
        hub.flock_get_value(&ws_unowned, &mf_unowned, &["localProject", "lp-unowned"])
            .unwrap()
            .is_some()
    );
    assert!(
        hub.flock_get_value(
            &ws_unowned,
            &mf_unowned,
            &["cmd", "deleteLocalProject", "lp-unowned"]
        )
        .unwrap()
        .is_some()
    );
    assert!(
        hub.flock_get_value(&ws, &mf_room, &["localProject", "lp-missing-req"])
            .unwrap()
            .is_some()
    );
    assert!(
        hub.flock_get_value(
            &ws,
            &mf_room,
            &["cmd", "deleteLocalProject", "lp-missing-req"]
        )
        .unwrap()
        .is_some()
    );
    assert!(
        hub.flock_get_value(&ws, &mf_room, &["localProject", "lp-wrong-req"])
            .unwrap()
            .is_some()
    );
    assert!(
        hub.flock_get_value(
            &ws,
            &mf_room,
            &["cmd", "deleteLocalProject", "lp-wrong-req"]
        )
        .unwrap()
        .is_some()
    );
    assert!(
        hub.flock_get_value(&ws, &other_mf_room, &["localProject", "lp-foreign"])
            .unwrap()
            .is_some()
    );
    assert!(
        hub.flock_get_value(
            &ws,
            &other_mf_room,
            &["cmd", "deleteLocalProject", "lp-foreign"]
        )
        .unwrap()
        .is_some()
    );
    assert!(
        hub.flock_get_value(&ws_enc, &enc_mf_room, &["localProject", "lp-enc"])
            .unwrap()
            .is_some()
    );
    assert!(
        hub.flock_get_value(
            &ws_enc,
            &enc_mf_room,
            &["cmd", "deleteLocalProject", "lp-enc"]
        )
        .unwrap()
        .is_some()
    );
}

struct CatalogControlDataPlane {
    inner: Arc<lody_engine::LoroEngineHub>,
    fail_wf_baseline: AtomicBool,
    fail_wf_scan: AtomicBool,
    error_ws: String,
    error_signal: WatchSignal,
}

impl DataPlaneSyncPort for CatalogControlDataPlane {
    fn export_room_delta(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        self.inner.export_room_delta(ws, room, have_version)
    }

    fn import_room_delta(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        payload: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        self.inner.import_room_delta(ws, room, payload)
    }

    fn flock_get_value(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        key: &[&str],
    ) -> PortResult<Option<Value>> {
        self.inner.flock_get_value(ws, room, key)
    }

    fn flock_put_batch(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        entries: &[(&[&str], &Value)],
    ) -> PortResult<()> {
        self.inner.flock_put_batch(ws, room, entries)
    }

    fn flock_scan_prefix(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        prefix: &[&str],
    ) -> PortResult<Vec<(Vec<String>, Value)>> {
        if self.fail_wf_scan.load(Ordering::SeqCst)
            && ws.0 == self.error_ws
            && matches!(room, DataPlaneRoom::FlockDoc { flock_doc_id } if flock_doc_id.ends_with(":wf:workspace"))
        {
            self.error_signal.signal();
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated wf:workspace scan failure",
            ));
        }
        DataPlaneSyncPort::flock_scan_prefix(&*self.inner, ws, room, prefix)
    }

    fn flock_delete_key(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        key: &[&str],
    ) -> PortResult<()> {
        DataPlaneSyncPort::flock_delete_key(&*self.inner, ws, room, key)
    }

    fn mark_remote_room_sync_pending(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        DataPlaneSyncPort::mark_remote_room_sync_pending(&*self.inner, ws, room)
    }

    fn mark_remote_room_bootstrapped(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        DataPlaneSyncPort::mark_remote_room_bootstrapped(&*self.inner, ws, room)
    }

    fn clear_remote_workspace_bootstrap(&self, ws: &WorkspaceId) -> PortResult<()> {
        DataPlaneSyncPort::clear_remote_workspace_bootstrap(&*self.inner, ws)
    }

    fn inspect_workspace_catalog_baseline(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<WorkspaceCatalogBaselineStatus> {
        if self.fail_wf_baseline.load(Ordering::SeqCst) && ws.0 == self.error_ws {
            self.error_signal.signal();
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated wf baseline check failure",
            ));
        }
        DataPlaneSyncPort::inspect_workspace_catalog_baseline(&*self.inner, ws)
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<Vec<LoroMetaSessionInfo>> {
        self.inner.list_machine_sessions_needing_dispatch(ws, mid)
    }

    fn read_pending_loro_session_turns(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Vec<LoroPendingUserTurn>> {
        self.inner.read_pending_loro_session_turns(ws, sid)
    }

    fn rpc_turn_state(&self, ws: &WorkspaceId, sid: &str, tid: &str) -> PortResult<RpcTurnState> {
        self.inner.rpc_turn_state(ws, sid, tid)
    }

    fn read_loro_session_control(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<LoroSessionControlSnapshot> {
        self.inner.read_loro_session_control(ws, sid)
    }

    fn update_loro_session_meta_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        self.inner.update_loro_session_meta_fields(ws, sid, fields)
    }

    fn mutate_loro_session_doc(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        is_roost: bool,
        mutation: &LoroSessionDocMutation,
    ) -> PortResult<Option<String>> {
        self.inner
            .mutate_loro_session_doc(ws, sid, is_roost, mutation)
    }

    fn read_session_meta_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<LoroMetaSessionInfo>> {
        self.inner.read_session_meta_entry(ws, sid)
    }

    fn list_workspace_session_meta_fields(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
        self.inner.list_workspace_session_meta_fields(ws)
    }

    fn read_session_meta_fields_map(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<serde_json::Map<String, Value>>> {
        self.inner.read_session_meta_fields_map(ws, sid)
    }

    fn read_session_doc_snapshot_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<SessionDocReadSnapshot>> {
        self.inner.read_session_doc_snapshot_fields(ws, sid)
    }
}

fn has_persisted_receipt(data_dir: &Path, ws_id: &str, project_id: &str) -> bool {
    let orch_dir = data_dir.join("orchestration");
    let Ok(entries) = std::fs::read_dir(&orch_dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let receipt_path = entry.path().join("local-project-delete-receipts.json");
        let Ok(raw) = std::fs::read_to_string(&receipt_path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if parsed
            .get("workspaces")
            .and_then(|w| w.get(ws_id))
            .and_then(|p| p.get(project_id))
            .is_some()
        {
            return true;
        }
    }
    false
}

fn write_multi_workspace_catalog(data_dir: &Path, mid: &str, owner_uid: &str, workspaces: Value) {
    let catalog = json!({
        "version": 1,
        "identity": { "userId": owner_uid },
        "machine": { "machineId": mid, "machineName": "Dev Mac" },
        "workspaces": workspaces,
    });
    std::fs::write(
        data_dir.join("workspace-catalog.json"),
        serde_json::to_vec_pretty(&catalog).expect("serialize catalog"),
    )
    .expect("write workspace-catalog.json");
}

#[tokio::test]
async fn delete_local_project_waits_for_cloud_catalog_baseline_and_handles_empty_stale_and_referenced()
 {
    let tmp = tempfile::tempdir().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&repo_dir).unwrap();
    let keep_file = repo_dir.join("keep.txt");
    std::fs::write(&keep_file, "preserve\n").unwrap();

    let mid = MachineId("m-cloud-1".to_string());
    let owner_uid = "user_cloud_1";
    let ws_ref = WorkspaceId("ws_cloud_ref".to_string());
    let ws_stale = WorkspaceId("ws_cloud_stale".to_string());
    let ws_empty = WorkspaceId("ws_cloud_empty".to_string());
    let ws_sentinel = WorkspaceId("lw_sentinel".to_string());

    write_multi_workspace_catalog(
        &data_dir,
        &mid.0,
        owner_uid,
        json!([
            {
                "workspaceId": ws_ref.0,
                "name": "Cloud Ref",
                "slug": "cloud-ref",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active"
            },
            {
                "workspaceId": ws_stale.0,
                "name": "Cloud Stale",
                "slug": "cloud-stale",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active"
            },
            {
                "workspaceId": ws_empty.0,
                "name": "Cloud Empty",
                "slug": "cloud-empty",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active"
            },
            {
                "workspaceId": ws_sentinel.0,
                "name": "Local",
                "slug": "local",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active"
            }
        ]),
    );

    let (runtime, hub, push_sink) = build_delete_runtime(&data_dir, &mid, None, None);

    // 1. ws_cloud_ref: wf:workspace does not exist yet (Missing).
    // 2. ws_cloud_stale: wf:workspace exists locally as a stale pre-offline copy (LocalRoomPresent),
    //    without remote bootstrap completed in this process.
    // 3. ws_cloud_empty: wf:workspace does not exist locally yet (Missing), later remote bootstrap
    //    confirms authoritative empty remote stream.
    for ws in [&ws_ref, &ws_stale, &ws_empty, &ws_sentinel] {
        register_machine_in_meta(&hub, ws, &mid.0, owner_uid);
    }

    let mf_ref = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws_ref.0, mid.0),
    };
    let wf_ref = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws_ref.0),
    };
    seed_local_project(&hub, &ws_ref, &mid.0, "lp-cloud", &repo_dir, 100, json!({}));
    seed_local_project_session(&hub, &ws_ref, &mid.0, "s-cloud", "lp-cloud", None, false);
    seed_delete_command(
        &hub,
        &ws_ref,
        &mid.0,
        "lp-cloud",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );

    let mf_stale = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws_stale.0, mid.0),
    };
    let wf_stale = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws_stale.0),
    };
    // Seed an unrelated key so wf_stale room exists locally (LocalRoomPresent) yet is stale!
    hub.flock_put_batch(
        &ws_stale,
        &wf_stale,
        &[(&["pinSection", "p1"], &json!({ "id": "p1", "name": "Pin" }))],
    )
    .expect("seed stale wf room");
    seed_local_project(
        &hub,
        &ws_stale,
        &mid.0,
        "lp-stale",
        &repo_dir,
        100,
        json!({}),
    );
    seed_local_project_session(&hub, &ws_stale, &mid.0, "s-stale", "lp-stale", None, false);
    seed_delete_command(
        &hub,
        &ws_stale,
        &mid.0,
        "lp-stale",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );

    let mf_empty = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws_empty.0, mid.0),
    };
    let wf_empty = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws_empty.0),
    };
    seed_local_project(
        &hub,
        &ws_empty,
        &mid.0,
        "lp-empty",
        &repo_dir,
        100,
        json!({}),
    );
    seed_local_project_session(&hub, &ws_empty, &mid.0, "s-empty", "lp-empty", None, false);
    seed_delete_command(
        &hub,
        &ws_empty,
        &mid.0,
        "lp-empty",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );

    let mf_sentinel = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws_sentinel.0, mid.0),
    };
    seed_local_project(
        &hub,
        &ws_sentinel,
        &mid.0,
        "lp-sent",
        &repo_dir,
        100,
        json!({}),
    );
    seed_delete_command(
        &hub,
        &ws_sentinel,
        &mid.0,
        "lp-sent",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );

    // Notify mf rooms BEFORE wf remote bootstrap completes.
    runtime.notify_data_plane_room_changed(&ws_ref, &mf_ref);
    runtime.notify_data_plane_room_changed(&ws_stale, &mf_stale);
    runtime.notify_data_plane_room_changed(&ws_empty, &mf_empty);
    runtime.notify_data_plane_room_changed(&ws_sentinel, &mf_sentinel);

    wait_for_mf_condition(&push_sink, "sentinel local workspace delete", || {
        hub.flock_get_value(&ws_sentinel, &mf_sentinel, &["localProject", "lp-sent"])
            .expect("read sentinel")
            .is_none()
    })
    .await;

    // None of the three cloud projects/commands/sessions/receipts may be mutated before wf bootstrap!
    for (ws, mf, pid, sid) in [
        (&ws_ref, &mf_ref, "lp-cloud", "s-cloud"),
        (&ws_stale, &mf_stale, "lp-stale", "s-stale"),
        (&ws_empty, &mf_empty, "lp-empty", "s-empty"),
    ] {
        assert!(
            hub.flock_get_value(ws, mf, &["localProject", pid])
                .unwrap()
                .is_some(),
            "{pid} must remain present before wf baseline ready"
        );
        assert!(
            hub.flock_get_value(ws, mf, &["cmd", "deleteLocalProject", pid])
                .unwrap()
                .is_some(),
            "delete command for {pid} must remain pending before wf baseline ready"
        );
        assert!(
            !hub.read_session_meta_entry(ws, sid)
                .unwrap()
                .expect("session exists")
                .is_archived,
            "session {sid} must NOT be archived before wf baseline ready"
        );
        assert!(
            !has_persisted_receipt(&data_dir, &ws.0, pid),
            "no receipt may be written before wf baseline ready for {pid}"
        );
    }

    // Now complete remote bootstrap on wf_ref (with a synced WorkspaceProject referencing lp-cloud),
    // on wf_stale (with a synced WorkspaceProject referencing lp-stale), and on wf_empty (authoritative empty).
    hub.flock_put_batch(
        &ws_ref,
        &wf_ref,
        &[(
            &["project", "grp-cloud"],
            &json!({
                "id": "grp-cloud",
                "name": "Cloud Ref",
                "members": [
                    { "source": { "kind": "local", "machineId": mid.0, "localProjectId": "lp-cloud" } }
                ]
            }),
        )],
    )
    .expect("seed wf_ref");
    DataPlaneSyncPort::mark_remote_room_bootstrapped(&*hub, &ws_ref, &wf_ref).unwrap();
    runtime.notify_data_plane_room_changed(&ws_ref, &wf_ref);

    hub.flock_put_batch(
        &ws_stale,
        &wf_stale,
        &[(
            &["project", "grp-stale"],
            &json!({
                "id": "grp-stale",
                "name": "Synced Ref",
                "members": [
                    { "source": { "kind": "local", "machineId": mid.0, "localProjectId": "lp-stale" } }
                ]
            }),
        )],
    )
    .expect("seed wf_stale reference");
    DataPlaneSyncPort::mark_remote_room_bootstrapped(&*hub, &ws_stale, &wf_stale).unwrap();
    runtime.notify_data_plane_room_changed(&ws_stale, &wf_stale);

    DataPlaneSyncPort::mark_remote_room_bootstrapped(&*hub, &ws_empty, &wf_empty).unwrap();
    runtime.notify_data_plane_room_changed(&ws_empty, &wf_empty);

    wait_for_mf_condition(&push_sink, "post-bootstrap cloud deletions/hides", || {
        hub.flock_get_value(&ws_ref, &mf_ref, &["cmd", "deleteLocalProject", "lp-cloud"])
            .unwrap()
            .is_none()
            && hub
                .flock_get_value(
                    &ws_stale,
                    &mf_stale,
                    &["cmd", "deleteLocalProject", "lp-stale"],
                )
                .unwrap()
                .is_none()
            && hub
                .flock_get_value(
                    &ws_empty,
                    &mf_empty,
                    &["cmd", "deleteLocalProject", "lp-empty"],
                )
                .unwrap()
                .is_none()
    })
    .await;

    // Referenced projects were only hidden and kept their sessions unarchived.
    let cloud_row = hub
        .flock_get_value(&ws_ref, &mf_ref, &["localProject", "lp-cloud"])
        .unwrap()
        .expect("lp-cloud retained");
    assert_eq!(cloud_row["standaloneVisible"], json!(false));
    assert!(
        !hub.read_session_meta_entry(&ws_ref, "s-cloud")
            .unwrap()
            .unwrap()
            .is_archived
    );

    let stale_row = hub
        .flock_get_value(&ws_stale, &mf_stale, &["localProject", "lp-stale"])
        .unwrap()
        .expect("lp-stale retained");
    assert_eq!(stale_row["standaloneVisible"], json!(false));
    assert!(
        !hub.read_session_meta_entry(&ws_stale, "s-stale")
            .unwrap()
            .unwrap()
            .is_archived
    );

    // Authoritative empty cloud workspace removed unreferenced project & archived its session.
    assert!(
        hub.flock_get_value(&ws_empty, &mf_empty, &["localProject", "lp-empty"])
            .unwrap()
            .is_none()
    );
    assert!(
        hub.read_session_meta_entry(&ws_empty, "s-empty")
            .unwrap()
            .unwrap()
            .is_archived
    );
    assert_eq!(std::fs::read_to_string(&keep_file).unwrap(), "preserve\n");
}

#[tokio::test]
async fn delete_local_project_distinguishes_read_failure_unconfirmed_catalog_cleanup_worktrees_and_remote_repo()
 {
    let tmp = tempfile::tempdir().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&repo_dir).unwrap();
    let keep_file = repo_dir.join("README.md");
    std::fs::write(&keep_file, "keep\n").unwrap();

    let mid = MachineId("m-edge-1".to_string());
    let owner_uid = "local:owner-edge";
    let ws_err = WorkspaceId("lw_err_1".to_string());
    let ws_unlisted = WorkspaceId("lw_unlisted_1".to_string());
    let ws_ctrl = WorkspaceId("lw_ctrl_1".to_string());

    // Note: ws_unlisted is intentionally omitted from workspace-catalog.json and identity is
    // non-local or missing entry in catalog, so Missing wf:workspace must NOT delete blindly.
    write_multi_workspace_catalog(
        &data_dir,
        &mid.0,
        owner_uid,
        json!([
            {
                "workspaceId": ws_err.0,
                "name": "Err WS",
                "slug": "local",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active"
            },
            {
                "workspaceId": ws_ctrl.0,
                "name": "Ctrl Local",
                "slug": "local",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active"
            },
            {
                "workspaceId": "ws_remote_ctx",
                "name": "Remote Present",
                "slug": "remote-ctx",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active"
            }
        ]),
    );

    let hub = lody_engine::LoroEngineHub::open_dir(&data_dir, mid.clone()).expect("open hub");
    let dp = Arc::new(CatalogControlDataPlane {
        inner: Arc::clone(&hub),
        fail_wf_baseline: AtomicBool::new(true),
        fail_wf_scan: AtomicBool::new(false),
        error_ws: ws_err.0.clone(),
        error_signal: WatchSignal::default(),
    });
    let (runtime, _, push_sink) = build_delete_runtime(
        &data_dir,
        &mid,
        Some(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>),
        None,
    );

    for ws in [&ws_err, &ws_unlisted, &ws_ctrl] {
        register_machine_in_meta(&hub, ws, &mid.0, owner_uid);
    }

    let mf_err = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws_err.0, mid.0),
    };
    let wf_err = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws_err.0),
    };
    seed_local_project(&hub, &ws_err, &mid.0, "lp-err", &repo_dir, 100, json!({}));
    seed_local_project_session(&hub, &ws_err, &mid.0, "s-err", "lp-err", None, false);
    seed_delete_command(
        &hub,
        &ws_err,
        &mid.0,
        "lp-err",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );
    // Barrier row on ws_err that sorts AFTER lp-err and clears at should_apply_delete_command.
    seed_local_project(
        &hub,
        &ws_err,
        &mid.0,
        "lp-zzz-barrier",
        &repo_dir,
        300,
        json!({}),
    );
    seed_delete_command(
        &hub,
        &ws_err,
        &mid.0,
        "lp-zzz-barrier",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );

    let mf_unlisted = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws_unlisted.0, mid.0),
    };
    seed_local_project(
        &hub,
        &ws_unlisted,
        &mid.0,
        "lp-unlisted",
        &repo_dir,
        100,
        json!({}),
    );
    seed_delete_command(
        &hub,
        &ws_unlisted,
        &mid.0,
        "lp-unlisted",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );

    let mf_ctrl = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws_ctrl.0, mid.0),
    };
    let wf_ctrl = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws_ctrl.0),
    };
    seed_local_project(
        &hub,
        &ws_ctrl,
        &mid.0,
        "lp-cleanup",
        &repo_dir,
        100,
        json!({}),
    );
    seed_delete_command(
        &hub,
        &ws_ctrl,
        &mid.0,
        "lp-cleanup",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid, "cleanupWorktrees": true }),
    );
    seed_local_project(
        &hub,
        &ws_ctrl,
        &mid.0,
        "lp-positive-ctrl",
        &repo_dir,
        100,
        json!({}),
    );
    seed_local_project_session(
        &hub,
        &ws_ctrl,
        &mid.0,
        "s-positive-ctrl",
        "lp-positive-ctrl",
        None,
        false,
    );
    seed_delete_command(
        &hub,
        &ws_ctrl,
        &mid.0,
        "lp-positive-ctrl",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );

    // Phase 1: baseline inspection fails on ws_err while ws_unlisted lacks catalog/wf evidence,
    // and ws_ctrl executes positive control offline pure-local removal + refuses cleanupWorktrees=true.
    let mut err_rx = dp.error_signal.subscribe();
    runtime.notify_data_plane_room_changed(&ws_err, &mf_err);
    runtime.notify_data_plane_room_changed(&ws_unlisted, &mf_unlisted);
    runtime.notify_data_plane_room_changed(&ws_ctrl, &mf_ctrl);

    tokio::time::timeout(Duration::from_secs(3), async {
        while *err_rx.borrow() < 1 {
            err_rx.changed().await.expect("error watch closed");
        }
    })
    .await
    .expect("baseline failure observed");

    wait_for_mf_condition(
        &push_sink,
        "ws_err barrier + ws_ctrl positive control",
        || {
            hub.flock_get_value(
                &ws_err,
                &mf_err,
                &["cmd", "deleteLocalProject", "lp-zzz-barrier"],
            )
            .unwrap()
            .is_none()
                && hub
                    .flock_get_value(
                        &ws_ctrl,
                        &mf_ctrl,
                        &["cmd", "deleteLocalProject", "lp-positive-ctrl"],
                    )
                    .unwrap()
                    .is_none()
        },
    )
    .await;

    // ws_err baseline failure must leave lp-err untouched, session unarchived, command pending, no receipt.
    assert!(
        hub.flock_get_value(&ws_err, &mf_err, &["localProject", "lp-err"])
            .unwrap()
            .is_some()
    );
    assert!(
        hub.flock_get_value(&ws_err, &mf_err, &["cmd", "deleteLocalProject", "lp-err"])
            .unwrap()
            .is_some()
    );
    assert!(
        !hub.read_session_meta_entry(&ws_err, "s-err")
            .unwrap()
            .unwrap()
            .is_archived
    );
    assert!(!has_persisted_receipt(&data_dir, &ws_err.0, "lp-err"));

    // Positive control pure-local offline removal succeeded without wf:workspace existing.
    assert!(
        hub.flock_get_value(&ws_ctrl, &mf_ctrl, &["localProject", "lp-positive-ctrl"])
            .unwrap()
            .is_none()
    );
    assert!(
        hub.read_session_meta_entry(&ws_ctrl, "s-positive-ctrl")
            .unwrap()
            .unwrap()
            .is_archived
    );

    // cleanupWorktrees=true must NOT fabricate status=completed or remove lp-cleanup.
    let cleanup_cmd = hub
        .flock_get_value(
            &ws_ctrl,
            &mf_ctrl,
            &["cmd", "deleteLocalProject", "lp-cleanup"],
        )
        .unwrap()
        .expect("cleanupWorktrees=true command remains pending without false completion");
    assert!(cleanup_cmd.get("status").is_none());
    assert!(cleanup_cmd.get("cleanupResult").is_none());
    assert!(
        hub.flock_get_value(&ws_ctrl, &mf_ctrl, &["localProject", "lp-cleanup"])
            .unwrap()
            .is_some()
    );

    // Unlisted workspace without local wf:workspace must remain intact with no receipt.
    assert!(
        hub.flock_get_value(&ws_unlisted, &mf_unlisted, &["localProject", "lp-unlisted"])
            .unwrap()
            .is_some()
    );
    assert!(
        hub.flock_get_value(
            &ws_unlisted,
            &mf_unlisted,
            &["cmd", "deleteLocalProject", "lp-unlisted"]
        )
        .unwrap()
        .is_some()
    );
    assert!(!has_persisted_receipt(
        &data_dir,
        &ws_unlisted.0,
        "lp-unlisted"
    ));

    // Phase 2: baseline exists now, but flock_scan_prefix on wf_err fails -> must STILL fail closed!
    hub.flock_put_batch(
        &ws_err,
        &wf_err,
        &[(
            &["project", "grp-err"],
            &json!({
                "id": "grp-err",
                "name": "Err Group",
                "members": [
                    { "source": { "kind": "local", "machineId": mid.0, "localProjectId": "lp-err" } }
                ]
            }),
        )],
    )
    .expect("seed wf_err");
    dp.fail_wf_baseline.store(false, Ordering::SeqCst);
    dp.fail_wf_scan.store(true, Ordering::SeqCst);
    seed_delete_command(
        &hub,
        &ws_err,
        &mid.0,
        "lp-zzz-barrier",
        json!({ "v": 1, "requestedAt": 201, "requestedBy": owner_uid }),
    );
    let target_err = *err_rx.borrow() + 1;
    runtime.notify_data_plane_room_changed(&ws_err, &wf_err);
    tokio::time::timeout(Duration::from_secs(3), async {
        while *err_rx.borrow() < target_err {
            err_rx.changed().await.expect("error watch closed");
        }
    })
    .await
    .expect("scan failure observed");
    wait_for_mf_condition(&push_sink, "ws_err scan-failure barrier", || {
        hub.flock_get_value(
            &ws_err,
            &mf_err,
            &["cmd", "deleteLocalProject", "lp-zzz-barrier"],
        )
        .unwrap()
        .is_none()
    })
    .await;
    assert!(
        hub.flock_get_value(&ws_err, &mf_err, &["localProject", "lp-err"])
            .unwrap()
            .is_some()
    );
    assert!(
        hub.flock_get_value(&ws_err, &mf_err, &["cmd", "deleteLocalProject", "lp-err"])
            .unwrap()
            .is_some()
    );
    assert!(!has_persisted_receipt(&data_dir, &ws_err.0, "lp-err"));

    // Phase 3: clear wf_scan error and notify wf_err -> lp-err hides and preserves s-err!
    dp.fail_wf_scan.store(false, Ordering::SeqCst);
    runtime.notify_data_plane_room_changed(&ws_err, &wf_err);
    wait_for_mf_condition(
        &push_sink,
        "ws_err recovery after scan error cleared",
        || {
            hub.flock_get_value(&ws_err, &mf_err, &["cmd", "deleteLocalProject", "lp-err"])
                .unwrap()
                .is_none()
        },
    )
    .await;
    let recovered_err = hub
        .flock_get_value(&ws_err, &mf_err, &["localProject", "lp-err"])
        .unwrap()
        .expect("lp-err hidden after recovery");
    assert_eq!(recovered_err["standaloneVisible"], json!(false));
    assert!(
        !hub.read_session_meta_entry(&ws_err, "s-err")
            .unwrap()
            .unwrap()
            .is_archived
    );

    // Phase 4: legacy remoteRepo default GitHub fallback prevents deleting referenced project.
    seed_local_project(
        &hub,
        &ws_ctrl,
        &mid.0,
        "lp-remote-ref",
        &repo_dir,
        100,
        json!({
            "remoteRepo": {
                "provider": "github",
                "baseUrl": "https://github.com",
                "repoPath": "acme/legacy"
            }
        }),
    );
    seed_local_project_session(
        &hub,
        &ws_ctrl,
        &mid.0,
        "s-remote-ref",
        "lp-remote-ref",
        None,
        false,
    );
    hub.flock_put_batch(
        &ws_ctrl,
        &wf_ctrl,
        &[(
            &["project", "grp-remote"],
            &json!({
                "id": "grp-remote",
                "name": "Remote Ref",
                "members": [
                    { "source": { "kind": "github", "repoFullName": "ACME/LEGACY", "preferLocal": true } }
                ]
            }),
        )],
    )
    .expect("seed wf_ctrl");
    seed_delete_command(
        &hub,
        &ws_ctrl,
        &mid.0,
        "lp-remote-ref",
        json!({ "v": 1, "requestedAt": 200, "requestedBy": owner_uid }),
    );
    runtime.notify_data_plane_room_changed(&ws_ctrl, &wf_ctrl);
    wait_for_mf_condition(&push_sink, "remoteRepo fallback hide", || {
        hub.flock_get_value(
            &ws_ctrl,
            &mf_ctrl,
            &["cmd", "deleteLocalProject", "lp-remote-ref"],
        )
        .unwrap()
        .is_none()
    })
    .await;
    let remote_row = hub
        .flock_get_value(&ws_ctrl, &mf_ctrl, &["localProject", "lp-remote-ref"])
        .unwrap()
        .expect("remoteRepo referenced project retained");
    assert_eq!(remote_row["standaloneVisible"], json!(false));
    assert!(
        !hub.read_session_meta_entry(&ws_ctrl, "s-remote-ref")
            .unwrap()
            .unwrap()
            .is_archived
    );

    assert_eq!(std::fs::read_to_string(&keep_file).unwrap(), "keep\n");
}
