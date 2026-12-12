use super::*;
use lody_app::ApplicationService as _;
use lody_engine::{FlockProjectStore, LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcpInboundEvent, DataPlaneRoom, DataPlaneSyncPort, ErrorCode, ProjectStorePort, PtyPort as _,
    TerminalEventSink, TerminalOutboundEvent,
};
use lody_runtime::PortablePtyManager;
use lody_worktree::GitWorktreeManager;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::process::Command;
use tokio::sync::watch;

struct TestWorkdirArtifacts;

impl ArtifactRegistryPort for TestWorkdirArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }

    fn ensure_installed(&self, _name: &str, _version: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "test noop"))
    }

    fn resolve_acp_launch_spec(
        &self,
        config: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<lody_ports::McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: config.id.clone(),
            command: PathBuf::from("/bin/sh"),
            args: Vec::new(),
            cwd: cwd.to_path_buf(),
            env: config.env.clone(),
            mcp_mounts,
            resume_session_id: None,
        })
    }
}

#[derive(Default)]
struct ScriptedWorkdirAcpState {
    spawn_cwds: Mutex<Vec<PathBuf>>,
    child_pwds: Mutex<Vec<PathBuf>>,
}

struct ScriptedWorkdirAcpSession {
    acp_sid: String,
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for ScriptedWorkdirAcpSession {
    fn acp_session_id(&self) -> &str {
        &self.acp_sid
    }

    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        let sink = Arc::clone(&self.sink);
        let reply = format!("ok:{prompt}");
        tokio::spawn(async move {
            sink.on_acp_event(AcpInboundEvent::MessageChunk { text: reply });
            sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
        });
        Ok(())
    }

    fn steer(&self, _prompt: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }

    fn reply_permission(&self, _decision: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }

    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }

    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct ScriptedWorkdirAcpLauncher {
    state: Arc<ScriptedWorkdirAcpState>,
}

impl AcpLauncherPort for ScriptedWorkdirAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.state
            .spawn_cwds
            .lock()
            .expect("spawn_cwds")
            .push(spec.cwd.clone());
        let out = Command::new("/bin/sh")
            .args(["-c", "pwd -P"])
            .current_dir(&spec.cwd)
            .output()
            .map_err(|err| PortError::new(PortErrorKind::Unavailable, err.to_string()))?;
        assert!(
            out.status.success(),
            "child pwd -P failed in {}: {}",
            spec.cwd.display(),
            String::from_utf8_lossy(&out.stderr)
        );
        let child_pwd = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
        self.state
            .child_pwds
            .lock()
            .expect("child_pwds")
            .push(child_pwd);
        Ok(Box::new(ScriptedWorkdirAcpSession {
            acp_sid: spec
                .resume_session_id
                .clone()
                .unwrap_or_else(|| "acp-wt-1".to_string()),
            sink,
        }))
    }
}

struct RecordingTerminalSink {
    chunks: Mutex<BTreeMap<String, String>>,
    seq_tx: watch::Sender<u64>,
}

impl Default for RecordingTerminalSink {
    fn default() -> Self {
        Self {
            chunks: Mutex::new(BTreeMap::new()),
            seq_tx: watch::channel(0).0,
        }
    }
}

impl RecordingTerminalSink {
    async fn wait_for_output_containing(&self, terminal_id: &str, needle: &str) -> String {
        let mut rx = self.seq_tx.subscribe();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                {
                    let map = self.chunks.lock().expect("chunks");
                    if let Some(buf) = map.get(terminal_id)
                        && buf.contains(needle)
                    {
                        return buf.clone();
                    }
                }
                if rx.changed().await.is_err() {
                    break String::new();
                }
            }
        })
        .await
        .unwrap_or_else(|_| {
            let captured = self
                .chunks
                .lock()
                .expect("chunks")
                .get(terminal_id)
                .cloned()
                .unwrap_or_default();
            panic!("timed out waiting for PTY output containing '{needle}'; captured:\n{captured}");
        })
    }
}

impl TerminalEventSink for RecordingTerminalSink {
    fn on_terminal_event(&self, event: TerminalOutboundEvent) {
        if let TerminalOutboundEvent::Data {
            terminal_id, data, ..
        } = event
        {
            self.chunks
                .lock()
                .expect("chunks")
                .entry(terminal_id)
                .or_default()
                .push_str(&data);
            self.seq_tx.send_modify(|n| *n += 1);
        }
    }
}

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} failed in {}: {}",
        args,
        dir.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_git_repo_on_main(repo_dir: &Path) {
    std::fs::create_dir_all(repo_dir).expect("create repo dir");
    run_git(repo_dir, &["init", "-b", "main"]);
    run_git(repo_dir, &["config", "user.email", "test@lody.ai"]);
    run_git(repo_dir, &["config", "user.name", "Lody Test"]);
    std::fs::write(repo_dir.join("README.md"), "hello\n").expect("write readme");
    run_git(repo_dir, &["add", "."]);
    run_git(repo_dir, &["commit", "-m", "init"]);
}

fn seed_loro_session_and_config(
    hub: &Arc<LoroEngineHub>,
    ws: &WorkspaceId,
    machine_id: &str,
    session_id: &str,
    project_value: Value,
    extra_meta: Vec<(&str, Value)>,
) {
    let room_id = format!("session-{session_id}");
    let mut entries: Vec<(Vec<&str>, Value)> = vec![
        (vec!["e", &room_id], json!(true)),
        (vec!["m", &room_id, "machineId"], json!(machine_id)),
        (vec!["m", &room_id, "userId"], json!("user-local")),
        (vec!["m", &room_id, "cliType"], json!("custom")),
        (vec!["m", &room_id, "agentType"], json!("ok")),
        (vec!["m", &room_id, "historyBackend"], json!("roost")),
        (vec!["m", &room_id, "agentConfigId"], json!("cfg-codex")),
    ];
    if !project_value.is_null() {
        entries.push((vec!["m", &room_id, "project"], project_value));
    }
    let batch: Vec<(&[&str], &Value)> = entries.iter().map(|(k, v)| (k.as_slice(), v)).collect();
    hub.flock_put_batch(ws, &DataPlaneRoom::Meta, &batch)
        .expect("seed meta batch");

    let cfg_val = json!({
        "id": "cfg-codex",
        "machineId": machine_id,
        "name": "Codex Test",
        "cliType": "custom",
        "agentType": "ok",
        "customAcp": {
            "command": "/bin/sh",
            "args": []
        },
        "env": {}
    });
    let machine_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:{}:{}", ws.0, "mf", machine_id),
    };
    hub.flock_put_batch(
        ws,
        &machine_room,
        &[(&["agentConfig", "cfg-codex"], &cfg_val)],
    )
    .expect("seed machine flock agentConfig");

    if !extra_meta.is_empty() {
        let mut map = BTreeMap::new();
        for (k, v) in extra_meta {
            map.insert(k.to_string(), v);
        }
        hub.update_loro_session_meta_fields(ws, session_id, &map)
            .expect("update extra meta fields");
    }
}

async fn wait_for_roost_turn_settled(
    hub: &Arc<LoroEngineHub>,
    ws: &WorkspaceId,
    session_id: &str,
    turn_id: &str,
) -> String {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(Some(meta)) = hub.read_session_meta_entry(ws, session_id)
                && meta.last_handled_user_msg_id.as_deref() == Some(turn_id)
                && let Ok(entries) = hub.roost_read_raw_entries(ws, session_id)
                && let Some(turn_entry) = entries
                    .iter()
                    .find(|e| e.get("id").and_then(Value::as_str) == Some(turn_id))
                && let Some(status) = turn_entry.get("status").and_then(Value::as_str)
                && (status == "handled" || status == "failed")
            {
                let settled = if status == "handled" {
                    entries.iter().any(|e| {
                        e.get("userTurnId").and_then(Value::as_str) == Some(turn_id)
                            && e.get("finished").and_then(Value::as_bool) == Some(true)
                    })
                } else {
                    entries.iter().any(|e| {
                        (e.get("userTurnId").and_then(Value::as_str) == Some(turn_id)
                            && e.get("finished").and_then(Value::as_bool) == Some(true))
                            || e.pointer("/items/0/name").and_then(Value::as_str)
                                == Some("chat_failed")
                    })
                };
                if settled {
                    return status.to_string();
                }
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("timed out waiting for roost turn to settle")
}

fn build_real_loro_runtime(
    hub: &Arc<LoroEngineHub>,
    data_dir: &Path,
    default_cwd: &Path,
    repos_root: &Path,
    machine_id: &str,
    acp_state: Arc<ScriptedWorkdirAcpState>,
    term_sink: Arc<dyn TerminalEventSink>,
) -> DaemonRuntime {
    let mid = MachineId(machine_id.to_string());
    let pty = PortablePtyManager::new();
    pty.register_sink(1, term_sink);
    DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: default_cwd.to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(hub))),
            history: Arc::new(lody_engine::RoostHistoryStore::new(Arc::clone(hub))),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(FlockProjectStore::local(Arc::clone(hub))),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(TestWorkdirArtifacts),
            acp: Arc::new(ScriptedWorkdirAcpLauncher { state: acp_state }),
            pty: Arc::new(pty),
            worktree: Arc::new(GitWorktreeManager::new(repos_root)),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(40),
    )
    .with_data_dir(data_dir.to_path_buf())
    .with_data_plane(Arc::clone(hub) as Arc<dyn DataPlaneSyncPort>)
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_worktree_session_and_terminal_use_isolated_worktree_and_reenter() {
    let temp = tempfile::tempdir().expect("tempdir");
    let fake_home = temp.path().join("home");
    let data_dir = temp.path().join("data");
    let repos_root = temp.path().join("repos");
    let repo_root = temp.path().join("project-repo");
    std::fs::create_dir_all(&fake_home).expect("home");
    std::fs::create_dir_all(&data_dir).expect("data");
    init_git_repo_on_main(&repo_root);

    let mid = "m-loro-wt";
    let hub =
        LoroEngineHub::open_dir(data_dir.join("engine"), MachineId(mid.to_string())).expect("hub");
    let project_store = FlockProjectStore::local(Arc::clone(&hub));
    let project = project_store
        .register_project("my-repo", &repo_root)
        .expect("register project");

    let ws = WorkspaceId("local".to_string());
    let sid = "sess-loro-wt-1";
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        sid,
        json!({
            "kind": "local",
            "localProjectId": project.project_id.0,
            "useWorktree": true,
            "branch": "main",
        }),
        Vec::new(),
    );
    hub.roost_upsert_raw_entry(
        &ws,
        sid,
        &json!({
            "id": "turn-wt-1",
            "role": "user",
            "status": "pending",
            "items": [{ "type": "text", "text": "hello worktree" }],
        }),
    )
    .expect("seed turn 1");

    let acp_state = Arc::new(ScriptedWorkdirAcpState::default());
    let term_sink = Arc::new(RecordingTerminalSink::default());
    let runtime = build_real_loro_runtime(
        &hub,
        &data_dir,
        &fake_home,
        &repos_root,
        mid,
        Arc::clone(&acp_state),
        Arc::clone(&term_sink) as Arc<dyn TerminalEventSink>,
    );

    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );
    assert_eq!(
        wait_for_roost_turn_settled(&hub, &ws, sid, "turn-wt-1").await,
        "handled"
    );

    let wt_mgr = GitWorktreeManager::new(&repos_root);
    let expected_wt = wt_mgr
        .resolve_session_worktree_path(&project.project_id.0, &SessionId(sid.to_string()))
        .expect("worktree path");
    assert!(
        expected_wt.is_dir(),
        "worktree must exist on disk: {}",
        expected_wt.display()
    );
    let expected_wt_canon = std::fs::canonicalize(&expected_wt).expect("canon worktree");
    let repo_canon = std::fs::canonicalize(&repo_root).expect("canon repo");
    let home_canon = std::fs::canonicalize(&fake_home).expect("canon home");

    let spawn_cwds = acp_state.spawn_cwds.lock().expect("cwds").clone();
    let child_pwds = acp_state.child_pwds.lock().expect("pwds").clone();
    assert_eq!(spawn_cwds.len(), 1);
    assert_eq!(
        std::fs::canonicalize(&spawn_cwds[0]).expect("canon spawn"),
        expected_wt_canon,
        "ACP session/new.cwd must be the isolated worktree"
    );
    assert_eq!(
        child_pwds[0], expected_wt_canon,
        "ACP subprocess cwd must be the isolated worktree"
    );
    assert_ne!(child_pwds[0], repo_canon);
    assert_ne!(child_pwds[0], home_canon);

    let meta_after_turn1 = hub
        .read_session_meta_entry(&ws, sid)
        .expect("read meta")
        .expect("meta exists");
    assert!(meta_after_turn1.is_worktree);
    assert_eq!(
        meta_after_turn1.branch_name.as_deref(),
        Some(format!("session/{sid}").as_str())
    );
    assert_eq!(meta_after_turn1.base_branch.as_deref(), Some("main"));

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let AppResponse::TerminalOpened(opened) = runtime
        .execute_async(
            &caller,
            AppCommand::TerminalOpen {
                session_id: SessionId(sid.to_string()),
                cols: 80,
                rows: 24,
            },
        )
        .await
        .expect("open terminal in worktree")
    else {
        panic!("expected TerminalOpened");
    };
    assert_eq!(
        std::fs::canonicalize(&opened.cwd).expect("canon opened"),
        expected_wt_canon,
        "TerminalOpen opened.cwd must match worktree"
    );
    runtime
        .execute_async(
            &caller,
            AppCommand::TerminalInput {
                terminal_id: opened.terminal_id.clone(),
                data: "pwd -P; exit\n".to_string(),
            },
        )
        .await
        .expect("write pwd to PTY");
    let output = term_sink
        .wait_for_output_containing(
            &opened.terminal_id,
            expected_wt_canon.to_string_lossy().as_ref(),
        )
        .await;
    assert!(
        output.contains(expected_wt_canon.to_string_lossy().as_ref()),
        "PTY shell pwd must be in worktree"
    );

    // Modify worktree & restart runtime to test re-entry preservation.
    std::fs::write(expected_wt.join("WORKTREE_KEEP.txt"), "keep me\n").expect("write marker");
    runtime.shutdown().await;

    let acp_state_reenter = Arc::new(ScriptedWorkdirAcpState::default());
    let term_sink_reenter = Arc::new(RecordingTerminalSink::default());
    let runtime2 = build_real_loro_runtime(
        &hub,
        &data_dir,
        &fake_home,
        &repos_root,
        mid,
        Arc::clone(&acp_state_reenter),
        Arc::clone(&term_sink_reenter) as Arc<dyn TerminalEventSink>,
    );
    hub.roost_upsert_raw_entry(
        &ws,
        sid,
        &json!({
            "id": "turn-wt-2",
            "role": "user",
            "status": "pending",
            "items": [{ "type": "text", "text": "reenter turn" }],
        }),
    )
    .expect("seed turn 2");
    runtime2.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );
    assert_eq!(
        wait_for_roost_turn_settled(&hub, &ws, sid, "turn-wt-2").await,
        "handled"
    );
    assert_eq!(
        acp_state_reenter.child_pwds.lock().expect("pwds")[0],
        expected_wt_canon
    );
    assert!(
        expected_wt.join("WORKTREE_KEEP.txt").is_file(),
        "re-entry must preserve existing worktree files"
    );
    let AppResponse::TerminalOpened(opened2) = runtime2
        .execute_async(
            &caller,
            AppCommand::TerminalOpen {
                session_id: SessionId(sid.to_string()),
                cols: 80,
                rows: 24,
            },
        )
        .await
        .expect("open terminal after restart")
    else {
        panic!("expected TerminalOpened");
    };
    assert_eq!(
        std::fs::canonicalize(&opened2.cwd).expect("canon opened2"),
        expected_wt_canon
    );

    runtime2.shutdown().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_ordinary_local_project_and_pty_use_project_root_not_home() {
    let temp = tempfile::tempdir().expect("tempdir");
    let fake_home = temp.path().join("home");
    let data_dir = temp.path().join("data");
    let repos_root = temp.path().join("repos");
    let proj_root = temp.path().join("plain-project");
    std::fs::create_dir_all(&fake_home).expect("home");
    std::fs::create_dir_all(&data_dir).expect("data");
    std::fs::create_dir_all(&proj_root).expect("proj_root");

    let mid = "m-loro-plain";
    let hub =
        LoroEngineHub::open_dir(data_dir.join("engine"), MachineId(mid.to_string())).expect("hub");
    let project_store = FlockProjectStore::local(Arc::clone(&hub));
    let project = project_store
        .register_project("plain-proj", &proj_root)
        .expect("register plain project");

    let ws = WorkspaceId("local".to_string());
    let sid = "sess-loro-plain-1";
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        sid,
        json!({
            "kind": "local",
            "localProjectId": project.project_id.0,
            "useWorktree": false,
        }),
        Vec::new(),
    );
    hub.roost_upsert_raw_entry(
        &ws,
        sid,
        &json!({
            "id": "turn-plain-1",
            "role": "user",
            "status": "pending",
            "items": [{ "type": "text", "text": "hello plain local" }],
        }),
    )
    .expect("seed turn");

    let acp_state = Arc::new(ScriptedWorkdirAcpState::default());
    let term_sink = Arc::new(RecordingTerminalSink::default());
    let runtime = build_real_loro_runtime(
        &hub,
        &data_dir,
        &fake_home,
        &repos_root,
        mid,
        Arc::clone(&acp_state),
        Arc::clone(&term_sink) as Arc<dyn TerminalEventSink>,
    );
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );
    assert_eq!(
        wait_for_roost_turn_settled(&hub, &ws, sid, "turn-plain-1").await,
        "handled"
    );

    let proj_canon = std::fs::canonicalize(&proj_root).expect("canon proj");
    let home_canon = std::fs::canonicalize(&fake_home).expect("canon home");
    assert_eq!(acp_state.child_pwds.lock().expect("pwds")[0], proj_canon);
    assert_ne!(acp_state.child_pwds.lock().expect("pwds")[0], home_canon);

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let AppResponse::TerminalOpened(opened) = runtime
        .execute_async(
            &caller,
            AppCommand::TerminalOpen {
                session_id: SessionId(sid.to_string()),
                cols: 80,
                rows: 24,
            },
        )
        .await
        .expect("open terminal in ordinary project")
    else {
        panic!("expected TerminalOpened");
    };
    assert_eq!(
        std::fs::canonicalize(&opened.cwd).expect("canon opened"),
        proj_canon
    );
    runtime
        .execute_async(
            &caller,
            AppCommand::TerminalInput {
                terminal_id: opened.terminal_id.clone(),
                data: "pwd -P; exit\n".to_string(),
            },
        )
        .await
        .expect("write pwd");
    let output = term_sink
        .wait_for_output_containing(&opened.terminal_id, proj_canon.to_string_lossy().as_ref())
        .await;
    assert!(output.contains(proj_canon.to_string_lossy().as_ref()));

    runtime.shutdown().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_workdir_and_terminal_fail_closed_without_home_fallback() {
    let temp = tempfile::tempdir().expect("tempdir");
    let fake_home = temp.path().join("home");
    let data_dir = temp.path().join("data");
    let repos_root = temp.path().join("repos");
    let non_git = temp.path().join("not-a-git-repo");
    let git_repo = temp.path().join("valid-git");
    std::fs::create_dir_all(&fake_home).expect("home");
    std::fs::create_dir_all(&data_dir).expect("data");
    std::fs::create_dir_all(&non_git).expect("non_git");
    init_git_repo_on_main(&git_repo);

    let mid = "m-fail-closed";
    let hub =
        LoroEngineHub::open_dir(data_dir.join("engine"), MachineId(mid.to_string())).expect("hub");
    let project_store = FlockProjectStore::local(Arc::clone(&hub));
    let git_proj = project_store
        .register_project("valid-git", &git_repo)
        .expect("reg git");

    let ws = WorkspaceId("local".to_string());
    let ws2 = WorkspaceId("ws-second".to_string());

    // 1. Non-git directory with useWorktree: true
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        "sess-non-git-wt",
        json!({
            "kind": "local",
            "path": non_git.to_string_lossy(),
            "useWorktree": true,
        }),
        Vec::new(),
    );
    hub.roost_upsert_raw_entry(
        &ws,
        "sess-non-git-wt",
        &json!({ "id": "t-ng", "role": "user", "status": "pending", "items": [{ "type": "text", "text": "go" }] }),
    )
    .expect("turn");

    // 2. Invalid base branch with useWorktree: true
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        "sess-bad-branch",
        json!({
            "kind": "local",
            "localProjectId": git_proj.project_id.0,
            "useWorktree": true,
            "branch": "nonexistent-branch-xyz",
        }),
        Vec::new(),
    );
    hub.roost_upsert_raw_entry(
        &ws,
        "sess-bad-branch",
        &json!({ "id": "t-bb", "role": "user", "status": "pending", "items": [{ "type": "text", "text": "go" }] }),
    )
    .expect("turn");

    // 3. Deleted, archived, foreign-machine, parent cycle, missing dir, ambiguous
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        "sess-deleted",
        json!(null),
        vec![("deleted", json!(true))],
    );
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        "sess-archived",
        json!(null),
        vec![("isArchived", json!(true))],
    );
    seed_loro_session_and_config(
        &hub,
        &ws,
        "other-machine",
        "sess-foreign",
        json!(null),
        Vec::new(),
    );
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        "sess-cyc-a",
        json!(null),
        vec![("parentSessionId", json!("sess-cyc-b"))],
    );
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        "sess-cyc-b",
        json!(null),
        vec![("parentSessionId", json!("sess-cyc-a"))],
    );
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        "sess-missing-dir",
        json!({
            "kind": "local",
            "path": temp.path().join("does-not-exist").to_string_lossy(),
        }),
        Vec::new(),
    );
    seed_loro_session_and_config(&hub, &ws, mid, "sess-ambig", json!(null), Vec::new());
    seed_loro_session_and_config(&hub, &ws2, mid, "sess-ambig", json!(null), Vec::new());

    let acp_state = Arc::new(ScriptedWorkdirAcpState::default());
    let term_sink = Arc::new(RecordingTerminalSink::default());
    let runtime = build_real_loro_runtime(
        &hub,
        &data_dir,
        &fake_home,
        &repos_root,
        mid,
        Arc::clone(&acp_state),
        term_sink,
    );
    runtime.notify_data_plane_room_changed(&ws2, &DataPlaneRoom::Meta);

    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: "session-sess-non-git-wt".to_string(),
        },
    );
    assert_eq!(
        wait_for_roost_turn_settled(&hub, &ws, "sess-non-git-wt", "t-ng").await,
        "failed"
    );
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: "session-sess-bad-branch".to_string(),
        },
    );
    assert_eq!(
        wait_for_roost_turn_settled(&hub, &ws, "sess-bad-branch", "t-bb").await,
        "failed"
    );
    assert!(
        acp_state.spawn_cwds.lock().expect("cwds").is_empty(),
        "ACP must never be launched when workdir fails closed"
    );

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let cases = [
        ("sess-does-not-exist", ErrorCode::SessionNotFound),
        ("sess-deleted", ErrorCode::SessionDeleted),
        ("sess-archived", ErrorCode::SessionArchived),
        ("sess-foreign", ErrorCode::MachineIdMismatch),
        ("sess-cyc-a", ErrorCode::SessionParentCycle),
        ("sess-non-git-wt", ErrorCode::WorkdirUnavailable),
        ("sess-bad-branch", ErrorCode::WorkdirUnavailable),
        ("sess-missing-dir", ErrorCode::WorkdirUnavailable),
        ("sess-ambig", ErrorCode::SessionAmbiguous),
    ];
    for (sid, expected_code) in cases {
        let err = runtime
            .execute_async(
                &caller,
                AppCommand::TerminalOpen {
                    session_id: SessionId(sid.to_string()),
                    cols: 80,
                    rows: 24,
                },
            )
            .await
            .expect_err(&format!("TerminalOpen for {sid} must fail closed"));
        assert_eq!(
            err.code(),
            expected_code,
            "session '{sid}' expected {expected_code:?}, got {:?} ({})",
            err.code(),
            err.message()
        );
    }

    runtime.shutdown().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_ts_local_hash_worktree_and_parent_session_reentry() {
    let temp = tempfile::tempdir().expect("tempdir");
    let fake_home = temp.path().join("home");
    let data_dir = temp.path().join("data");
    let repos_root = temp.path().join("repos");
    let repo_root = temp.path().join("ts-repo");
    std::fs::create_dir_all(&fake_home).expect("home");
    std::fs::create_dir_all(&data_dir).expect("data");
    init_git_repo_on_main(&repo_root);

    let canonical_repo = std::fs::canonicalize(&repo_root).expect("canonicalize repo");
    let raw_str = canonical_repo.to_string_lossy().to_string();
    let hash_hex = hex::encode(Sha256::digest(raw_str.trim_end_matches('/').as_bytes()));
    let ts_repo_key = format!("local---{}", &hash_hex[..12]);
    let parent_sid = "sess-ts-parent";
    let ts_worktree = repos_root
        .join(&ts_repo_key)
        .join("worktrees")
        .join(parent_sid);
    std::fs::create_dir_all(ts_worktree.parent().expect("parent")).expect("mk parent");
    run_git(
        &repo_root,
        &[
            "worktree",
            "add",
            "-b",
            "session/sess-ts-parent",
            ts_worktree.to_string_lossy().as_ref(),
            "main",
        ],
    );

    let mid = "m-ts-reentry";
    let hub =
        LoroEngineHub::open_dir(data_dir.join("engine"), MachineId(mid.to_string())).expect("hub");
    let project_store = FlockProjectStore::local(Arc::clone(&hub));
    let project = project_store
        .register_project("ts-proj", &repo_root)
        .expect("reg");

    let ws = WorkspaceId("local".to_string());
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        parent_sid,
        json!({
            "kind": "local",
            "localProjectId": project.project_id.0,
            "useWorktree": true,
            "branch": "main",
        }),
        Vec::new(),
    );
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        "sess-child-1",
        json!(null),
        vec![("parentSessionId", json!(parent_sid))],
    );
    hub.roost_upsert_raw_entry(
        &ws,
        parent_sid,
        &json!({ "id": "t-ts-1", "role": "user", "status": "pending", "items": [{ "type": "text", "text": "ts worktree" }] }),
    )
    .expect("seed turn");

    let acp_state = Arc::new(ScriptedWorkdirAcpState::default());
    let term_sink = Arc::new(RecordingTerminalSink::default());
    let runtime = build_real_loro_runtime(
        &hub,
        &data_dir,
        &fake_home,
        &repos_root,
        mid,
        Arc::clone(&acp_state),
        term_sink,
    );
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{parent_sid}"),
        },
    );
    assert_eq!(
        wait_for_roost_turn_settled(&hub, &ws, parent_sid, "t-ts-1").await,
        "handled"
    );

    let ts_wt_canon = std::fs::canonicalize(&ts_worktree).expect("canon ts wt");
    assert_eq!(acp_state.child_pwds.lock().expect("pwds")[0], ts_wt_canon);

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let AppResponse::TerminalOpened(opened_child) = runtime
        .execute_async(
            &caller,
            AppCommand::TerminalOpen {
                session_id: SessionId("sess-child-1".to_string()),
                cols: 80,
                rows: 24,
            },
        )
        .await
        .expect("child terminal inherits parent TS worktree")
    else {
        panic!("expected TerminalOpened");
    };
    assert_eq!(
        std::fs::canonicalize(&opened_child.cwd).expect("canon child opened"),
        ts_wt_canon
    );

    runtime.shutdown().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_worktree_stdio_acp_sends_worktree_in_session_new_cwd_and_subprocess_cwd() {
    struct CustomScriptArtifacts {
        command: PathBuf,
        args: Vec<String>,
    }
    impl ArtifactRegistryPort for CustomScriptArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &ManagedArtifactSource::Disabled
        }
        fn ensure_installed(&self, _name: &str, _version: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::new(PortErrorKind::Unavailable, "test noop"))
        }
        fn resolve_acp_launch_spec(
            &self,
            config: &lody_ports::AgentConfigRecord,
            cwd: &Path,
            mcp_mounts: Vec<lody_ports::McpServerMount>,
        ) -> PortResult<AcpSpawnSpec> {
            Ok(AcpSpawnSpec {
                adapter_id: config.id.clone(),
                command: self.command.clone(),
                args: self.args.clone(),
                cwd: cwd.to_path_buf(),
                env: config.env.clone(),
                mcp_mounts,
                resume_session_id: None,
            })
        }
    }

    let temp = tempfile::tempdir().expect("tempdir");
    let fake_home = temp.path().join("home");
    let data_dir = temp.path().join("data");
    let repos_root = temp.path().join("repos");
    let repo_root = temp.path().join("stdio-repo");
    let log_path = temp.path().join("acp-wire-log.jsonl");
    let script_path = temp.path().join("mock-acp.mjs");
    std::fs::create_dir_all(&fake_home).expect("home");
    std::fs::create_dir_all(&data_dir).expect("data");
    init_git_repo_on_main(&repo_root);

    std::fs::write(
        &script_path,
        r#"import fs from "node:fs";
import readline from "node:readline";
const logPath = process.argv[2];
fs.appendFileSync(logPath, JSON.stringify({ event: "process_cwd", cwd: fs.realpathSync(process.cwd()) }) + "\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({ event: "rpc", msg }) + "\n");
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-stdio-1" } }) + "\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-stdio-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-stdio" } } } }) + "\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\n");
  }
});
"#,
    )
    .expect("write mock acp script");

    let mid = "m-stdio-acp";
    let hub =
        LoroEngineHub::open_dir(data_dir.join("engine"), MachineId(mid.to_string())).expect("hub");
    let project_store = FlockProjectStore::local(Arc::clone(&hub));
    let project = project_store
        .register_project("stdio-repo", &repo_root)
        .expect("register project");

    let ws = WorkspaceId("local".to_string());
    let sid = "sess-stdio-wt-1";
    seed_loro_session_and_config(
        &hub,
        &ws,
        mid,
        sid,
        json!({
            "kind": "local",
            "localProjectId": project.project_id.0,
            "useWorktree": true,
            "branch": "main",
        }),
        Vec::new(),
    );
    hub.roost_upsert_raw_entry(
        &ws,
        sid,
        &json!({ "id": "t-stdio-1", "role": "user", "status": "pending", "items": [{ "type": "text", "text": "hello stdio acp" }] }),
    )
    .expect("turn");

    let term_sink = Arc::new(RecordingTerminalSink::default());
    let pty = PortablePtyManager::new();
    pty.register_sink(1, term_sink);
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: MachineId(mid.to_string()),
            identity: Arc::new(StaticMachineIdentity(MachineId(mid.to_string()))),
            default_cwd: fake_home.clone(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(lody_engine::RoostHistoryStore::new(Arc::clone(&hub))),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(FlockProjectStore::local(Arc::clone(&hub))),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(CustomScriptArtifacts {
                command: PathBuf::from("node"),
                args: vec![
                    script_path.to_string_lossy().into_owned(),
                    log_path.to_string_lossy().into_owned(),
                ],
            }),
            acp: Arc::new(lody_agent::StdioAcpLauncher::new(2)),
            pty: Arc::new(pty),
            worktree: Arc::new(GitWorktreeManager::new(&repos_root)),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(40),
    )
    .with_data_dir(data_dir.clone())
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );
    assert_eq!(
        wait_for_roost_turn_settled(&hub, &ws, sid, "t-stdio-1").await,
        "handled"
    );

    let wt_mgr = GitWorktreeManager::new(&repos_root);
    let expected_wt = wt_mgr
        .resolve_session_worktree_path(&project.project_id.0, &SessionId(sid.to_string()))
        .expect("wt path");
    let expected_wt_canon = std::fs::canonicalize(&expected_wt).expect("canon wt");

    let raw_log = std::fs::read_to_string(&log_path).expect("read mock acp wire log");
    let events: Vec<Value> = raw_log
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();
    let proc_cwd = events
        .iter()
        .find(|v| v.get("event").and_then(Value::as_str) == Some("process_cwd"))
        .and_then(|v| v.get("cwd").and_then(Value::as_str))
        .expect("process_cwd recorded");
    assert_eq!(
        std::fs::canonicalize(proc_cwd).expect("canon proc cwd"),
        expected_wt_canon,
        "spawned ACP subprocess process.cwd() must be in worktree"
    );
    let session_new_cwd = events
        .iter()
        .filter(|v| v.get("event").and_then(Value::as_str) == Some("rpc"))
        .find(|v| v.pointer("/msg/method").and_then(Value::as_str) == Some("session/new"))
        .and_then(|v| v.pointer("/msg/params/cwd").and_then(Value::as_str))
        .expect("ACP session/new.params.cwd recorded");
    assert_eq!(
        std::fs::canonicalize(session_new_cwd).expect("canon session/new cwd"),
        expected_wt_canon,
        "ACP session/new.params.cwd must be in worktree"
    );

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let AppResponse::TerminalOpened(opened) = runtime
        .execute_async(
            &caller,
            AppCommand::TerminalOpen {
                session_id: SessionId(sid.to_string()),
                cols: 80,
                rows: 24,
            },
        )
        .await
        .expect("open terminal for stdio acp session")
    else {
        panic!("expected TerminalOpened");
    };
    assert_eq!(
        std::fs::canonicalize(&opened.cwd).expect("canon opened"),
        expected_wt_canon
    );

    runtime.shutdown().await;
}
