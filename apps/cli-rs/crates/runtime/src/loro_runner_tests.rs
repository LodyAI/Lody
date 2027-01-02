use crate::loro_session_runner::LoroSessionRunner;
use crate::{DaemonDependencies, SystemClock, SystemIdGenerator};
use lody_app::{MachineId, WorkspaceId};
use lody_kernel::{
    FrozenTurnInvocation, Generation, KernelEvent, NativeSessionActivity, TurnSourceKind,
    WarmAgentHandle,
};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, DataPlaneDelta, DataPlaneRoom,
    DataPlaneSyncPort, DataPlaneSyncResult, EnginePort, LocalProjectId, PortError, PortErrorKind,
    PortResult, SessionId, SessionMetaSnapshot, WorkspaceSecurityMode, WorktreeLease, WorktreePort,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

#[derive(Default)]
struct MetaCaptureDataPlane {
    meta_fields: Mutex<BTreeMap<(String, String), BTreeMap<String, Value>>>,
    roost_entries: Mutex<BTreeMap<(String, String), Vec<Value>>>,
    fail_meta_update_once: Mutex<bool>,
    fail_roost_upsert_once: Mutex<bool>,
}

impl DataPlaneSyncPort for MetaCaptureDataPlane {
    fn export_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        Ok(DataPlaneSyncResult {
            server_version: None,
            payload: None,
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

    fn update_loro_session_meta_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        if std::mem::take(&mut *self.fail_meta_update_once.lock()) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "injected meta write failure",
            ));
        }
        let mut guard = self.meta_fields.lock();
        let entry = guard.entry((ws.0.clone(), sid.to_string())).or_default();
        for (k, v) in fields {
            entry.insert(k.clone(), v.clone());
        }
        Ok(())
    }

    fn read_session_meta_fields_map(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<serde_json::Map<String, Value>>> {
        let guard = self.meta_fields.lock();
        Ok(guard
            .get(&(ws.0.clone(), sid.to_string()))
            .map(|fields| fields.iter().map(|(k, v)| (k.clone(), v.clone())).collect()))
    }

    fn read_session_meta_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
        let guard = self.meta_fields.lock();
        let Some(fields) = guard.get(&(ws.0.clone(), sid.to_string())) else {
            return Ok(None);
        };
        Ok(Some(lody_ports::LoroMetaSessionInfo {
            session_id: sid.to_string(),
            machine_id: fields
                .get("machineId")
                .and_then(Value::as_str)
                .unwrap_or("m_unit")
                .to_string(),
            owner_user_id: fields
                .get("userId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            agent_config_id: fields
                .get("agentConfigId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            cli_type: fields
                .get("cliType")
                .and_then(Value::as_str)
                .unwrap_or("custom")
                .to_string(),
            agent_type: fields
                .get("agentType")
                .and_then(Value::as_str)
                .unwrap_or("ok")
                .to_string(),
            project_kind: None,
            local_project_id: None,
            local_project_path: None,
            use_worktree: false,
            is_worktree: false,
            project_branch: None,
            project_new_branch: None,
            base_branch: None,
            branch_name: None,
            parent_session_id: None,
            repo_full_name: None,
            gitlab_base_url: None,
            gitlab_repo_path: None,
            acp_session_id: None,
            history_backend: fields
                .get("historyBackend")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            message_queue_updated_at: None,
            latest_user_msg_id: fields
                .get("latestUserMsgId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            last_handled_user_msg_id: fields
                .get("lastHandledUserMsgId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            processing_user_msg_id: fields
                .get("processingUserMsgId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            last_canceled_turn: fields
                .get("lastCanceledTurn")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            is_archived: false,
            is_deleted: false,
        }))
    }

    fn roost_read_raw_entries(&self, ws: &WorkspaceId, sid: &str) -> PortResult<Vec<Value>> {
        Ok(self
            .roost_entries
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned()
            .unwrap_or_default())
    }

    fn roost_append_raw_entry(&self, ws: &WorkspaceId, sid: &str, entry: &Value) -> PortResult<()> {
        self.roost_entries
            .lock()
            .entry((ws.0.clone(), sid.to_string()))
            .or_default()
            .push(entry.clone());
        Ok(())
    }

    fn roost_upsert_raw_entry(&self, ws: &WorkspaceId, sid: &str, entry: &Value) -> PortResult<()> {
        if std::mem::take(&mut *self.fail_roost_upsert_once.lock()) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "injected roost upsert failure",
            ));
        }
        let mut guard = self.roost_entries.lock();
        let list = guard.entry((ws.0.clone(), sid.to_string())).or_default();
        if let Some(id) = entry.get("id").and_then(Value::as_str)
            && let Some(pos) = list
                .iter()
                .rposition(|item| item.get("id").and_then(Value::as_str) == Some(id))
        {
            list[pos] = entry.clone();
        } else {
            list.push(entry.clone());
        }
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn out_of_turn_commands_config_and_native_activity_persist_in_loro_runner() {
    let mid = MachineId("m_unit".to_string());
    let dp = Arc::new(MetaCaptureDataPlane::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-test-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        ..crate::test_support::noop_deps(mid.clone())
    });

    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(100),
        Duration::from_secs(60),
        Duration::from_millis(100),
    );
    let ws = WorkspaceId("ws_out".to_string());
    let sid = "s_out";
    assert!(!runner.has_session(&ws, sid));

    // Drive a turn into Idle with a live warm agent & retained turn (background activity still running).
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: "t_bg_1".to_string(),
                        requester_user_id: "u_host".to_string(),
                        prompt_text: "start bg".to_string(),
                        source: TurnSourceKind::Human,
                        adapter_id: "codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        signed_intent_verified: true,
                        from_inbox: false,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: "w_1".to_string(),
                        adapter_id: "codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        owner_user_id: "u_host".to_string(),
                        advertises_session_activity: true,
                        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentOutputChunk {
                    generation: Generation(1),
                    text: "launched bg".to_string(),
                    observed_at_ms: 1_000,
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentNativeActivityUpdated {
                    generation: Generation(1),
                    activity: NativeSessionActivity::Background,
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPromptFinished {
                    generation: Generation(1),
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SettlingCompleted {
                    generation: Generation(1),
                },
            )
            .await,
    );

    let cmds = json!([{ "name": "review" }]);
    let opts = json!([{ "id": "mode", "currentValue": "auto" }]);
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentAvailableCommandsUpdated {
                    generation: Generation(1),
                    commands: cmds.clone(),
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentConfigOptionsUpdated {
                    generation: Generation(1),
                    config_options: opts.clone(),
                },
            )
            .await,
    );
    assert!(runner.has_session(&ws, sid));

    let fields = dp
        .meta_fields
        .lock()
        .get(&(ws.0.clone(), sid.to_string()))
        .cloned()
        .unwrap_or_default();
    assert_eq!(fields.get("availableCommands"), Some(&cmds));
    assert_eq!(fields.get("configOptions"), Some(&opts));
    assert!(
        !fields.contains_key("lastMessageAt"),
        "lastMessageAt must stay deferred while native background activity is non-idle"
    );

    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentNativeActivityUpdated {
                    generation: Generation(1),
                    activity: NativeSessionActivity::Idle,
                },
            )
            .await,
    );
    let fields_after = dp
        .meta_fields
        .lock()
        .get(&(ws.0.clone(), sid.to_string()))
        .cloned()
        .unwrap_or_default();
    assert!(
        fields_after.contains_key("lastMessageAt"),
        "lastMessageAt must be published once native activity settles to Idle"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn prepare_workdir_archive_race_preserves_worktree_and_ignored_files() {
    use crate::kernel_action_exec::SessionSlot;
    use crate::loro_workdir::prepare_loro_session_workdir_for_start;
    use crate::session_history_sink::LoroHistorySink;
    use lody_ports::LoroMetaSessionInfo;
    use lody_worktree::GitWorktreeManager;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn run_git(repo: &Path, args: &[&str]) -> bool {
        Command::new("git")
            .args(args)
            .current_dir(repo)
            .status()
            .expect("spawn git")
            .success()
    }

    struct GatedWorktree {
        inner: GitWorktreeManager,
        entered_tx: tokio::sync::watch::Sender<bool>,
        gate_rx: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        release_calls: Arc<AtomicUsize>,
    }

    impl WorktreePort for GatedWorktree {
        fn supports_git_worktree(&self) -> bool {
            self.inner.supports_git_worktree()
        }

        fn acquire_worktree(
            &self,
            pid: &LocalProjectId,
            root: &Path,
            sid: &SessionId,
            base_branch: Option<&str>,
        ) -> PortResult<WorktreeLease> {
            self.entered_tx.send_replace(true);
            if let Some(rx) = self.gate_rx.lock().take() {
                assert!(rx.recv().is_ok());
            }
            self.inner.acquire_worktree(pid, root, sid, base_branch)
        }

        fn release_worktree(&self, lease: &WorktreeLease) -> PortResult<()> {
            self.release_calls.fetch_add(1, Ordering::SeqCst);
            self.inner.release_worktree(lease)
        }

        fn resolve_session_worktree_path(
            &self,
            repo_key: &str,
            session_id: &SessionId,
        ) -> PortResult<PathBuf> {
            self.inner
                .resolve_session_worktree_path(repo_key, session_id)
        }
    }

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    let repos_root = temp.path().join("repos");
    let repo_root = temp.path().join("repo-race");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&repos_root).unwrap();
    std::fs::create_dir_all(&repo_root).unwrap();

    assert!(run_git(&repo_root, &["init", "-b", "main"]));
    assert!(run_git(
        &repo_root,
        &["config", "user.email", "test@lody.local"]
    ));
    assert!(run_git(&repo_root, &["config", "user.name", "Lody Test"]));
    std::fs::write(repo_root.join(".gitignore"), ".env\n").unwrap();
    assert!(run_git(&repo_root, &["add", ".gitignore"]));
    assert!(run_git(&repo_root, &["commit", "-m", "init"]));

    let mid = MachineId("m_race".to_string());
    let ws = WorkspaceId("local".to_string());
    let sid = "s_race_arch";
    let pid = LocalProjectId("local-proj-race".to_string());

    // Pre-create an existing worktree with gitignored `.env` so `acquire_worktree` reuses it.
    let wt_mgr = GitWorktreeManager::new(&repos_root);
    let initial_lease = wt_mgr
        .acquire_worktree(&pid, &repo_root, &SessionId(sid.to_string()), Some("main"))
        .expect("pre-create worktree");
    let wt_path = initial_lease.worktree_path.clone();
    std::fs::write(wt_path.join(".env"), "RACE_SECRET=fixture_only\n").unwrap();
    drop(initial_lease);

    let (entered_tx, mut entered_rx) = tokio::sync::watch::channel(false);
    let (gate_tx, gate_rx) = std::sync::mpsc::channel();
    let release_calls = Arc::new(AtomicUsize::new(0));
    let gated_wt = Arc::new(GatedWorktree {
        inner: GitWorktreeManager::new(&repos_root),
        entered_tx,
        gate_rx: Mutex::new(Some(gate_rx)),
        release_calls: Arc::clone(&release_calls),
    });

    let dp = Arc::new(MetaCaptureDataPlane::default());
    let deps = Arc::new(DaemonDependencies {
        default_cwd: data_dir.clone(),
        worktree: gated_wt as Arc<dyn WorktreePort>,
        ..crate::test_support::noop_deps(mid.clone())
    });

    let sink = LoroHistorySink {
        writer: None,
        data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        push_sink: Arc::new(RwLock::new(None)),
        roost_mutated: Arc::new(RwLock::new(None)),
        clock: Arc::clone(&deps.clock),
        workspace_id: ws.clone(),
        session_id: sid.to_string(),
        is_roost: false,
        unconfirmed_write_error: Arc::new(Mutex::new(None)),
        pending_tool_details: Arc::new(Mutex::new(Default::default())),
        worktree: None,
        data_dir: None,
    };
    let slot = Arc::new(Mutex::new(SessionSlot::new(sid, false, 60_000)));
    let meta = LoroMetaSessionInfo {
        session_id: sid.to_string(),
        machine_id: "m_race".to_string(),
        owner_user_id: Some("u_host".to_string()),
        agent_config_id: None,
        cli_type: "custom".to_string(),
        agent_type: "ok".to_string(),
        project_kind: Some("local".to_string()),
        local_project_id: Some(pid.0.clone()),
        local_project_path: Some(repo_root.to_string_lossy().to_string()),
        use_worktree: true,
        is_worktree: true,
        project_branch: Some("main".to_string()),
        project_new_branch: None,
        base_branch: Some("main".to_string()),
        branch_name: Some(format!("session/{sid}")),
        parent_session_id: None,
        repo_full_name: None,
        gitlab_base_url: None,
        gitlab_repo_path: None,
        acp_session_id: None,
        history_backend: None,
        message_queue_updated_at: None,
        latest_user_msg_id: None,
        last_handled_user_msg_id: None,
        processing_user_msg_id: None,
        last_canceled_turn: None,
        is_archived: false,
        is_deleted: false,
    };

    let deps_clone = Arc::clone(&deps);
    let dp_clone = Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>;
    let data_dir_clone = data_dir.clone();
    let ws_clone = ws.clone();
    let slot_clone = Arc::clone(&slot);
    let prepare_task = tokio::spawn(async move {
        prepare_loro_session_workdir_for_start(
            &deps_clone,
            &dp_clone,
            Some(&data_dir_clone),
            &ws_clone,
            &meta,
            "t-race",
            "assistant-t-race",
            &sink,
            &slot_clone,
        )
        .await
    });

    // Wait until `prepare_loro_session_workdir_for_start` is inside `acquire_worktree`,
    // then archive the slot before releasing the gate.
    tokio::time::timeout(Duration::from_secs(3), entered_rx.wait_for(|v| *v))
        .await
        .expect("entered acquire_worktree")
        .expect("watch open");
    {
        let mut guard = slot.lock();
        let next = lody_kernel::step(guard.state.clone(), KernelEvent::ArchiveRequested).0;
        guard.state = next;
    }
    gate_tx.send(()).expect("release acquire_worktree gate");

    let cwd_res = tokio::time::timeout(Duration::from_secs(3), prepare_task)
        .await
        .expect("prepare task finished")
        .expect("prepare task join");
    assert!(
        cwd_res.is_none(),
        "archived slot must abort turn start when prepare finishes after archive"
    );
    assert_eq!(
        release_calls.load(Ordering::SeqCst),
        0,
        "prepare/archive race must drop lease without calling release_worktree"
    );
    assert!(wt_path.is_dir(), "existing worktree directory must remain");
    assert_eq!(
        std::fs::read_to_string(wt_path.join(".env")).expect(".env preserved on race"),
        "RACE_SECRET=fixture_only\n"
    );
    assert!(
        run_git(
            &repo_root,
            &["rev-parse", "--verify", &format!("session/{sid}")]
        ),
        "session branch must remain on prepare/archive race"
    );
    assert!(slot.lock().worktree_lease.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recover_local_pre_acp_steer_propagates_promotion_failures_and_is_idempotent_on_retry() {
    let mid = MachineId("m_pa_err".to_string());
    let dp = Arc::new(MetaCaptureDataPlane::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-test-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        ..crate::test_support::noop_deps(mid.clone())
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(100),
        Duration::from_secs(60),
        Duration::from_millis(100),
    );
    let ws = WorkspaceId("ws_pa_err".to_string());
    let sid = "s_pa_err";
    dp.meta_fields.lock().insert(
        (ws.0.clone(), sid.to_string()),
        BTreeMap::from([
            ("machineId".to_string(), json!(mid.0)),
            ("historyBackend".to_string(), json!("roost")),
            ("cliType".to_string(), json!("custom")),
            ("agentType".to_string(), json!("ok")),
        ]),
    );
    dp.roost_append_raw_entry(
        &ws,
        sid,
        &json!({
            "id": "t-pa-err",
            "role": "user",
            "status": "pending_apply",
            "read": false,
            "inputConfig": {
                "prompt": "retry me",
                "configOptionValues": { "reasoning": "high" }
            }
        }),
    )
    .expect("seed pending_apply");
    let turn = lody_ports::LoroPendingUserTurn {
        turn_id: "t-pa-err".to_string(),
        user_id: Some("u1".to_string()),
        prompt: "retry me".to_string(),
        input_blocks: Vec::new(),
        mcp_server_ids: Vec::new(),
        agent_config_id: None,
        cli_type: Some("custom".to_string()),
        agent_type: Some("ok".to_string()),
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::from([("reasoning".to_string(), json!("high"))]),
        status: "pending_apply".to_string(),
    };

    // 1. Failing roost upsert must propagate error and must not advance latestUserMsgId.
    *dp.fail_roost_upsert_once.lock() = true;
    let err1 = runner
        .recover_local_pre_acp_steer(&ws, sid, &turn)
        .await
        .expect_err("roost upsert failure must propagate");
    assert_eq!(err1.kind, PortErrorKind::Unavailable);
    assert!(
        !dp.meta_fields.lock()[&(ws.0.clone(), sid.to_string())].contains_key("latestUserMsgId")
    );
    assert_eq!(
        dp.roost_read_raw_entries(&ws, sid).unwrap()[0]["status"],
        "pending_apply"
    );

    // 2. Partial failure (roost promoted to pending, steer meta write fails) must propagate
    // without setting latestUserMsgId, then idempotently finish on retry.
    *dp.fail_meta_update_once.lock() = true;
    let err2 = runner
        .recover_local_pre_acp_steer(&ws, sid, &turn)
        .await
        .expect_err("steer meta failure must propagate");
    assert_eq!(err2.kind, PortErrorKind::Unavailable);
    assert!(
        !dp.meta_fields.lock()[&(ws.0.clone(), sid.to_string())].contains_key("latestUserMsgId")
    );
    assert_eq!(
        dp.roost_read_raw_entries(&ws, sid).unwrap()[0]["status"],
        "pending"
    );

    // 3. Retry succeeds cleanly and preserves stored configOptionValues.
    runner
        .recover_local_pre_acp_steer(&ws, sid, &turn)
        .await
        .expect("retry after partial promotion succeeds");
    let meta = &dp.meta_fields.lock()[&(ws.0.clone(), sid.to_string())];
    assert_eq!(meta.get("latestUserMsgId"), Some(&json!("t-pa-err")));
    assert_eq!(meta["steerTurnStatuses"]["t-pa-err"], json!("pending"));
    let stored = &dp.roost_read_raw_entries(&ws, sid).unwrap()[0];
    assert_eq!(stored["status"], "pending");
    assert_eq!(
        stored["inputConfig"]["configOptionValues"],
        json!({ "reasoning": "high" })
    );
}

#[derive(Default)]
struct HandoffAcpState {
    launch_count: std::sync::atomic::AtomicUsize,
    events: Mutex<Vec<String>>,
    prompts: Mutex<Vec<String>>,
    prompt_tx: Mutex<Option<tokio::sync::watch::Sender<usize>>>,
    prompt_count: std::sync::atomic::AtomicUsize,
    terminate_entered_tx: Mutex<Option<tokio::sync::watch::Sender<usize>>>,
    terminate_entered_count: std::sync::atomic::AtomicUsize,
    terminate_gates: Mutex<std::collections::VecDeque<std::sync::mpsc::Receiver<()>>>,
    sinks: Mutex<std::collections::VecDeque<Arc<dyn AcpEventSink>>>,
}

impl HandoffAcpState {
    fn new() -> (
        Arc<Self>,
        tokio::sync::watch::Receiver<usize>,
        tokio::sync::watch::Receiver<usize>,
    ) {
        let (prompt_tx, prompt_rx) = tokio::sync::watch::channel(0usize);
        let (term_tx, term_rx) = tokio::sync::watch::channel(0usize);
        let state = Arc::new(Self {
            prompt_tx: Mutex::new(Some(prompt_tx)),
            terminate_entered_tx: Mutex::new(Some(term_tx)),
            ..Self::default()
        });
        (state, prompt_rx, term_rx)
    }

    fn arm_terminate_gate(&self) -> std::sync::mpsc::Sender<()> {
        let (tx, rx) = std::sync::mpsc::channel();
        self.terminate_gates.lock().push_back(rx);
        tx
    }

    fn next_sink(&self) -> Arc<dyn AcpEventSink> {
        self.sinks
            .lock()
            .pop_front()
            .expect("launched ACP session must have a sink")
    }
}

struct HandoffAcpSession {
    instance_num: usize,
    state: Arc<HandoffAcpState>,
}

impl AcpSessionPort for HandoffAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp-handoff-1"
    }

    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state.prompts.lock().push(prompt.to_string());
        self.state.events.lock().push(format!("prompt:{prompt}"));
        let count = self
            .state
            .prompt_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        if let Some(tx) = self.state.prompt_tx.lock().as_ref() {
            tx.send_replace(count);
        }
        Ok(())
    }

    fn steer(&self, _: &str) -> PortResult<lody_ports::SteerVerdict> {
        Ok(lody_ports::SteerVerdict::Applied)
    }

    fn reply_permission(&self, _: &lody_ports::PermissionDecision) -> PortResult<()> {
        Ok(())
    }

    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }

    fn terminate(&self) -> PortResult<()> {
        let gate = self.state.terminate_gates.lock().pop_front();
        self.state
            .events
            .lock()
            .push(format!("terminate_enter#{}", self.instance_num));
        let entered = self
            .state
            .terminate_entered_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        if let Some(tx) = self.state.terminate_entered_tx.lock().as_ref() {
            tx.send_replace(entered);
        }
        if let Some(rx) = gate {
            assert!(rx.recv().is_ok(), "terminate gate released");
        }
        self.state
            .events
            .lock()
            .push(format!("terminate_exit#{}", self.instance_num));
        Ok(())
    }
}

struct HandoffAcpLauncher {
    state: Arc<HandoffAcpState>,
}

impl AcpLauncherPort for HandoffAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }

    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        let instance_num = self
            .state
            .launch_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        self.state
            .events
            .lock()
            .push(format!("launch#{instance_num}"));
        self.state.sinks.lock().push_back(sink);
        Ok(Box::new(HandoffAcpSession {
            instance_num,
            state: Arc::clone(&self.state),
        }))
    }
}

#[derive(Default)]
struct HandoffPresenceSink {
    presences: Mutex<Vec<(String, Option<Value>)>>,
    meta_tx: Mutex<Option<tokio::sync::watch::Sender<usize>>>,
    meta_seq: std::sync::atomic::AtomicUsize,
}

impl HandoffPresenceSink {
    fn new() -> (Arc<Self>, tokio::sync::watch::Receiver<usize>) {
        let (tx, rx) = tokio::sync::watch::channel(0usize);
        let sink = Arc::new(Self {
            meta_tx: Mutex::new(Some(tx)),
            ..Self::default()
        });
        (sink, rx)
    }
}

impl lody_ports::DataPlanePushSink for HandoffPresenceSink {
    fn notify_room_updated(&self, _workspace_id: &str, room: lody_ports::DataPlaneRoom) {
        if matches!(room, lody_ports::DataPlaneRoom::Meta) {
            let seq = self
                .meta_seq
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            if let Some(tx) = self.meta_tx.lock().as_ref() {
                tx.send_replace(seq);
            }
        }
    }

    fn push_session_presence(&self, _workspace_id: &str, session_id: &str, status: Option<Value>) {
        self.presences.lock().push((session_id.to_string(), status));
    }
}

type HandoffRunnerHarness = (
    Arc<lody_engine::LoroEngineHub>,
    LoroSessionRunner,
    Arc<HandoffAcpState>,
    tokio::sync::watch::Receiver<usize>,
    tokio::sync::watch::Receiver<usize>,
    Arc<HandoffPresenceSink>,
    tokio::sync::watch::Receiver<usize>,
    WorkspaceId,
);

fn setup_handoff_runner_with_dp(
    data_dir: &Path,
    mid_a: &MachineId,
    sid: &str,
    wrap_dp: impl FnOnce(&Arc<lody_engine::LoroEngineHub>) -> Arc<dyn DataPlaneSyncPort>,
) -> HandoffRunnerHarness {
    let ws = WorkspaceId("ws_handoff".to_string());
    let hub =
        lody_engine::LoroEngineHub::open_dir(data_dir, mid_a.clone()).expect("open LoroEngineHub");
    let mf_room = lody_ports::DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid_a.0),
    };
    let cfg_val = json!({
        "id": "cfg-1",
        "machineId": mid_a.0,
        "cliType": "custom",
        "agentType": "ok",
        "name": "Ok"
    });
    hub.flock_put_batch(&ws, &mf_room, &[(&["agentConfig", "cfg-1"], &cfg_val)])
        .expect("seed agentConfig");

    let room_id = format!("session-{sid}");
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[
            (&["e", &room_id], &json!(true)),
            (&["m", &room_id, "id"], &json!(sid)),
            (&["m", &room_id, "machineId"], &json!(mid_a.0)),
            (&["m", &room_id, "userId"], &json!("u_host")),
            (&["m", &room_id, "cliType"], &json!("custom")),
            (&["m", &room_id, "agentType"], &json!("ok")),
            (&["m", &room_id, "agentConfigId"], &json!("cfg-1")),
            (&["m", &room_id, "isArchived"], &json!(false)),
            (&["m", &room_id, "status"], &json!({ "type": "idle" })),
        ],
    )
    .expect("seed session meta");

    let dp = wrap_dp(&hub);
    let (acp_state, prompt_rx, term_rx) = HandoffAcpState::new();
    let (push_sink, meta_rx) = HandoffPresenceSink::new();
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid_a.0.clone(),
        data_dir.join("attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let repo = Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub)));
    let deps = Arc::new(DaemonDependencies {
        default_cwd: data_dir.to_path_buf(),
        engine: repo,
        acp: Arc::new(HandoffAcpLauncher {
            state: Arc::clone(&acp_state),
        }),
        ..crate::test_support::noop_deps(mid_a.clone())
    });
    let runner = LoroSessionRunner::new(
        deps,
        dp,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(60),
        Duration::from_secs(60),
        Duration::from_millis(60),
    )
    .with_data_dir(Some(data_dir.to_path_buf()));
    runner.set_offered_message_wait(std::time::Duration::ZERO);
    runner.set_push_sink(Arc::clone(&push_sink) as Arc<dyn lody_ports::DataPlanePushSink>);
    (
        hub, runner, acp_state, prompt_rx, term_rx, push_sink, meta_rx, ws,
    )
}

fn setup_handoff_runner(data_dir: &Path, mid_a: &MachineId, sid: &str) -> HandoffRunnerHarness {
    setup_handoff_runner_with_dp(data_dir, mid_a, sid, |hub| {
        Arc::clone(hub) as Arc<dyn DataPlaneSyncPort>
    })
}

fn make_rpc_turn(turn_id: &str, prompt: &str) -> lody_ports::LoroPendingUserTurn {
    lody_ports::LoroPendingUserTurn {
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

async fn wait_meta_handled(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    turn_id: &str,
    meta_rx: &mut tokio::sync::watch::Receiver<usize>,
) {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if hub
                .read_session_meta_entry(ws, sid)
                .ok()
                .flatten()
                .is_some_and(|info| info.last_handled_user_msg_id.as_deref() == Some(turn_id))
            {
                break;
            }
            meta_rx.changed().await.expect("meta watch open");
        }
    })
    .await
    .expect("timed out waiting for handled turn");
}

#[tokio::test]
async fn a_disappearing_mq_draft_never_falls_back_to_the_rpc_copy() -> PortResult<()> {
    use lody_ports::LoroSessionDocMutation;

    let temp = tempfile::tempdir().unwrap();
    let sid = "s_mq_removed";
    let (hub, runner, acp, _prompts, _term, _sync, _meta, ws) =
        setup_handoff_runner(temp.path(), &MachineId("owner".into()), sid);
    // This single-thread drain starts at the first await, with a zero history wait.
    // The initial RPC or a retry can be the only observation of the remote draft.
    let offer = |id| runner.offer_rpc_turn(&ws, sid, make_rpc_turn(id, "stale"));
    let mutate = |mutation| hub.mutate_loro_session_doc(&ws, sid, false, &mutation);
    assert_eq!(offer("rpc-first")?, "accepted");
    for (id, expected) in [("mq-first", "accepted"), ("rpc-first", "duplicate")] {
        mutate(LoroSessionDocMutation::EnqueueMqMessage {
            item: json!({"userTurnId": id, "task": "original", "userId": "u_host"}),
        })?;
        assert_eq!(offer(id)?, expected);
        assert_eq!(
            mutate(LoroSessionDocMutation::WithdrawMqMessage {
                operation_id: String::new(),
                turn_id: id.into(),
            })?
            .as_deref(),
            Some("withdrawn")
        );
    }
    let mut active = runner.slot_for(&ws, sid).lock().drain_active_tx.subscribe();
    tokio::time::timeout(Duration::from_secs(3), active.wait_for(|running| !*running))
        .await
        .unwrap()
        .unwrap();
    assert!(acp.prompts.lock().is_empty());
    assert!(hub.read_loro_session_history_entries(&ws, sid)?.is_empty());
    for id in ["mq-first", "rpc-first"] {
        assert_eq!(offer(id)?, "already-terminal");
    }
    runner.shutdown().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn natural_completion_observes_remote_queue_removal_before_promoting_the_next_turn() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use lody_ports::AcpInboundEvent;

    for roost in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let sid = "s_remote_queue";
        let (hub, runner, acp, mut prompts, _term, _sync, mut meta, ws) =
            setup_handoff_runner(temp.path(), &MachineId("owner".into()), sid);
        if roost {
            hub.update_loro_session_meta_fields(
                &ws,
                sid,
                &BTreeMap::from([("historyBackend".into(), json!("roost"))]),
            )
            .unwrap();
        }
        let room = DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        };
        runner
            .offer_rpc_turn(&ws, sid, make_rpc_turn("first", "slow"))
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), prompts.wait_for(|&n| n >= 1))
            .await
            .unwrap()
            .unwrap();
        let agent = acp.next_sink();
        agent.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "streaming".into(),
        });

        // Only the inserts have crossed the wire. The browser keeps both
        // drafts until the owner commits a withdrawal.
        let web = loro::LoroDoc::new();
        let mq = web.get_movable_list("mq");
        for id in ["drop", "keep"] {
            let row = mq.push_container(loro::LoroMap::new()).unwrap();
            row.insert("userTurnId", id).unwrap();
            row.insert("userId", "u_host").unwrap();
            row.insert("task", id).unwrap();
        }
        web.commit();
        hub.import_room_delta(
            &ws,
            &room,
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(web.export(loro::ExportMode::Snapshot).unwrap()),
            },
        )
        .unwrap();
        runner.handle_room_changed(ws.clone(), room.clone()).await;
        assert_eq!(
            hub.read_loro_session_control(&ws, sid)
                .unwrap()
                .queued_count,
            2
        );
        let rows = hub.read_loro_session_mq_entries(&ws, sid).unwrap();
        // Both RPCs arrive behind the held prompt. Neither copy may outlive its draft.
        let offer = |id: &str| {
            runner
                .offer_rpc_turn(&ws, sid, make_rpc_turn(id, "stale"))
                .unwrap()
        };
        for id in ["drop", "keep"] {
            assert_eq!(offer(id), "accepted");
            assert_eq!(offer(id), "duplicate");
        }
        let withdraw = |index: usize, user: &str| {
            let principal = lody_app::VerifiedPrincipal::EncryptedMember {
                profile_id: lody_ports::ProfileId("test".into()),
                account_id: lody_app::UserId(user.into()),
                execution_user_id: lody_app::UserId("u_host".into()),
                device_pubkey_hex: "00".repeat(32),
            };
            crate::app_service::session_edit::withdraw_user_draft(
                &runner,
                &principal,
                &ws,
                json!({
                    "sessionId": sid, "userId": user,
                    "queueItemId": rows[index]["_queueCid"],
                    "userTurnId": rows[index]["userTurnId"]
                }),
            )
            .unwrap()
        };
        assert_eq!(withdraw(0, "other")["outcome"], "not_owner");
        assert_eq!(withdraw(0, "u_host")["outcome"], "withdrawn");
        assert_eq!(offer("drop"), "already-terminal");
        assert_eq!(
            hub.read_loro_session_mq_entries(&ws, sid).unwrap(),
            [rows[1].clone()]
        );
        let finish = || {
            agent.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".into(),
            })
        };
        finish();
        tokio::time::timeout(Duration::from_secs(3), prompts.wait_for(|&n| n >= 2))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(withdraw(1, "u_host")["outcome"], "already_started");
        assert_eq!(*acp.prompts.lock(), ["slow", "keep"]);
        agent.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "kept reply".into(),
        });
        finish();
        wait_meta_handled(&hub, &ws, sid, "keep", &mut meta).await;
        let mut active = runner.slot_for(&ws, sid).lock().drain_active_tx.subscribe();
        tokio::time::timeout(Duration::from_secs(3), active.wait_for(|running| !*running))
            .await
            .unwrap()
            .unwrap();
        let check_history = |engine: &lody_engine::LoroEngineHub| {
            let history = engine.read_history_entries(&ws, sid, roost).unwrap();
            assert!(!history.iter().any(|row| row["id"] == "drop"));
            let mut kept = history.iter().filter(|row| row["id"] == "keep");
            assert_eq!(kept.next().unwrap()["status"], "handled", "{history:?}");
            assert!(kept.next().is_none(), "{history:?}");
            assert!(
                !engine
                    .read_loro_session_control(&ws, sid)
                    .unwrap()
                    .has_queued_drafts
            );
        };
        check_history(&hub);
        assert_eq!(*acp.prompts.lock(), ["slow", "keep"]);
        runner.shutdown().await;
        drop(runner);
        drop(hub);
        let reopened =
            lody_engine::LoroEngineHub::open_dir(temp.path(), MachineId("owner".into())).unwrap();
        check_history(&reopened);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handoff_rapid_return_during_drain_retire_retains_rescan_and_avoids_dual_exec() {
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    let mid_a = MachineId("m_a".to_string());
    let mid_b = MachineId("m_b".to_string());
    let sid = "s_handoff_drain";
    let room_id = format!("session-{sid}");
    let (hub, runner, acp_state, mut prompt_rx, mut term_rx, push_sink, mut meta_rx, ws) =
        setup_handoff_runner(&data_dir, &mid_a, sid);

    // 1. Run turn-1 on machine A to establish a live warm ACP session and settle to Idle.
    let disp1 = runner
        .offer_rpc_turn(&ws, sid, make_rpc_turn("t1", "turn-1"))
        .expect("offer t1");
    assert_eq!(disp1, "accepted");
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("prompt 1 entered")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t1", &mut meta_rx).await;

    let old_slot = {
        let mut drain_rx = runner
            .slots
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .expect("slot after t1")
            .lock()
            .drain_active_tx
            .subscribe();
        tokio::time::timeout(Duration::from_secs(3), drain_rx.wait_for(|active| !*active))
            .await
            .expect("drain settled after t1")
            .expect("drain watch");
        runner
            .slots
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .expect("old_slot")
            .clone()
    };

    // 2. Ownership transfers to B and the next drain loop hits `mark_slot_ownership_lost` ->
    // `finish_archived_drain_and_reschedule`. Gate `acp1.terminate()` inside cleanup.
    let gate1_tx = acp_state.arm_terminate_gate();
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_b.0))],
    )
    .expect("transfer ownership to B");
    runner.schedule_session_drain(ws.clone(), sid.to_string());
    tokio::time::timeout(Duration::from_secs(3), term_rx.wait_for(|&c| c >= 1))
        .await
        .expect("entered old agent terminate")
        .expect("term watch");

    // 3. While old agent exit is blocked (`drain_active == false`, `ownership_lost == true`),
    // rapidly return ownership A -> B -> A and deliver a new RPC turn.
    {
        let guard = old_slot.lock();
        assert!(guard.ownership_lost, "old slot must mark ownership_lost");
        assert!(
            !guard.drain_active,
            "drain loop already exited into cleanup"
        );
    }
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_a.0))],
    )
    .expect("rapid return ownership to A");
    let disp2 = runner
        .offer_rpc_turn(&ws, sid, make_rpc_turn("t2", "turn-2"))
        .expect("offer t2");
    assert_eq!(disp2, "accepted");
    runner.schedule_session_drain(ws.clone(), sid.to_string());

    // Drive scheduler yields while old `terminate()` stays blocked: no second launch may occur
    // and rescan must remain preserved on the retiring slot.
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 1);
    assert_eq!(*acp_state.prompts.lock(), vec!["turn-1".to_string()]);
    {
        let current_slot = runner
            .slots
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .expect("retiring slot must remain in map until terminate completes")
            .clone();
        assert!(Arc::ptr_eq(&current_slot, &old_slot));
        let guard = current_slot.lock();
        assert!(guard.ownership_lost);
        assert!(guard.drain_rescan_requested);
        assert!(!guard.drain_active);
    }

    // 4. Release old agent terminate gate: old slot evicts, presence clears once, ownership is
    // re-checked, and a fresh slot dispatches t2 cleanly without another external trigger.
    gate1_tx.send(()).expect("release old agent terminate");
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 2))
        .await
        .expect("prompt 2 entered after old agent exited")
        .expect("prompt watch");
    {
        let new_slot = runner
            .slots
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .expect("fresh slot running t2")
            .clone();
        assert!(
            !Arc::ptr_eq(&new_slot, &old_slot),
            "resumed work must use a fresh slot after old slot eviction"
        );
        assert!(!new_slot.lock().ownership_lost);
    }
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t2", &mut meta_rx).await;

    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 2);
    assert_eq!(
        *acp_state.prompts.lock(),
        vec!["turn-1".to_string(), "turn-2".to_string()]
    );
    assert_eq!(
        *acp_state.events.lock(),
        vec![
            "launch#1",
            "prompt:turn-1",
            "terminate_enter#1",
            "terminate_exit#1",
            "launch#2",
            "prompt:turn-2",
        ]
    );
    assert!(
        push_sink
            .presences
            .lock()
            .iter()
            .any(|(s, status)| s == sid && status.is_none()),
        "old retiring slot must clear presence when evicted"
    );
    runner.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handoff_foreign_retire_does_not_reschedule_while_b_owns_and_reschedules_on_a_return() {
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    let mid_a = MachineId("m_a".to_string());
    let mid_b = MachineId("m_b".to_string());
    let sid = "s_handoff_foreign";
    let room_id = format!("session-{sid}");
    let (hub, runner, acp_state, mut prompt_rx, mut term_rx, push_sink, mut meta_rx, ws) =
        setup_handoff_runner(&data_dir, &mid_a, sid);

    runner
        .offer_rpc_turn(&ws, sid, make_rpc_turn("t1", "turn-1"))
        .expect("offer t1");
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("prompt 1 entered")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t1", &mut meta_rx).await;

    let gate1_tx = acp_state.arm_terminate_gate();
    let foreign_status = json!({ "type": "running", "turnId": "t_foreign_b" });
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[
            (&["m", &room_id, "machineId"], &json!(mid_b.0)),
            (&["m", &room_id, "status"], &foreign_status),
        ],
    )
    .expect("transfer ownership to B");

    let release_runner = runner.clone();
    let release_ws = ws.clone();
    let release_task = tokio::spawn(async move {
        release_runner
            .release_foreign_session(&release_ws, sid)
            .await;
    });
    tokio::time::timeout(Duration::from_secs(3), term_rx.wait_for(|&c| c >= 1))
        .await
        .expect("release_foreign_session entered terminate")
        .expect("term watch");

    // Spurious schedule notification while B still owns it: sets rescan flag, must not launch.
    runner.schedule_session_drain(ws.clone(), sid.to_string());
    gate1_tx.send(()).expect("release terminate gate");
    tokio::time::timeout(Duration::from_secs(3), release_task)
        .await
        .expect("release_foreign_session finished")
        .expect("release join");

    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 1);
    assert!(
        !runner.has_session(&ws, sid),
        "still-foreign session must stay evicted with no new slot"
    );
    let info = hub
        .read_session_meta_entry(&ws, sid)
        .expect("read meta")
        .expect("meta present");
    assert_eq!(info.machine_id, mid_b.0);
    assert_eq!(
        info.last_handled_user_msg_id.as_deref(),
        Some("t1"),
        "releasing A must not advance B's handled state"
    );
    assert!(
        push_sink
            .presences
            .lock()
            .iter()
            .any(|(s, status)| s == sid && status.is_none()),
        "foreign release must clear old machine presence once"
    );

    // Phase 2: Ownership returns A -> B -> A while `release_foreign_session` is blocked in
    // `acp2.terminate()`. New RPC turn t3 must reschedule onto a fresh slot after exit.
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_a.0))],
    )
    .expect("return ownership to A for phase 2");
    assert_eq!(
        runner
            .offer_rpc_turn(&ws, sid, make_rpc_turn("t2", "turn-2"))
            .expect("offer t2"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 2))
        .await
        .expect("prompt 2 entered")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t2", &mut meta_rx).await;

    let gate2_tx = acp_state.arm_terminate_gate();
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_b.0))],
    )
    .expect("transfer ownership to B for phase 2");
    let release_runner2 = runner.clone();
    let release_ws2 = ws.clone();
    let release_task2 = tokio::spawn(async move {
        release_runner2
            .release_foreign_session(&release_ws2, sid)
            .await;
    });
    tokio::time::timeout(Duration::from_secs(3), term_rx.wait_for(|&c| c >= 2))
        .await
        .expect("phase 2 entered terminate")
        .expect("term watch");

    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_a.0))],
    )
    .expect("rapid return ownership to A during release_foreign_session terminate");
    assert_eq!(
        runner
            .offer_rpc_turn(&ws, sid, make_rpc_turn("t3", "turn-3"))
            .expect("offer t3"),
        "accepted"
    );
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 2);
    gate2_tx.send(()).expect("release phase 2 terminate gate");
    tokio::time::timeout(Duration::from_secs(3), release_task2)
        .await
        .expect("release task 2 finished")
        .expect("release join 2");
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 3))
        .await
        .expect("prompt 3 entered after terminate exited")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t3", &mut meta_rx).await;
    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 3);
    assert_eq!(
        *acp_state.prompts.lock(),
        vec![
            "turn-1".to_string(),
            "turn-2".to_string(),
            "turn-3".to_string()
        ]
    );
    runner.shutdown().await;
}

struct GatedForeignMetaDp {
    inner: Arc<lody_engine::LoroEngineHub>,
    withdraw_before_promotion: Mutex<Option<String>>,
    foreign_machine_id: String,
    foreign_entered_count: std::sync::atomic::AtomicUsize,
    foreign_entered_tx: tokio::sync::watch::Sender<usize>,
    foreign_gates: Mutex<std::collections::VecDeque<std::sync::mpsc::Receiver<()>>>,
    meta_overrides:
        Mutex<std::collections::VecDeque<PortResult<Option<lody_ports::LoroMetaSessionInfo>>>>,
    override_consumed_count: std::sync::atomic::AtomicUsize,
    override_consumed_tx: tokio::sync::watch::Sender<usize>,
}

impl GatedForeignMetaDp {
    fn new(
        inner: Arc<lody_engine::LoroEngineHub>,
        foreign_machine_id: String,
    ) -> (
        Arc<Self>,
        tokio::sync::watch::Receiver<usize>,
        tokio::sync::watch::Receiver<usize>,
    ) {
        let (tx, rx) = tokio::sync::watch::channel(0usize);
        let (override_tx, override_rx) = tokio::sync::watch::channel(0usize);
        let dp = Arc::new(Self {
            inner,
            withdraw_before_promotion: Mutex::new(None),
            foreign_machine_id,
            foreign_entered_count: std::sync::atomic::AtomicUsize::new(0),
            foreign_entered_tx: tx,
            foreign_gates: Mutex::new(std::collections::VecDeque::new()),
            meta_overrides: Mutex::new(std::collections::VecDeque::new()),
            override_consumed_count: std::sync::atomic::AtomicUsize::new(0),
            override_consumed_tx: override_tx,
        });
        (dp, rx, override_rx)
    }

    fn arm_foreign_read_gate(&self) -> std::sync::mpsc::Sender<()> {
        let (tx, rx) = std::sync::mpsc::channel();
        self.foreign_gates.lock().push_back(rx);
        tx
    }

    fn push_meta_override(&self, result: PortResult<Option<lody_ports::LoroMetaSessionInfo>>) {
        self.meta_overrides.lock().push_back(result);
    }
}

impl DataPlaneSyncPort for GatedForeignMetaDp {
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

    fn read_provider_config(
        &self,
        ws: &WorkspaceId,
        mid: &str,
        id: &str,
    ) -> PortResult<Option<Value>> {
        self.inner.read_provider_config(ws, mid, id)
    }

    fn read_agent_config(
        &self,
        ws: &WorkspaceId,
        mid: &str,
        config_id: &str,
    ) -> PortResult<Option<Value>> {
        self.inner.read_agent_config(ws, mid, config_id)
    }

    fn read_private_machine_agent_configs(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<Option<Vec<Value>>> {
        self.inner.read_private_machine_agent_configs(ws, mid)
    }

    fn read_unmigrated_private_machine_agent_configs(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<Vec<Value>> {
        self.inner
            .read_unmigrated_private_machine_agent_configs(ws, mid)
    }

    fn list_machine_agent_configs(&self, ws: &WorkspaceId, mid: &str) -> PortResult<Vec<Value>> {
        self.inner.list_machine_agent_configs(ws, mid)
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<Vec<lody_ports::LoroMetaSessionInfo>> {
        self.inner.list_machine_sessions_needing_dispatch(ws, mid)
    }

    fn scan_machine_session_lifecycle(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<lody_ports::MachineSessionLifecycleScan> {
        self.inner.scan_machine_session_lifecycle(ws, mid)
    }

    fn list_machine_mcp_servers(&self, ws: &WorkspaceId, mid: &str) -> PortResult<Vec<Value>> {
        self.inner.list_machine_mcp_servers(ws, mid)
    }

    fn read_pending_loro_session_turns(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Vec<lody_ports::LoroPendingUserTurn>> {
        self.inner.read_pending_loro_session_turns(ws, sid)
    }

    fn rpc_turn_state(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
    ) -> PortResult<lody_ports::RpcTurnState> {
        self.inner.rpc_turn_state(ws, sid, turn_id)
    }

    fn read_loro_session_mq_entries(&self, ws: &WorkspaceId, sid: &str) -> PortResult<Vec<Value>> {
        self.inner.read_loro_session_mq_entries(ws, sid)
    }

    fn read_loro_session_control(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<lody_ports::LoroSessionControlSnapshot> {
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
        mutation: &lody_ports::LoroSessionDocMutation,
    ) -> PortResult<Option<String>> {
        use lody_ports::LoroSessionDocMutation;
        if matches!(
            mutation,
            LoroSessionDocMutation::PromoteFirstQueuedMessage { .. }
        ) && let Some(turn_id) = self.withdraw_before_promotion.lock().take()
        {
            self.inner.mutate_loro_session_doc(
                ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::WithdrawMqMessage {
                    operation_id: String::new(),
                    turn_id,
                },
            )?;
        }
        self.inner
            .mutate_loro_session_doc(ws, sid, is_roost, mutation)
    }

    fn encode_session_presence(
        &self,
        mid: &str,
        instance_id: &str,
        sid: &str,
        status: Option<&Value>,
        now_ms: u64,
    ) -> PortResult<Option<String>> {
        self.inner
            .encode_session_presence(mid, instance_id, sid, status, now_ms)
    }

    fn read_session_meta_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
        if let Some(override_res) = self.meta_overrides.lock().pop_front() {
            let count = self
                .override_consumed_count
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            self.override_consumed_tx.send_replace(count);
            return override_res;
        }
        let res = self.inner.read_session_meta_entry(ws, sid);
        if let Ok(Some(ref info)) = res
            && info.machine_id == self.foreign_machine_id
            && let Some(rx) = self.foreign_gates.lock().pop_front()
        {
            let count = self
                .foreign_entered_count
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            self.foreign_entered_tx.send_replace(count);
            assert!(rx.recv().is_ok(), "foreign meta read gate released");
        }
        res
    }

    fn read_loro_session_history_entries(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Vec<Value>> {
        self.inner.read_loro_session_history_entries(ws, sid)
    }

    fn read_loro_session_history_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
    ) -> PortResult<Option<Value>> {
        self.inner.read_loro_session_history_entry(ws, sid, turn_id)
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
    ) -> PortResult<Option<lody_ports::SessionDocReadSnapshot>> {
        self.inner.read_session_doc_snapshot_fields(ws, sid)
    }

    fn has_ready_loro_mq_entry(&self, ws: &WorkspaceId, sid: &str) -> PortResult<bool> {
        self.inner.has_ready_loro_mq_entry(ws, sid)
    }

    fn repair_user_turn_status_if_matches(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        request: &lody_ports::LoroUserTurnStatusRepair,
    ) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
        self.inner
            .repair_user_turn_status_if_matches(ws, sid, request)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_does_not_promote_the_next_draft_when_the_offered_head_is_withdrawn() -> PortResult<()>
{
    let temp = tempfile::tempdir().unwrap();
    let sid = "stop-withdraw";
    let mut gate = None;
    let (hub, runner, acp, mut prompts, _term, _sync, _meta, ws) =
        setup_handoff_runner_with_dp(temp.path(), &MachineId("owner".into()), sid, |hub| {
            let (dp, _, _) = GatedForeignMetaDp::new(Arc::clone(hub), "other".into());
            gate = Some(Arc::clone(&dp));
            dp
        });
    runner.offer_rpc_turn(&ws, sid, make_rpc_turn("running", "first"))?;
    let bound = Duration::from_secs(3);
    tokio::time::timeout(bound, prompts.wait_for(|&n| n == 1))
        .await
        .unwrap()
        .unwrap();
    for id in ["A", "B"] {
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({"userTurnId": id, "task": id, "userId": "u_host"}),
            },
        )?;
    }
    assert_eq!(
        runner.offer_rpc_turn(&ws, sid, make_rpc_turn("A", "stale"))?,
        "accepted"
    );
    // Withdraw A after the runner requests promotion but before the engine acquires the lock.
    *gate.unwrap().withdraw_before_promotion.lock() = Some("A".into());
    let mut active = runner.slot_for(&ws, sid).lock().drain_active_tx.subscribe();
    let stop = runner
        .apply_cancel_event_targeted(&ws, sid, None, true, None, false)
        .await;
    assert!(stop.applied && stop.paused_inbox);
    acp.next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "cancelled".into(),
        });
    tokio::time::timeout(bound, async {
        tokio::select! {
            result = active.wait_for(|running| !*running) => { result.unwrap(); }
            _ = prompts.changed() => panic!("unexpected prompt after Stop: {:?}", acp.prompts.lock()),
        }
    }).await.unwrap();
    let mq = hub.read_loro_session_mq_entries(&ws, sid)?;
    assert_eq!(mq.len(), 1);
    assert_eq!(mq[0]["userTurnId"], "B");
    let history = hub.read_loro_session_history_entries(&ws, sid)?;
    assert!(
        !history
            .iter()
            .any(|row| row["id"] == "A" || row["id"] == "B")
    );
    assert_eq!(*acp.prompts.lock(), ["first"]);
    runner.shutdown().await;
    Ok(())
}

async fn run_stale_foreign_meta_read_case(sid: &str, inject_unavailable_rechecks: bool) {
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    let mid_a = MachineId("m_a".to_string());
    let mid_b = MachineId("m_b".to_string());
    let room_id = format!("session-{sid}");
    let mut gated_holder: Option<Arc<GatedForeignMetaDp>> = None;
    let mut b_entered_holder = None;
    let mut override_rx_holder = None;
    let (hub, runner, acp_state, mut prompt_rx, _term_rx, _push_sink, mut meta_rx, ws) =
        setup_handoff_runner_with_dp(&data_dir, &mid_a, sid, |hub| {
            let (dp, rx, override_rx) = GatedForeignMetaDp::new(Arc::clone(hub), mid_b.0.clone());
            gated_holder = Some(Arc::clone(&dp));
            b_entered_holder = Some(rx);
            override_rx_holder = Some(override_rx);
            dp as Arc<dyn DataPlaneSyncPort>
        });
    let gated_dp = gated_holder.expect("gated dp initialized");
    let mut b_entered_rx = b_entered_holder.expect("b_entered rx initialized");
    let mut override_consumed_rx = override_rx_holder.expect("override rx initialized");

    // 1. Start t1 so drain loop holds a live running turn.
    assert_eq!(
        runner
            .offer_rpc_turn(&ws, sid, make_rpc_turn("t1", "turn-1"))
            .expect("offer t1"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("prompt 1 entered")
        .expect("prompt watch");

    // 2. While A still owns the session, enqueue a pre-loss RPC turn `t_old`, then lose
    // ownership to B before completing t1.
    assert_eq!(
        runner
            .offer_rpc_turn(&ws, sid, make_rpc_turn("t_old", "old-turn"))
            .expect("offer t_old before loss"),
        "accepted"
    );
    let gate_promote = gated_dp.arm_foreign_read_gate();
    let gate_drain_loop = gated_dp.arm_foreign_read_gate();
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_b.0))],
    )
    .expect("transfer ownership to B");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });

    // Release promote's lookup_owned_session_meta while B still owns, then pause inside
    // drain_session_loop's `dp_read_session_meta_entry` with Ok(Some(B)) already observed.
    tokio::time::timeout(Duration::from_secs(3), b_entered_rx.wait_for(|&c| c >= 1))
        .await
        .expect("promote checked B ownership")
        .expect("b_entered watch");
    gate_promote.send(()).expect("release promote lookup gate");
    tokio::time::timeout(Duration::from_secs(3), b_entered_rx.wait_for(|&c| c >= 2))
        .await
        .expect("drain_session_loop observed stale B before return")
        .expect("b_entered watch");

    // 3. Before the stale Meta=B read returns to drain_session_loop, B -> A returns and
    // A accepts a fresh RPC turn `t_new`.
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_a.0))],
    )
    .expect("return ownership B -> A");
    assert_eq!(
        runner
            .offer_rpc_turn(&ws, sid, make_rpc_turn("t_new", "new-turn"))
            .expect("offer t_new after B -> A"),
        "accepted"
    );

    if inject_unavailable_rechecks {
        // #1 consumed by `clear_rpc_pending_turns_before_ownership_loss` -> Ok(None) retains t_new.
        // #2 consumed by `reschedule_if_owned_in_meta` -> Err stays unscheduled without spinning.
        gated_dp.push_meta_override(Ok(None));
        gated_dp.push_meta_override(Err(PortError::new(
            PortErrorKind::Unavailable,
            "transient meta read unavailable",
        )));
    }

    // 4. Release delayed Meta=B read: mark_slot_ownership_lost drops `t_old` and keeps `t_new`.
    gate_drain_loop
        .send(())
        .expect("release stale B meta read into mark_slot_ownership_lost");

    if inject_unavailable_rechecks {
        tokio::time::timeout(
            Duration::from_secs(3),
            override_consumed_rx.wait_for(|&c| c >= 2),
        )
        .await
        .expect("consumed Ok(None) recheck and Err rescan check")
        .expect("override watch");
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 1);
        assert!(
            !runner.has_session_slot(&ws, sid),
            "unavailable rescan must keep old slot evicted without spinning"
        );
        assert!(
            runner.has_session(&ws, sid),
            "post-return t_new must remain pending while Meta is temporarily unavailable"
        );
        runner.notify_room_changed(&ws, &lody_ports::DataPlaneRoom::Meta);
    }

    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 2))
        .await
        .expect("t_new executed after stale B read resolved")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t_new", &mut meta_rx).await;

    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 2);
    assert_eq!(
        *acp_state.prompts.lock(),
        vec!["turn-1".to_string(), "new-turn".to_string()],
        "pre-loss t_old must be cleared while post-return t_new executes once"
    );
    assert_eq!(
        *acp_state.events.lock(),
        vec![
            "launch#1",
            "prompt:turn-1",
            "terminate_enter#1",
            "terminate_exit#1",
            "launch#2",
            "prompt:new-turn",
        ]
    );
    runner.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handoff_stale_foreign_meta_read_preserves_new_rpc_and_drops_pre_loss_rpc() {
    run_stale_foreign_meta_read_case("s_stale_meta_rpc", false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handoff_stale_foreign_meta_read_retains_new_rpc_when_recheck_unavailable() {
    run_stale_foreign_meta_read_case("s_stale_meta_recheck_err", true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn notify_room_changed_meta_coalesces_bursts_and_runs_single_pass_lifecycle_with_tombstone_cleanup()
 {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct CoalescingWorktree {
        wt_root: PathBuf,
        released: Mutex<Vec<String>>,
        released_tx: tokio::sync::watch::Sender<usize>,
    }

    impl WorktreePort for CoalescingWorktree {
        fn supports_git_worktree(&self) -> bool {
            true
        }
        fn resolve_session_worktree_path(
            &self,
            repo_key: &str,
            session_id: &SessionId,
        ) -> PortResult<PathBuf> {
            Ok(self.wt_root.join(repo_key).join(&session_id.0))
        }
        fn acquire_worktree(
            &self,
            pid: &LocalProjectId,
            root: &Path,
            sid: &SessionId,
            base_branch: Option<&str>,
        ) -> PortResult<WorktreeLease> {
            Ok(WorktreeLease {
                project_id: pid.clone(),
                session_id: sid.clone(),
                worktree_path: root.to_path_buf(),
                branch_name: format!("lody/{}", sid.0),
                base_branch: base_branch.map(ToOwned::to_owned),
            })
        }
        fn release_worktree(&self, lease: &WorktreeLease) -> PortResult<()> {
            std::fs::remove_dir_all(&lease.worktree_path)
                .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
            let count = {
                let mut guard = self.released.lock();
                guard.push(lease.session_id.0.clone());
                guard.len()
            };
            self.released_tx.send_replace(count);
            Ok(())
        }
    }

    struct CoalescingScanDataPlane {
        mid: String,
        scan_calls: AtomicUsize,
        legacy_list_calls: AtomicUsize,
        legacy_tombstone_calls: AtomicUsize,
        include_late_tombstone: AtomicBool,
        scan_entered_tx: tokio::sync::watch::Sender<usize>,
        first_scan_gate: Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
        scan_done_tx: tokio::sync::watch::Sender<usize>,
    }

    impl DataPlaneSyncPort for CoalescingScanDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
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
        fn list_machine_sessions_needing_dispatch(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Vec<lody_ports::LoroMetaSessionInfo>> {
            self.legacy_list_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
        }
        fn list_workspace_session_meta_fields(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
            self.legacy_tombstone_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
        }
        fn scan_machine_session_lifecycle(
            &self,
            _: &WorkspaceId,
            mid: &str,
        ) -> PortResult<lody_ports::MachineSessionLifecycleScan> {
            let call_num = self.scan_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if call_num == 1 {
                self.scan_entered_tx.send_replace(call_num);
                let (lock, cvar) = &*self.first_scan_gate;
                let mut released = lock.lock().expect("gate lock");
                while !*released {
                    released = cvar.wait(released).expect("gate wait");
                }
            }
            let mut tombstoned = Vec::new();
            if call_num >= 2 && self.include_late_tombstone.load(Ordering::SeqCst) {
                tombstoned.push(lody_ports::LoroMetaSessionInfo {
                    session_id: "s_tomb_late".to_string(),
                    machine_id: mid.to_string(),
                    owner_user_id: Some("u1".to_string()),
                    agent_config_id: None,
                    cli_type: "builtin".to_string(),
                    agent_type: "codex".to_string(),
                    project_kind: Some("local".to_string()),
                    local_project_id: Some("proj-1".to_string()),
                    local_project_path: Some("/tmp/repo-tomb".to_string()),
                    use_worktree: true,
                    is_worktree: true,
                    project_branch: None,
                    project_new_branch: None,
                    base_branch: None,
                    branch_name: Some("lody/s_tomb_late".to_string()),
                    parent_session_id: None,
                    repo_full_name: None,
                    gitlab_base_url: None,
                    gitlab_repo_path: None,
                    acp_session_id: None,
                    history_backend: None,
                    message_queue_updated_at: None,
                    latest_user_msg_id: None,
                    last_handled_user_msg_id: None,
                    processing_user_msg_id: None,
                    last_canceled_turn: None,
                    is_archived: true,
                    is_deleted: true,
                });
            }
            self.scan_done_tx.send_replace(call_num);
            assert_eq!(mid, self.mid);
            Ok(lody_ports::MachineSessionLifecycleScan {
                active: Vec::new(),
                tombstoned,
            })
        }
        fn roost_read_raw_entries(&self, _: &WorkspaceId, _: &str) -> PortResult<Vec<Value>> {
            Ok(Vec::new())
        }
        fn roost_append_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn roost_upsert_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_coal".to_string());
    let temp = tempfile::tempdir().expect("tempdir");
    let wt_root = temp.path().join("worktrees");
    std::fs::create_dir_all(wt_root.join("proj-1").join("s_tomb_late"))
        .expect("create synthetic tombstone worktree dir");
    let (released_tx, mut released_rx) = tokio::sync::watch::channel(0usize);
    let (scan_entered_tx, mut scan_entered_rx) = tokio::sync::watch::channel(0usize);
    let (scan_done_tx, mut scan_done_rx) = tokio::sync::watch::channel(0usize);
    let wt = Arc::new(CoalescingWorktree {
        wt_root,
        released: Mutex::new(Vec::new()),
        released_tx,
    });
    let dp = Arc::new(CoalescingScanDataPlane {
        mid: mid.0.clone(),
        scan_calls: AtomicUsize::new(0),
        legacy_list_calls: AtomicUsize::new(0),
        legacy_tombstone_calls: AtomicUsize::new(0),
        include_late_tombstone: AtomicBool::new(false),
        scan_entered_tx,
        first_scan_gate: Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new())),
        scan_done_tx,
    });
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        temp.path().join("att"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        default_cwd: temp.path().to_path_buf(),
        worktree: Arc::clone(&wt) as Arc<dyn WorktreePort>,
        ..crate::test_support::noop_deps(mid.clone())
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(50),
        Duration::from_secs(60),
        Duration::from_millis(50),
    );
    let ws = WorkspaceId("ws_coalesce".to_string());

    // Start first scan and wait until it enters scan_machine_session_lifecycle.
    runner.notify_room_changed(&ws, &DataPlaneRoom::Meta);
    scan_entered_rx
        .wait_for(|&c| c >= 1)
        .await
        .expect("scan entered");

    // Burst 20 Meta change notifications while first scan is in flight and introduce late tombstone.
    dp.include_late_tombstone.store(true, Ordering::SeqCst);
    for _ in 0..20 {
        runner.notify_room_changed(&ws, &DataPlaneRoom::Meta);
    }

    // Release first scan; single-flight coalescing must trigger exactly 1 follow-up scan.
    {
        let (lock, cvar) = &*dp.first_scan_gate;
        *lock.lock().expect("gate lock") = true;
        cvar.notify_all();
    }
    scan_done_rx
        .wait_for(|&c| c >= 2)
        .await
        .expect("second scan done");
    released_rx
        .wait_for(|&c| c >= 1)
        .await
        .expect("tombstone worktree released");
    runner.shutdown().await;

    assert_eq!(
        dp.scan_calls.load(Ordering::SeqCst),
        2,
        "20 burst Meta notifications during an active scan must coalesce into 1 follow-up scan"
    );
    assert_eq!(dp.legacy_list_calls.load(Ordering::SeqCst), 0);
    assert_eq!(dp.legacy_tombstone_calls.load(Ordering::SeqCst), 0);
    assert_eq!(wt.released.lock().as_slice(), &["s_tomb_late".to_string()]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn collect_workspace_pr_poll_targets_uses_single_pass_projection_without_per_session_meta_reads()
 {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingEngine {
        list_metas_calls: AtomicUsize,
    }
    impl EnginePort for CountingEngine {
        fn is_connected(&self) -> bool {
            true
        }
        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(WorkspaceSecurityMode::Plaintext)
        }
        fn read_session_meta(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            Ok(None)
        }
        fn list_session_metas(&self, _: &WorkspaceId) -> PortResult<Vec<SessionMetaSnapshot>> {
            self.list_metas_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
        }
        fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
            Ok(())
        }
    }

    struct CountingPrPollDataPlane {
        pr_scan_calls: AtomicUsize,
        read_meta_fields_calls: AtomicUsize,
    }
    impl DataPlaneSyncPort for CountingPrPollDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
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
        fn read_session_meta_fields_map(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Option<serde_json::Map<String, Value>>> {
            self.read_meta_fields_calls.fetch_add(1, Ordering::SeqCst);
            Ok(None)
        }
        fn list_machine_pr_poll_sessions(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Option<Vec<lody_ports::MachinePrPollSessionMeta>>> {
            self.pr_scan_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Some(vec![
                lody_ports::MachinePrPollSessionMeta {
                    session_id: SessionId("s-pr-1".to_string()),
                    owner_user_id: lody_ports::UserId("u1".to_string()),
                    parent_session_id: None,
                    linked_pull_requests: vec![lody_ports::SessionPullRequestLink {
                        url: "https://github.com/LodyAI/Lody/pull/42".to_string(),
                        status: "open".to_string(),
                    }],
                    unlinked_pr_keys: std::collections::BTreeSet::new(),
                    pr_link_raw_keys: Vec::new(),
                    discovery_branch: None,
                    local_project_id: None,
                    discovery_repos: Vec::new(),
                    last_message_at_ms: None,
                },
                lody_ports::MachinePrPollSessionMeta {
                    session_id: SessionId("s-pr-child".to_string()),
                    owner_user_id: lody_ports::UserId("u1".to_string()),
                    parent_session_id: Some("s-pr-1".to_string()),
                    linked_pull_requests: Vec::new(),
                    unlinked_pr_keys: std::collections::BTreeSet::new(),
                    pr_link_raw_keys: Vec::new(),
                    discovery_branch: None,
                    local_project_id: None,
                    discovery_repos: Vec::new(),
                    last_message_at_ms: None,
                },
            ]))
        }
        fn roost_read_raw_entries(&self, _: &WorkspaceId, _: &str) -> PortResult<Vec<Value>> {
            Ok(Vec::new())
        }
        fn roost_append_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn roost_upsert_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_pr".to_string());
    let temp = tempfile::tempdir().expect("tempdir");
    let engine = Arc::new(CountingEngine {
        list_metas_calls: AtomicUsize::new(0),
    });
    let dp = Arc::new(CountingPrPollDataPlane {
        pr_scan_calls: AtomicUsize::new(0),
        read_meta_fields_calls: AtomicUsize::new(0),
    });
    let runtime = crate::DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: temp.path().to_path_buf(),
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            ..crate::test_support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
    let now_mono = runtime.deps.clock.now_monotonic_ms().as_u64();
    *runtime.gh_token_cache.lock() = Some((now_mono, Some("synthetic-gh-token".to_string())));

    let targets =
        crate::collect_workspace_pr_poll_targets(&runtime, &WorkspaceId("ws_pr".into())).await;
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].pr_url, "https://github.com/LodyAI/Lody/pull/42");
    assert_eq!(targets[0].session_id.0, "s-pr-1");
    assert_eq!(
        targets[0].checkpoint_session_ids,
        vec![
            SessionId("s-pr-1".to_string()),
            SessionId("s-pr-child".to_string())
        ]
    );
    assert_eq!(dp.pr_scan_calls.load(Ordering::SeqCst), 1);
    assert_eq!(dp.read_meta_fields_calls.load(Ordering::SeqCst), 0);
    assert_eq!(engine.list_metas_calls.load(Ordering::SeqCst), 0);
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn meta_scan_unavailable_preserves_live_session_slot_and_skips_tombstone_worktree_cleanup() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct ErrWorktree {
        wt_root: PathBuf,
        released: Mutex<Vec<String>>,
    }
    impl WorktreePort for ErrWorktree {
        fn supports_git_worktree(&self) -> bool {
            true
        }
        fn resolve_session_worktree_path(
            &self,
            repo_key: &str,
            session_id: &SessionId,
        ) -> PortResult<PathBuf> {
            Ok(self.wt_root.join(repo_key).join(&session_id.0))
        }
        fn acquire_worktree(
            &self,
            pid: &LocalProjectId,
            root: &Path,
            sid: &SessionId,
            base_branch: Option<&str>,
        ) -> PortResult<WorktreeLease> {
            Ok(WorktreeLease {
                project_id: pid.clone(),
                session_id: sid.clone(),
                worktree_path: root.to_path_buf(),
                branch_name: format!("lody/{}", sid.0),
                base_branch: base_branch.map(ToOwned::to_owned),
            })
        }
        fn release_worktree(&self, lease: &WorktreeLease) -> PortResult<()> {
            self.released.lock().push(lease.session_id.0.clone());
            Ok(())
        }
    }

    struct ErrMetaScanDataPlane {
        scan_calls: AtomicUsize,
        scan_attempted_tx: tokio::sync::watch::Sender<usize>,
    }
    impl DataPlaneSyncPort for ErrMetaScanDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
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
        fn scan_machine_session_lifecycle(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<lody_ports::MachineSessionLifecycleScan> {
            let call = self.scan_calls.fetch_add(1, Ordering::SeqCst) + 1;
            self.scan_attempted_tx.send_replace(call);
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "injected e/m inconsistency",
            ))
        }
        fn roost_read_raw_entries(&self, _: &WorkspaceId, _: &str) -> PortResult<Vec<Value>> {
            Ok(Vec::new())
        }
        fn roost_append_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn roost_upsert_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_err".to_string());
    let temp = tempfile::tempdir().expect("tempdir");
    let wt_root = temp.path().join("wt");
    std::fs::create_dir_all(wt_root.join("proj-live").join("s_live")).expect("wt dir");
    let wt = Arc::new(ErrWorktree {
        wt_root,
        released: Mutex::new(Vec::new()),
    });
    let (scan_tx, mut scan_rx) = tokio::sync::watch::channel(0usize);
    let dp = Arc::new(ErrMetaScanDataPlane {
        scan_calls: AtomicUsize::new(0),
        scan_attempted_tx: scan_tx,
    });
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        temp.path().join("att"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        default_cwd: temp.path().to_path_buf(),
        worktree: Arc::clone(&wt) as Arc<dyn WorktreePort>,
        ..crate::test_support::noop_deps(mid.clone())
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(50),
        Duration::from_secs(60),
        Duration::from_millis(50),
    );
    let ws = WorkspaceId("ws_err".to_string());
    let actions = runner
        .handle_kernel_event(
            &ws,
            "s_live",
            KernelEvent::SubmitInput {
                invocation: FrozenTurnInvocation {
                    turn_id: "t-live".to_string(),
                    requester_user_id: "u1".to_string(),
                    prompt_text: "hello".to_string(),
                    source: TurnSourceKind::Human,
                    adapter_id: "codex".to_string(),
                    mcp_selection_digest: "mcp".to_string(),
                    signed_intent_verified: true,
                    from_inbox: false,
                },
            },
        )
        .await;
    assert!(!actions.is_empty());
    assert!(runner.has_session_slot(&ws, "s_live"));

    runner.notify_room_changed(&ws, &DataPlaneRoom::Meta);
    scan_rx.wait_for(|&c| c >= 1).await.expect("scan called");
    runner.shutdown().await;

    assert!(
        runner.has_session_slot(&ws, "s_live"),
        "Err from scan_machine_session_lifecycle must not evict active slots"
    );
    assert!(
        wt.released.lock().is_empty(),
        "Err from scan_machine_session_lifecycle must never trigger worktree cleanup"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn grok_always_approve_transition_resolves_card_agent_and_kernel_pending_state() {
    use crate::kernel_action_exec::WarmLoroAgent;
    use crate::session_history_sink::{PendingPermMeta, PermissionOwner};
    use lody_kernel::SessionPhase;
    use lody_ports::{
        AcpSessionPort, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncResult, LoroSessionDocMutation,
        PermissionDecision, SteerVerdict,
    };

    struct PermDp {
        inner: MetaCaptureDataPlane,
        mutations: Mutex<Vec<LoroSessionDocMutation>>,
    }
    impl DataPlaneSyncPort for PermDp {
        fn export_room_delta(
            &self,
            ws: &WorkspaceId,
            room: &DataPlaneRoom,
            ver: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            self.inner.export_room_delta(ws, room, ver)
        }
        fn import_room_delta(
            &self,
            ws: &WorkspaceId,
            room: &DataPlaneRoom,
            delta: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            self.inner.import_room_delta(ws, room, delta)
        }
        fn update_loro_session_meta_fields(
            &self,
            ws: &WorkspaceId,
            sid: &str,
            patch: &BTreeMap<String, Value>,
        ) -> PortResult<()> {
            self.inner.update_loro_session_meta_fields(ws, sid, patch)
        }
        fn mutate_loro_session_doc(
            &self,
            ws: &WorkspaceId,
            sid: &str,
            is_roost: bool,
            mutation: &LoroSessionDocMutation,
        ) -> PortResult<Option<String>> {
            self.mutations.lock().push(mutation.clone());
            self.inner
                .mutate_loro_session_doc(ws, sid, is_roost, mutation)
        }
    }

    struct ReplyPort {
        replies: Mutex<Vec<PermissionDecision>>,
    }
    impl AcpSessionPort for ReplyPort {
        fn acp_session_id(&self) -> &str {
            "grok-s1"
        }
        fn set_config_option(&self, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, d: &PermissionDecision) -> PortResult<()> {
            self.replies.lock().push(d.clone());
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_grok".to_string());
    let dp = Arc::new(PermDp {
        inner: MetaCaptureDataPlane::default(),
        mutations: Mutex::new(Vec::new()),
    });
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-grok-test-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        ..crate::test_support::noop_deps(mid.clone())
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(100),
        Duration::from_secs(60),
        Duration::from_millis(100),
    );
    let ws = WorkspaceId("ws_grok".to_string());
    let sid = "s_grok";
    let reply_port = Arc::new(ReplyPort {
        replies: Mutex::new(Vec::new()),
    });
    let (_ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
    {
        let slot = runner.slot_for(&ws, sid);
        let mut guard = slot.lock();
        guard.warm = Some(WarmLoroAgent {
            instance_id: "w_grok".to_string(),
            fingerprint: "fp".to_string(),
            mcp_selection_digest: "mcp".to_string(),
            cwd: PathBuf::from("."),
            port: Arc::clone(&reply_port) as Arc<dyn AcpSessionPort>,
            active_generation: Arc::new(std::sync::atomic::AtomicU64::new(1)),
            events_rx: Arc::new(tokio::sync::Mutex::new(ev_rx)),
            exited: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            is_builtin_grok: true,
            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
            github_credential_lease: None,
            _mcp_relay_leases: Vec::new(),
            credential_owner_user_id: None,
        });
    }

    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: "t_grok_1".to_string(),
                        requester_user_id: "u_host".to_string(),
                        prompt_text: "run".to_string(),
                        source: TurnSourceKind::Human,
                        adapter_id: "builtin:grok".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        signed_intent_verified: true,
                        from_inbox: false,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: "w_grok".to_string(),
                        adapter_id: "builtin:grok".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        owner_user_id: "u_host".to_string(),
                        advertises_session_activity: false,
                        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentConfigOptionsUpdated {
                    generation: Generation(1),
                    config_options: json!([
                        { "id": "permission_mode", "type": "select", "currentValue": "ask" }
                    ]),
                },
            )
            .await,
    );

    let opts_allow = vec![json!({ "optionId": "once", "name": "Once", "kind": "allow_once" })];
    let opts_always =
        vec![json!({ "optionId": "always", "name": "Always", "kind": "allow_always" })];
    for (req_id, tc_id, opts) in [
        ("req-allow", "tc-1", opts_allow),
        ("req-cancel", "tc-2", opts_always.clone()),
    ] {
        drop(
            runner
                .handle_kernel_event(
                    &ws,
                    sid,
                    KernelEvent::AgentRequestedPermission {
                        generation: Generation(1),
                        request_id: req_id.to_string(),
                        tool_call_id: tc_id.to_string(),
                        requested_at_ms: 100,
                        auto_resolve_at_ms: None,
                    },
                )
                .await,
        );
        let slot = runner.slot_for(&ws, sid);
        slot.lock().pending_perm_meta.insert(
            req_id.to_string(),
            PendingPermMeta {
                interaction: Default::default(),
                owner: PermissionOwner {
                    generation: Generation(1),
                    user_turn_id: "t_grok_1".to_string(),
                    assistant_id: "a_grok_1".to_string(),
                },
                tool_call_id: tc_id.to_string(),
                options: opts,
            },
        );
    }

    // Transition permission_mode -> always-approve.
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentConfigOptionsUpdated {
                    generation: Generation(1),
                    config_options: json!([
                        { "id": "permission_mode", "type": "select", "currentValue": "always-approve" }
                    ]),
                },
            )
            .await,
    );

    {
        let slot = runner.slot_for(&ws, sid);
        let guard = slot.lock();
        assert!(guard.pending_perm_meta.is_empty());
        match &guard.state.phase {
            SessionPhase::Running(r) => {
                assert!(r.pending_permissions.is_empty());
                assert_eq!(r.current_action.as_deref(), Some("running"));
            }
            other => panic!("expected Running, got {other:?}"),
        }
    }

    {
        let replies = reply_port.replies.lock();
        assert_eq!(replies.len(), 2);
        assert!(replies.iter().any(|r| r.request_id == "req-allow"
            && r.selected_option_id.as_deref() == Some("once")
            && !r.cancelled));
        assert!(replies.iter().any(|r| r.request_id == "req-cancel"
            && r.selected_option_id.is_none()
            && r.cancelled));
    }

    {
        let muts = dp.mutations.lock();
        assert!(muts.iter().any(|m| matches!(
            m,
            LoroSessionDocMutation::UpsertAssistantToolCall {
                permission_request: Some(pr),
                ..
            } if pr["requestId"] == "req-allow"
                && pr["outcome"] == json!({ "outcome": "selected", "optionId": "once" })
        )));
        assert!(muts.iter().any(|m| matches!(
            m,
            LoroSessionDocMutation::UpsertAssistantToolCall {
                permission_request: Some(pr),
                ..
            } if pr["requestId"] == "req-cancel"
                && pr["outcome"] == json!({ "outcome": "cancelled" })
        )));
    }

    // Request queued while always-approve is already on stays pending on unrelated config update.
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentRequestedPermission {
                    generation: Generation(1),
                    request_id: "req-late".to_string(),
                    tool_call_id: "tc-3".to_string(),
                    requested_at_ms: 200,
                    auto_resolve_at_ms: None,
                },
            )
            .await,
    );
    {
        let slot = runner.slot_for(&ws, sid);
        slot.lock().pending_perm_meta.insert(
            "req-late".to_string(),
            PendingPermMeta {
                interaction: Default::default(),
                owner: PermissionOwner {
                    generation: Generation(1),
                    user_turn_id: "t_grok_1".to_string(),
                    assistant_id: "a_grok_1".to_string(),
                },
                tool_call_id: "tc-3".to_string(),
                options: opts_always,
            },
        );
    }
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentConfigOptionsUpdated {
                    generation: Generation(1),
                    config_options: json!([
                        { "id": "permission_mode", "type": "select", "currentValue": "always-approve" },
                        { "id": "model", "type": "select", "currentValue": "grok-4" }
                    ]),
                },
            )
            .await,
    );
    let slot = runner.slot_for(&ws, sid);
    let guard = slot.lock();
    assert!(guard.pending_perm_meta.contains_key("req-late"));
    match &guard.state.phase {
        SessionPhase::Running(r) => assert!(r.pending_permissions.contains_key("req-late")),
        other => panic!("expected Running, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_work_delays_success_notification_until_settled_interrupted_or_superseded() {
    use lody_kernel::{KernelAction, TurnOutcome, TurnTerminalReason};
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        CloudNotificationPort, ControlPlanePort, MachineAccessCheck, MachineAccessDecision,
        NotificationOutcome, PermissionNotificationRequest, PermissionResolutionRequest, ProfileId,
        StreamsSyncToken, TurnOutcomeNotificationRequest, UserId, WellKnownDiscoveryDocument,
    };

    #[derive(Default)]
    struct CaptureNotifs {
        completed: Mutex<Vec<TurnOutcomeNotificationRequest>>,
    }

    impl CloudNotificationPort for CaptureNotifs {
        fn notify_session_completed(&self, req: &TurnOutcomeNotificationRequest) -> PortResult<()> {
            self.completed.lock().push(req.clone());
            Ok(())
        }
        fn notify_permission_requested(&self, _: &PermissionNotificationRequest) -> PortResult<()> {
            Ok(())
        }
        fn record_permission_requested(&self, _: &PermissionNotificationRequest) -> PortResult<()> {
            Ok(())
        }
        fn resolve_permission_requested(&self, _: &PermissionResolutionRequest) -> PortResult<()> {
            Ok(())
        }
    }

    struct NotifBackend {
        profile: BackendProfile,
        notifs: Arc<CaptureNotifs>,
    }

    impl ControlPlanePort for NotifBackend {
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("streams"))
        }
        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("u-1".to_string())))
        }
    }

    impl BackendPort for NotifBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            self
        }
        fn notifications(&self) -> Option<&dyn CloudNotificationPort> {
            Some(self.notifs.as_ref())
        }
    }

    let hub = lody_engine::LoroEngineHub::in_memory(MachineId("m_native".to_string()));
    let notifs = Arc::new(CaptureNotifs::default());
    let backend: Arc<dyn BackendPort> = Arc::new(NotifBackend {
        profile: BackendProfile {
            profile_id: ProfileId("native-test".into()),
            server_origin: "http://127.0.0.1:1".into(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "native-test".into(),
                control_api_url: "http://127.0.0.1:1".into(),
                auth_issuer_url: "http://127.0.0.1:1".into(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::default(),
            },
            network: BackendNetworkPolicy::default(),
        },
        notifs: Arc::clone(&notifs),
    });

    let mid = MachineId("m_native".to_string());
    let temp = tempfile::tempdir().expect("tempdir");
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        temp.path().join("att"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        default_cwd: temp.path().to_path_buf(),
        engine: Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub))),
        backend: Some(backend),
        ..crate::test_support::noop_deps(mid.clone())
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(50),
        Duration::from_secs(60),
        Duration::from_millis(50),
    );
    let ws = WorkspaceId("ws_native_work".to_string());

    let drive_turn_to_settling = |sid: &str, turn_id: &str| {
        let hub = Arc::clone(&hub);
        let ws = ws.clone();
        let runner = runner.clone();
        let sid = sid.to_string();
        let turn_id = turn_id.to_string();
        async move {
            hub.create_loro_session_meta(
                &ws,
                &sid,
                &BTreeMap::from([
                    ("id".into(), json!(sid)),
                    ("userId".into(), json!("u-1")),
                    ("title".into(), json!("Native work task")),
                ]),
            )
            .unwrap();
            hub.mutate_loro_session_doc(
                &ws,
                &sid,
                false,
                &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                    turn_id: turn_id.clone(),
                    user_id: "u-1".into(),
                    author: None,
                    status: "processing".into(),
                    timestamp: "2026-12-23T00:00:00Z".into(),
                    text: "run subagent".into(),
                    items: None,
                    input_config: json!({}),
                },
            )
            .unwrap();
            drop(
                runner
                    .handle_kernel_event(
                        &ws,
                        &sid,
                        KernelEvent::SubmitInput {
                            invocation: FrozenTurnInvocation {
                                turn_id: turn_id.clone(),
                                requester_user_id: "u-1".to_string(),
                                prompt_text: "run subagent".to_string(),
                                source: TurnSourceKind::Human,
                                adapter_id: "claude".to_string(),
                                mcp_selection_digest: "mcp".to_string(),
                                signed_intent_verified: true,
                                from_inbox: false,
                            },
                        },
                    )
                    .await,
            );
            drop(
                runner
                    .handle_kernel_event(
                        &ws,
                        &sid,
                        KernelEvent::AgentPrepared {
                            generation: Generation(1),
                            agent: WarmAgentHandle {
                                agent_instance_id: format!("w-{sid}"),
                                adapter_id: "claude".to_string(),
                                mcp_selection_digest: "mcp".to_string(),
                                owner_user_id: "u-1".to_string(),
                                advertises_session_activity: true,
                                reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                            },
                        },
                    )
                    .await,
            );
            drop(
                runner
                    .handle_kernel_event(
                        &ws,
                        &sid,
                        KernelEvent::AgentOutputChunk {
                            generation: Generation(1),
                            text: "started".to_string(),
                            observed_at_ms: 1_000,
                        },
                    )
                    .await,
            );
            drop(
                runner
                    .handle_kernel_event(
                        &ws,
                        &sid,
                        KernelEvent::AgentNativeActivityUpdated {
                            generation: Generation(1),
                            activity: NativeSessionActivity::Running,
                        },
                    )
                    .await,
            );
            let actions = runner
                .handle_kernel_event(
                    &ws,
                    &sid,
                    KernelEvent::AgentPromptFinished {
                        generation: Generation(1),
                    },
                )
                .await;
            let ctx = actions
                .into_iter()
                .find_map(|a| match a {
                    KernelAction::BeginSettling {
                        finalization_ctx, ..
                    } => Some(finalization_ctx),
                    _ => None,
                })
                .expect("BeginSettling action");
            assert!(ctx.has_native_background_work);
            let slot = runner.slot_for(&ws, &sid);
            let sink = runner.history_sink_for(&ws, &sid, false);
            runner
                .run_settling(
                    &ws,
                    &sid,
                    &turn_id,
                    &format!("assistant-{turn_id}"),
                    Generation(1),
                    TurnTerminalReason::Completed,
                    TurnOutcome::Completed,
                    ctx,
                    None,
                    None,
                    &slot,
                    &sink,
                    true,
                )
                .await;
        }
    };

    // 1. Settled: notification held back while Running, fires Succeeded once Idle arrives.
    drive_turn_to_settling("s-settle", "t-settle").await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        notifs.completed.lock().is_empty(),
        "Succeeded notification must be held back while native agent work is still running"
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                "s-settle",
                KernelEvent::AgentNativeActivityUpdated {
                    generation: Generation(1),
                    activity: NativeSessionActivity::Idle,
                },
            )
            .await,
    );
    for _ in 0..50 {
        if !notifs.completed.lock().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(notifs.completed.lock().len(), 1);
    assert_eq!(notifs.completed.lock()[0].session_id.0, "s-settle");
    assert_eq!(
        notifs.completed.lock()[0].outcome,
        NotificationOutcome::Succeeded
    );
    notifs.completed.lock().clear();

    // 2. Interrupted: process exits while Running -> fires Unknown and publishes lastMessageAt.
    drive_turn_to_settling("s-interrupt", "t-interrupt").await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(notifs.completed.lock().is_empty());
    drop(
        runner
            .handle_kernel_event(
                &ws,
                "s-interrupt",
                KernelEvent::NativeWorkProcessExited {
                    generation: Generation(1),
                    exit_code: Some(1),
                },
            )
            .await,
    );
    for _ in 0..50 {
        if !notifs.completed.lock().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(notifs.completed.lock().len(), 1);
    assert_eq!(notifs.completed.lock()[0].session_id.0, "s-interrupt");
    assert_eq!(
        notifs.completed.lock()[0].outcome,
        NotificationOutcome::Unknown
    );
    let meta_int = hub
        .read_session_meta_fields_map(&ws, "s-interrupt")
        .unwrap()
        .expect("meta");
    assert!(
        meta_int.contains_key("lastMessageAt"),
        "interrupted native work must still publish lastMessageAt"
    );
    notifs.completed.lock().clear();

    // 3. Superseded: Stop arrives before native work settles -> no stale notification.
    drive_turn_to_settling("s-supersede", "t-supersede").await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(notifs.completed.lock().is_empty());
    drop(
        runner
            .handle_kernel_event(
                &ws,
                "s-supersede",
                KernelEvent::CancelRequested {
                    target_turn_id: None,
                    pause_inbox: false,
                    marker: None,
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                "s-supersede",
                KernelEvent::NativeWorkProcessExited {
                    generation: Generation(1),
                    exit_code: Some(1),
                },
            )
            .await,
    );
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        notifs.completed.lock().is_empty(),
        "superseded native work wait must not emit a stale notification"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn imported_fenced_queue_item_stays_held_and_new_message_runs_alone() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use lody_ports::WorkspaceBundlePort as _;
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().expect("tempdir");
    let src_dir = temp.path().join("src");
    let dst_dir = temp.path().join("dst");
    std::fs::create_dir_all(&src_dir).expect("create src_dir");
    std::fs::create_dir_all(&dst_dir).expect("create dst_dir");

    let mid_src = MachineId("m_src".to_string());
    let mid_dst = MachineId("m_dst".to_string());
    let ws_src = WorkspaceId("ws_src".to_string());
    let sid = "s_fenced";
    let room_id = format!("session-{sid}");

    // Seed source workspace with a non-paused queued item (and an unhandled user turn).
    let src_hub =
        lody_engine::LoroEngineHub::open_dir(&src_dir, mid_src.clone()).expect("open src hub");
    src_hub
        .flock_put_batch(
            &ws_src,
            &DataPlaneRoom::Meta,
            &[
                (&["e", &room_id], &json!(true)),
                (&["m", &room_id, "id"], &json!(sid)),
                (&["m", &room_id, "machineId"], &json!(mid_src.0)),
                (&["m", &room_id, "userId"], &json!("u_host")),
                (&["m", &room_id, "cliType"], &json!("custom")),
                (&["m", &room_id, "agentType"], &json!("ok")),
                (&["m", &room_id, "agentConfigId"], &json!("cfg-1")),
                (&["m", &room_id, "isArchived"], &json!(false)),
                (&["m", &room_id, "status"], &json!({ "type": "idle" })),
                (&["m", &room_id, "latestUserMsgId"], &json!("u-old")),
            ],
        )
        .expect("seed src meta");
    let doc = loro::LoroDoc::new();
    let history = doc.get_list("history");
    let old_turn = history
        .push_container(loro::LoroMap::new())
        .expect("old turn");
    old_turn.insert("role", "user").expect("role");
    old_turn.insert("id", "u-old").expect("id");
    old_turn.insert("status", "pending").expect("status");
    old_turn.insert("text", "old unhandled turn").expect("text");
    let mq = doc.get_movable_list("mq");
    let draft = mq.push_container(loro::LoroMap::new()).expect("mq item");
    draft.insert("userTurnId", "q-fenced").expect("turn id");
    draft.insert("userId", "u_host").expect("userId");
    draft.insert("task", "fenced queued prompt").expect("task");
    draft.insert("paused", false).expect("paused");
    doc.commit();
    src_hub
        .import_room_delta(
            &ws_src,
            &DataPlaneRoom::Doc {
                doc_id: room_id.clone(),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(doc.export(loro::ExportMode::Snapshot).expect("snap")),
            },
        )
        .expect("seed src session doc");

    let bundle_path = temp.path().join("fenced.lodybundle");
    let src_svc = crate::workspace_bundle::LocalWorkspaceBundleService::new(
        mid_src.0.clone(),
        Arc::new(SystemClock::new()),
        Arc::new(RwLock::new(None)),
    );
    src_svc.attach_data_plane(Arc::clone(&src_hub) as Arc<dyn DataPlaneSyncPort>);
    src_svc.set_data_dir(src_dir.clone());
    src_svc
        .export_bundle_with_options(&ws_src, &bundle_path, "u_host", true)
        .expect("export bundle");

    // Set up target runner and import the bundle into ws_dst.
    let (dst_hub, runner, acp_state, mut prompt_rx, _term_rx, _push_sink, mut meta_rx, ws_dst) =
        setup_handoff_runner(&dst_dir, &mid_dst, "s_other");
    let dst_svc = crate::workspace_bundle::LocalWorkspaceBundleService::new(
        mid_dst.0.clone(),
        Arc::new(SystemClock::new()),
        Arc::new(RwLock::new(None)),
    );
    dst_svc.attach_data_plane(Arc::clone(&dst_hub) as Arc<dyn DataPlaneSyncPort>);
    dst_svc.set_data_dir(dst_dir.clone());
    dst_svc
        .import_bundle_with_actor(&ws_dst, &bundle_path, false, "u_host")
        .expect("import bundle");

    // Reassign ownership to this machine so the runner actually enters promote_first_queued.
    dst_hub
        .flock_put_batch(
            &ws_dst,
            &DataPlaneRoom::Meta,
            &[(&["m", &room_id, "machineId"], &json!(mid_dst.0))],
        )
        .expect("assign ownership to dst");

    // Drain the imported session: no agent may start and the queued item must stay in mq.
    runner.schedule_session_drain(ws_dst.clone(), sid.to_string());
    let mut drain_rx = runner
        .slot_for(&ws_dst, sid)
        .lock()
        .drain_active_tx
        .subscribe();
    tokio::time::timeout(Duration::from_secs(3), drain_rx.wait_for(|active| !*active))
        .await
        .expect("drain settled")
        .expect("drain watch");
    assert_eq!(
        acp_state.launch_count.load(Ordering::SeqCst),
        0,
        "fenced turn/queue item must not launch an agent"
    );
    let mq_after_import = dst_hub
        .read_loro_session_control(&ws_dst, sid)
        .expect("read control");
    assert!(
        mq_after_import.has_queued_drafts || mq_after_import.queued_count == 1,
        "fenced queued item must stay in mq: {mq_after_import:?}"
    );
    let mq_rows = dst_hub
        .read_loro_session_mq_entries(&ws_dst, sid)
        .expect("read mq entries");
    assert_eq!(mq_rows.len(), 1);
    assert_eq!(mq_rows[0]["userTurnId"], json!("q-fenced"));

    // Send a new user message afterwards: it must run normally without promoting the fenced draft.
    dst_hub
        .mutate_loro_session_doc(
            &ws_dst,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-new".to_string(),
                user_id: "u_host".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "fresh follow-up".to_string(),
                items: None,
                input_config: json!({}),
                timestamp: "2026-12-23T00:00:00.000Z".to_string(),
                e2ee_intent: None,
                derived_from: None,
            },
        )
        .expect("append new user turn");
    dst_hub
        .flock_put_batch(
            &ws_dst,
            &DataPlaneRoom::Meta,
            &[(&["m", &room_id, "latestUserMsgId"], &json!("u-new"))],
        )
        .expect("update latestUserMsgId");
    runner.schedule_session_drain(ws_dst.clone(), sid.to_string());
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("new turn prompted")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&dst_hub, &ws_dst, sid, "u-new", &mut meta_rx).await;
    let mut drain_rx = runner
        .slot_for(&ws_dst, sid)
        .lock()
        .drain_active_tx
        .subscribe();
    tokio::time::timeout(Duration::from_secs(3), drain_rx.wait_for(|active| !*active))
        .await
        .expect("post-turn drain settled")
        .expect("drain watch");
    runner.shutdown().await;

    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 1);
    assert_eq!(
        *acp_state.prompts.lock(),
        vec!["fresh follow-up".to_string()]
    );
    let mq_after_new_turn = dst_hub
        .read_loro_session_mq_entries(&ws_dst, sid)
        .expect("read mq entries after new turn");
    assert_eq!(
        mq_after_new_turn.len(),
        1,
        "old fenced queue item must remain untouched after new turn"
    );
    assert_eq!(mq_after_new_turn[0]["userTurnId"], json!("q-fenced"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hold_interaction_clears_deadline_and_strips_auto_resolve_meta() {
    use crate::kernel_action_exec::WarmLoroAgent;
    use crate::session_history_sink::{PendingPermMeta, PermissionOwner};
    use lody_ports::{PermissionDecision, SteerVerdict};

    struct ReplyPort;
    impl AcpSessionPort for ReplyPort {
        fn acp_session_id(&self) -> &str {
            "hold-s1"
        }
        fn set_config_option(&self, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_hold".to_string());
    let dp = Arc::new(MetaCaptureDataPlane::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-hold-test-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        ..crate::test_support::noop_deps(mid)
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(100),
        Duration::from_secs(60),
        Duration::from_millis(100),
    );
    let ws = WorkspaceId("ws_hold".to_string());
    let sid = "s_hold";
    let (_ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
    {
        let slot = runner.slot_for(&ws, sid);
        let mut guard = slot.lock();
        guard.warm = Some(WarmLoroAgent {
            instance_id: "w_hold".to_string(),
            fingerprint: "fp".to_string(),
            mcp_selection_digest: "mcp".to_string(),
            cwd: PathBuf::from("."),
            port: Arc::new(ReplyPort),
            active_generation: Arc::new(std::sync::atomic::AtomicU64::new(1)),
            events_rx: Arc::new(tokio::sync::Mutex::new(ev_rx)),
            exited: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            is_builtin_grok: false,
            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
            github_credential_lease: None,
            _mcp_relay_leases: Vec::new(),
            credential_owner_user_id: None,
        });
    }
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: "t_hold_1".to_string(),
                        requester_user_id: "u_host".to_string(),
                        prompt_text: "ask".to_string(),
                        source: TurnSourceKind::Human,
                        adapter_id: "builtin:codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        signed_intent_verified: true,
                        from_inbox: false,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: "w_hold".to_string(),
                        adapter_id: "builtin:codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        owner_user_id: "u_host".to_string(),
                        advertises_session_activity: false,
                        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentRequestedPermission {
                    generation: Generation(1),
                    request_id: "req-hold".to_string(),
                    tool_call_id: "tc-hold".to_string(),
                    requested_at_ms: 1_000,
                    auto_resolve_at_ms: Some(1_200),
                },
            )
            .await,
    );
    {
        let slot = runner.slot_for(&ws, sid);
        slot.lock().pending_perm_meta.insert(
            "req-hold".to_string(),
            PendingPermMeta {
                interaction: crate::session_history_sink::PendingInteraction {
                    interaction_id: "int-hold".to_string(),
                    turn_id: "a_hold_1".to_string(),
                    created_at: 1_000,
                    tool_call: json!({
                        "type": "tool_call",
                        "toolCallId": "tc-hold",
                        "permissionRequest": {
                            "requestId": "req-hold",
                            "options": [{ "optionId": "answer", "kind": "allow_once" }],
                            "_meta": {
                                "lody": {
                                    "elicitation": {
                                        "version": 1,
                                        "autoResolveAtEpochSeconds": 1,
                                        "autoResolveAfterSeconds": 10,
                                        "questions": [{ "question": "Pick?" }]
                                    }
                                },
                                "codex": {
                                    "requestUserInput": {
                                        "version": 1,
                                        "autoResolveAt": 1200,
                                        "questions": [{ "question": "Pick?" }]
                                    }
                                }
                            }
                        }
                    }),
                },
                owner: PermissionOwner {
                    generation: Generation(1),
                    user_turn_id: "t_hold_1".to_string(),
                    assistant_id: "a_hold_1".to_string(),
                },
                tool_call_id: "tc-hold".to_string(),
                options: vec![json!({ "optionId": "answer", "kind": "allow_once" })],
            },
        );
    }

    let held = runner
        .session_interactions(
            &ws,
            sid,
            &lody_app::SessionInteractionCommand::Hold(json!({
                "interactionId": "int-hold",
                "turnId": "a_hold_1",
                "requestId": "req-hold"
            })),
        )
        .await
        .expect("hold interaction");
    assert_eq!(held["disposition"], "held");
    assert_eq!(
        runner
            .slot_for(&ws, sid)
            .lock()
            .state
            .earliest_permission_deadline_ms(),
        None
    );

    let listed = runner
        .session_interactions(&ws, sid, &lody_app::SessionInteractionCommand::List)
        .await
        .expect("list interactions");
    let meta = &listed["pending"][0]["toolCall"]["permissionRequest"]["_meta"];
    assert!(meta["lody"]["elicitation"]["autoResolveAtEpochSeconds"].is_null());
    assert!(meta["lody"]["elicitation"]["autoResolveAfterSeconds"].is_null());
    assert!(meta["codex"]["requestUserInput"]["autoResolveAt"].is_null());
    assert_eq!(
        meta["lody"]["elicitation"]["questions"][0]["question"],
        "Pick?"
    );

    // Advancing clock past original deadline must keep the held interaction open.
    drop(
        runner
            .handle_kernel_event(&ws, sid, KernelEvent::AdvanceClock { now_ms: 5_000 })
            .await,
    );
    let listed_after = runner
        .session_interactions(&ws, sid, &lody_app::SessionInteractionCommand::List)
        .await
        .expect("list after clock");
    assert_eq!(listed_after["pending"].as_array().map(Vec::len), Some(1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn async_elicitation_survives_turn_end_accepts_respond_and_cancels_on_retire() {
    use crate::kernel_action_exec::{SessionSlot, WarmLoroAgent};
    use crate::session_history_sink::{PendingPermMeta, PermissionOwner};
    use lody_kernel::SessionPhase;
    use lody_ports::{PermissionDecision, SteerVerdict};

    struct ReplyPort {
        replies: Mutex<Vec<PermissionDecision>>,
    }
    impl AcpSessionPort for ReplyPort {
        fn acp_session_id(&self) -> &str {
            "async-s1"
        }
        fn set_config_option(&self, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, d: &PermissionDecision) -> PortResult<()> {
            self.replies.lock().push(d.clone());
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_async".to_string());
    let dp = Arc::new(MetaCaptureDataPlane::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-async-test-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        ..crate::test_support::noop_deps(mid)
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(100),
        Duration::from_secs(60),
        Duration::from_millis(100),
    );
    let ws = WorkspaceId("ws_async".to_string());
    let sid = "s_async";
    let reply_port = Arc::new(ReplyPort {
        replies: Mutex::new(Vec::new()),
    });
    let (_ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
    let slot = runner.slot_for(&ws, sid);
    {
        let mut guard = slot.lock();
        guard.warm = Some(WarmLoroAgent {
            instance_id: "w_async".to_string(),
            fingerprint: "fp".to_string(),
            mcp_selection_digest: "mcp".to_string(),
            cwd: PathBuf::from("."),
            port: Arc::clone(&reply_port) as Arc<dyn AcpSessionPort>,
            active_generation: Arc::new(std::sync::atomic::AtomicU64::new(1)),
            events_rx: Arc::new(tokio::sync::Mutex::new(ev_rx)),
            exited: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            is_builtin_grok: false,
            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
            github_credential_lease: None,
            _mcp_relay_leases: Vec::new(),
            credential_owner_user_id: None,
        });
    }
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: "t_async_1".to_string(),
                        requester_user_id: "u_host".to_string(),
                        prompt_text: "ask async".to_string(),
                        source: TurnSourceKind::Human,
                        adapter_id: "builtin:codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        signed_intent_verified: true,
                        from_inbox: false,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: "w_async".to_string(),
                        adapter_id: "builtin:codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        owner_user_id: "u_host".to_string(),
                        advertises_session_activity: false,
                        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                    },
                },
            )
            .await,
    );
    let sink = runner.history_sink_for(&ws, sid, false);
    for (req_id, int_id, created_at) in [
        ("req-async-1", "int-async-1", 1_000u64),
        ("req-async-2", "int-async-2", 2_000u64),
    ] {
        let mut async_sink = sink.clone();
        async_sink.writer = None;
        slot.lock().async_elicitations.insert(
            req_id.to_string(),
            crate::session_history_sink::AsyncElicitationMeta {
                agent_instance_id: "w_async".to_string(),
                perm: PendingPermMeta {
                    interaction: crate::session_history_sink::PendingInteraction {
                        interaction_id: int_id.to_string(),
                        turn_id: "a_async_1".to_string(),
                        created_at,
                        tool_call: json!({
                            "type": "tool_call",
                            "toolCallId": format!("tc-{req_id}"),
                            "permissionRequest": {
                                "requestId": req_id,
                                "options": [{ "optionId": "answer", "kind": "allow_once" }],
                                "_meta": { "codex": { "delivery": "async" } }
                            }
                        }),
                    },
                    owner: PermissionOwner {
                        generation: Generation(1),
                        user_turn_id: "t_async_1".to_string(),
                        assistant_id: "a_async_1".to_string(),
                    },
                    tool_call_id: format!("tc-{req_id}"),
                    options: vec![json!({ "optionId": "answer", "kind": "allow_once" })],
                },
                port: Arc::clone(&reply_port) as Arc<dyn AcpSessionPort>,
                sink: async_sink,
            },
        );
    }

    // Complete the turn normally -> phase becomes Idle, async elicitations stay live.
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPromptFinished {
                    generation: Generation(1),
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SettlingCompleted {
                    generation: Generation(1),
                },
            )
            .await,
    );
    assert!(matches!(slot.lock().state.phase, SessionPhase::Idle { .. }));
    assert!(slot.lock().has_live_async_elicitations());

    let listed = runner
        .session_interactions(&ws, sid, &lody_app::SessionInteractionCommand::List)
        .await
        .expect("list async");
    assert_eq!(listed["pending"].as_array().map(Vec::len), Some(2));

    let resp = runner
        .session_interactions(
            &ws,
            sid,
            &lody_app::SessionInteractionCommand::Respond(json!({
                "interactionId": "int-async-1",
                "turnId": "a_async_1",
                "requestId": "req-async-1",
                "responseId": "a7f7332c-ff55-4aed-af1a-bbbb55104131",
                "outcome": { "outcome": "selected", "optionId": "answer" }
            })),
        )
        .await
        .expect("respond async");
    assert_eq!(resp["disposition"], "accepted");
    assert!(reply_port.replies.lock().iter().any(|r| {
        r.request_id == "req-async-1"
            && r.selected_option_id.as_deref() == Some("answer")
            && !r.cancelled
    }));

    // Retiring the warm agent cancels any remaining async elicitations.
    SessionSlot::retire_warm_from_slot(&slot, None).await;
    assert!(
        reply_port
            .replies
            .lock()
            .iter()
            .any(|r| r.request_id == "req-async-2" && r.cancelled)
    );
    let listed_after = runner
        .session_interactions(&ws, sid, &lody_app::SessionInteractionCommand::List)
        .await
        .expect("list after retire");
    assert_eq!(listed_after["pending"].as_array().map(Vec::len), Some(0));
}
