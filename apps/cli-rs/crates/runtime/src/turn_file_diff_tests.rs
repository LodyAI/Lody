use crate::loro_session_runner::LoroSessionRunner;
use crate::session_history_sink::{LoroHistorySink, SessionHistorySink};
use crate::test_support::{
    NoopAcp, NoopArtifacts, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
};
use crate::{DaemonDependencies, SystemClock, SystemIdGenerator};
use lody_engine::LoroEngineHub;
use lody_kernel::{
    FinalizationContext, FrozenTurnInvocation, Generation, KernelEvent, SessionPhase, TurnOutcome,
    TurnSourceKind, TurnTerminalReason, WarmAgentHandle,
};
use lody_ports::{
    DataPlaneSyncPort, DiffStorePort, EnginePort, LoroSessionDocMutation, MachineId,
    ManagedArtifactSource, SessionId, StaticMachineIdentity, StorageLeaseMode, TurnDiffRoot,
    TurnId, UnavailableAutomationSandbox, UnavailableAutomationStore, UnavailablePrPollerStore,
    UnavailableScheduleLedger, UnavailableScheduleRepo, WorkspaceId,
};
use lody_worktree::LocalTurnDiffStore;
use parking_lot::RwLock;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

fn run_git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Test User")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test User")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("git command should run");
    assert!(status.success(), "git {args:?} failed");
}

fn init_test_repo(dir: &Path) {
    run_git(dir, &["init", "-b", "main"]);
    fs::write(dir.join("edited.txt"), "line1\nline2\n").expect("write edited");
    fs::write(dir.join("deleted.txt"), "bye1\nbye2\n").expect("write deleted");
    fs::write(dir.join("old_name.txt"), "moved\n").expect("write old_name");
    run_git(dir, &["add", "."]);
    run_git(dir, &["commit", "-m", "initial"]);
}

fn make_runner(
    data_dir: &Path,
    hub: Arc<LoroEngineHub>,
    diff_store: Arc<LocalTurnDiffStore>,
) -> LoroSessionRunner {
    let mid = MachineId("m-diff-test".to_string());
    let deps = Arc::new(DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid)),
        default_cwd: data_dir.to_path_buf(),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine: Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub)))
            as Arc<dyn EnginePort>,
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
        diff_store: diff_store as Arc<dyn DiffStorePort>,
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(SystemClock::new()),
        ids: Arc::new(SystemIdGenerator::new()),
    });
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        deps.machine_id.0.clone(),
        data_dir.to_path_buf(),
        Arc::clone(&deps.clock),
        Arc::clone(&deps.ids),
    ));
    LoroSessionRunner::new(
        deps,
        Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_secs(5),
        Duration::from_secs(60),
        Duration::from_secs(5),
    )
    .with_data_dir(Some(data_dir.to_path_buf()))
}

async fn prepare_settling_slot(
    runner: &LoroSessionRunner,
    hub: &Arc<LoroEngineHub>,
    ws: &WorkspaceId,
    sid: &str,
    turn_id: &str,
    assistant_id: &str,
    is_roost: bool,
) -> (
    Arc<parking_lot::Mutex<crate::kernel_action_exec::SessionSlot>>,
    LoroHistorySink,
) {
    lody_engine::RepoEngineClient::new(Arc::clone(hub))
        .upsert_session_meta(&lody_ports::SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: SessionId(sid.to_string()),
            root_session_id: SessionId(sid.to_string()),
            owner_user_id: lody_ports::UserId("u-host".to_string()),
            owner_machine_id: MachineId("m-diff-test".to_string()),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: Some(sid.to_string()),
            status: lody_ports::SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .expect("upsert session meta");
    let mut meta = BTreeMap::new();
    meta.insert("machineId".to_string(), json!("m-diff-test"));
    if is_roost {
        meta.insert("historyBackend".to_string(), json!("roost"));
    }
    hub.update_loro_session_meta_fields(ws, sid, &meta)
        .expect("write meta");

    let sink = runner.history_sink_for(ws, sid, is_roost);
    sink.mark_turn_processing(turn_id, assistant_id, 1000, "2026-01-01T00:00:00Z", None)
        .await;
    sink.append_assistant_text(turn_id, assistant_id, "Done editing.")
        .await;

    drop(
        runner
            .handle_kernel_event(
                ws,
                sid,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: turn_id.to_string(),
                        requester_user_id: "u-host".to_string(),
                        prompt_text: "edit files".to_string(),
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
                ws,
                sid,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: "w-1".to_string(),
                        adapter_id: "codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        owner_user_id: "u-host".to_string(),
                        advertises_session_activity: false,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                ws,
                sid,
                KernelEvent::AgentPromptFinished {
                    generation: Generation(1),
                },
            )
            .await,
    );

    let slot = {
        let slots = runner.slots.lock();
        Arc::clone(
            slots
                .get(&(ws.0.clone(), sid.to_string()))
                .expect("runner slot exists"),
        )
    };
    (slot, sink)
}

fn read_assistant_entry(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    assistant_id: &str,
    is_roost: bool,
) -> Value {
    if is_roost {
        hub.roost_read_raw_entries(ws, sid)
            .expect("read roost entries")
            .into_iter()
            .find(|e| e.get("id").and_then(Value::as_str) == Some(assistant_id))
            .expect("roost assistant entry exists")
    } else {
        hub.read_loro_session_history_entry(ws, sid, assistant_id)
            .expect("read entry")
            .expect("assistant entry exists")
    }
}

fn file_diff_map(entry: &Value) -> BTreeMap<String, (u64, u64)> {
    let mut out = BTreeMap::new();
    if let Some(arr) = entry.get("fileDiff").and_then(Value::as_array) {
        for item in arr {
            let path = item["filePath"].as_str().expect("filePath").to_string();
            let add = item["add"].as_u64().expect("add");
            let del = item["del"].as_u64().expect("del");
            out.insert(path, (add, del));
        }
    }
    out
}

fn completed_ctx(is_encrypted_workspace: bool) -> FinalizationContext {
    FinalizationContext {
        has_visible_output: true,
        prompt_started: true,
        has_pending_permissions: false,
        has_native_background_work: false,
        has_worktree_or_project: true,
        is_delegated_child: false,
        is_encrypted_workspace,
        cancel_outcome_already_persisted: false,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settling_records_file_diff_on_assistant_message_and_preserves_items_container() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).expect("create repo");
    init_test_repo(&repo);

    // Edit, add, delete, and rename (uncommitted).
    fs::write(repo.join("edited.txt"), "line1\nline2_mod\nline3\n").expect("edit");
    fs::write(repo.join("added.txt"), "new1\nnew2\n").expect("add");
    fs::remove_file(repo.join("deleted.txt")).expect("delete");
    run_git(&repo, &["mv", "old_name.txt", "new_name.txt"]);

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-plain".into());
    let sid = "s-plain";
    let tid = "t-1";
    let aid = "assistant-t-1";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;

    runner
        .run_settling(
            &ws,
            sid,
            tid,
            aid,
            Generation(1),
            TurnTerminalReason::Completed,
            TurnOutcome::Completed,
            completed_ctx(false),
            None,
            Some(repo),
            &slot,
            &sink,
            true,
        )
        .await;

    assert!(matches!(slot.lock().state.phase, SessionPhase::Idle { .. }));

    // Append more streaming text afterwards to verify `items` kept its LoroText container.
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: aid.to_string(),
            text: " Verified.".to_string(),
        },
    )
    .expect("append text after fileDiff");

    let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
    let diffs = file_diff_map(&entry);
    assert_eq!(diffs.get("edited.txt"), Some(&(2, 1)));
    assert_eq!(diffs.get("added.txt"), Some(&(2, 0)));
    assert_eq!(diffs.get("deleted.txt"), Some(&(0, 2)));
    assert_eq!(diffs.get("old_name.txt"), Some(&(0, 1)));
    assert_eq!(diffs.get("new_name.txt"), Some(&(1, 0)));

    assert_eq!(
        entry["items"][0]["text"].as_str(),
        Some("Done editing. Verified.")
    );

    // UI's onFileDiffClick passes message.id (assistant_id), so diff store must be keyed by assistant_id.
    let stored = diff_store
        .read_turn_diff(&ws, &SessionId(sid.into()), &TurnId(aid.into()), 10_000)
        .expect("read diff store");
    assert!(
        stored.is_some(),
        "diff store must index turn snapshot under assistant_id so UI clicks open it"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settling_records_committed_changes_and_skips_pre_turn_dirty_file() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).expect("create repo");
    init_test_repo(&repo);
    // Pre-existing uncommitted edit unrelated to this turn.
    fs::write(repo.join("unrelated_dirty.txt"), "already here\n").expect("write dirty");

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-committed".into());
    let sid = "s-committed";
    let tid = "t-commit-1";
    let aid = "assistant-t-commit-1";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    let baseline = diff_store.capture_turn_baseline(&[TurnDiffRoot {
        root_id: "main".to_string(),
        path: repo.clone(),
    }]);
    slot.lock().turn_diff_baseline = Some(baseline);

    // Agent edits, adds, deletes, renames, and commits everything during the turn.
    fs::write(repo.join("edited.txt"), "line1\nline2_committed\n").expect("edit");
    fs::write(repo.join("committed_new.txt"), "hello\n").expect("new");
    fs::remove_file(repo.join("deleted.txt")).expect("delete");
    run_git(&repo, &["mv", "old_name.txt", "renamed_committed.txt"]);
    run_git(
        &repo,
        &[
            "add",
            "edited.txt",
            "committed_new.txt",
            "deleted.txt",
            "renamed_committed.txt",
        ],
    );
    run_git(&repo, &["commit", "-m", "agent commit"]);

    runner
        .run_settling(
            &ws,
            sid,
            tid,
            aid,
            Generation(1),
            TurnTerminalReason::Completed,
            TurnOutcome::Completed,
            completed_ctx(false),
            None,
            Some(repo),
            &slot,
            &sink,
            true,
        )
        .await;

    let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
    let diffs = file_diff_map(&entry);
    assert_eq!(diffs.get("edited.txt"), Some(&(1, 1)));
    assert_eq!(diffs.get("committed_new.txt"), Some(&(1, 0)));
    assert_eq!(diffs.get("deleted.txt"), Some(&(0, 2)));
    assert_eq!(diffs.get("old_name.txt"), Some(&(0, 1)));
    assert_eq!(diffs.get("renamed_committed.txt"), Some(&(1, 0)));
    assert!(
        !diffs.contains_key("unrelated_dirty.txt"),
        "pre-turn dirty file untouched during turn must not appear in fileDiff"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settling_records_initial_commit_from_unborn_branch() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().join("unborn");
    fs::create_dir_all(&repo).expect("create unborn");
    run_git(&repo, &["init", "-b", "main"]);

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-unborn".into());
    let sid = "s-unborn";
    let tid = "t-unborn-1";
    let aid = "assistant-t-unborn-1";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    slot.lock().turn_diff_baseline = Some(diff_store.capture_turn_baseline(&[TurnDiffRoot {
        root_id: "main".to_string(),
        path: repo.clone(),
    }]));

    fs::write(repo.join("first.txt"), "one\ntwo\n").expect("write first");
    run_git(&repo, &["add", "first.txt"]);
    run_git(&repo, &["commit", "-m", "root commit"]);

    runner
        .run_settling(
            &ws,
            sid,
            tid,
            aid,
            Generation(1),
            TurnTerminalReason::Completed,
            TurnOutcome::Completed,
            completed_ctx(false),
            None,
            Some(repo),
            &slot,
            &sink,
            true,
        )
        .await;

    let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
    assert_eq!(file_diff_map(&entry).get("first.txt"), Some(&(2, 0)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settling_records_multi_repo_project_run_paths_matching_ts_wire_format() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws-multi".into());
    let sid = "s-multi";
    let tid = "t-multi-1";
    let aid = "assistant-t-multi-1";

    let group_root = tmp.path().join("repos/grp/worktrees").join(sid);
    let api_dir = group_root.join("api");
    let web_dir = group_root.join("web");
    let link_dir = group_root.join("docs-link");
    for d in [&api_dir, &web_dir, &link_dir] {
        fs::create_dir_all(d).expect("create member dir");
        init_test_repo(d);
    }

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    hub.update_loro_session_meta_fields(
        &ws,
        sid,
        &BTreeMap::from([(
            "projectRun".to_string(),
            json!({
                "root": "grp",
                "members": {
                    "api": { "path": "api", "access": "writable" },
                    "web": { "path": "web", "access": "writable" },
                    "docs": { "path": "docs-link", "access": "additional" }
                }
            }),
        )]),
    )
    .expect("set projectRun meta");

    let (roots, is_project_run) = crate::turn_file_diff::resolve_turn_diff_roots(
        hub.as_ref(),
        "m-diff-test",
        Some(tmp.path()),
        &ws,
        sid,
        &group_root,
    );
    assert!(is_project_run);
    assert_eq!(roots.len(), 2, "additional member must be excluded");
    slot.lock().turn_diff_baseline = Some(diff_store.capture_turn_baseline(&roots));

    fs::write(api_dir.join("edited.txt"), "line1\napi_mod\n").expect("edit api");
    fs::write(web_dir.join("added.txt"), "web\n").expect("add web");
    fs::write(link_dir.join("ignored.txt"), "nope\n").expect("add link");

    runner
        .run_settling(
            &ws,
            sid,
            tid,
            aid,
            Generation(1),
            TurnTerminalReason::Completed,
            TurnOutcome::Completed,
            completed_ctx(false),
            None,
            Some(group_root),
            &slot,
            &sink,
            true,
        )
        .await;

    let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
    let diffs = file_diff_map(&entry);
    assert_eq!(
        diffs.get("\0lody-root:member:api/edited.txt"),
        Some(&(1, 1))
    );
    assert_eq!(diffs.get("\0lody-root:member:web/added.txt"), Some(&(1, 0)));
    assert!(!diffs.contains_key("\0lody-root:member:docs/ignored.txt"));

    let stored = diff_store
        .read_turn_diff(&ws, &SessionId(sid.into()), &TurnId(aid.into()), 10_000)
        .expect("read diff store")
        .expect("stored multi-repo diff");
    let stored_paths: Vec<&str> = stored
        .files
        .iter()
        .map(|f| f.relative_path.as_str())
        .collect();
    assert!(stored_paths.contains(&"/lody-roots/member:api/edited.txt"));
    assert!(stored_paths.contains(&"/lody-roots/member:web/added.txt"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settling_records_file_diff_in_encrypted_roost_workspace() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).expect("create repo");
    init_test_repo(&repo);
    fs::write(repo.join("edited.txt"), "line1\nline2_mod\n").expect("edit");

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-roost".into());
    let sid = "s-roost";
    let tid = "t-roost-1";
    let aid = "assistant-t-roost-1";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, true).await;

    runner
        .run_settling(
            &ws,
            sid,
            tid,
            aid,
            Generation(1),
            TurnTerminalReason::Completed,
            TurnOutcome::Completed,
            completed_ctx(true),
            None,
            Some(repo),
            &slot,
            &sink,
            true,
        )
        .await;

    let entry = read_assistant_entry(&hub, &ws, sid, aid, true);
    let diffs = file_diff_map(&entry);
    assert_eq!(diffs.get("edited.txt"), Some(&(1, 1)));
    assert_eq!(entry["items"][0]["text"].as_str(), Some("Done editing."));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settling_leaves_file_diff_empty_on_clean_repo_and_survives_git_error() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let clean_repo = tmp.path().join("clean");
    fs::create_dir_all(&clean_repo).expect("create clean");
    init_test_repo(&clean_repo);

    let broken_repo = tmp.path().join("broken");
    fs::create_dir_all(&broken_repo).expect("create broken");
    fs::write(broken_repo.join(".git"), "gitdir: /nonexistent/corrupt\n").expect("corrupt .git");
    fs::write(broken_repo.join("keep.txt"), "existing\n").expect("write existing");

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-edge".into());

    for (sid, tid, aid, dir) in [
        ("s-clean", "t-clean", "assistant-t-clean", clean_repo),
        ("s-broken", "t-broken", "assistant-t-broken", broken_repo),
    ] {
        let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
        slot.lock().turn_diff_baseline = Some(diff_store.capture_turn_baseline(&[TurnDiffRoot {
            root_id: "main".to_string(),
            path: dir.clone(),
        }]));
        runner
            .run_settling(
                &ws,
                sid,
                tid,
                aid,
                Generation(1),
                TurnTerminalReason::Completed,
                TurnOutcome::Completed,
                completed_ctx(false),
                None,
                Some(dir),
                &slot,
                &sink,
                true,
            )
            .await;

        assert!(matches!(slot.lock().state.phase, SessionPhase::Idle { .. }));
        let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
        assert!(
            file_diff_map(&entry).is_empty(),
            "expected empty fileDiff for {sid}"
        );
        assert!(
            diff_store
                .read_turn_diff(&ws, &SessionId(sid.into()), &TurnId(aid.into()), 10_000)
                .expect("read diff store")
                .is_none(),
            "expected no diff-store entry for {sid}"
        );
    }
}
