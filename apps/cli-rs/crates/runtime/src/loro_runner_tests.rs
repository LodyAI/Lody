use crate::loro_session_runner::LoroSessionRunner;
use crate::{DaemonDependencies, SystemClock, SystemIdGenerator};
use lody_app::{MachineId, WorkspaceId};
use lody_kernel::{
    FrozenTurnInvocation, Generation, KernelEvent, NativeSessionActivity, TurnSourceKind,
    WarmAgentHandle,
};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, DataPlaneDelta, DataPlaneRoom,
    DataPlaneSyncPort, DataPlaneSyncResult, LocalProjectId, PortError, PortErrorKind, PortResult,
    SessionId, WorktreeLease, WorktreePort,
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
    fail_terminate: std::sync::atomic::AtomicBool,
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
        if self
            .state
            .fail_terminate
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "terminate failed",
            ));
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
        let slots = Arc::downgrade(&runner.slots);
        runner.shutdown().await;
        drop(runner);
        assert!(!*active.borrow(), "the final pending read has not settled");
        assert!(
            slots.upgrade().is_none(),
            "a task still owns the old runner"
        );
        // Background notifications can retain the engine after the runner exits.
        // Drain its storage and release the writer before testing a fresh open.
        hub.suspend_storage().await.expect("release local writer");
        drop(hub);
        let reopened =
            crate::test_support::reopen_hub(temp.path(), MachineId("owner".into())).await;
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

struct PendingExitGate {
    skip_initial: bool,
    entered: tokio::sync::oneshot::Sender<()>,
    release: std::sync::mpsc::Receiver<()>,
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
    pending_exit_gate: Mutex<Option<PendingExitGate>>,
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
            pending_exit_gate: Mutex::new(None),
        });
        (dp, rx, override_rx)
    }

    fn arm_pending_exit_gate(
        &self,
    ) -> (
        std::sync::mpsc::Sender<()>,
        tokio::sync::oneshot::Receiver<()>,
    ) {
        let (release, rx) = std::sync::mpsc::channel();
        let (entered, wait) = tokio::sync::oneshot::channel();
        *self.pending_exit_gate.lock() = Some(PendingExitGate {
            skip_initial: true,
            entered,
            release: rx,
        });
        (release, wait)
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
        let pending = self.inner.read_pending_loro_session_turns(ws, sid)?;
        // An empty drain first looks for work, then checks for a race before retiring.
        // Hold that second snapshot after the engine has released its own locks.
        let gate = {
            let mut armed = self.pending_exit_gate.lock();
            if armed
                .as_mut()
                .is_some_and(|g| std::mem::take(&mut g.skip_initial))
            {
                None
            } else {
                armed.take()
            }
        };
        if let Some(gate) = gate
            && gate.entered.send(()).is_ok()
        {
            // A failed assertion drops the only sender. Bound even a broken test.
            assert_ne!(
                gate.release.recv_timeout(Duration::from_secs(10)),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout),
                "pending read gate timed out",
            );
        }
        Ok(pending)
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

async fn run_pending_read_unlocks_slot_case(sid: &str, send_stop: bool) -> PortResult<()> {
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().unwrap();
    let mut gate = None;
    let (hub, runner, acp, mut prompts, _term, _sync, mut meta, ws) =
        setup_handoff_runner_with_dp(temp.path(), &MachineId("owner".into()), sid, |hub| {
            let (dp, _, _) = GatedForeignMetaDp::new(Arc::clone(hub), "other".into());
            gate = Some(Arc::clone(&dp));
            dp
        });
    let bound = Duration::from_secs(3);
    // Fetch the slot before starting the drain: slot_for itself takes the same lock.
    let slot = runner.slot_for(&ws, sid);
    let (release, entered) = gate.unwrap().arm_pending_exit_gate();
    runner.schedule_session_drain(ws.clone(), sid.to_owned());
    tokio::time::timeout(bound, entered)
        .await
        .expect("idle drain reached its final pending read")
        .expect("pending gate");
    let mut active = {
        let guard = slot
            .try_lock()
            .expect("slot lock must not be held across the final pending read");
        assert!(
            guard.drain_active,
            "keep ownership until the pending read completes"
        );
        guard.drain_active_tx.subscribe()
    };

    // No RPC copy: only a rescan can promote this draft after the empty snapshot.
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
            item: json!({"userTurnId": "t_after", "task": "after-read", "userId": "u_host"}),
        },
    )?;
    if send_stop {
        let stop = tokio::time::timeout(
            bound,
            runner.apply_cancel_event_targeted(&ws, sid, None, true, None, false),
        )
        .await
        .expect("Stop finished before the pending read returned");
        assert!(stop.paused_inbox);
    }
    // A late queue notification may arrive even after Stop has paused the inbox.
    runner.schedule_session_drain(ws.clone(), sid.to_owned());
    assert!(*active.borrow(), "a wakeup cannot retire the pending read");
    release.send(()).expect("pending read still waiting");

    if !send_stop {
        tokio::time::timeout(bound, prompts.wait_for(|&n| n == 1))
            .await
            .expect("rescan executed the queued turn")
            .expect("prompt watch");
        acp.next_sink()
            .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
        wait_meta_handled(&hub, &ws, sid, "t_after", &mut meta).await;
    }
    tokio::time::timeout(bound, async {
        tokio::select! {
            res = active.wait_for(|running| !*running) => { res.expect("drain watch"); }
            _ = prompts.changed() => panic!("unexpected prompt: {:?}", acp.prompts.lock()),
        }
    })
    .await
    .expect("drain exited");
    let mq = hub.read_loro_session_mq_entries(&ws, sid)?;
    if send_stop {
        assert!(
            runner
                .deps
                .engine
                .is_message_queue_paused(&ws, &SessionId(sid.into()))?
        );
        assert_eq!(mq.len(), 1);
        assert_eq!(mq[0]["userTurnId"], "t_after");
        assert!(acp.prompts.lock().is_empty());
        assert_eq!(acp.launch_count.load(Ordering::SeqCst), 0);
    } else {
        assert!(mq.is_empty());
        assert_eq!(*acp.prompts.lock(), vec!["after-read".to_string()]);
        assert_eq!(acp.launch_count.load(Ordering::SeqCst), 1);
    }
    tokio::time::timeout(bound, runner.shutdown())
        .await
        .expect("runner shut down");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn drain_pending_check_releases_slot_lock_and_honors_rescan() -> PortResult<()> {
    run_pending_read_unlocks_slot_case("s_pending_rescan", false).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn drain_pending_check_releases_slot_lock_and_honors_stop() -> PortResult<()> {
    run_pending_read_unlocks_slot_case("s_pending_stop", true).await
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
                title: None,
                tool_kind: None,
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
                    title: None,
                    tool_kind: None,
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_pending_permissions_includes_async_elicitations_after_idle_and_hold_clears_deadline()
{
    use crate::kernel_action_exec::WarmLoroAgent;
    use crate::session_history_sink::{PendingPermMeta, PermissionOwner};
    use lody_kernel::SessionPhase;
    use lody_ports::PermissionDecision;

    struct LocalReplyPort {
        replies: Mutex<Vec<PermissionDecision>>,
    }
    impl AcpSessionPort for LocalReplyPort {
        fn acp_session_id(&self) -> &str {
            "acp-local-hold"
        }
        fn send_prompt(&self, _prompt: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _prompt: &str) -> PortResult<lody_ports::SteerVerdict> {
            Ok(lody_ports::SteerVerdict::NotApplied)
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn reply_permission(&self, decision: &PermissionDecision) -> PortResult<()> {
            self.replies.lock().push(decision.clone());
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_local_hold".to_string());
    let dp = Arc::new(MetaCaptureDataPlane::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-local-hold-async-test-attachments"),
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
    let ws = WorkspaceId("local".to_string());
    let sid = "s_local_hold_async";
    let reply_port = Arc::new(LocalReplyPort {
        replies: Mutex::new(Vec::new()),
    });
    let (_ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
    let slot = runner.slot_for(&ws, sid);
    {
        let mut guard = slot.lock();
        guard.is_roost = false;
        guard.warm = Some(WarmLoroAgent {
            instance_id: "w_local_async".to_string(),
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
                        turn_id: "t_local_1".to_string(),
                        requester_user_id: "u_host".to_string(),
                        prompt_text: "ask local".to_string(),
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
                        agent_instance_id: "w_local_async".to_string(),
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

    // Register a turn-scoped permission with an auto-resolve deadline + _meta autoResolve.
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentRequestedPermission {
                    generation: Generation(1),
                    request_id: "req-sync-1".to_string(),
                    tool_call_id: "tc-sync-1".to_string(),
                    requested_at_ms: 1_760_000_000_000,
                    auto_resolve_at_ms: Some(1_760_000_060_000),
                },
            )
            .await,
    );
    let sync_owner = PermissionOwner {
        generation: Generation(1),
        user_turn_id: "t_local_1".to_string(),
        assistant_id: "a_local_1".to_string(),
    };
    let sink = runner.history_sink_for(&ws, sid, false);
    {
        let mut guard = slot.lock();
        guard.pending_perm_meta.insert(
            "req-sync-1".to_string(),
            PendingPermMeta {
                interaction: crate::session_history_sink::PendingInteraction {
                    interaction_id: "int-sync-secret".to_string(),
                    turn_id: "a_local_1".to_string(),
                    created_at: 1_000,
                    tool_call: json!({
                        "type": "tool_call",
                        "toolCallId": "tc-sync-1",
                        "title": "Ask sync",
                        "permissionRequest": {
                            "requestId": "req-sync-1",
                            "options": [{ "optionId": "answer", "name": "Submit", "kind": "allow_once" }],
                            "_meta": {
                                "lody": {
                                    "elicitation": {
                                        "autoResolveAtEpochSeconds": 1760000060,
                                        "autoResolveAfterSeconds": 60,
                                        "questions": [{ "id": "q1", "question": "Proceed?" }]
                                    }
                                }
                            }
                        }
                    }),
                },
                owner: sync_owner.clone(),
                tool_call_id: "tc-sync-1".to_string(),
                options: vec![
                    json!({ "optionId": "answer", "name": "Submit", "kind": "allow_once" }),
                ],
                title: Some("Ask sync".to_string()),
                tool_kind: Some("other".to_string()),
            },
        );
        for (req_id, int_id, created_at) in [
            ("req-async-1", "int-async-secret", 2_000u64),
            ("req-async-2", "int-async-secret-2", 3_000u64),
        ] {
            let mut async_sink = sink.clone();
            async_sink.writer = None;
            guard.async_elicitations.insert(
                req_id.to_string(),
                crate::session_history_sink::AsyncElicitationMeta {
                    agent_instance_id: "w_local_async".to_string(),
                    perm: PendingPermMeta {
                        interaction: crate::session_history_sink::PendingInteraction {
                            interaction_id: int_id.to_string(),
                            turn_id: "a_local_1".to_string(),
                            created_at,
                            tool_call: json!({
                                "type": "tool_call",
                                "toolCallId": format!("tc-{req_id}"),
                                "permissionRequest": {
                                    "requestId": req_id,
                                    "options": [{ "optionId": "answer", "name": "Submit", "kind": "allow_once" }],
                                    "_meta": {
                                        "codex": {
                                            "delivery": "async",
                                            "requestUserInput": {
                                                "autoResolveAtEpochSeconds": 1760000090,
                                                "questions": [{ "id": "q2", "question": "Async?" }]
                                            }
                                        }
                                    }
                                }
                            }),
                        },
                        owner: sync_owner.clone(),
                        tool_call_id: format!("tc-{req_id}"),
                        options: vec![
                            json!({ "optionId": "answer", "name": "Submit", "kind": "allow_once" }),
                        ],
                        title: None,
                        tool_kind: Some("other".to_string()),
                    },
                    port: Arc::clone(&reply_port) as Arc<dyn AcpSessionPort>,
                    sink: async_sink,
                },
            );
        }
    }

    // While running, pending_permissions must include BOTH turn-scoped and async items,
    // and must NEVER expose internal interactionId.
    let items_running = runner.pending_permissions(&ws, sid, 1_760_000_000_000, 32);
    assert_eq!(items_running.len(), 3, "running items: {items_running:?}");
    let serialized = serde_json::to_string(&items_running).unwrap();
    assert!(!serialized.contains("int-sync-secret"));
    assert!(!serialized.contains("int-async-secret"));

    // Hold turn-scoped permission with mismatched owner fails closed; matching owner clears deadline + autoResolve.
    let wrong_owner = PermissionOwner {
        generation: Generation(99),
        user_turn_id: "t_local_1".to_string(),
        assistant_id: "a_local_1".to_string(),
    };
    assert!(!runner.hold_local_permission(&ws, sid, (&wrong_owner, "tc-sync-1"), "req-sync-1"));
    assert!(runner.hold_local_permission(&ws, sid, (&sync_owner, "tc-sync-1"), "req-sync-1"));

    let items_after_hold = runner.pending_permissions(&ws, sid, 1_760_000_000_000, 32);
    let sync_item = items_after_hold
        .iter()
        .find(|i| i["requestId"] == "req-sync-1")
        .expect("sync item present after hold");
    assert_eq!(sync_item["deadlineMs"], Value::Null);
    assert!(
        sync_item
            .pointer("/toolCall/permissionRequest/_meta/lody/elicitation/autoResolveAtEpochSeconds")
            .is_none()
    );
    assert!(
        sync_item
            .pointer("/toolCall/permissionRequest/_meta/lody/elicitation/autoResolveAfterSeconds")
            .is_none()
    );

    // Finish the turn -> phase becomes Idle. Local pending_permissions must STILL return live async elicitations!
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

    let items_idle = runner.pending_permissions(&ws, sid, 1_760_000_000_000, 32);
    assert_eq!(items_idle.len(), 2, "idle async items: {items_idle:?}");
    assert_eq!(items_idle[0]["requestId"], "req-async-1");
    assert_eq!(items_idle[0]["contextComplete"], json!(true));
    assert_eq!(items_idle[1]["requestId"], "req-async-2");

    // Hold on the async elicitation in Idle strips its autoResolve metadata.
    assert!(runner.hold_local_permission(&ws, sid, (&sync_owner, "tc-req-async-1"), "req-async-1"));
    let items_idle_held = runner.pending_permissions(&ws, sid, 1_760_000_000_000, 32);
    assert!(
        items_idle_held[0]
            .pointer(
                "/toolCall/permissionRequest/_meta/codex/requestUserInput/autoResolveAtEpochSeconds"
            )
            .is_none()
    );

    // Forged optionId must be rejected on canonical reply_local_permission without removing the async item.
    let bogus_replied = runner
        .reply_local_permission(
            &ws,
            sid,
            (&sync_owner, "tc-req-async-1"),
            &PermissionDecision {
                request_id: "req-async-1".to_string(),
                cancelled: false,
                selected_option_id: Some("forged_option".to_string()),
                notes: None,
                meta: None,
            },
        )
        .await;
    assert!(
        !bogus_replied,
        "invalid optionId must be rejected for async elicitation"
    );
    assert_eq!(
        runner
            .pending_permissions(&ws, sid, 1_760_000_000_000, 32)
            .len(),
        2
    );

    // Valid local reply to req-async-1 while Idle succeeds, forwards to ACP, and removes it from the list.
    let replied = runner
        .reply_local_permission(
            &ws,
            sid,
            (&sync_owner, "tc-req-async-1"),
            &PermissionDecision {
                request_id: "req-async-1".to_string(),
                cancelled: false,
                selected_option_id: Some("answer".to_string()),
                notes: None,
                meta: None,
            },
        )
        .await;
    assert!(
        replied,
        "local reply to async elicitation in Idle must succeed"
    );
    assert!(reply_port.replies.lock().iter().any(|r| {
        r.request_id == "req-async-1"
            && r.selected_option_id.as_deref() == Some("answer")
            && !r.cancelled
    }));
    let after_reply = runner.pending_permissions(&ws, sid, 1_760_000_000_000, 32);
    assert_eq!(
        after_reply.len(),
        1,
        "answered async elicitation must disappear from list: {after_reply:?}"
    );
    assert_eq!(after_reply[0]["requestId"], "req-async-2");
    assert!(
        !runner
            .reply_local_permission(
                &ws,
                sid,
                (&sync_owner, "tc-req-async-1"),
                &PermissionDecision {
                    request_id: "req-async-1".to_string(),
                    cancelled: false,
                    selected_option_id: Some("answer".to_string()),
                    notes: None,
                    meta: None,
                },
            )
            .await,
        "repeat reply after removal must return false"
    );

    // Once the agent instance exits (exited flag), remaining async elicitations are no longer listed or actionable.
    if let Some(warm) = slot.lock().warm.as_ref() {
        warm.exited.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    assert!(
        runner
            .pending_permissions(&ws, sid, 1_760_000_000_000, 32)
            .is_empty(),
        "exited agent instance must not list async elicitations"
    );
    assert!(!runner.hold_local_permission(
        &ws,
        sid,
        (&sync_owner, "tc-req-async-2"),
        "req-async-2"
    ));
    assert!(
        !runner
            .reply_local_permission(
                &ws,
                sid,
                (&sync_owner, "tc-req-async-2"),
                &PermissionDecision {
                    request_id: "req-async-2".to_string(),
                    cancelled: false,
                    selected_option_id: Some("answer".to_string()),
                    notes: None,
                    meta: None,
                },
            )
            .await
    );

    // Retiring the warm agent cancels and removes req-async-2 permanently.
    if let Some(warm) = slot.lock().warm.as_ref() {
        warm.exited
            .store(false, std::sync::atomic::Ordering::SeqCst);
    }
    crate::kernel_action_exec::SessionSlot::retire_warm_from_slot(&slot, None).await;
    assert!(
        reply_port
            .replies
            .lock()
            .iter()
            .any(|r| r.request_id == "req-async-2" && r.cancelled)
    );
    assert!(
        runner
            .pending_permissions(&ws, sid, 1_760_000_000_000, 32)
            .is_empty(),
        "retired agent instance must not list async elicitations"
    );
}

#[cfg(test)]
#[path = "loro_runner_lifecycle_tests.rs"]
mod lifecycle;
