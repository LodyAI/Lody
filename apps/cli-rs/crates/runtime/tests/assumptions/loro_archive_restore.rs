use super::*;
use lody_app::ApplicationService as _;
use lody_ports::{
    AcpInboundEvent, DataPlaneRoom, DataPlaneSyncPort, ErrorCode, LoroPendingUserTurn,
    McpServerMount, PermissionDecision, SteerVerdict,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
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

    fn subscribe_next(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let mut rx = self.tx.subscribe();
        let target = *rx.borrow() + 1;
        async move {
            while *rx.borrow() < target {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        }
    }
}

#[derive(Default)]
struct RecordingAcpState {
    actions: Mutex<Vec<String>>,
    launch_cwds: Mutex<Vec<PathBuf>>,
    mcp_mounts: Mutex<Vec<Vec<McpServerMount>>>,
    reply_notify: WatchSignal,
    cancel_notify: WatchSignal,
    terminate_notify: WatchSignal,
    sink_notify: WatchSignal,
    prompt_notify: WatchSignal,
    launch_entered: WatchSignal,
    launch_gate: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    sinks: Mutex<VecDeque<Arc<dyn AcpEventSink>>>,
}

struct RecordingAcpSession {
    state: Arc<RecordingAcpState>,
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for RecordingAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp-rec-1"
    }

    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state
            .actions
            .lock()
            .expect("actions")
            .push(format!("send_prompt:{prompt}"));
        self.state.prompt_notify.signal();
        Ok(())
    }

    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }

    fn reply_permission(&self, decision: &PermissionDecision) -> PortResult<()> {
        let tag = if decision.cancelled {
            "cancelled".to_string()
        } else {
            decision
                .selected_option_id
                .clone()
                .unwrap_or_else(|| "selected".to_string())
        };
        self.state
            .actions
            .lock()
            .expect("actions")
            .push(format!("reply_permission:{}:{tag}", decision.request_id));
        self.state.reply_notify.signal();
        Ok(())
    }

    fn cancel_turn(&self) -> PortResult<()> {
        self.state
            .actions
            .lock()
            .expect("actions")
            .push("cancel_turn".to_string());
        self.state.cancel_notify.signal();
        self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "cancelled".to_string(),
        });
        Ok(())
    }

    fn terminate(&self) -> PortResult<()> {
        self.state
            .actions
            .lock()
            .expect("actions")
            .push("terminate".to_string());
        self.state.terminate_notify.signal();
        Ok(())
    }
}

struct StubArtifacts;

impl lody_ports::ArtifactRegistryPort for StubArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }

    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: cfg.agent_type.clone(),
            command: PathBuf::from("true"),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: cwd.to_path_buf(),
            mcp_mounts,
            resume_session_id: None,
            session_config: None,
        })
    }

    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "stub"))
    }
}

struct RecordingAcpLauncher {
    state: Arc<RecordingAcpState>,
}

impl AcpLauncherPort for RecordingAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        if let Some(title_session) = maybe_launch_test_title_session(spec, &sink) {
            return Ok(title_session);
        }
        self.state
            .mcp_mounts
            .lock()
            .expect("MCP mounts")
            .push(spec.mcp_mounts.clone());
        self.state
            .launch_cwds
            .lock()
            .expect("launch_cwds")
            .push(spec.cwd.clone());
        let gate_rx = self.state.launch_gate.lock().expect("launch_gate").take();
        if let Some(rx) = gate_rx {
            self.state.launch_entered.signal();
            assert!(rx.recv().is_ok());
        }
        self.state
            .sinks
            .lock()
            .expect("sinks")
            .push_back(Arc::clone(&sink));
        self.state.sink_notify.signal();
        Ok(Box::new(RecordingAcpSession {
            state: Arc::clone(&self.state),
            sink,
        }))
    }
}

async fn wait_for_acp_sink(state: &RecordingAcpState) -> Arc<dyn AcpEventSink> {
    tokio::time::timeout(Duration::from_secs(2), async {
        let mut rx = state.sink_notify.subscribe();
        loop {
            if let Some(sink) = state.sinks.lock().expect("sinks").pop_front() {
                return sink;
            }
            if rx.changed().await.is_err() {
                panic!("sink watch closed");
            }
        }
    })
    .await
    .expect("ACP sink was never registered")
}

struct WatchPushSink {
    meta_notify: WatchSignal,
    doc_notify: WatchSignal,
    presence_notify: WatchSignal,
    last_presences: Mutex<Vec<(String, Option<Value>)>>,
}

impl Default for WatchPushSink {
    fn default() -> Self {
        Self {
            meta_notify: WatchSignal::default(),
            doc_notify: WatchSignal::default(),
            presence_notify: WatchSignal::default(),
            last_presences: Mutex::new(Vec::new()),
        }
    }
}

impl lody_ports::DataPlanePushSink for WatchPushSink {
    fn notify_room_updated(&self, _workspace_id: &str, room: DataPlaneRoom) {
        match room {
            DataPlaneRoom::Meta => self.meta_notify.signal(),
            DataPlaneRoom::Doc { .. } => self.doc_notify.signal(),
            DataPlaneRoom::FlockDoc { .. } | DataPlaneRoom::RoostStream { .. } => {}
        }
    }

    fn push_session_presence(&self, _workspace_id: &str, session_id: &str, status: Option<Value>) {
        self.last_presences
            .lock()
            .expect("presences")
            .push((session_id.to_string(), status));
        self.presence_notify.signal();
    }
}

fn build_real_loro_runtime_with_hub_and_dp(
    data_dir: &Path,
    mid: &MachineId,
    hub: Arc<lody_engine::LoroEngineHub>,
    dp: Arc<dyn DataPlaneSyncPort>,
    acp_state: Arc<RecordingAcpState>,
    history: Arc<MemoryHistory>,
    inbox: Arc<dyn InboxStorePort>,
) -> (
    DaemonRuntime,
    Arc<lody_engine::RepoEngineClient>,
    Arc<WatchPushSink>,
) {
    let repo = Arc::new(lody_engine::RepoEngineClient::new(hub));
    let push_sink = Arc::new(WatchPushSink::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: data_dir.to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&repo) as Arc<dyn EnginePort>,
            history,
            inbox,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubArtifacts),
            acp: Arc::new(RecordingAcpLauncher { state: acp_state }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(80),
    )
    .with_permission_timeout(Duration::from_secs(60))
    .with_data_plane(dp);
    runtime.set_offered_message_wait(std::time::Duration::ZERO);
    runtime
        .set_data_plane_push_sink(Arc::clone(&push_sink) as Arc<dyn lody_ports::DataPlanePushSink>);
    (runtime, repo, push_sink)
}

fn build_real_loro_runtime(
    data_dir: &Path,
    mid: &MachineId,
    acp_state: Arc<RecordingAcpState>,
    history: Arc<MemoryHistory>,
    inbox: Arc<dyn InboxStorePort>,
) -> (
    DaemonRuntime,
    Arc<lody_engine::LoroEngineHub>,
    Arc<lody_engine::RepoEngineClient>,
    Arc<WatchPushSink>,
) {
    let hub =
        lody_engine::LoroEngineHub::open_dir(data_dir, mid.clone()).expect("open LoroEngineHub");
    let dp = Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>;
    let (runtime, repo, push_sink) = build_real_loro_runtime_with_hub_and_dp(
        data_dir,
        mid,
        Arc::clone(&hub),
        dp,
        acp_state,
        history,
        inbox,
    );
    (runtime, hub, repo, push_sink)
}

fn seed_loro_session_with_agent(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    mid: &MachineId,
    sid: &str,
    is_archived: bool,
) {
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    let cfg_val = json!({
        "id": "cfg-1",
        "machineId": mid.0,
        "cliType": "custom",
        "agentType": "ok",
        "name": "Ok",
        "customAcp": { "command": "/bin/ok-acp", "args": [] },
        "env": {}
    });
    hub.flock_put_batch(ws, &mf_room, &[(&["agentConfig", "cfg-1"], &cfg_val)])
        .expect("seed agentConfig");

    let meta_room = DataPlaneRoom::Meta;
    let room_id = format!("session-{sid}");
    hub.flock_put_batch(
        ws,
        &meta_room,
        &[
            (&["e", &room_id], &json!(true)),
            (&["m", &room_id, "id"], &json!(sid)),
            (&["m", &room_id, "machineId"], &json!(mid.0)),
            (&["m", &room_id, "userId"], &json!("u_host")),
            (&["m", &room_id, "cliType"], &json!("custom")),
            (&["m", &room_id, "agentType"], &json!("ok")),
            (&["m", &room_id, "agentConfigId"], &json!("cfg-1")),
            (&["m", &room_id, "isArchived"], &json!(is_archived)),
            (&["m", &room_id, "status"], &json!({ "type": "idle" })),
        ],
    )
    .expect("seed session meta");
}

fn set_loro_session_archived(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    archived: bool,
) {
    let room_id = format!("session-{sid}");
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::Meta,
        &[(&["m", &room_id, "isArchived"], &json!(archived))],
    )
    .expect("update isArchived");
}

fn seed_stale_machine_commands(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    mid: &MachineId,
    sid: &str,
) {
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    let val = json!({ "v": 1, "requestedAt": 1 });
    hub.flock_put_batch(
        ws,
        &mf_room,
        &[
            (&["cmd", "archiveSession", sid], &val),
            (&["cmd", "deleteSession", sid], &val),
        ],
    )
    .expect("seed stale machine commands");
}

async fn wait_until_loro_handled(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    expected_turn_id: &str,
    push_sink: &WatchPushSink,
) {
    let mut last_observed = "missing".to_string();
    let res = tokio::time::timeout(Duration::from_secs(3), async {
        let mut rx = push_sink.meta_notify.subscribe();
        loop {
            match hub.read_session_meta_entry(ws, sid) {
                Ok(Some(info)) => {
                    if info.last_handled_user_msg_id.as_deref() == Some(expected_turn_id) {
                        return;
                    }
                    last_observed = format!(
                        "last_handled={:?}, processing={:?}, latest={:?}, last_canceled={:?}",
                        info.last_handled_user_msg_id,
                        info.processing_user_msg_id,
                        info.latest_user_msg_id,
                        info.last_canceled_turn
                    );
                }
                Ok(None) => last_observed = "none".to_string(),
                Err(err) => last_observed = format!("err={err}"),
            }
            tokio::select! {
                changed = rx.changed() => {
                    if changed.is_err() {
                        panic!("meta notify closed");
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(15)) => {}
            }
        }
    })
    .await;
    assert!(
        res.is_ok(),
        "timed out waiting for Loro session '{sid}' turn '{expected_turn_id}' handled ({last_observed})"
    );
}

async fn wait_until_live_state(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
    sid: &SessionId,
    expected_state: &str,
    push_sink: &WatchPushSink,
) {
    let mut last_state = String::new();
    let res = tokio::time::timeout(Duration::from_secs(3), async {
        let mut rx = push_sink.presence_notify.subscribe();
        loop {
            let live = runtime
                .session_live_status(caller, ws, sid, false)
                .expect("live status query");
            last_state = live.state.clone();
            if live.state == expected_state {
                return;
            }
            tokio::select! {
                changed = rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(15)) => {}
            }
        }
    })
    .await;
    assert!(
        res.is_ok(),
        "timed out waiting for session {} live state '{expected_state}' (last observed '{last_state}')",
        sid.0
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_archive_restore_uses_fresh_slot_blocks_archived_and_stale_commands_cannot_steal() {
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_restore_test".to_string());
    let ws = WorkspaceId("lw_restore_test".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime, hub, repo, push_sink) = build_real_loro_runtime(
        temp.path(),
        &mid,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );

    let sid_main = SessionId("s_restore_main".to_string());
    let sid_child = SessionId("s_restore_child".to_string());
    let sid_stop = SessionId("s_active_stop".to_string());
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid_main.0, false);
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid_child.0, true);
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid_stop.0, false);

    // 1. Run Turn 1 on s_main to completion (populating a live warm slot).
    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    let disp1 = runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &sid_main,
            LoroPendingUserTurn {
                turn_id: "t_main_1".to_string(),
                user_id: Some("u_host".to_string()),
                prompt: "turn 1 before archive".to_string(),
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
        .expect("dispatch turn 1");
    assert_eq!(disp1, "accepted");
    let sink1 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("turn 1 prompt sent");
    sink1.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply 1".to_string(),
    });
    sink1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid_main.0, "t_main_1", &push_sink).await;

    // 2. Archive s_main via Meta and confirm terminated slot is evicted & blocks turns.
    let presence_wait = push_sink.presence_notify.subscribe_next();
    set_loro_session_archived(&hub, &ws, &sid_main.0, true);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), presence_wait)
        .await
        .expect("archive presence cleared");
    wait_until_live_state(&runtime, &caller, &ws, &sid_main, "unknown", &push_sink).await;

    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_main,
                LoroPendingUserTurn {
                    turn_id: "t_while_archived".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "must not run while archived".to_string(),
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
            .expect("offer_rpc_turn while archived"),
        "not-owned"
    );
    let send_err = runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid_main.clone(),
                turn_id: TurnId("t_chat_while_archived".to_string()),
                custom_acp: None,
                prompt: "chat while archived".to_string(),
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect_err("SendChat while archived must fail");
    assert_eq!(send_err.code(), ErrorCode::SessionArchived);

    // Child session stays archived and ignores Doc triggers too.
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_child,
                LoroPendingUserTurn {
                    turn_id: "t_child_archived".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "archived child must not run".to_string(),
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
            .expect("offer_rpc_turn on archived child"),
        "not-owned"
    );

    let prompts_before_restore = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .count();
    assert_eq!(prompts_before_restore, 1);

    // 3. Restore s_main (leaving s_child archived), inject stale Flock commands, and run Turn 2.
    set_loro_session_archived(&hub, &ws, &sid_main.0, false);
    seed_stale_machine_commands(&hub, &ws, &mid, &sid_main.0);
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    runtime.notify_data_plane_room_changed(&ws, &mf_room);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    let disp2 = runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &sid_main,
            LoroPendingUserTurn {
                turn_id: "t_main_2".to_string(),
                user_id: Some("u_host".to_string()),
                prompt: "turn 2 after restore".to_string(),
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
        .expect("dispatch turn 2 after restore");
    assert_eq!(disp2, "accepted");

    let sink2 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_2)
        .await
        .expect("turn 2 prompt sent on fresh slot");

    // Re-inject stale archive/delete commands mid-turn to prove they cannot steal the running request.
    seed_stale_machine_commands(&hub, &ws, &mid, &sid_main.0);
    runtime.notify_data_plane_room_changed(&ws, &mf_room);

    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply 2".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid_main.0, "t_main_2", &push_sink).await;

    let main_after = hub
        .read_session_meta_entry(&ws, &sid_main.0)
        .expect("read main meta")
        .expect("main session must still exist after stale commands");
    assert!(!main_after.is_archived);
    assert_eq!(
        hub.flock_get_value(&ws, &mf_room, &["cmd", "archiveSession", &sid_main.0])
            .expect("check stale archive cleared"),
        None
    );
    assert_eq!(
        hub.flock_get_value(&ws, &mf_room, &["cmd", "deleteSession", &sid_main.0])
            .expect("check stale delete cleared"),
        None
    );

    // Child session remains archived even after parent/main restore.
    assert!(
        hub.read_session_meta_entry(&ws, &sid_child.0)
            .expect("read child meta")
            .expect("child exists")
            .is_archived
    );

    // 4. Deletion boundary: deleting s_main in Meta releases its slot and blocks future turns.
    let mut del_snap = repo
        .read_session_meta(&ws, &sid_main)
        .expect("read meta")
        .expect("meta present");
    del_snap.deleted = true;
    repo.upsert_session_meta(&del_snap).expect("delete meta");
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(&runtime, &caller, &ws, &sid_main, "unknown", &push_sink).await;

    // 5. Active Stop boundary: active Stop on s_stop cancels turn and Meta event does not clear it.
    let prompt_stop = acp_state.prompt_notify.subscribe_next();
    let disp_stop = runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &sid_stop,
            LoroPendingUserTurn {
                turn_id: "t_stop_1".to_string(),
                user_id: Some("u_host".to_string()),
                prompt: "turn to be stopped".to_string(),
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
        .expect("dispatch turn on s_stop");
    assert_eq!(disp_stop, "accepted");
    let sink_stop = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_stop)
        .await
        .expect("stop target prompt sent");
    let cancel_wait = acp_state.cancel_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid_stop.clone(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect("cancel s_stop");
    tokio::time::timeout(Duration::from_secs(2), cancel_wait)
        .await
        .expect("ACP cancel_turn called");
    sink_stop.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "cancelled".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid_stop.0, "t_stop_1", &push_sink).await;
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    let all_prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        all_prompts,
        vec![
            "send_prompt:turn 1 before archive",
            "send_prompt:turn 2 after restore",
            "send_prompt:turn to be stopped",
        ]
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn app_command_archive_then_loro_restore_allows_new_send_chat_on_fresh_actor() {
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_actor_restore".to_string());
    let ws = WorkspaceId("lw_actor_restore".to_string());
    let sid = SessionId("s_actor_restore".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime, hub, _, push_sink) = build_real_loro_runtime(
        temp.path(),
        &mid,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );

    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_actor_1".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "actor turn 1".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create session");
    let handle1 = runtime.session_handle(&ws, &sid).expect("actor 1");
    let sink1 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("actor prompt 1");
    sink1.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "actor reply 1".to_string(),
    });
    sink1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle1, false).await;

    runtime
        .execute_async(
            &caller,
            AppCommand::ArchiveSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
            },
        )
        .await
        .expect("archive session");
    assert!(handle1.is_closed(), "archived actor must close");

    let blocked = runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_actor_blocked".to_string()),
                custom_acp: None,
                prompt: "must fail while archived".to_string(),
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect_err("SendChat while archived must fail");
    assert_eq!(blocked.code(), ErrorCode::SessionArchived);

    set_loro_session_archived(&hub, &ws, &sid.0, false);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let _ = push_sink;

    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_actor_2".to_string()),
                custom_acp: None,
                prompt: "actor turn 2 after restore".to_string(),
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("SendChat after restore must succeed");
    let handle2 = runtime
        .session_handle(&ws, &sid)
        .expect("fresh actor spawned after restore");
    assert!(!handle2.is_closed());
    let sink2 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_2)
        .await
        .expect("actor prompt 2");
    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "actor reply 2".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle2, false).await;

    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts,
        vec![
            "send_prompt:actor turn 1",
            "send_prompt:actor turn 2 after restore",
        ]
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn archive_during_active_loro_turn_unwind_then_restore_runs_next_turn_cleanly() {
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_active_arch".to_string());
    let ws = WorkspaceId("lw_active_arch".to_string());
    let sid = SessionId("s_active_arch".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime, hub, _, push_sink) = build_real_loro_runtime(
        temp.path(),
        &mid,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid.0, false);

    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &sid,
            LoroPendingUserTurn {
                turn_id: "t_inflight_1".to_string(),
                user_id: Some("u_host".to_string()),
                prompt: "in flight turn".to_string(),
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
        .expect("dispatch turn 1");
    let _sink1 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("turn 1 running");

    // Archive mid-turn, then restore and dispatch Turn 2.
    set_loro_session_archived(&hub, &ws, &sid.0, true);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(&runtime, &caller, &ws, &sid, "unknown", &push_sink).await;

    let entries_after_archive = hub
        .read_loro_session_history_entries(&ws, &sid.0)
        .expect("read entries after archive");
    assert!(
        !entries_after_archive.iter().any(|e| {
            e.get("error")
                .and_then(Value::as_str)
                .is_some_and(|s| s.contains("ACP disconnected before responding"))
        }),
        "archive mid-turn must not record a spurious ACP disconnect failure: {entries_after_archive:?}"
    );

    set_loro_session_archived(&hub, &ws, &sid.0, false);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                LoroPendingUserTurn {
                    turn_id: "t_after_unwind_2".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "turn 2 after unwind restore".to_string(),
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
            .expect("dispatch turn 2"),
        "accepted"
    );
    let sink2 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_2)
        .await
        .expect("turn 2 prompt sent");
    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "done".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid.0, "t_after_unwind_2", &push_sink).await;

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn compound_child_archive_parent_worktree_lease_restore_permission_and_stale_cancel() {
    use lody_engine::FlockProjectStore;
    use lody_ports::{LoroSessionDocMutation, ProjectStorePort as _};
    use lody_worktree::GitWorktreeManager;
    use std::process::Command;

    fn run_git_cmd(repo: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    let temp = tempfile::tempdir().expect("tempdir");
    let fake_home = temp.path().join("home");
    let data_dir = temp.path().join("data");
    let repos_root = temp.path().join("repos");
    let repo_root = temp.path().join("repo-compound");
    std::fs::create_dir_all(&fake_home).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&repos_root).unwrap();
    std::fs::create_dir_all(&repo_root).unwrap();

    run_git_cmd(&repo_root, &["init", "-b", "main"]);
    run_git_cmd(&repo_root, &["config", "user.email", "test@lody.local"]);
    run_git_cmd(&repo_root, &["config", "user.name", "Lody Test"]);
    std::fs::write(repo_root.join(".gitignore"), ".env\n").unwrap();
    run_git_cmd(&repo_root, &["add", ".gitignore"]);
    run_git_cmd(&repo_root, &["commit", "-m", "init"]);

    let mid = MachineId("m_compound_arch".to_string());
    let ws = WorkspaceId("local".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let hub = lody_engine::LoroEngineHub::open_dir(data_dir.join("engine"), mid.clone())
        .expect("open LoroEngineHub");
    let projects = FlockProjectStore::local(Arc::clone(&hub));
    let project = projects
        .register_project("compound-repo", &repo_root)
        .expect("register project");
    let worktree_mgr = Arc::new(GitWorktreeManager::new(&repos_root));
    let wt_for_assert = GitWorktreeManager::new(&repos_root);
    let repo = Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub)));
    let push_sink = Arc::new(WatchPushSink::default());
    let acp_state = Arc::new(RecordingAcpState::default());
    let home_str = fake_home.to_string_lossy().to_string();

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: data_dir.clone(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(move |_| {
                BTreeMap::from([("HOME".to_string(), home_str.clone())])
            }),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&repo) as Arc<dyn EnginePort>,
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(projects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubArtifacts),
            acp: Arc::new(RecordingAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: worktree_mgr as Arc<dyn WorktreePort>,
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(80),
    )
    .with_permission_timeout(Duration::from_secs(60))
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime.set_offered_message_wait(std::time::Duration::ZERO);
    runtime
        .set_data_plane_push_sink(Arc::clone(&push_sink) as Arc<dyn lody_ports::DataPlanePushSink>);

    let parent_sid = SessionId("s_comp_parent".to_string());
    let child_sid = SessionId("s_comp_child".to_string());
    seed_loro_session_with_agent(&hub, &ws, &mid, &parent_sid.0, false);
    seed_loro_session_with_agent(&hub, &ws, &mid, &child_sid.0, false);
    let project_cfg = json!({
        "kind": "local",
        "localProjectId": project.project_id.0,
        "useWorktree": true,
        "branch": "main",
    });
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (
                &["m", &format!("session-{}", parent_sid.0), "localProjectId"],
                &json!(project.project_id.0),
            ),
            (
                &["m", &format!("session-{}", parent_sid.0), "useWorktree"],
                &json!(true),
            ),
            (
                &["m", &format!("session-{}", parent_sid.0), "baseBranch"],
                &json!("main"),
            ),
            (
                &["m", &format!("session-{}", parent_sid.0), "project"],
                &project_cfg,
            ),
            (
                &["m", &format!("session-{}", child_sid.0), "parentSessionId"],
                &json!(parent_sid.0),
            ),
        ],
    )
    .expect("seed worktree project fields");

    // 1. Parent Turn 1 acquires its own real worktree; keep an in-flight Turn 2 running.
    let prompt_p1 = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &parent_sid,
                LoroPendingUserTurn {
                    turn_id: "t_p1".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "parent turn 1".to_string(),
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
            .expect("dispatch p1"),
        "accepted"
    );
    let sink_p = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_p1)
        .await
        .expect("p1 prompt");
    sink_p.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &parent_sid.0, "t_p1", &push_sink).await;

    let expected_wt = wt_for_assert
        .resolve_session_worktree_path(&project.project_id.0, &parent_sid)
        .expect("parent worktree path");
    assert!(expected_wt.is_dir(), "parent worktree created");
    std::fs::write(expected_wt.join(".env"), "TOKEN=fixture_only\n").unwrap();

    // Start parent in-flight Turn 2 before child runs and is archived.
    let prompt_p2 = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &parent_sid,
                LoroPendingUserTurn {
                    turn_id: "t_p2".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "parent inflight t2".to_string(),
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
            .expect("dispatch p2"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(2), prompt_p2)
        .await
        .expect("p2 prompt");

    // 2. Child enters Turn 1 (with an active permission prompt) in parent's worktree, then is archived.
    let prompt_c1 = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &child_sid,
                LoroPendingUserTurn {
                    turn_id: "t_c1".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "child turn 1".to_string(),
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
            .expect("dispatch c1"),
        "accepted"
    );
    let sink_c = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_c1)
        .await
        .expect("c1 prompt");
    sink_c.on_acp_event(AcpInboundEvent::PermissionRequest {
        request_id: "perm-child-1".to_string(),
        tool_call_id: "tc-child-1".to_string(),
        title: "Child perm?".to_string(),
        options: vec![json!({"optionId":"allow","kind":"allow_once","name":"Allow"})],
        meta: None,
    });
    wait_until_live_state(&runtime, &caller, &ws, &child_sid, "waiting", &push_sink).await;

    let term_wait = acp_state.terminate_notify.subscribe_next();
    set_loro_session_archived(&hub, &ws, &child_sid.0, true);
    seed_stale_machine_commands(&hub, &ws, &mid, &child_sid.0);
    seed_stale_machine_commands(&hub, &ws, &mid, &parent_sid.0);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), term_wait)
        .await
        .expect("child agent terminated on archive");
    wait_until_live_state(&runtime, &caller, &ws, &child_sid, "unknown", &push_sink).await;

    // Parent worktree, `.env`, branch, and in-flight turn remain intact.
    assert!(
        expected_wt.is_dir(),
        "child archive must keep parent worktree"
    );
    assert_eq!(
        std::fs::read_to_string(expected_wt.join(".env")).unwrap(),
        "TOKEN=fixture_only\n"
    );
    assert!(
        run_git_cmd(
            &repo_root,
            &["branch", "--list", &format!("session/{}", parent_sid.0)]
        )
        .contains(&parent_sid.0)
    );
    sink_p.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &parent_sid.0, "t_p2", &push_sink).await;

    // Archive parent directly with gitignored `.env` still present; TS parity preserves worktree,
    // ignored files, and branch across archive/restore rather than deleting immediately.
    let parent_term_wait = acp_state.terminate_notify.subscribe_next();
    set_loro_session_archived(&hub, &ws, &parent_sid.0, true);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), parent_term_wait)
        .await
        .expect("parent agent terminated on archive");
    wait_until_live_state(&runtime, &caller, &ws, &parent_sid, "unknown", &push_sink).await;
    assert!(
        expected_wt.is_dir(),
        "archiving parent must preserve its worktree directory"
    );
    assert_eq!(
        std::fs::read_to_string(expected_wt.join(".env")).expect(".env preserved on archive"),
        "TOKEN=fixture_only\n"
    );
    assert!(
        run_git_cmd(
            &repo_root,
            &["branch", "--list", &format!("session/{}", parent_sid.0)]
        )
        .contains(&parent_sid.0),
        "archiving parent must preserve its session branch"
    );

    // 3. Restore parent, seed legacy Flock commands + stale cancelRequest for t_p1, run Turn 3 with permission (#4289) + stale D04 cancel.
    set_loro_session_archived(&hub, &ws, &parent_sid.0, false);
    seed_stale_machine_commands(&hub, &ws, &mid, &parent_sid.0);
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &[
                "m",
                &format!("session-{}", parent_sid.0),
                "lastCanceledTurn",
            ],
            &json!("t_p1"),
        )],
    )
    .unwrap();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    let prompt_p3 = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &parent_sid,
                LoroPendingUserTurn {
                    turn_id: "t_p3".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "parent restored turn 3".to_string(),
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
            .expect("dispatch p3 after restore"),
        "accepted"
    );
    let sink_p3 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_p3)
        .await
        .expect("p3 prompt on restored slot + rebuilt worktree");
    assert!(expected_wt.is_dir(), "restored parent recreated worktree");

    // Stale D04 cancel targeting old `t_p1` (both Meta marker and targeted CancelSession RPC)
    // must NOT interrupt active `t_p3` on the restored session.
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &[
                "m",
                &format!("session-{}", parent_sid.0),
                "lastCanceledTurn",
            ],
            &json!("t_p1"),
        )],
    )
    .unwrap();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: parent_sid.clone(),
                turn_id: Some(TurnId("t_p1".to_string())),
                subagent_task_id: None,
                cancel_id: Some("stale-rpc-c1".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("stale targeted cancel returns Ok without interrupting t_p3");

    // #4289 Permission request + decision on restored Turn 3 works on the fresh slot.
    let reply_wait = acp_state.reply_notify.subscribe_next();
    let options = vec![json!({"optionId":"allow","kind":"allow_once","name":"Allow"})];
    sink_p3.on_acp_event(AcpInboundEvent::PermissionRequest {
        request_id: "perm-p3".to_string(),
        tool_call_id: "tc-p3".to_string(),
        title: "Run tool on restored worktree?".to_string(),
        options: options.clone(),
        meta: None,
    });
    wait_until_live_state(&runtime, &caller, &ws, &parent_sid, "waiting", &push_sink).await;
    hub.mutate_loro_session_doc(
        &ws,
        &parent_sid.0,
        false,
        &LoroSessionDocMutation::UpsertAssistantToolCall {
            assistant_id: "assistant-t_p3".to_string(),
            tool_call_id: "tc-p3".to_string(),
            title: Some("Run tool on restored worktree?".to_string()),
            status: "waiting_permission".to_string(),
            kind: None,
            raw_input: None,
            raw_output: None,
            content: None,
            meta: None,
            locations: vec![],
            tool_name: Some("Bash".to_string()),
            now_ms: 10,
            permission_request: Some(json!({
                "requestId": "perm-p3",
                "options": options,
                "outcome": { "outcome": "selected", "optionId": "allow" }
            })),
        },
    )
    .unwrap();
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{}", parent_sid.0),
        },
    );
    tokio::time::timeout(Duration::from_secs(2), reply_wait)
        .await
        .expect("permission reply delivered on restored session");

    sink_p3.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &parent_sid.0, "t_p3", &push_sink).await;

    let actions = acp_state.actions.lock().expect("actions").clone();
    let t3_pos = actions
        .iter()
        .position(|a| a == "send_prompt:parent restored turn 3")
        .expect("Turn 3 prompt recorded");
    let actions_after_t3 = &actions[t3_pos..];
    assert!(
        actions_after_t3.contains(&"reply_permission:perm-p3:allow".to_string()),
        "restored session must deliver #4289 permission reply: {actions:?}"
    );
    assert!(
        !actions_after_t3.contains(&"cancel_turn".to_string()),
        "stale cancelRequest for archived/old turn must not cancel restored turn: {actions:?}"
    );

    let cwds = acp_state.launch_cwds.lock().expect("launch_cwds").clone();
    assert_eq!(cwds.len(), 3);
    let expected_wt_canon = std::fs::canonicalize(&expected_wt).unwrap();
    assert_eq!(std::fs::canonicalize(&cwds[0]).unwrap(), expected_wt_canon);
    assert_eq!(std::fs::canonicalize(&cwds[1]).unwrap(), expected_wt_canon);
    assert_eq!(std::fs::canonicalize(&cwds[2]).unwrap(), expected_wt_canon);
    assert_eq!(
        std::fs::read_to_string(expected_wt.join(".env")).expect(".env survives restore"),
        "TOKEN=fixture_only\n"
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_restore_recycled_worktree_attaches_recorded_ts_branch_at_original_commit_and_fails_if_deleted()
 {
    use lody_engine::FlockProjectStore;
    use lody_ports::ProjectStorePort as _;
    use lody_worktree::GitWorktreeManager;
    use std::process::Command;

    fn run_git_cmd(repo: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    let temp = tempfile::tempdir().expect("tempdir");
    let fake_home = temp.path().join("home");
    let data_dir = temp.path().join("data");
    let repos_root = temp.path().join("repos");
    let repo_root = temp.path().join("repo-recycled-branch");
    std::fs::create_dir_all(&fake_home).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&repos_root).unwrap();
    std::fs::create_dir_all(&repo_root).unwrap();

    run_git_cmd(&repo_root, &["init", "-b", "main"]);
    run_git_cmd(&repo_root, &["config", "user.email", "test@lody.local"]);
    run_git_cmd(&repo_root, &["config", "user.name", "Lody Test"]);
    std::fs::write(repo_root.join("base.txt"), "at A\n").unwrap();
    run_git_cmd(&repo_root, &["add", "base.txt"]);
    run_git_cmd(&repo_root, &["commit", "-m", "commit A"]);
    let commit_a = run_git_cmd(&repo_root, &["rev-parse", "HEAD"]);

    // Recorded TS-style branch at A with 0 unique commits while main advances to B.
    run_git_cmd(&repo_root, &["branch", "lody/recovered-work", &commit_a]);
    std::fs::write(repo_root.join("base.txt"), "at B\n").unwrap();
    run_git_cmd(&repo_root, &["add", "base.txt"]);
    run_git_cmd(&repo_root, &["commit", "-m", "commit B"]);
    let commit_b = run_git_cmd(&repo_root, &["rev-parse", "HEAD"]);
    assert_ne!(commit_a, commit_b);

    let mid = MachineId("m_restore_custom_br".to_string());
    let ws = WorkspaceId("local".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let hub = lody_engine::LoroEngineHub::open_dir(data_dir.join("engine"), mid.clone())
        .expect("open hub");
    let projects = FlockProjectStore::local(Arc::clone(&hub));
    let project = projects
        .register_project("recycled-branch-repo", &repo_root)
        .expect("register project");
    let worktree_mgr = Arc::new(GitWorktreeManager::new(&repos_root));
    let wt_for_assert = GitWorktreeManager::new(&repos_root);
    let repo = Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub)));
    let push_sink = Arc::new(WatchPushSink::default());
    let acp_state = Arc::new(RecordingAcpState::default());
    let home_str = fake_home.to_string_lossy().to_string();

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: data_dir.clone(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(move |_| {
                BTreeMap::from([("HOME".to_string(), home_str.clone())])
            }),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&repo) as Arc<dyn EnginePort>,
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(projects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubArtifacts),
            acp: Arc::new(RecordingAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: worktree_mgr as Arc<dyn WorktreePort>,
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(80),
    )
    .with_permission_timeout(Duration::from_secs(60))
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime.set_offered_message_wait(std::time::Duration::ZERO);
    runtime
        .set_data_plane_push_sink(Arc::clone(&push_sink) as Arc<dyn lody_ports::DataPlanePushSink>);

    // 1. Existing recorded branch `lody/recovered-work`, missing worktree dir on disk.
    let sid_custom = SessionId("s_restore_custom".to_string());
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid_custom.0, false);
    let project_cfg = json!({
        "kind": "local",
        "localProjectId": project.project_id.0,
        "useWorktree": true,
        "branch": "main",
    });
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (
                &["m", &format!("session-{}", sid_custom.0), "localProjectId"],
                &json!(project.project_id.0),
            ),
            (
                &["m", &format!("session-{}", sid_custom.0), "useWorktree"],
                &json!(true),
            ),
            (
                &["m", &format!("session-{}", sid_custom.0), "isWorktree"],
                &json!(true),
            ),
            (
                &["m", &format!("session-{}", sid_custom.0), "baseBranch"],
                &json!("main"),
            ),
            (
                &["m", &format!("session-{}", sid_custom.0), "branchName"],
                &json!("lody/recovered-work"),
            ),
            (
                &["m", &format!("session-{}", sid_custom.0), "project"],
                &project_cfg,
            ),
        ],
    )
    .expect("seed custom restore branch meta");

    let prompt_custom = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_custom,
                LoroPendingUserTurn {
                    turn_id: "t_custom_1".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "continue on recovered branch".to_string(),
                    input_blocks: Vec::new(),
                    mcp_server_ids: Vec::new(),
                    cli_type: None,
                    agent_type: None,
                    agent_config_id: None,
                    mode_id: None,
                    model_id: None,
                    config_option_values: BTreeMap::new(),
                    status: "pending".to_string(),
                },
            )
            .expect("dispatch custom restore"),
        "accepted"
    );
    let sink_custom = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_custom)
        .await
        .expect("custom prompt ran");
    sink_custom.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid_custom.0, "t_custom_1", &push_sink).await;

    let custom_wt = wt_for_assert
        .resolve_session_worktree_path(&project.project_id.0, &sid_custom)
        .expect("custom worktree path");
    assert_eq!(
        run_git_cmd(&custom_wt, &["rev-parse", "HEAD"]),
        commit_a,
        "restored worktree must checkout commit A rather than B"
    );
    assert_eq!(
        run_git_cmd(&custom_wt, &["symbolic-ref", "--short", "HEAD"]),
        "lody/recovered-work"
    );
    assert!(
        run_git_cmd(
            &repo_root,
            &["branch", "--list", "session/s_restore_custom"]
        )
        .is_empty(),
        "must not silently create session/s_restore_custom"
    );
    assert_eq!(
        hub.read_session_meta_entry(&ws, &sid_custom.0)
            .unwrap()
            .unwrap()
            .branch_name
            .as_deref(),
        Some("lody/recovered-work")
    );

    // 2. Recorded branch deleted from git: restore fails explicitly without creating branch on B.
    let sid_gone = SessionId("s_restore_gone".to_string());
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid_gone.0, false);
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (
                &["m", &format!("session-{}", sid_gone.0), "localProjectId"],
                &json!(project.project_id.0),
            ),
            (
                &["m", &format!("session-{}", sid_gone.0), "useWorktree"],
                &json!(true),
            ),
            (
                &["m", &format!("session-{}", sid_gone.0), "isWorktree"],
                &json!(true),
            ),
            (
                &["m", &format!("session-{}", sid_gone.0), "baseBranch"],
                &json!("main"),
            ),
            (
                &["m", &format!("session-{}", sid_gone.0), "branchName"],
                &json!("lody/missing-branch"),
            ),
            (
                &["m", &format!("session-{}", sid_gone.0), "project"],
                &project_cfg,
            ),
        ],
    )
    .expect("seed missing restore branch meta");
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_gone,
                LoroPendingUserTurn {
                    turn_id: "t_gone_1".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "must fail explicitly".to_string(),
                    input_blocks: Vec::new(),
                    mcp_server_ids: Vec::new(),
                    cli_type: None,
                    agent_type: None,
                    agent_config_id: None,
                    mode_id: None,
                    model_id: None,
                    config_option_values: BTreeMap::new(),
                    status: "pending".to_string(),
                },
            )
            .expect("dispatch gone restore"),
        "accepted"
    );
    wait_until_loro_handled(&hub, &ws, &sid_gone.0, "t_gone_1", &push_sink).await;
    assert!(
        !wt_for_assert
            .resolve_session_worktree_path(&project.project_id.0, &sid_gone)
            .unwrap()
            .exists(),
        "missing restore branch must not create worktree on B"
    );
    assert!(
        run_git_cmd(&repo_root, &["branch", "--list", "session/s_restore_gone"]).is_empty(),
        "missing restore branch must not silently cut session/s_restore_gone at B"
    );
    assert_eq!(
        acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .filter(|a| a.starts_with("send_prompt:"))
            .count(),
        1,
        "ACP must not be invoked when recorded restore branch is missing"
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_actor_archive_preserves_worktree_ignored_env_branch_and_prepare_race() {
    use lody_engine::FlockProjectStore;
    use lody_ports::ProjectStorePort as _;
    use lody_worktree::GitWorktreeManager;
    use std::process::Command;

    fn run_git_cmd(repo: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    let temp = tempfile::tempdir().expect("tempdir");
    let fake_home = temp.path().join("home");
    let data_dir = temp.path().join("data");
    let repos_root = temp.path().join("repos");
    let repo_root = temp.path().join("repo-actor-arch");
    std::fs::create_dir_all(&fake_home).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&repos_root).unwrap();
    std::fs::create_dir_all(&repo_root).unwrap();

    run_git_cmd(&repo_root, &["init", "-b", "main"]);
    run_git_cmd(&repo_root, &["config", "user.email", "test@lody.local"]);
    run_git_cmd(&repo_root, &["config", "user.name", "Lody Test"]);
    std::fs::write(repo_root.join(".gitignore"), ".env\n").unwrap();
    run_git_cmd(&repo_root, &["add", ".gitignore"]);
    run_git_cmd(&repo_root, &["commit", "-m", "commit A"]);
    let commit_a = run_git_cmd(&repo_root, &["rev-parse", "HEAD"]);

    let mid = MachineId("m_actor_wt_arch".to_string());
    let ws = WorkspaceId("local".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let hub = lody_engine::LoroEngineHub::open_dir(data_dir.join("engine"), mid.clone())
        .expect("open hub");
    let projects = FlockProjectStore::local(Arc::clone(&hub));
    let project = projects
        .register_project("actor-arch-repo", &repo_root)
        .expect("register project");
    let worktree_mgr = Arc::new(GitWorktreeManager::new(&repos_root));
    let wt_for_assert = GitWorktreeManager::new(&repos_root);
    let repo = Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub)));
    let acp_state = Arc::new(RecordingAcpState::default());
    let home_str = fake_home.to_string_lossy().to_string();

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: data_dir.clone(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(move |_| {
                BTreeMap::from([("HOME".to_string(), home_str.clone())])
            }),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&repo) as Arc<dyn EnginePort>,
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(projects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubArtifacts),
            acp: Arc::new(RecordingAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: worktree_mgr as Arc<dyn WorktreePort>,
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(80),
    )
    .with_permission_timeout(Duration::from_secs(60))
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    // 1. Real SessionActor creates worktree on A with 0 unique commits, writes gitignored `.env`, then archives.
    let sid = SessionId("s_actor_wt_1".to_string());
    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_aw_1".to_string()),
                local_project_id: Some(project.project_id.clone()),
                base_branch: Some("main".to_string()),
                use_worktree: true,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "actor turn 1".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create actor session with worktree");
    let handle1 = runtime.session_handle(&ws, &sid).expect("handle 1");
    let sink1 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("actor prompt 1");
    sink1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle1, false).await;

    let expected_wt = wt_for_assert
        .resolve_session_worktree_path(&project.project_id.0, &sid)
        .expect("actor worktree path");
    assert!(expected_wt.is_dir(), "actor worktree created");
    std::fs::write(expected_wt.join(".env"), "ACTOR_ENV=fixture_only\n").unwrap();

    // Archive via AppCommand::ArchiveSession -> calls `handle.archive().await`.
    runtime
        .execute_async(
            &caller,
            AppCommand::ArchiveSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
            },
        )
        .await
        .expect("archive actor session");
    tokio::time::timeout(Duration::from_secs(2), async {
        while !handle1.is_closed() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("archived actor closes");
    assert!(
        expected_wt.is_dir(),
        "SessionActor archive must preserve worktree directory"
    );
    assert_eq!(
        std::fs::read_to_string(expected_wt.join(".env")).expect(".env preserved on actor archive"),
        "ACTOR_ENV=fixture_only\n"
    );
    assert!(
        !run_git_cmd(
            &repo_root,
            &["branch", "--list", &format!("session/{}", sid.0)]
        )
        .is_empty(),
        "SessionActor archive must preserve session branch"
    );

    // Parent advances main from A -> B; restore session and verify cwd + HEAD remain on A with .env intact.
    std::fs::write(repo_root.join("README.md"), "main at B\n").unwrap();
    run_git_cmd(&repo_root, &["add", "README.md"]);
    run_git_cmd(&repo_root, &["commit", "-m", "commit B"]);
    let commit_b = run_git_cmd(&repo_root, &["rev-parse", "HEAD"]);
    assert_ne!(commit_a, commit_b);

    set_loro_session_archived(&hub, &ws, &sid.0, false);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_aw_2".to_string()),
                local_project_id: Some(project.project_id.clone()),
                base_branch: Some("main".to_string()),
                use_worktree: true,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "actor restored turn 2".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("resume restored actor session");
    let handle2 = runtime.session_handle(&ws, &sid).expect("handle 2");
    let sink2 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_2)
        .await
        .expect("actor prompt 2");
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle2, false).await;

    assert_eq!(
        run_git_cmd(&expected_wt, &["rev-parse", "HEAD"]),
        commit_a,
        "restored actor worktree must remain on commit A, not rebuild onto B"
    );
    assert_eq!(
        std::fs::read_to_string(expected_wt.join(".env")).expect(".env preserved on actor restore"),
        "ACTOR_ENV=fixture_only\n"
    );

    // 2. Prepare-vs-Archive race on SessionActor: hold `launch_session` after `ensure_working_directory`, then archive.
    let sid_race = SessionId("s_actor_race".to_string());
    let (gate_tx, gate_rx) = std::sync::mpsc::channel();
    *acp_state.launch_gate.lock().expect("gate lock") = Some(gate_rx);
    let entered = acp_state.launch_entered.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid_race.clone(),
                turn_id: TurnId("t_race_1".to_string()),
                local_project_id: Some(project.project_id.clone()),
                base_branch: Some("main".to_string()),
                use_worktree: true,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "actor prepare race".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create race actor session");
    tokio::time::timeout(Duration::from_secs(2), entered)
        .await
        .expect("actor entered launch_session after ensure_working_directory");
    let race_wt = wt_for_assert
        .resolve_session_worktree_path(&project.project_id.0, &sid_race)
        .expect("race worktree path");
    assert!(race_wt.is_dir());
    std::fs::write(race_wt.join(".env"), "RACE_ENV=fixture_only\n").unwrap();

    runtime
        .execute_async(
            &caller,
            AppCommand::ArchiveSession {
                workspace_id: ws.clone(),
                session_id: sid_race.clone(),
            },
        )
        .await
        .expect("archive actor during prepare");
    gate_tx.send(()).expect("release launch gate");

    assert!(race_wt.is_dir(), "prepare/archive race must keep worktree");
    assert_eq!(
        std::fs::read_to_string(race_wt.join(".env")).expect(".env preserved across prepare race"),
        "RACE_ENV=fixture_only\n"
    );
    assert!(
        !run_git_cmd(
            &repo_root,
            &["branch", "--list", &format!("session/{}", sid_race.0)]
        )
        .is_empty(),
        "prepare/archive race must keep session branch"
    );

    runtime.shutdown().await;
}

fn sync_room_delta_between_hubs(
    src: &lody_engine::LoroEngineHub,
    dst: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    room: &DataPlaneRoom,
) {
    let exported = src
        .export_room_delta(ws, room, None)
        .expect("export room delta");
    if let Some(payload) = exported.payload {
        dst.import_room_delta(ws, room, payload)
            .expect("import room delta");
    }
}

fn set_loro_session_machine_and_status(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    machine_id: &str,
    status: Value,
    processing_turn_id: Option<&str>,
) {
    let room_id = format!("session-{sid}");
    let proc_val = processing_turn_id.map_or(Value::Null, |id| json!(id));
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::Meta,
        &[
            (&["m", &room_id, "machineId"], &json!(machine_id)),
            (&["m", &room_id, "status"], &status),
            (&["m", &room_id, "processingUserMsgId"], &proc_val),
        ],
    )
    .expect("update session meta machine/status");
}

fn write_doc_cancel_request(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    cancel_id: &str,
    turn_id: Option<&str>,
    pause_inbox: bool,
) {
    let room = DataPlaneRoom::Doc {
        doc_id: format!("session-{sid}"),
    };
    let doc = loro::LoroDoc::new();
    if let Ok(existing) = hub.export_room_delta(ws, &room, None)
        && let Some(lody_ports::DataPlaneDelta::DocUpdate { data_base64 }) = existing.payload
    {
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data_base64)
            .expect("decode doc delta");
        doc.import(&bytes).expect("import existing doc");
    }
    let before_vv = doc.oplog_vv();
    let cancel_map = doc.get_map("cancelRequest");
    cancel_map.insert("id", cancel_id).expect("cancel id");
    if let Some(tid) = turn_id {
        cancel_map.insert("turnId", tid).expect("cancel turnId");
    } else {
        cancel_map.delete("turnId").expect("clear cancel turnId");
    }
    cancel_map
        .insert("pauseInbox", pause_inbox)
        .expect("cancel pauseInbox");
    doc.commit();
    let delta = doc
        .export(loro::ExportMode::updates(&before_vv))
        .expect("export doc cancelRequest");
    hub.import_room_delta(
        ws,
        &room,
        lody_ports::DataPlaneDelta::DocUpdate {
            data_base64: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, delta),
        },
    )
    .expect("import doc cancelRequest");
}

fn make_loro_pending_turn(turn_id: &str, prompt: &str) -> LoroPendingUserTurn {
    LoroPendingUserTurn {
        turn_id: turn_id.to_string(),
        user_id: Some("u_host".to_string()),
        prompt: prompt.to_string(),
        input_blocks: Vec::new(),
        mcp_server_ids: Vec::new(),
        agent_config_id: Some("cfg-1".to_string()),
        cli_type: Some("custom".to_string()),
        agent_type: Some("ok".to_string()),
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending".to_string(),
    }
}

fn append_doc_pending_user_turn(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    turn_id: &str,
    prompt: &str,
) {
    hub.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: turn_id.to_string(),
            user_id: "u_host".to_string(),
            author: None,
            status: "pending".to_string(),
            text: prompt.to_string(),
            items: None,
            input_config: json!({
                "prompt": prompt,
                "cliType": "custom",
                "agentType": "ok",
                "agentConfigId": "cfg-1",
            }),
            timestamp: "2026-12-12T10:00:00.000Z".to_string(),
        },
    )
    .expect("append pending user turn");
    hub.update_loro_session_meta_fields(
        ws,
        sid,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!(turn_id))]),
    )
    .expect("update latestUserMsgId");
}

struct ProbeCtx<'a> {
    runtime: &'a DaemonRuntime,
    hub: &'a lody_engine::LoroEngineHub,
    caller: &'a VerifiedPrincipal,
    ws: &'a WorkspaceId,
    acp_state: &'a RecordingAcpState,
    push_sink: &'a WatchPushSink,
}

async fn run_probe_turn_inner(
    ctx: &ProbeCtx<'_>,
    sid_probe: &SessionId,
    turn_id: &str,
    prompt: &str,
    existing_sink: Option<&Arc<dyn AcpEventSink>>,
) -> Arc<dyn AcpEventSink> {
    let prompt_wait = ctx.acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        ctx.runtime
            .dispatch_session_turn(
                ctx.caller,
                ctx.ws,
                sid_probe,
                make_loro_pending_turn(turn_id, prompt)
            )
            .expect("dispatch probe turn"),
        "accepted"
    );
    let sink = match existing_sink {
        Some(warm) => Arc::clone(warm),
        None => wait_for_acp_sink(ctx.acp_state).await,
    };
    tokio::time::timeout(Duration::from_secs(2), prompt_wait)
        .await
        .expect("probe prompt sent");
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: format!("reply:{turn_id}"),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(ctx.hub, ctx.ws, &sid_probe.0, turn_id, ctx.push_sink).await;
    sink
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_multi_machine_foreign_observe_only_and_handoff_preserves_state() {
    let dir_rust = tempfile::tempdir().expect("rust tempdir");
    let dir_ts = tempfile::tempdir().expect("ts tempdir");
    let mid_rust = MachineId("m_rust_a4".to_string());
    let mid_ts = MachineId("m_ts_a4".to_string());
    let ws = WorkspaceId("lw_a4_owner".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime_rust, hub_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime(
        dir_rust.path(),
        &mid_rust,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );
    let hub_ts = lody_engine::LoroEngineHub::open_dir(dir_ts.path(), mid_ts.clone())
        .expect("open independent TS LoroEngineHub");

    let sid_foreign = SessionId("s_a4_foreign".to_string());
    let sid_probe = SessionId("s_a4_probe".to_string());
    seed_loro_session_with_agent(&hub_rust, &ws, &mid_rust, &sid_probe.0, false);
    seed_loro_session_with_agent(&hub_ts, &ws, &mid_ts, &sid_foreign.0, false);
    append_doc_pending_user_turn(&hub_ts, &ws, &sid_foreign.0, "t_ts_1", "ts initial prompt");

    let doc_room_foreign = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", sid_foreign.0),
    };
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &doc_room_foreign);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &doc_room_foreign);

    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_foreign,
                make_loro_pending_turn("t_rust_steal", "rust must not accept foreign"),
            )
            .expect("foreign offer_rpc_turn"),
        "not-owned"
    );
    let steer_foreign = runtime_rust
        .steer_session_rpc(
            &caller,
            &ws,
            &sid_foreign,
            Some("t_ts_1"),
            make_loro_pending_turn("t_rust_steer_steal", "rust must not steer foreign"),
        )
        .expect("foreign steer_session_rpc");
    assert!(!steer_foreign.applied);
    assert!(!steer_foreign.recovery_owned);
    assert_eq!(steer_foreign.disposition, "no-active-turn");

    // Probe turn flushes runner work queues without sleep so we observe steady state.
    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    let probe_sink =
        run_probe_turn_inner(&probe_ctx, &sid_probe, "t_probe_1", "probe flush 1", None).await;

    let foreign_meta = hub_rust
        .read_session_meta_entry(&ws, &sid_foreign.0)
        .expect("read foreign meta")
        .expect("foreign meta present");
    assert_eq!(foreign_meta.machine_id, mid_ts.0);
    assert_eq!(foreign_meta.last_handled_user_msg_id, None);
    let foreign_history = hub_rust
        .read_loro_session_history_entries(&ws, &sid_foreign.0)
        .expect("read foreign history");
    assert_eq!(
        foreign_history[0].get("status").and_then(Value::as_str),
        Some("pending")
    );

    // 2. Explicit handoff to Rust executes pending `t_ts_1`.
    let prompt_ts1 = acp_state.prompt_notify.subscribe_next();
    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        &sid_foreign.0,
        &mid_rust.0,
        json!({ "type": "idle" }),
        None,
    );
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    let sink_ts1 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_ts1)
        .await
        .expect("handed-off t_ts_1 launched on Rust");
    sink_ts1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub_rust, &ws, &sid_foreign.0, "t_ts_1", &push_sink_rust).await;

    // 3. Switch ownership back to TS mid-turn (reusing warm agent) + with an RPC queued turn: Rust must release locally without clobbering TS state or retaining queued turns.
    let prompt_rust_active = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_foreign,
                make_loro_pending_turn("t_rust_active", "rust active before switch away"),
            )
            .expect("dispatch active before handoff back"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(2), prompt_rust_active)
        .await
        .expect("t_rust_active sent prompt on warm agent");
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid_foreign,
        "running",
        &push_sink_rust,
    )
    .await;
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_foreign,
                make_loro_pending_turn("t_rust_queued_stale", "queued before switch away"),
            )
            .expect("queue turn before switch away"),
        "accepted"
    );

    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        &sid_foreign.0,
        &mid_ts.0,
        json!({ "type": "running" }),
        Some("t_ts_owner_next"),
    );
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid_foreign,
        "unknown",
        &push_sink_rust,
    )
    .await;
    run_probe_turn_inner(
        &probe_ctx,
        &sid_probe,
        "t_probe_2",
        "probe flush 2",
        Some(&probe_sink),
    )
    .await;

    let meta_after_switch_away = hub_rust
        .read_session_meta_entry(&ws, &sid_foreign.0)
        .expect("read meta after switch away")
        .expect("meta present");
    assert_eq!(meta_after_switch_away.machine_id, mid_ts.0);
    assert_eq!(
        meta_after_switch_away.processing_user_msg_id.as_deref(),
        Some("t_ts_owner_next"),
        "releasing foreign session must never overwrite new machine processingUserMsgId"
    );
    assert_eq!(
        meta_after_switch_away.last_handled_user_msg_id.as_deref(),
        Some("t_ts_1"),
        "releasing foreign session must not advance or clobber lastHandledUserMsgId"
    );

    // 4. Switching back to Rust must NOT execute stale pre-switch `t_rust_queued_stale`.
    set_loro_session_machine_and_status(
        &hub_rust,
        &ws,
        &sid_foreign.0,
        &mid_rust.0,
        json!({ "type": "idle" }),
        None,
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    run_probe_turn_inner(
        &probe_ctx,
        &sid_probe,
        "t_probe_3",
        "probe flush 3",
        Some(&probe_sink),
    )
    .await;

    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert!(
        !prompts
            .iter()
            .any(|p| p.contains("queued before switch away")),
        "stale rpc_pending_turns must be evicted on foreign release: {prompts:?}"
    );
    assert!(
        prompts.iter().any(|p| p == "send_prompt:ts initial prompt"),
        "handed-off turn must execute once on Rust: {prompts:?}"
    );

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_duplicate_notifications_rpc_during_prep_and_late_crdt_no_rerun() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_rust_dedup".to_string());
    let ws = WorkspaceId("lw_dedup".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime, hub, _repo, push_sink) = build_real_loro_runtime(
        dir.path(),
        &mid,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );

    let sid = SessionId("s_dedup".to_string());
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid.0, false);

    // 1. Duplicate RPC offer while launching + duplicate Meta/Doc notifications.
    let (gate_tx, gate_rx) = std::sync::mpsc::channel();
    *acp_state.launch_gate.lock().expect("gate lock") = Some(gate_rx);
    let entered = acp_state.launch_entered.subscribe_next();
    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_d1", "dedup 1")
            )
            .expect("first offer t_d1"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(2), entered)
        .await
        .expect("t_d1 entered launch gate");
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_d1", "dedup 1")
            )
            .expect("duplicate offer t_d1 while active"),
        "duplicate"
    );
    let doc_room = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", sid.0),
    };
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime.notify_data_plane_room_changed(&ws, &doc_room);
    gate_tx.send(()).expect("release launch gate");

    let sink_1 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("t_d1 prompt sent");
    sink_1.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply:t_d1".to_string(),
    });
    sink_1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid.0, "t_d1", &push_sink).await;
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_d1", "dedup 1")
            )
            .expect("duplicate offer t_d1 after settlement"),
        "already-terminal"
    );

    let probe_ctx = ProbeCtx {
        runtime: &runtime,
        hub: &hub,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink,
    };
    // 2. Run t_d2 then t_d3 so lastHandledUserMsgId advances to t_d3.
    for (tid, prompt) in [("t_d2", "rpc 2"), ("t_d3", "rpc 3")] {
        run_probe_turn_inner(&probe_ctx, &sid, tid, prompt, Some(&sink_1)).await;
    }

    // 3. Simulate late CRDT reconnect syncing a `pending` user row for earlier RPC-settled `t_d2`: must repair to `handled`, never re-run.
    hub.mutate_loro_session_doc(
        &ws,
        &sid.0,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "t_d2".to_string(),
            user_id: "u_host".to_string(),
            author: None,
            status: "pending".to_string(),
            text: "rpc 2".to_string(),
            items: None,
            input_config: json!({
                "prompt": "rpc 2",
                "cliType": "custom",
                "agentType": "ok",
                "agentConfigId": "cfg-1",
            }),
            timestamp: "2026-12-12T10:02:00.000Z".to_string(),
        },
    )
    .expect("simulate late CRDT pending user row for settled t_d2");
    runtime.notify_data_plane_room_changed(&ws, &doc_room);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    run_probe_turn_inner(&probe_ctx, &sid, "t_d4", "rpc 4", Some(&sink_1)).await;

    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts,
        vec![
            "send_prompt:dedup 1",
            "send_prompt:rpc 2",
            "send_prompt:rpc 3",
            "send_prompt:rpc 4",
        ]
    );
    let entries = hub
        .read_loro_session_history_entries(&ws, &sid.0)
        .expect("read history");
    let t_d2_status = entries
        .iter()
        .find(|e| e.get("id").and_then(Value::as_str) == Some("t_d2"))
        .and_then(|e| e.get("status"))
        .and_then(Value::as_str);
    assert_eq!(t_d2_status, Some("handled"));

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_targeted_cancel_isolates_active_turn_pre_start_and_queue() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_rust_cancel".to_string());
    let ws = WorkspaceId("lw_cancel".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime, hub, _repo, push_sink) = build_real_loro_runtime(
        dir.path(),
        &mid,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
    );

    let sid = SessionId("s_cancel_iso".to_string());
    let sid_probe = SessionId("s_cancel_probe".to_string());
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid.0, false);
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid_probe.0, false);

    let probe_ctx = ProbeCtx {
        runtime: &runtime,
        hub: &hub,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink,
    };
    // 1. Run t1 to completion.
    let sink = run_probe_turn_inner(&probe_ctx, &sid, "t_c1", "cancel base 1", None).await;

    // 2. Start t_c2 (held active, reusing warm agent) and queue t_c3 in rpc_pending_turns.
    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_c2", "active target 2")
            )
            .expect("dispatch t_c2"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(2), prompt_2)
        .await
        .expect("t_c2 sent");
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_c3", "queued cancel 3")
            )
            .expect("queue t_c3"),
        "accepted"
    );

    // Stale targeted cancel for completed t_c1 (Doc cancelRequest + Meta marker + RPC) must NOT cancel t_c2 or pause inbox.
    let doc_room = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", sid.0),
    };
    write_doc_cancel_request(&hub, &ws, &sid.0, "doc-stale-c1", Some("t_c1"), true);
    hub.update_loro_session_meta_fields(
        &ws,
        &sid.0,
        &BTreeMap::from([(
            "lastCanceledTurn".to_string(),
            json!("cancel-request:doc-stale-c1"),
        )]),
    )
    .expect("update stale lastCanceledTurn");
    runtime.notify_data_plane_room_changed(&ws, &doc_room);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("t_c1".to_string())),
                subagent_task_id: None,
                cancel_id: Some("rpc-stale-c1".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("stale targeted cancel rpc");

    // Targeted cancel of queued t_c3 cancels ONLY t_c3 while keeping t_c2 running unpaused.
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("t_c3".to_string())),
                subagent_task_id: None,
                cancel_id: Some("rpc-cancel-c3".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("cancel queued t_c3");
    let _cancel_probe_sink = run_probe_turn_inner(
        &probe_ctx,
        &sid_probe,
        "t_cancel_probe_1",
        "probe flush cancel",
        None,
    )
    .await;

    assert!(
        !inbox
            .paused
            .lock()
            .expect("paused")
            .contains(&(ws.clone(), sid.clone()))
    );
    assert!(
        !acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a == "cancel_turn"),
        "neither stale t_c1 nor queued t_c3 cancel should interrupt active t_c2"
    );

    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply:t_c2".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid.0, "t_c2", &push_sink).await;

    // 3. Same-batch Doc arrival containing pending `t_c_batch` + matching `cancelRequest(turnId: t_c_batch)` never launches ACP.
    // A drain still finishing `t_c2` could read the turn before its cancel is written.
    wait_until_runtime_idle(&runtime).await;
    let mut doc_rx = push_sink.doc_notify.subscribe();
    append_doc_pending_user_turn(&hub, &ws, &sid.0, "t_c_batch", "same batch canceled");
    write_doc_cancel_request(&hub, &ws, &sid.0, "doc-same-batch", Some("t_c_batch"), true);
    hub.update_loro_session_meta_fields(
        &ws,
        &sid.0,
        &BTreeMap::from([(
            "lastCanceledTurn".to_string(),
            json!("cancel-request:doc-same-batch"),
        )]),
    )
    .expect("mark same-batch cancel");
    runtime.notify_data_plane_room_changed(&ws, &doc_room);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Ok(entries) = hub.read_loro_session_history_entries(&ws, &sid.0)
                && entries.iter().any(|e| {
                    e.get("id").and_then(Value::as_str) == Some("t_c_batch")
                        && e.get("status").and_then(Value::as_str) == Some("canceled")
                })
            {
                return;
            }
            if doc_rx.changed().await.is_err() {
                panic!("doc notify closed");
            }
        }
    })
    .await
    .expect("t_c_batch marked canceled before ACP launch");

    // 4. Stale targeted cancel on already-completed `t_c1` while Idle must NOT pause `mq` or block queued promotion.
    write_doc_cancel_request(&hub, &ws, &sid.0, "doc-idle-stale-c1", Some("t_c1"), true);
    hub.update_loro_session_meta_fields(
        &ws,
        &sid.0,
        &BTreeMap::from([(
            "lastCanceledTurn".to_string(),
            json!("cancel-request:doc-idle-stale-c1"),
        )]),
    )
    .expect("mark idle stale cancel");
    runtime.notify_data_plane_room_changed(&ws, &doc_room);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    let prompt_mq = acp_state.prompt_notify.subscribe_next();
    hub.mutate_loro_session_doc(
        &ws,
        &sid.0,
        false,
        &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
            item: json!({
                "id": "mq_after_stale",
                "userTurnId": "t_mq_after_stale",
                "task": "queued promotes after stale idle cancel",
                "paused": false,
                "isEditing": false,
                "userId": "u_host",
                "acpSessionConfig": {
                    "prompt": "queued promotes after stale idle cancel",
                    "cliType": "custom",
                    "agentType": "ok",
                    "agentConfigId": "cfg-1"
                },
                "timestamp": "2026-12-12T10:05:00.000Z"
            }),
        },
    )
    .expect("enqueue mq message");
    runtime.notify_data_plane_room_changed(&ws, &doc_room);

    tokio::time::timeout(Duration::from_secs(2), prompt_mq)
        .await
        .expect("mq message promoted and launched after stale targeted cancel");
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply:t_mq_after_stale".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid.0, "t_mq_after_stale", &push_sink).await;

    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:") && !a.starts_with("send_prompt:probe flush"))
        .cloned()
        .collect();
    assert_eq!(
        prompts,
        vec![
            "send_prompt:cancel base 1",
            "send_prompt:active target 2",
            "send_prompt:queued promotes after stale idle cancel",
        ],
        "queued t_c3 and same-batch canceled t_c_batch must never reach ACP: {prompts:?}"
    );
    assert!(
        !inbox
            .paused
            .lock()
            .expect("paused")
            .contains(&(ws.clone(), sid.clone()))
    );

    runtime.shutdown().await;
}

struct ForeignAssistantStream<'a> {
    sid: &'a str,
    assistant_id: &'a str,
    user_turn_id: &'a str,
    chunks: usize,
}

fn stream_foreign_assistant_chunks(
    hub_ts: &lody_engine::LoroEngineHub,
    hub_rust: &lody_engine::LoroEngineHub,
    runtime_rust: &DaemonRuntime,
    ws: &WorkspaceId,
    stream: ForeignAssistantStream<'_>,
) {
    let doc_room = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", stream.sid),
    };
    hub_ts
        .mutate_loro_session_doc(
            ws,
            stream.sid,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: stream.assistant_id.to_string(),
                user_turn_id: stream.user_turn_id.to_string(),
                timestamp: "2026-12-12T10:01:00.000Z".to_string(),
                started_at: 1000,
                model_info: None,
            },
        )
        .expect("seed foreign assistant turn");
    for i in 0..stream.chunks {
        hub_ts
            .mutate_loro_session_doc(
                ws,
                stream.sid,
                false,
                &lody_ports::LoroSessionDocMutation::AppendAssistantText {
                    assistant_id: stream.assistant_id.to_string(),
                    text: format!("chunk {i} "),
                },
            )
            .expect("append foreign chunk");
        sync_room_delta_between_hubs(hub_ts, hub_rust, ws, &doc_room);
        runtime_rust.notify_data_plane_room_changed(ws, &doc_room);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_foreign_observer_doc_updates_emit_zero_presence_and_handoff_clears_once() {
    let dir_rust = tempfile::tempdir().expect("rust tempdir");
    let dir_ts = tempfile::tempdir().expect("ts tempdir");
    let mid_rust = MachineId("m_rust_pres".to_string());
    let mid_ts = MachineId("m_ts_pres".to_string());
    let ws = WorkspaceId("lw_pres_obs".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime_rust, hub_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime(
        dir_rust.path(),
        &mid_rust,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );
    let hub_ts = lody_engine::LoroEngineHub::open_dir(dir_ts.path(), mid_ts.clone())
        .expect("open TS LoroEngineHub");

    let sid_probe = SessionId("s_pres_probe".to_string());
    let sid_obs = SessionId("s_pres_foreign_obs".to_string());
    let sid_pre_meta = SessionId("s_pres_pre_meta".to_string());
    let sid_handoff = SessionId("s_pres_handoff".to_string());
    seed_loro_session_with_agent(&hub_rust, &ws, &mid_rust, &sid_probe.0, false);
    seed_loro_session_with_agent(&hub_rust, &ws, &mid_rust, &sid_handoff.0, false);
    seed_loro_session_with_agent(&hub_ts, &ws, &mid_ts, &sid_obs.0, false);
    append_doc_pending_user_turn(&hub_ts, &ws, &sid_obs.0, "t_obs_1", "foreign observed turn");

    // 1. Pure observer receives N incremental Doc updates + Meta refreshes -> 0 presence writes.
    let doc_obs = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", sid_obs.0),
    };
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &doc_obs);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &doc_obs);

    stream_foreign_assistant_chunks(
        &hub_ts,
        &hub_rust,
        &runtime_rust,
        &ws,
        ForeignAssistantStream {
            sid: &sid_obs.0,
            assistant_id: "a_obs_1",
            user_turn_id: "t_obs_1",
            chunks: 5,
        },
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    // 2. Temporarily unknown meta (`Ok(None)` before Meta lands) preserves stashed RPC turn without presence write.
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_pre_meta,
                make_loro_pending_turn("t_pre_meta_1", "pre meta rpc turn"),
            )
            .expect("accept pre-meta rpc turn"),
        "accepted"
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    let probe_sink = run_probe_turn_inner(
        &probe_ctx,
        &sid_probe,
        "t_pres_probe_1",
        "probe flush obs",
        None,
    )
    .await;

    {
        let pres = push_sink_rust.last_presences.lock().expect("presences");
        assert_eq!(pres.iter().filter(|(sid, _)| sid == &sid_obs.0).count(), 0);
        assert_eq!(
            pres.iter()
                .filter(|(sid, _)| sid == &sid_pre_meta.0)
                .count(),
            0
        );
    }

    // Once Meta lands for `sid_pre_meta`, the preserved RPC turn dispatches and finishes cleanly.
    seed_loro_session_with_agent(&hub_rust, &ws, &mid_rust, &sid_pre_meta.0, false);
    let prompt_pre_meta = acp_state.prompt_notify.subscribe_next();
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let sink_pre_meta = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_pre_meta)
        .await
        .expect("pre-meta rpc turn dispatched once Meta landed");
    sink_pre_meta.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(
        &hub_rust,
        &ws,
        &sid_pre_meta.0,
        "t_pre_meta_1",
        &push_sink_rust,
    )
    .await;

    // 3. Prior owner holding an execution slot clears presence ONCE on definitive handoff, then 0 on later Doc updates.
    let _handoff_sink = run_probe_turn_inner(
        &probe_ctx,
        &sid_handoff,
        "t_h1",
        "owned turn before handoff",
        None,
    )
    .await;
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid_handoff,
        "idle",
        &push_sink_rust,
    )
    .await;

    push_sink_rust
        .last_presences
        .lock()
        .expect("presences")
        .clear();
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        &sid_handoff.0,
        &mid_ts.0,
        json!({ "type": "idle" }),
        None,
    );
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid_handoff,
        "unknown",
        &push_sink_rust,
    )
    .await;

    let doc_handoff = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", sid_handoff.0),
    };
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &doc_handoff);
    stream_foreign_assistant_chunks(
        &hub_ts,
        &hub_rust,
        &runtime_rust,
        &ws,
        ForeignAssistantStream {
            sid: &sid_handoff.0,
            assistant_id: "a_ts_2",
            user_turn_id: "t_ts_2",
            chunks: 4,
        },
    );
    run_probe_turn_inner(
        &probe_ctx,
        &sid_probe,
        "t_pres_probe_2",
        "probe flush handoff",
        Some(&probe_sink),
    )
    .await;

    let handoff_presences: Vec<Option<Value>> = push_sink_rust
        .last_presences
        .lock()
        .expect("presences")
        .iter()
        .filter(|(sid, _)| sid == &sid_handoff.0)
        .map(|(_, st)| st.clone())
        .collect();
    assert_eq!(handoff_presences, vec![None]);

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_cold_mid_launch_handoff_aborts_spawn_preserves_ts_and_discards_stale_queue() {
    let dir_rust = tempfile::tempdir().expect("rust tempdir");
    let dir_ts = tempfile::tempdir().expect("ts tempdir");
    let mid_rust = MachineId("m_rust_cold_handoff".to_string());
    let mid_ts = MachineId("m_ts_cold_handoff".to_string());
    let ws = WorkspaceId("lw_cold_handoff".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime_rust, hub_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime(
        dir_rust.path(),
        &mid_rust,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );
    let hub_ts = lody_engine::LoroEngineHub::open_dir(dir_ts.path(), mid_ts.clone())
        .expect("open TS LoroEngineHub");

    let sid = SessionId("s_cold_mid_launch".to_string());
    seed_loro_session_with_agent(&hub_rust, &ws, &mid_rust, &sid.0, false);

    // 1. Start a genuine cold launch and hold it inside `RecordingAcpLauncher::launch_session`.
    let (gate_tx, gate_rx) = std::sync::mpsc::channel();
    *acp_state.launch_gate.lock().expect("gate lock") = Some(gate_rx);
    let launch_entered = acp_state.launch_entered.subscribe_next();
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_cold_1", "cold mid-launch prompt"),
            )
            .expect("dispatch cold turn"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(2), launch_entered)
        .await
        .expect("cold launch entered launch gate");
    assert_eq!(
        acp_state.launch_cwds.lock().expect("launch_cwds").len(),
        1,
        "cold launch must be observed before handoff"
    );
    assert!(
        acp_state.actions.lock().expect("actions").is_empty(),
        "send_prompt must not run while launch_gate holds startup"
    );

    // 2. Queue another RPC turn during blocked cold launch, then hand ownership back to TS.
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_cold_queued_stale", "queued rpc during cold launch"),
            )
            .expect("queue rpc turn during cold launch"),
        "accepted"
    );
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        &sid.0,
        &mid_ts.0,
        json!({ "type": "running" }),
        Some("t_ts_active_next"),
    );
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid,
        "unknown",
        &push_sink_rust,
    )
    .await;

    // 3. Unblock startup only after Rust completed foreign handoff release; stale launch must terminate without running.
    let sink_registered = acp_state.sink_notify.subscribe_next();
    let stale_terminated = acp_state.terminate_notify.subscribe_next();
    gate_tx.send(()).expect("release launch gate");
    tokio::time::timeout(Duration::from_secs(2), sink_registered)
        .await
        .expect("blocked launch_session returned after gate release");
    assert!(
        acp_state.sinks.lock().expect("sinks").pop_front().is_some(),
        "drain stale launch sink"
    );
    tokio::time::timeout(Duration::from_secs(2), stale_terminated)
        .await
        .expect("superseded cold spawn must be terminated on release");

    let doc_room = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", sid.0),
    };
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_foreign_rejected", "foreign offer rejected"),
            )
            .expect("foreign offer while TS owns"),
        "not-owned"
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &doc_room);

    let meta_under_ts = hub_rust
        .read_session_meta_entry(&ws, &sid.0)
        .expect("read meta while TS owns")
        .expect("meta present");
    assert_eq!(meta_under_ts.machine_id, mid_ts.0);
    assert_eq!(
        meta_under_ts.processing_user_msg_id.as_deref(),
        Some("t_ts_active_next"),
        "aborted cold launch release must not overwrite TS processingUserMsgId"
    );
    assert_eq!(
        meta_under_ts.last_handled_user_msg_id, None,
        "aborted cold launch release must not advance lastHandledUserMsgId"
    );

    // 4. Switch ownership back to Rust + deliver repeated notifications and a valid new turn.
    set_loro_session_machine_and_status(
        &hub_rust,
        &ws,
        &sid.0,
        &mid_rust.0,
        json!({ "type": "idle" }),
        None,
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &doc_room);

    let prompt_after = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_after_return", "valid turn after mid-launch handoff"),
            )
            .expect("dispatch valid turn after return"),
        "accepted"
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let sink_after = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_after)
        .await
        .expect("valid turn prompt sent after ownership return");
    sink_after.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub_rust, &ws, &sid.0, "t_after_return", &push_sink_rust).await;

    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_after_return", "valid turn after mid-launch handoff"),
            )
            .expect("re-offer settled turn returns already-terminal"),
        "already-terminal"
    );
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime_rust.notify_data_plane_room_changed(&ws, &doc_room);

    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    run_probe_turn_inner(
        &probe_ctx,
        &sid,
        "t_after_confirm",
        "confirm no duplicate after notifications",
        Some(&sink_after),
    )
    .await;

    let actions = acp_state.actions.lock().expect("actions").clone();
    let prompts: Vec<String> = actions
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts,
        vec![
            "send_prompt:valid turn after mid-launch handoff",
            "send_prompt:confirm no duplicate after notifications",
        ],
        "stale t_cold_1 and t_cold_queued_stale must never execute, and valid turns run once: {prompts:?}"
    );
    assert_eq!(
        actions.iter().filter(|a| a.as_str() == "terminate").count(),
        1,
        "stale unblocked cold launch must be terminated once: {actions:?}"
    );
    assert_eq!(
        acp_state.launch_cwds.lock().expect("launch_cwds").len(),
        2,
        "only aborted cold launch + fresh return launch should call launch_session"
    );

    runtime_rust.shutdown().await;
}

struct ReadHistoryGate {
    session_id: String,
    entered_tx: tokio::sync::oneshot::Sender<()>,
    release_rx: tokio::sync::oneshot::Receiver<()>,
}

struct MetaTakeoverWatch {
    session_id: String,
    expected_machine_id: String,
    seen_tx: tokio::sync::oneshot::Sender<()>,
}

struct PendingReadWatch {
    session_id: String,
    seen_tx: tokio::sync::oneshot::Sender<()>,
}

struct RepairAttemptWatch {
    session_id: String,
    seen_tx: tokio::sync::oneshot::Sender<lody_ports::LoroUserTurnRepairOutcome>,
}

struct BlockingReadHistoryDataPlane {
    inner: Arc<lody_engine::LoroEngineHub>,
    history_gate: Mutex<Option<ReadHistoryGate>>,
    pending_gate: Mutex<Option<ReadHistoryGate>>,
    meta_watch: Mutex<Option<MetaTakeoverWatch>>,
    pending_watch: Mutex<Option<PendingReadWatch>>,
    repair_watch: Mutex<Option<RepairAttemptWatch>>,
    doc_mutations: Arc<Mutex<Vec<(String, String)>>>,
}

impl BlockingReadHistoryDataPlane {
    fn new(inner: Arc<lody_engine::LoroEngineHub>) -> Self {
        Self {
            inner,
            history_gate: Mutex::new(None),
            pending_gate: Mutex::new(None),
            meta_watch: Mutex::new(None),
            pending_watch: Mutex::new(None),
            repair_watch: Mutex::new(None),
            doc_mutations: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn arm_history_gate(
        &self,
        session_id: &str,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *self.history_gate.lock().expect("history_gate") = Some(ReadHistoryGate {
            session_id: session_id.to_string(),
            entered_tx,
            release_rx,
        });
        (entered_rx, release_tx)
    }

    fn arm_pending_turns_gate(
        &self,
        session_id: &str,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *self.pending_gate.lock().expect("pending_gate") = Some(ReadHistoryGate {
            session_id: session_id.to_string(),
            entered_tx,
            release_rx,
        });
        (entered_rx, release_tx)
    }

    fn arm_meta_takeover_watch(
        &self,
        session_id: &str,
        expected_machine_id: &str,
    ) -> tokio::sync::oneshot::Receiver<()> {
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        *self.meta_watch.lock().expect("meta_watch") = Some(MetaTakeoverWatch {
            session_id: session_id.to_string(),
            expected_machine_id: expected_machine_id.to_string(),
            seen_tx,
        });
        seen_rx
    }

    fn arm_pending_turns_watch(&self, session_id: &str) -> tokio::sync::oneshot::Receiver<()> {
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        *self.pending_watch.lock().expect("pending_watch") = Some(PendingReadWatch {
            session_id: session_id.to_string(),
            seen_tx,
        });
        seen_rx
    }

    fn arm_repair_attempt_watch(
        &self,
        session_id: &str,
    ) -> tokio::sync::oneshot::Receiver<lody_ports::LoroUserTurnRepairOutcome> {
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        *self.repair_watch.lock().expect("repair_watch") = Some(RepairAttemptWatch {
            session_id: session_id.to_string(),
            seen_tx,
        });
        seen_rx
    }

    fn clear_mutations(&self) {
        self.doc_mutations.lock().expect("doc_mutations").clear();
    }

    fn mutations_for_session(&self, session_id: &str) -> Vec<String> {
        self.doc_mutations
            .lock()
            .expect("doc_mutations")
            .iter()
            .filter(|(sid, _)| sid == session_id)
            .map(|(_, desc)| desc.clone())
            .collect()
    }

    /// The session's writes, without the drain loop's promotion attempt (a no-op with nothing
    /// queued), which can land before or after a test observes the repair.
    fn repair_mutations_for_session(&self, session_id: &str) -> Vec<String> {
        let mut mutations = self.mutations_for_session(session_id);
        mutations.retain(|desc| !desc.starts_with("PromoteFirstQueuedMessage"));
        mutations
    }

    fn maybe_wait_history_gate(&self, session_id: &str) {
        let gate = {
            let mut guard = self.history_gate.lock().expect("history_gate");
            if guard
                .as_ref()
                .is_some_and(|gate| gate.session_id == session_id)
            {
                guard.take()
            } else {
                None
            }
        };
        if let Some(gate) = gate {
            gate.entered_tx
                .send(())
                .expect("history gate entered receiver dropped");
            gate.release_rx
                .blocking_recv()
                .expect("history gate release sender dropped");
        }
    }
}

impl DataPlaneSyncPort for BlockingReadHistoryDataPlane {
    fn session_doc_writer(
        self: Arc<Self>,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Option<Arc<lody_ports::LoroSessionWriter>> {
        let writer = Arc::clone(&self.inner).session_doc_writer(workspace_id, session_id)?;
        let mutations = Arc::clone(&self.doc_mutations);
        let sid = session_id.to_string();
        Some(Arc::new(move |mutation| {
            mutations
                .lock()
                .expect("doc_mutations")
                .push((sid.clone(), format!("{mutation:?}")));
            writer(mutation)
        }))
    }

    fn export_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
    ) -> lody_ports::PortResult<lody_ports::DataPlaneSyncResult> {
        self.inner
            .export_room_delta(workspace_id, room, have_version)
    }

    fn import_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        payload: lody_ports::DataPlaneDelta,
    ) -> lody_ports::PortResult<Option<String>> {
        self.inner.import_room_delta(workspace_id, room, payload)
    }

    fn merge_imported_delta_versions(
        &self,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
        payloads: &[lody_ports::DataPlaneDelta],
    ) -> lody_ports::PortResult<Option<String>> {
        self.inner
            .merge_imported_delta_versions(room, have_version, payloads)
    }

    fn flock_get_value(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        key: &[&str],
    ) -> lody_ports::PortResult<Option<Value>> {
        self.inner.flock_get_value(workspace_id, room, key)
    }

    fn flock_put_batch(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        entries: &[(&[&str], &Value)],
    ) -> lody_ports::PortResult<()> {
        self.inner.flock_put_batch(workspace_id, room, entries)
    }

    fn flock_scan_prefix(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        prefix: &[&str],
    ) -> lody_ports::PortResult<Vec<(Vec<String>, Value)>> {
        DataPlaneSyncPort::flock_scan_prefix(self.inner.as_ref(), workspace_id, room, prefix)
    }

    fn flock_delete_key(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        key: &[&str],
    ) -> lody_ports::PortResult<()> {
        self.inner.flock_delete_key(workspace_id, room, key)
    }

    fn mark_remote_room_sync_pending(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> lody_ports::PortResult<()> {
        self.inner.mark_remote_room_sync_pending(workspace_id, room)
    }

    fn mark_remote_room_bootstrapped(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> lody_ports::PortResult<()> {
        self.inner.mark_remote_room_bootstrapped(workspace_id, room)
    }

    fn clear_remote_workspace_bootstrap(
        &self,
        workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<()> {
        self.inner.clear_remote_workspace_bootstrap(workspace_id)
    }

    fn inspect_workspace_catalog_baseline(
        &self,
        workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<lody_ports::WorkspaceCatalogBaselineStatus> {
        self.inner.inspect_workspace_catalog_baseline(workspace_id)
    }

    fn register_local_machine(
        &self,
        workspace_id: &WorkspaceId,
        registration: &lody_ports::LocalMachineRegistration,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .register_local_machine(workspace_id, registration)
    }

    fn encode_cloud_machine_presence(
        &self,
        mid: &str,
        instance: &str,
        now: u64,
        resources: Option<&Value>,
    ) -> lody_ports::PortResult<Option<String>> {
        self.inner
            .encode_cloud_machine_presence(mid, instance, now, resources)
    }

    fn encode_local_machine_presence(
        &self,
        machine_id: &str,
        instance_id: &str,
        now_ms: u64,
    ) -> lody_ports::PortResult<Option<String>> {
        self.inner
            .encode_local_machine_presence(machine_id, instance_id, now_ms)
    }

    fn control_machine_agents(
        &self,
        workspace_id: &WorkspaceId,
        operation: Value,
    ) -> lody_ports::PortResult<Value> {
        self.inner.control_machine_agents(workspace_id, operation)
    }

    fn control_machine_agents_with_capabilities(
        &self,
        workspace_id: &WorkspaceId,
        operation: Value,
        published_capabilities: &[&str],
    ) -> lody_ports::PortResult<Value> {
        self.inner.control_machine_agents_with_capabilities(
            workspace_id,
            operation,
            published_capabilities,
        )
    }

    fn read_provider_config(
        &self,
        ws: &WorkspaceId,
        mid: &str,
        id: &str,
    ) -> lody_ports::PortResult<Option<Value>> {
        self.inner.read_provider_config(ws, mid, id)
    }

    fn read_agent_config(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
    ) -> lody_ports::PortResult<Option<Value>> {
        self.inner
            .read_agent_config(workspace_id, machine_id, config_id)
    }

    fn read_private_machine_agent_configs(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<Option<Vec<Value>>> {
        self.inner
            .read_private_machine_agent_configs(workspace_id, machine_id)
    }

    fn read_unmigrated_private_machine_agent_configs(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<Vec<Value>> {
        self.inner
            .read_unmigrated_private_machine_agent_configs(workspace_id, machine_id)
    }

    fn write_acp_capabilities(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        entry: &Value,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .write_acp_capabilities(workspace_id, machine_id, config_id, entry)
    }

    fn write_acp_auth_methods(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        auth_methods: &Value,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .write_acp_auth_methods(workspace_id, machine_id, config_id, auth_methods)
    }

    fn write_acp_model_config_options(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        source_version: &str,
        per_model: &BTreeMap<String, Value>,
    ) -> lody_ports::PortResult<()> {
        self.inner.write_acp_model_config_options(
            workspace_id,
            machine_id,
            config_id,
            source_version,
            per_model,
        )
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<Vec<lody_ports::LoroMetaSessionInfo>> {
        self.inner
            .list_machine_sessions_needing_dispatch(workspace_id, machine_id)
    }

    fn read_local_project_root(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        local_project_id: &str,
    ) -> lody_ports::PortResult<Option<PathBuf>> {
        self.inner
            .read_local_project_root(workspace_id, machine_id, local_project_id)
    }

    fn read_pending_loro_session_turns(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Vec<LoroPendingUserTurn>> {
        let res = self
            .inner
            .read_pending_loro_session_turns(workspace_id, session_id);
        let gate = {
            let mut guard = self.pending_gate.lock().expect("pending_gate");
            if guard
                .as_ref()
                .is_some_and(|gate| gate.session_id == session_id)
            {
                guard.take()
            } else {
                None
            }
        };
        if let Some(gate) = gate {
            gate.entered_tx
                .send(())
                .expect("pending gate entered receiver dropped");
            gate.release_rx
                .blocking_recv()
                .expect("pending gate release sender dropped");
        }
        let mut guard = self.pending_watch.lock().expect("pending_watch");
        if guard
            .as_ref()
            .is_some_and(|watch| watch.session_id == session_id)
            && let Some(watch) = guard.take()
        {
            watch
                .seen_tx
                .send(())
                .expect("pending watch receiver dropped");
        }
        res
    }

    fn rpc_turn_state(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> lody_ports::PortResult<lody_ports::RpcTurnState> {
        self.inner.rpc_turn_state(workspace_id, session_id, turn_id)
    }

    fn read_loro_session_control(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<lody_ports::LoroSessionControlSnapshot> {
        self.inner
            .read_loro_session_control(workspace_id, session_id)
    }

    fn update_loro_session_meta_fields(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        fields: &BTreeMap<String, Value>,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .update_loro_session_meta_fields(workspace_id, session_id, fields)
    }

    fn mutate_loro_session_doc(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        mutation: &lody_ports::LoroSessionDocMutation,
    ) -> lody_ports::PortResult<Option<String>> {
        self.doc_mutations
            .lock()
            .expect("doc_mutations")
            .push((session_id.to_string(), format!("{mutation:?}")));
        self.inner
            .mutate_loro_session_doc(workspace_id, session_id, is_roost, mutation)
    }

    fn drain_machine_flock_session_commands(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<Vec<lody_ports::MachineFlockSessionCommand>> {
        self.inner
            .drain_machine_flock_session_commands(workspace_id, machine_id)
    }

    fn discard_legacy_machine_flock_session_commands(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<usize> {
        self.inner
            .discard_legacy_machine_flock_session_commands(workspace_id, machine_id)
    }

    fn encode_session_presence(
        &self,
        machine_id: &str,
        instance_id: &str,
        session_id: &str,
        status: Option<&Value>,
        now_ms: u64,
    ) -> lody_ports::PortResult<Option<String>> {
        self.inner
            .encode_session_presence(machine_id, instance_id, session_id, status, now_ms)
    }

    fn read_session_meta_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
        let res = self.inner.read_session_meta_entry(workspace_id, session_id);
        if let Ok(Some(ref info)) = res {
            let mut guard = self.meta_watch.lock().expect("meta_watch");
            if guard.as_ref().is_some_and(|watch| {
                watch.session_id == session_id && info.machine_id == watch.expected_machine_id
            }) && let Some(watch) = guard.take()
            {
                watch
                    .seen_tx
                    .send(())
                    .expect("meta takeover watch receiver dropped");
            }
        }
        res
    }

    fn read_loro_session_history_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Vec<Value>> {
        let snapshot = self
            .inner
            .read_loro_session_history_entries(workspace_id, session_id);
        self.maybe_wait_history_gate(session_id);
        snapshot
    }

    fn read_loro_session_history_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> lody_ports::PortResult<Option<Value>> {
        self.inner
            .read_loro_session_history_entry(workspace_id, session_id, turn_id)
    }

    fn list_workspace_session_meta_fields(
        &self,
        workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
        self.inner.list_workspace_session_meta_fields(workspace_id)
    }

    fn read_session_meta_fields_map(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Option<serde_json::Map<String, Value>>> {
        self.inner
            .read_session_meta_fields_map(workspace_id, session_id)
    }

    fn read_session_doc_snapshot_fields(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Option<lody_ports::SessionDocReadSnapshot>> {
        self.inner
            .read_session_doc_snapshot_fields(workspace_id, session_id)
    }

    fn roost_read_raw_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Vec<Value>> {
        let snapshot = self.inner.roost_read_raw_entries(workspace_id, session_id);
        self.maybe_wait_history_gate(session_id);
        snapshot
    }

    fn roost_read_raw_entry_records(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Vec<lody_ports::RoostRawEntryRecord>> {
        self.inner
            .roost_read_raw_entry_records(workspace_id, session_id)
    }

    fn roost_append_raw_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entry: &Value,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .roost_append_raw_entry(workspace_id, session_id, entry)
    }

    fn roost_upsert_raw_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entry: &Value,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .roost_upsert_raw_entry(workspace_id, session_id, entry)
    }

    fn roost_replace_raw_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entries: &[Value],
    ) -> lody_ports::PortResult<()> {
        self.inner
            .roost_replace_raw_entries(workspace_id, session_id, entries)
    }

    fn workspace_bundle_security_mode(
        &self,
        workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<lody_ports::WorkspaceSecurityMode> {
        self.inner.workspace_bundle_security_mode(workspace_id)
    }

    fn export_workspace_bundle_rooms(
        &self,
        workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<lody_ports::WorkspaceBundleEngineExport> {
        self.inner.export_workspace_bundle_rooms(workspace_id)
    }

    fn plan_workspace_bundle_import(
        &self,
        workspace_id: &WorkspaceId,
        request: &lody_ports::WorkspaceBundleImportPlanRequest,
    ) -> lody_ports::PortResult<lody_ports::WorkspaceBundleImportPlanResult> {
        self.inner
            .plan_workspace_bundle_import(workspace_id, request)
    }

    fn apply_workspace_bundle_room(
        &self,
        workspace_id: &WorkspaceId,
        request: &lody_ports::WorkspaceBundleApplyRoomRequest<'_>,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .apply_workspace_bundle_room(workspace_id, request)
    }

    fn write_workspace_bundle_receipt(
        &self,
        workspace_id: &WorkspaceId,
        source_workspace_id: &str,
        digest: &str,
        actor_user_id: &str,
        imported_at: &str,
    ) -> lody_ports::PortResult<()> {
        self.inner.write_workspace_bundle_receipt(
            workspace_id,
            source_workspace_id,
            digest,
            actor_user_id,
            imported_at,
        )
    }

    fn create_loro_session_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        fields: &BTreeMap<String, Value>,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .create_loro_session_meta(workspace_id, session_id, fields)
    }

    fn list_machine_agent_configs(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<Vec<Value>> {
        self.inner
            .list_machine_agent_configs(workspace_id, machine_id)
    }

    fn read_local_project_entry(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        project_id: &str,
    ) -> lody_ports::PortResult<Option<Value>> {
        self.inner
            .read_local_project_entry(workspace_id, machine_id, project_id)
    }

    fn list_machine_mcp_servers(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<Vec<Value>> {
        self.inner
            .list_machine_mcp_servers(workspace_id, machine_id)
    }

    fn has_ready_loro_mq_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<bool> {
        self.inner.has_ready_loro_mq_entry(workspace_id, session_id)
    }

    fn repair_user_turn_status_if_matches(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        request: &lody_ports::LoroUserTurnStatusRepair,
    ) -> lody_ports::PortResult<lody_ports::LoroUserTurnRepairOutcome> {
        let outcome =
            self.inner
                .repair_user_turn_status_if_matches(workspace_id, session_id, request)?;
        if outcome.applied {
            self.doc_mutations.lock().expect("doc_mutations").push((
                session_id.to_string(),
                format!(
                    "ConditionalRepair({}:{}:{})",
                    request.turn_id, request.target_status, outcome.is_roost
                ),
            ));
        }
        let mut guard = self.repair_watch.lock().expect("repair_watch");
        if guard
            .as_ref()
            .is_some_and(|watch| watch.session_id == session_id)
            && let Some(watch) = guard.take()
        {
            watch
                .seen_tx
                .send(outcome)
                .expect("repair attempt watch receiver dropped");
        }
        Ok(outcome)
    }
}

fn seed_finished_assistant_without_ended_at(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    assistant_id: &str,
    user_turn_id: &str,
    started_at: u64,
) {
    hub.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: assistant_id.to_string(),
            user_turn_id: user_turn_id.to_string(),
            timestamp: "2026-01-01T00:00:05.000Z".to_string(),
            started_at,
            model_info: None,
        },
    )
    .expect("ensure assistant turn");
    let room = DataPlaneRoom::Doc {
        doc_id: format!("session-{sid}"),
    };
    let doc = loro::LoroDoc::new();
    let exported = hub
        .export_room_delta(ws, &room, None)
        .expect("export doc for unended finished assistant");
    if let Some(lody_ports::DataPlaneDelta::DocUpdate { data_base64 }) = exported.payload {
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data_base64)
            .expect("decode doc delta");
        doc.import(&bytes).expect("import doc delta");
    }
    let before_vv = doc.oplog_vv();
    let history = doc.get_list("history");
    let mut marked = false;
    for idx in (0..history.len()).rev() {
        if let Some(loro::ValueOrContainer::Container(container)) = history.get(idx)
            && let Ok(map) = container.into_map()
            && let Some(loro::ValueOrContainer::Value(loro::LoroValue::String(id))) = map.get("id")
            && id.as_str() == assistant_id
        {
            map.insert("finished", true).expect("set finished: true");
            marked = true;
            break;
        }
    }
    assert!(
        marked,
        "assistant turn {assistant_id} must exist in history"
    );
    doc.commit();
    let delta = doc
        .export(loro::ExportMode::updates(&before_vv))
        .expect("export finished-without-endedAt delta");
    hub.import_room_delta(
        ws,
        &room,
        lody_ports::DataPlaneDelta::DocUpdate {
            data_base64: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, delta),
        },
    )
    .expect("import finished-without-endedAt delta");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_late_repair_blocked_history_read_rechecks_ownership_and_status_zero_writes() {
    let dir_rust = tempfile::tempdir().expect("dir_rust");
    let dir_ts = tempfile::tempdir().expect("dir_ts");
    let ws = WorkspaceId("ws-late-repair-race".to_string());
    let rust_mid = MachineId("m-rust-late-race".to_string());
    let ts_mid = MachineId("m-ts-late-race".to_string());

    let hub_ts =
        lody_engine::LoroEngineHub::open_dir(dir_ts.path(), ts_mid.clone()).expect("open ts hub");
    let hub_rust = lody_engine::LoroEngineHub::open_dir(dir_rust.path(), rust_mid.clone())
        .expect("open rust hub");
    let dp_wrap = Arc::new(BlockingReadHistoryDataPlane::new(Arc::clone(&hub_rust)));

    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox: Arc<dyn InboxStorePort> = Arc::new(MemoryInbox::default());
    let (runtime_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime_with_hub_and_dp(
        dir_rust.path(),
        &rust_mid,
        Arc::clone(&hub_rust),
        Arc::clone(&dp_wrap) as Arc<dyn DataPlaneSyncPort>,
        Arc::clone(&acp_state),
        history,
        inbox,
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_host".to_string())),
    };

    // Case 1: TS cancels the turn and takes Meta ownership while Rust is blocked reading history,
    // firing `room_sync`'s `ownership_lost` path before the history read unblocks.
    let sid_cancel = "s-late-race-cancel";
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid_cancel, false);
    seed_loro_session_with_agent(&hub_ts, &ws, &ts_mid, sid_cancel, false);
    set_loro_session_machine_and_status(
        &hub_rust,
        &ws,
        sid_cancel,
        &rust_mid.0,
        json!("idle"),
        None,
    );
    append_doc_pending_user_turn(
        hub_rust.as_ref(),
        &ws,
        sid_cancel,
        "t_race_cancel",
        "pending turn canceled during takeover",
    );
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid_cancel,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst_race_cancel".to_string(),
                user_turn_id: "t_race_cancel".to_string(),
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
                started_at: 1000,
                model_info: None,
            },
        )
        .expect("ensure cancel assistant");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid_cancel,
            false,
            &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "asst_race_cancel".to_string(),
                ended_at: 1100,
                error_text: None,
            },
        )
        .expect("finish cancel assistant");
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_rust,
        &hub_ts,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_cancel}"),
        },
    );

    dp_wrap.clear_mutations();
    let (entered_cancel, release_cancel) = dp_wrap.arm_history_gate(sid_cancel);
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_cancel}"),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), entered_cancel)
        .await
        .expect("history read did not block for cancel race")
        .expect("entered_cancel channel closed");

    set_loro_session_machine_and_status(&hub_ts, &ws, sid_cancel, &ts_mid.0, json!("idle"), None);
    hub_ts
        .mutate_loro_session_doc(
            &ws,
            sid_cancel,
            false,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: "t_race_cancel".to_string(),
                status: "canceled".to_string(),
                mark_read: true,
            },
        )
        .expect("ts write canceled");
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_ts,
        &hub_rust,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_cancel}"),
        },
    );
    let meta_seen_cancel = dp_wrap.arm_meta_takeover_watch(sid_cancel, &ts_mid.0);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(3), meta_seen_cancel)
        .await
        .expect("room_sync did not inspect new TS meta owner")
        .expect("meta_seen_cancel channel closed");
    tokio::task::yield_now().await;

    release_cancel.send(()).expect("release cancel gate");
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &SessionId(sid_cancel.to_string()),
        "unknown",
        &push_sink_rust,
    )
    .await;

    assert!(
        dp_wrap.mutations_for_session(sid_cancel).is_empty(),
        "old machine must perform zero doc mutations after takeover during blocked history read: {:?}",
        dp_wrap.mutations_for_session(sid_cancel)
    );
    let cancel_entry = hub_rust
        .read_loro_session_history_entry(&ws, sid_cancel, "t_race_cancel")
        .expect("read t_race_cancel")
        .expect("t_race_cancel present");
    assert_eq!(
        cancel_entry.get("status").and_then(Value::as_str),
        Some("canceled"),
        "TS canceled status must not be overwritten: {cancel_entry:?}"
    );
    let cancel_meta = hub_rust
        .read_session_meta_entry(&ws, sid_cancel)
        .expect("read cancel meta")
        .expect("cancel meta present");
    assert_eq!(cancel_meta.machine_id, ts_mid.0);

    // Case 2: TS switches ownership and marks the turn `processing` + `processingUserMsgId`
    // while blocked, and the blocked read unblocks BEFORE `Meta` room notification arrives.
    let sid_proc = "s-late-race-processing";
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid_proc, false);
    seed_loro_session_with_agent(&hub_ts, &ws, &ts_mid, sid_proc, false);
    set_loro_session_machine_and_status(&hub_rust, &ws, sid_proc, &rust_mid.0, json!("idle"), None);
    append_doc_pending_user_turn(
        hub_rust.as_ref(),
        &ws,
        sid_proc,
        "t_race_proc",
        "pending turn switched to TS processing",
    );
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid_proc,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst_race_proc".to_string(),
                user_turn_id: "t_race_proc".to_string(),
                timestamp: "2026-01-01T00:00:02.000Z".to_string(),
                started_at: 2000,
                model_info: None,
            },
        )
        .expect("ensure proc assistant");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid_proc,
            false,
            &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "asst_race_proc".to_string(),
                ended_at: 2100,
                error_text: None,
            },
        )
        .expect("finish proc assistant");
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_rust,
        &hub_ts,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_proc}"),
        },
    );

    dp_wrap.clear_mutations();
    let (entered_proc, release_proc) = dp_wrap.arm_history_gate(sid_proc);
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_proc}"),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), entered_proc)
        .await
        .expect("history read did not block for processing race")
        .expect("entered_proc channel closed");

    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        sid_proc,
        &ts_mid.0,
        json!("processing"),
        Some("t_race_proc"),
    );
    hub_ts
        .mutate_loro_session_doc(
            &ws,
            sid_proc,
            false,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: "t_race_proc".to_string(),
                status: "processing".to_string(),
                mark_read: true,
            },
        )
        .expect("ts write processing");
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_ts,
        &hub_rust,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_proc}"),
        },
    );

    let pending_watch_proc = dp_wrap.arm_pending_turns_watch(sid_proc);
    release_proc.send(()).expect("release proc gate");
    tokio::time::timeout(Duration::from_secs(3), pending_watch_proc)
        .await
        .expect("drain loop did not pass per-write recheck after gate release")
        .expect("pending_watch_proc channel closed");
    assert!(
        dp_wrap.mutations_for_session(sid_proc).is_empty(),
        "per-write recheck must make zero doc writes even before Meta room notification: {:?}",
        dp_wrap.mutations_for_session(sid_proc)
    );

    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &SessionId(sid_proc.to_string()),
        "unknown",
        &push_sink_rust,
    )
    .await;

    assert!(
        dp_wrap.mutations_for_session(sid_proc).is_empty(),
        "old machine must perform zero doc mutations for processing race: {:?}",
        dp_wrap.mutations_for_session(sid_proc)
    );
    let proc_entry = hub_rust
        .read_loro_session_history_entry(&ws, sid_proc, "t_race_proc")
        .expect("read t_race_proc")
        .expect("t_race_proc present");
    assert_eq!(
        proc_entry.get("status").and_then(Value::as_str),
        Some("processing"),
        "TS processing status must not be overwritten: {proc_entry:?}"
    );
    let proc_meta = hub_rust
        .read_session_meta_entry(&ws, sid_proc)
        .expect("read proc meta")
        .expect("proc meta present");
    assert_eq!(proc_meta.machine_id, ts_mid.0);
    assert_eq!(
        proc_meta.processing_user_msg_id.as_deref(),
        Some("t_race_proc")
    );
    assert!(
        !acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a.starts_with("send_prompt:")),
        "no prompt may execute during blocked-read takeover"
    );

    // Case 3: Second read (`read_pending_loro_session_turns`) takes a stale `pending` snapshot
    // and blocks AFTER Read #1 (`reconcile_late_settled_doc_entries`). While blocked, TS takes
    // ownership and marks the turn `processing` + `processingUserMsgId` WITHOUT Meta room
    // notification so `ownership_lost` stays false when `repair_late_settled_turn` reaches the
    // storage-level conditional update.
    let sid_second = SessionId("s-late-race-second-read".to_string());
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, &sid_second.0, false);
    seed_loro_session_with_agent(&hub_ts, &ws, &ts_mid, &sid_second.0, false);
    set_loro_session_machine_and_status(
        &hub_rust,
        &ws,
        &sid_second.0,
        &rust_mid.0,
        json!("idle"),
        None,
    );
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);

    let (entered_first, release_first) = dp_wrap.arm_history_gate(&sid_second.0);
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{}", sid_second.0),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), entered_first)
        .await
        .expect("Read #1 did not enter blocked history gate")
        .expect("entered_first channel closed");

    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_second,
                make_loro_pending_turn("t_second_read", "second read race"),
            )
            .expect("dispatch t_second_read"),
        "accepted"
    );
    runtime_rust
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid_second.clone(),
                turn_id: Some(TurnId("t_second_read".to_string())),
                subagent_task_id: None,
                cancel_id: Some("rpc-cancel-second-read".to_string()),
                pause_inbox: false,
            },
        )
        .await
        .expect("cancel t_second_read before Read #2");
    append_doc_pending_user_turn(
        hub_rust.as_ref(),
        &ws,
        &sid_second.0,
        "t_second_read",
        "late pending arriving after Read #1",
    );
    sync_room_delta_between_hubs(
        &hub_rust,
        &hub_ts,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{}", sid_second.0),
        },
    );

    let (entered_second, release_second) = dp_wrap.arm_pending_turns_gate(&sid_second.0);
    release_first.send(()).expect("release Read #1 gate");
    tokio::time::timeout(Duration::from_secs(3), entered_second)
        .await
        .expect("Read #2 (read_pending_loro_session_turns) did not block on stale pending snapshot")
        .expect("entered_second channel closed");

    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        &sid_second.0,
        &ts_mid.0,
        json!("processing"),
        Some("t_second_read"),
    );
    hub_ts
        .mutate_loro_session_doc(
            &ws,
            &sid_second.0,
            false,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: "t_second_read".to_string(),
                status: "processing".to_string(),
                mark_read: true,
            },
        )
        .expect("ts write processing during Read #2 block");
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_ts,
        &hub_rust,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{}", sid_second.0),
        },
    );

    dp_wrap.clear_mutations();
    let repair_watch_second = dp_wrap.arm_repair_attempt_watch(&sid_second.0);
    release_second.send(()).expect("release Read #2 gate");
    let repair_outcome = tokio::time::timeout(Duration::from_secs(3), repair_watch_second)
        .await
        .expect("repair_late_settled_turn did not invoke storage conditional repair")
        .expect("repair_watch channel closed");
    assert!(
        !repair_outcome.applied,
        "conditional storage repair must reject stale write when Meta/Doc changed after Read #2 without Meta notify"
    );
    assert!(
        dp_wrap.mutations_for_session(&sid_second.0).is_empty(),
        "old machine must apply zero doc writes on Read #2 race: {:?}",
        dp_wrap.mutations_for_session(&sid_second.0)
    );

    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid_second,
        "unknown",
        &push_sink_rust,
    )
    .await;

    let second_entry = hub_rust
        .read_loro_session_history_entry(&ws, &sid_second.0, "t_second_read")
        .expect("read t_second_read")
        .expect("t_second_read present");
    assert_eq!(
        second_entry.get("status").and_then(Value::as_str),
        Some("processing"),
        "TS processing status must survive Read #2 race without ownership_lost notify: {second_entry:?}"
    );
    let second_meta = hub_rust
        .read_session_meta_entry(&ws, &sid_second.0)
        .expect("read second meta")
        .expect("second meta present");
    assert_eq!(second_meta.machine_id, ts_mid.0);
    assert_eq!(
        second_meta.processing_user_msg_id.as_deref(),
        Some("t_second_read")
    );
    assert!(
        !acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a.starts_with("send_prompt:")),
        "no prompt may execute during Read #2 takeover"
    );

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_restart_finished_without_ended_at_repairs_late_pending_to_failed_without_rerun() {
    let dir_rust = tempfile::tempdir().expect("dir_rust");
    let dir_ts = tempfile::tempdir().expect("dir_ts");
    let ws = WorkspaceId("ws-finished-no-ended-at".to_string());
    let rust_mid = MachineId("m-rust-finished-no-ended-at".to_string());
    let ts_mid = MachineId("m-ts-finished-no-ended-at".to_string());
    let sid = "s-finished-no-ended-at";

    // Seed pre-restart persisted state before creating DaemonRuntime so `terminal_turns` is empty:
    // `lastHandledUserMsgId = "t_fin"` + assistant row with `finished: true` and NO `endedAt`.
    let hub_rust = lody_engine::LoroEngineHub::open_dir(dir_rust.path(), rust_mid.clone())
        .expect("open rust hub");
    let hub_ts =
        lody_engine::LoroEngineHub::open_dir(dir_ts.path(), ts_mid.clone()).expect("open ts hub");
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid, false);
    seed_finished_assistant_without_ended_at(&hub_rust, &ws, sid, "asst_fin", "t_fin", 1000);
    let asst_entry = hub_rust
        .read_loro_session_history_entry(&ws, sid, "asst_fin")
        .expect("read seeded assistant")
        .expect("seeded assistant present");
    assert_eq!(
        asst_entry.get("finished").and_then(Value::as_bool),
        Some(true)
    );
    assert!(
        asst_entry.get("endedAt").is_none(),
        "seeded assistant must omit numeric endedAt: {asst_entry:?}"
    );
    hub_rust
        .update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([("lastHandledUserMsgId".to_string(), json!("t_fin"))]),
        )
        .expect("set lastHandledUserMsgId");
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_rust,
        &hub_ts,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );

    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox: Arc<dyn InboxStorePort> = Arc::new(MemoryInbox::default());
    let (runtime_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime_with_hub_and_dp(
        dir_rust.path(),
        &rust_mid,
        Arc::clone(&hub_rust),
        Arc::clone(&hub_rust) as Arc<dyn DataPlaneSyncPort>,
        Arc::clone(&acp_state),
        history,
        inbox,
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_host".to_string())),
    };

    append_doc_pending_user_turn(
        hub_ts.as_ref(),
        &ws,
        sid,
        "t_fin",
        "late pending user row for finished-without-endedAt turn",
    );
    sync_room_delta_between_hubs(
        &hub_ts,
        &hub_rust,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );

    tokio::time::timeout(Duration::from_secs(3), async {
        let mut rx = push_sink_rust.doc_notify.subscribe();
        loop {
            if let Ok(Some(entry)) = hub_rust.read_loro_session_history_entry(&ws, sid, "t_fin")
                && entry.get("status").and_then(Value::as_str) != Some("pending")
            {
                return entry;
            }
            if rx.changed().await.is_err() {
                panic!("doc notify closed waiting for t_fin repair");
            }
        }
    })
    .await
    .expect("timed out waiting for late t_fin repair");

    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    let _probe_sink = run_probe_turn_inner(
        &probe_ctx,
        &SessionId(sid.to_string()),
        "t_after_failed_repair",
        "confirm after failed repair",
        None,
    )
    .await;

    let repaired = hub_rust
        .read_loro_session_history_entry(&ws, sid, "t_fin")
        .expect("read repaired t_fin")
        .expect("t_fin present");
    assert_eq!(
        repaired.get("status").and_then(Value::as_str),
        Some("failed"),
        "assistant finished:true without numeric endedAt + lastHandledUserMsgId must repair late pending to failed, not handled: {repaired:?}"
    );
    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts.len(),
        1,
        "late t_fin with finished:true assistant must never re-run: {prompts:?}"
    );
    let body = prompts[0]
        .strip_prefix("send_prompt:")
        .expect("send_prompt prefix");
    let (prev_ctx, current_req) = body
        .split_once("\n\n=== End of Previous Context ===\n\n=== Current Request ===\n")
        .expect("cold-start context delimiter");
    assert!(
        prev_ctx.starts_with("=== Previous Conversation Context ===\n")
            && !prev_ctx.contains("=== Current Request ===")
            && !prev_ctx.contains("confirm after failed repair"),
        "expected cold-start context without current request leakage: {prompts:?}"
    );
    assert_eq!(
        current_req, "confirm after failed repair",
        "late t_fin with finished:true assistant must never re-run: {prompts:?}"
    );

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_late_repair_skips_import_fence_and_missing_history_turns_even_with_ended_assistant() {
    let dir_rust = tempfile::tempdir().expect("dir_rust");
    let ws = WorkspaceId("ws-late-fence-missing".to_string());
    let rust_mid = MachineId("m-rust-late-fence-missing".to_string());
    let sid = "s-late-fence-missing";

    let hub_rust = lody_engine::LoroEngineHub::open_dir(dir_rust.path(), rust_mid.clone())
        .expect("open rust hub");
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid, false);
    hub_rust
        .update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([
                (
                    "importFence".to_string(),
                    json!({
                        "workspaceId": ws.0,
                        "turnIds": ["t_fenced"],
                    }),
                ),
                (
                    "missingHistoryUserMsgIds".to_string(),
                    json!({ "t_missing_map": true }),
                ),
                (
                    "lastMissingHistoryUserMsgId".to_string(),
                    json!("t_missing_last"),
                ),
            ]),
        )
        .expect("seed importFence and missingHistory markers");

    for (idx, (tid, asst_id, ended_at)) in [
        ("t_fenced", "asst_fenced", 1100_u64),
        ("t_missing_map", "asst_missing_map", 1200_u64),
        ("t_missing_last", "asst_missing_last", 1300_u64),
        ("t_ordinary", "asst_ordinary", 1400_u64),
    ]
    .into_iter()
    .enumerate()
    {
        append_doc_pending_user_turn(hub_rust.as_ref(), &ws, sid, tid, tid);
        hub_rust
            .mutate_loro_session_doc(
                &ws,
                sid,
                false,
                &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                    assistant_id: asst_id.to_string(),
                    user_turn_id: tid.to_string(),
                    timestamp: format!("2026-01-01T00:00:0{idx}.000Z"),
                    started_at: ended_at - 100,
                    model_info: None,
                },
            )
            .expect("ensure linked assistant");
        hub_rust
            .mutate_loro_session_doc(
                &ws,
                sid,
                false,
                &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                    assistant_id: asst_id.to_string(),
                    ended_at,
                    error_text: None,
                },
            )
            .expect("finish linked assistant with endedAt");
    }

    let dp_wrap = Arc::new(BlockingReadHistoryDataPlane::new(Arc::clone(&hub_rust)));
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox: Arc<dyn InboxStorePort> = Arc::new(MemoryInbox::default());
    let (runtime_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime_with_hub_and_dp(
        dir_rust.path(),
        &rust_mid,
        Arc::clone(&hub_rust),
        Arc::clone(&dp_wrap) as Arc<dyn DataPlaneSyncPort>,
        Arc::clone(&acp_state),
        history,
        inbox,
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_host".to_string())),
    };

    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );

    tokio::time::timeout(Duration::from_secs(3), async {
        let mut rx = push_sink_rust.doc_notify.subscribe();
        loop {
            if let Ok(Some(entry)) =
                hub_rust.read_loro_session_history_entry(&ws, sid, "t_ordinary")
                && entry.get("status").and_then(Value::as_str) == Some("handled")
            {
                return;
            }
            if rx.changed().await.is_err() {
                panic!("doc notify closed waiting for t_ordinary repair");
            }
        }
    })
    .await
    .expect("timed out waiting for ordinary turn repair");

    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    let _probe_sink = run_probe_turn_inner(
        &probe_ctx,
        &SessionId(sid.to_string()),
        "t_after_fence_skip",
        "confirm normal turn after fenced skip",
        None,
    )
    .await;

    for untouched in ["t_fenced", "t_missing_map", "t_missing_last"] {
        let entry = hub_rust
            .read_loro_session_history_entry(&ws, sid, untouched)
            .expect("read excluded turn")
            .expect("excluded turn present");
        assert_eq!(
            entry.get("status").and_then(Value::as_str),
            Some("pending"),
            "{untouched} must remain pending instead of handled: {entry:?}"
        );
    }

    let mutations = dp_wrap.mutations_for_session(sid);
    for untouched in ["t_fenced", "t_missing_map", "t_missing_last"] {
        assert!(
            !mutations.iter().any(|m| m.contains(untouched)),
            "{untouched} must receive zero SetUserTurnStatus repair mutations: {mutations:?}"
        );
    }
    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts.len(),
        1,
        "excluded pending turns must not dispatch or repair: {prompts:?}"
    );
    let body = prompts[0]
        .strip_prefix("send_prompt:")
        .expect("send_prompt prefix");
    let (prev_ctx, current_req) = body
        .split_once("\n\n=== End of Previous Context ===\n\n=== Current Request ===\n")
        .expect("cold-start context delimiter");
    assert!(
        prev_ctx.starts_with("=== Previous Conversation Context ===\n")
            && !prev_ctx.contains("=== Current Request ===")
            && !prev_ctx.contains("confirm normal turn after fenced skip"),
        "expected cold-start context without current request leakage: {prompts:?}"
    );
    assert_eq!(
        current_req, "confirm normal turn after fenced skip",
        "excluded pending turns must not dispatch or repair: {prompts:?}"
    );

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_late_repair_same_owner_canceled_row_never_overwritten() {
    let dir_rust = tempfile::tempdir().expect("dir_rust");
    let ws = WorkspaceId("ws-same-owner-canceled".to_string());
    let rust_mid = MachineId("m-rust-same-owner-canceled".to_string());
    let sid = "s-same-owner-canceled";

    let hub_rust = lody_engine::LoroEngineHub::open_dir(dir_rust.path(), rust_mid.clone())
        .expect("open rust hub");
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid, false);
    append_doc_pending_user_turn(
        hub_rust.as_ref(),
        &ws,
        sid,
        "t_same_cancel",
        "canceled same owner",
    );
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst_same_cancel".to_string(),
                user_turn_id: "t_same_cancel".to_string(),
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
                started_at: 3000,
                model_info: None,
            },
        )
        .expect("ensure same-owner assistant");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "asst_same_cancel".to_string(),
                ended_at: 3100,
                error_text: None,
            },
        )
        .expect("finish same-owner assistant");

    let dp_wrap = Arc::new(BlockingReadHistoryDataPlane::new(Arc::clone(&hub_rust)));
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox: Arc<dyn InboxStorePort> = Arc::new(MemoryInbox::default());
    let (runtime_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime_with_hub_and_dp(
        dir_rust.path(),
        &rust_mid,
        Arc::clone(&hub_rust),
        Arc::clone(&dp_wrap) as Arc<dyn DataPlaneSyncPort>,
        Arc::clone(&acp_state),
        history,
        inbox,
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_host".to_string())),
    };

    let (entered_rx, release_tx) = dp_wrap.arm_history_gate(sid);
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), entered_rx)
        .await
        .expect("same-owner test did not block on history read")
        .expect("entered_rx channel closed");

    // Ownership remains on rust_mid (`ownership_lost == false`); only row status flips to canceled.
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: "t_same_cancel".to_string(),
                status: "canceled".to_string(),
                mark_read: true,
            },
        )
        .expect("cancel row while same owner");

    dp_wrap.clear_mutations();
    let repair_watch = dp_wrap.arm_repair_attempt_watch(sid);
    let pending_after_same = dp_wrap.arm_pending_turns_watch(sid);
    let doc_signals_before = *push_sink_rust.doc_notify.subscribe().borrow();
    release_tx.send(()).expect("release same-owner gate");
    let outcome = tokio::time::timeout(Duration::from_secs(3), repair_watch)
        .await
        .expect("conditional repair not invoked")
        .expect("repair_watch channel closed");
    tokio::time::timeout(Duration::from_secs(3), pending_after_same)
        .await
        .expect("drain loop did not finish after same-owner canceled repair")
        .expect("pending_watch channel closed");
    assert!(
        !outcome.applied,
        "conditional repair must reject already-canceled row even when Meta ownership stayed on rust_mid"
    );
    assert!(
        dp_wrap.repair_mutations_for_session(sid).is_empty(),
        "must apply zero repair writes for canceled same-owner row: {:?}",
        dp_wrap.mutations_for_session(sid)
    );
    assert_eq!(
        *push_sink_rust.doc_notify.subscribe().borrow(),
        doc_signals_before,
        "unapplied repair must not emit Doc repair notifications"
    );

    let caller_entry = hub_rust
        .read_loro_session_history_entry(&ws, sid, "t_same_cancel")
        .expect("read t_same_cancel")
        .expect("t_same_cancel present");
    assert_eq!(
        caller_entry.get("status").and_then(Value::as_str),
        Some("canceled"),
        "same-owner canceled row must not be overwritten to handled: {caller_entry:?}"
    );

    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    let _probe_sink = run_probe_turn_inner(
        &probe_ctx,
        &SessionId(sid.to_string()),
        "t_after_same_owner_cancel",
        "confirm same-owner valid turn executes",
        None,
    )
    .await;
    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts.len(),
        1,
        "only follow-up valid turn should execute: {prompts:?}"
    );
    let body = prompts[0]
        .strip_prefix("send_prompt:")
        .expect("send_prompt prefix");
    let (prev_ctx, current_req) = body
        .split_once("\n\n=== End of Previous Context ===\n\n=== Current Request ===\n")
        .expect("cold-start context delimiter");
    assert!(
        prev_ctx.starts_with("=== Previous Conversation Context ===\n")
            && !prev_ctx.contains("=== Current Request ===")
            && !prev_ctx.contains("confirm same-owner valid turn executes"),
        "expected cold-start context without current request leakage: {prompts:?}"
    );
    assert_eq!(
        current_req, "confirm same-owner valid turn executes",
        "only follow-up valid turn should execute: {prompts:?}"
    );

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn roost_late_repair_updates_visible_status_and_rejects_concurrent_cancel_without_notify() {
    let dir_rust = tempfile::tempdir().expect("dir_rust");
    let ws = WorkspaceId("ws-roost-late-repair".to_string());
    let rust_mid = MachineId("m-rust-roost-late-repair".to_string());
    let sid = "s-roost-late-repair";

    let hub_rust = lody_engine::LoroEngineHub::open_dir(dir_rust.path(), rust_mid.clone())
        .expect("open rust hub");
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid, false);
    hub_rust
        .update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([("historyBackend".to_string(), json!("roost"))]),
        )
        .expect("set roost historyBackend");

    // Seed unsealed pending user turn + ended assistant in Roost.
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            true,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t_roost_ok".to_string(),
                user_id: "u_host".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "roost turn settled".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "roost turn settled",
                    "cliType": "custom",
                    "agentType": "ok",
                    "agentConfigId": "cfg-1",
                }),
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
            },
        )
        .expect("append roost user turn");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            true,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst_roost_ok".to_string(),
                user_turn_id: "t_roost_ok".to_string(),
                timestamp: "2026-01-01T00:00:01.100Z".to_string(),
                started_at: 1000,
                model_info: None,
            },
        )
        .expect("ensure roost assistant");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            true,
            &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "asst_roost_ok".to_string(),
                ended_at: 1100,
                error_text: None,
            },
        )
        .expect("finish roost assistant");

    let dp_wrap = Arc::new(BlockingReadHistoryDataPlane::new(Arc::clone(&hub_rust)));
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox: Arc<dyn InboxStorePort> = Arc::new(MemoryInbox::default());
    let (runtime_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime_with_hub_and_dp(
        dir_rust.path(),
        &rust_mid,
        Arc::clone(&hub_rust),
        Arc::clone(&dp_wrap) as Arc<dyn DataPlaneSyncPort>,
        Arc::clone(&acp_state),
        history,
        inbox,
    );

    let repair_ok_watch = dp_wrap.arm_repair_attempt_watch(sid);
    let pending_ok_watch = dp_wrap.arm_pending_turns_watch(sid);
    let doc_signals_before_ok = *push_sink_rust.doc_notify.subscribe().borrow();
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );
    let ok_outcome = tokio::time::timeout(Duration::from_secs(3), repair_ok_watch)
        .await
        .expect("roost repair not invoked")
        .expect("repair_watch channel closed");
    tokio::time::timeout(Duration::from_secs(3), pending_ok_watch)
        .await
        .expect("drain loop did not complete Phase 1")
        .expect("pending_ok_watch channel closed");
    assert!(ok_outcome.applied && ok_outcome.is_roost);
    assert!(
        *push_sink_rust.doc_notify.subscribe().borrow() > doc_signals_before_ok,
        "applied Roost repair must notify Doc listeners once"
    );
    let ok_entries = hub_rust
        .roost_read_raw_entries(&ws, sid)
        .expect("read roost entries");
    let repaired_ok = ok_entries
        .iter()
        .rev()
        .find(|e| e.get("id").and_then(Value::as_str) == Some("t_roost_ok"))
        .expect("t_roost_ok present");
    assert_eq!(
        repaired_ok.get("status").and_then(Value::as_str),
        Some("handled"),
        "visible Roost user row should repair to handled: {repaired_ok:?}"
    );
    assert_eq!(repaired_ok.get("read").and_then(Value::as_bool), Some(true));

    // Phase 2: concurrent cancel during blocked `roost_read_raw_entries` rejects write without
    // emitting repaired Doc notification or overwriting canceled row.
    // A second session: the first one's drain is still finishing, and could take the gated read.
    let race_sid = "s-roost-late-repair-race";
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, race_sid, false);
    hub_rust
        .update_loro_session_meta_fields(
            &ws,
            race_sid,
            &BTreeMap::from([("historyBackend".to_string(), json!("roost"))]),
        )
        .expect("set roost historyBackend");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            race_sid,
            true,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t_roost_race".to_string(),
                user_id: "u_host".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "roost turn race".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "roost turn race",
                    "cliType": "custom",
                    "agentType": "ok",
                    "agentConfigId": "cfg-1",
                }),
                timestamp: "2026-01-01T00:00:02.000Z".to_string(),
            },
        )
        .expect("append second roost user turn");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            race_sid,
            true,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst_roost_race".to_string(),
                user_turn_id: "t_roost_race".to_string(),
                timestamp: "2026-01-01T00:00:02.100Z".to_string(),
                started_at: 2000,
                model_info: None,
            },
        )
        .expect("ensure second roost assistant");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            race_sid,
            true,
            &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "asst_roost_race".to_string(),
                ended_at: 2100,
                error_text: None,
            },
        )
        .expect("finish second roost assistant");

    let (entered_roost, release_roost) = dp_wrap.arm_history_gate(race_sid);
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{race_sid}"),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), entered_roost)
        .await
        .expect("roost_read_raw_entries did not block")
        .expect("entered_roost channel closed");

    hub_rust
        .mutate_loro_session_doc(
            &ws,
            race_sid,
            true,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: "t_roost_race".to_string(),
                status: "canceled".to_string(),
                mark_read: true,
            },
        )
        .expect("cancel roost row while blocked");

    dp_wrap.clear_mutations();
    let repair_race_watch = dp_wrap.arm_repair_attempt_watch(race_sid);
    let pending_after_race = dp_wrap.arm_pending_turns_watch(race_sid);
    let doc_signals_before_race = *push_sink_rust.doc_notify.subscribe().borrow();
    release_roost.send(()).expect("release roost gate");

    let race_outcome = tokio::time::timeout(Duration::from_secs(3), repair_race_watch)
        .await
        .expect("roost conditional repair not invoked")
        .expect("repair_watch channel closed");
    tokio::time::timeout(Duration::from_secs(3), pending_after_race)
        .await
        .expect("drain loop did not finish after rejected roost repair")
        .expect("pending_watch channel closed");
    assert!(
        !race_outcome.applied && race_outcome.is_roost,
        "canceled Roost row must not be repaired"
    );
    assert!(
        dp_wrap.repair_mutations_for_session(race_sid).is_empty(),
        "rejected Roost repair must record zero applied mutations: {:?}",
        dp_wrap.mutations_for_session(race_sid)
    );
    assert_eq!(
        *push_sink_rust.doc_notify.subscribe().borrow(),
        doc_signals_before_race,
        "rejected Roost repair must not fire repaired Doc notification"
    );
    let after_race_entries = hub_rust
        .roost_read_raw_entries(&ws, race_sid)
        .expect("re-read roost entries");
    let race_entry = after_race_entries
        .iter()
        .rev()
        .find(|e| e.get("id").and_then(Value::as_str) == Some("t_roost_race"))
        .expect("t_roost_race present");
    assert_eq!(
        race_entry.get("status").and_then(Value::as_str),
        Some("canceled"),
        "canceled Roost row must stay canceled: {race_entry:?}"
    );

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_session_applied_flag_reflects_live_turn_and_stale_turn_protection() {
    // Regression: `session stop` must not report success when the cancel did not actually apply.
    // `CancelSession` returns `SessionCancelled { applied }`, which the CLI stop path relies on to
    // distinguish a live Loro turn that was stopped from a stale/mismatched turn it must leave alone.
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_stop_applied".to_string());
    let ws = WorkspaceId("lw_stop_applied".to_string());
    let sid = SessionId("s_stop_applied".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let acp_state = Arc::new(RecordingAcpState::default());
    let (runtime, hub, _repo, push_sink) = build_real_loro_runtime(
        temp.path(),
        &mid,
        Arc::clone(&acp_state),
        Arc::new(MemoryHistory::default()),
        Arc::new(MemoryInbox::default()) as Arc<dyn InboxStorePort>,
    );
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid.0, false);
    hub.update_loro_session_meta_fields(
        &ws,
        &sid.0,
        &BTreeMap::from([("historyBackend".to_string(), json!("loro"))]),
    )
    .expect("route cancellation to the data-plane runner");
    let probe = ProbeCtx {
        runtime: &runtime,
        hub: &hub,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink,
    };

    // (1) Complete t_live_1 normally: its settled record now coexists as the "old" turn.
    let sink = run_probe_turn_inner(&probe, &sid, "t_live_1", "first", None).await;

    // (2) Start t_live_2 and hold it running (reusing the warm agent).
    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_live_2", "second")
            )
            .expect("dispatch t_live_2"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(2), prompt_2)
        .await
        .expect("t_live_2 prompt sent");

    // (3) A stale targeted stop with the old turn id while t_live_2 runs must NOT apply.
    let applied_stale = match runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("t_live_1".to_string())),
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: false,
            },
        )
        .await
        .expect("cancel stale turn")
    {
        AppResponse::SessionCancelled { applied, .. } => applied,
        other => panic!("expected SessionCancelled, got {other:?}"),
    };
    assert!(
        !applied_stale,
        "stale old turn id must not apply while a new turn is running"
    );

    // (4) t_live_2 completes normally, proving the stale cancel did not kill it.
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "done".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid.0, "t_live_2", &push_sink).await;

    // (5) Untargeted stop applies to a live turn and reports applied=true.
    let prompt_3 = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_live_3", "third")
            )
            .expect("dispatch t_live_3"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(2), prompt_3)
        .await
        .expect("t_live_3 prompt sent");
    let cancel_wait = acp_state.cancel_notify.subscribe_next();
    let applied_live = match runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect("cancel live turn")
    {
        AppResponse::SessionCancelled { applied, .. } => applied,
        other => panic!("expected SessionCancelled, got {other:?}"),
    };
    assert!(
        applied_live,
        "untargeted stop must report applied=true for a live Loro turn"
    );
    tokio::time::timeout(Duration::from_secs(2), cancel_wait)
        .await
        .expect("ACP cancel_turn called");
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "cancelled".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid.0, "t_live_3", &push_sink).await;

    runtime.shutdown().await;
}
