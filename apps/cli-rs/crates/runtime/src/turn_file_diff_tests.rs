use crate::kernel_action_exec::{SessionSlot, translate_running_acp_event};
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
    AcpInboundEvent, DataPlaneSyncPort, DiffStorePort, EnginePort, LoroSessionDocMutation,
    MachineId, ManagedArtifactSource, SessionId, StaticMachineIdentity, StorageLeaseMode,
    TurnDiffBaseline, TurnDiffRoot, TurnId, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailablePrPollerStore, UnavailableScheduleLedger,
    UnavailableScheduleRepo, WorkspaceId,
};
use lody_worktree::LocalTurnDiffStore;
use parking_lot::{Mutex, RwLock};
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

fn set_ready_baseline(slot: &Arc<Mutex<SessionSlot>>, baseline: TurnDiffBaseline) {
    let (tx, rx) = tokio::sync::oneshot::channel();
    tx.send((baseline, false)).expect("send baseline");
    slot.lock().turn_diff_baseline_rx = Some(rx);
}

#[allow(clippy::too_many_arguments)]
fn emit_tool_detail(
    slot: &Arc<Mutex<SessionSlot>>,
    ws: &WorkspaceId,
    sid: &str,
    tool_call_id: &str,
    status: &str,
    kind: Option<&str>,
    raw_input: Option<Value>,
    raw_output: Option<Value>,
    content: Option<Value>,
) {
    let _step = translate_running_acp_event(
        AcpInboundEvent::ToolCallDetail {
            tool_call_id: tool_call_id.to_string(),
            title: Some("Edit".to_string()),
            status: status.to_string(),
            kind: kind.map(ToOwned::to_owned),
            raw_input,
            raw_output,
            content,
            meta: None,
            locations: Vec::new(),
            tool_name: None,
        },
        slot,
        Generation(1),
        false,
        &ws.0,
        sid,
        1_000,
    );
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
) -> (Arc<Mutex<SessionSlot>>, LoroHistorySink) {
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
    hub: &Arc<LoroEngineHub>,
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
async fn agent_edits_one_file_and_moves_head_only_edited_file_is_listed() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).expect("create repo");
    init_test_repo(&repo);

    // Create a second branch commit touching an unrelated file (simulating git pull/checkout).
    run_git(&repo, &["checkout", "-b", "other"]);
    fs::write(repo.join("other_head.txt"), "from another commit\nline2\n").expect("write other");
    run_git(&repo, &["add", "other_head.txt"]);
    run_git(&repo, &["commit", "-m", "other commit"]);
    run_git(&repo, &["checkout", "main"]);

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-head".into());
    let sid = "s-head";
    let tid = "t-head-1";
    let aid = "assistant-t-head-1";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    let baseline = diff_store.capture_turn_baseline(&[TurnDiffRoot {
        root_id: "main".to_string(),
        path: repo.clone(),
    }]);
    set_ready_baseline(&slot, baseline);

    // Agent moves HEAD to `other` (touching other_head.txt) AND reports editing only edited.txt.
    run_git(&repo, &["checkout", "other"]);
    fs::write(repo.join("edited.txt"), "line1\nline2_agent\n").expect("edit");
    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-edit",
        "completed",
        Some("edit"),
        Some(json!({
            "path": repo.join("edited.txt"),
            "old_string": "line2",
            "new_string": "line2_agent",
        })),
        None,
        None,
    );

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
    assert_eq!(diffs.len(), 1, "only reported file must appear: {diffs:?}");
    assert_eq!(diffs.get("edited.txt"), Some(&(1, 1)));
    assert!(
        !diffs.contains_key("other_head.txt"),
        "file from moved HEAD commit must not appear"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unreported_disk_change_during_turn_is_not_listed() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).expect("create repo");
    init_test_repo(&repo);

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-unreported".into());
    let sid = "s-unreported";
    let tid = "t-unrep-1";
    let aid = "assistant-t-unrep-1";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    let baseline = diff_store.capture_turn_baseline(&[TurnDiffRoot {
        root_id: "main".to_string(),
        path: repo.clone(),
    }]);
    set_ready_baseline(&slot, baseline);

    // User or sibling session edits disk during the turn without any Agent tool report.
    fs::write(repo.join("edited.txt"), "external user edit\n").expect("external edit");
    fs::write(repo.join("external_new.txt"), "from user\n").expect("external add");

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
    assert!(
        file_diff_map(&entry).is_empty(),
        "unreported disk edits must not produce fileDiff"
    );
    assert!(
        diff_store
            .read_turn_diff(&ws, &SessionId(sid.into()), &TurnId(aid.into()), 10_000)
            .expect("read store")
            .is_none(),
        "no diff-store entry should be written without reported paths"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn non_git_folder_records_single_edited_file_with_exact_counts() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let plain_dir = tmp.path().join("plain-folder");
    fs::create_dir_all(&plain_dir).expect("create plain folder");
    let file_path = plain_dir.join("notes.txt");
    fs::write(&file_path, "alpha\nbeta\ngamma\n").expect("write final");

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-nongit".into());
    let sid = "s-nongit";
    let tid = "t-ng-1";
    let aid = "assistant-t-ng-1";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    let baseline = diff_store.capture_turn_baseline(&[TurnDiffRoot {
        root_id: "main".to_string(),
        path: plain_dir.clone(),
    }]);
    set_ready_baseline(&slot, baseline);

    // Agent replaced "old_beta" with "beta\ngamma" via an edit tool (no .git repo).
    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-ng",
        "completed",
        Some("edit"),
        Some(json!({
            "path": file_path,
            "old_string": "old_beta",
            "new_string": "beta\ngamma",
        })),
        None,
        None,
    );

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
            Some(plain_dir),
            &slot,
            &sink,
            true,
        )
        .await;

    let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
    let diffs = file_diff_map(&entry);
    assert_eq!(diffs.get("notes.txt"), Some(&(2, 1)));
    assert!(
        diff_store
            .read_turn_diff(&ws, &SessionId(sid.into()), &TurnId(aid.into()), 10_000)
            .expect("read store")
            .is_some()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settling_records_reported_edits_adds_deletes_renames_and_preserves_items() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).expect("create repo");
    init_test_repo(&repo);

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-plain".into());
    let sid = "s-plain";
    let tid = "t-1";
    let aid = "assistant-t-1";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    let baseline = diff_store.capture_turn_baseline(&[TurnDiffRoot {
        root_id: "main".to_string(),
        path: repo.clone(),
    }]);
    set_ready_baseline(&slot, baseline);

    // Edit, add, delete, and rename (and commit them all inside the same turn).
    fs::write(repo.join("edited.txt"), "line1\nline2_mod\nline3\n").expect("edit");
    fs::write(repo.join("added.txt"), "new1\nnew2\n").expect("add");
    fs::remove_file(repo.join("deleted.txt")).expect("delete");
    run_git(&repo, &["mv", "old_name.txt", "new_name.txt"]);
    run_git(&repo, &["add", "-A"]);
    run_git(&repo, &["commit", "-m", "agent commit"]);

    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-patch",
        "completed",
        Some("edit"),
        None,
        Some(json!({
            "changes": {
                "edited.txt": { "type": "update" },
                "added.txt": { "type": "add" },
                "deleted.txt": { "type": "delete" },
                "old_name.txt": { "type": "update", "move_path": "new_name.txt" },
                "/etc/passwd": { "type": "update" },
            }
        })),
        None,
    );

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
    assert!(!diffs.contains_key("/etc/passwd"));
    assert_eq!(
        entry["items"][0]["text"].as_str(),
        Some("Done editing. Verified.")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settling_records_multi_repo_project_run_and_drops_outside_roots() {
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
    set_ready_baseline(&slot, diff_store.capture_turn_baseline(&roots));

    fs::write(api_dir.join("edited.txt"), "line1\napi_mod\n").expect("edit api");
    fs::write(web_dir.join("added.txt"), "web\n").expect("add web");
    fs::write(link_dir.join("ignored.txt"), "nope\n").expect("add link");

    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-multi",
        "completed",
        Some("edit"),
        None,
        None,
        Some(json!([
            {
                "type": "diff",
                "path": api_dir.join("edited.txt"),
                "oldText": "line1\nline2\n",
                "newText": "line1\napi_mod\n",
            },
            {
                "type": "diff",
                "path": web_dir.join("added.txt"),
                "oldText": null,
                "newText": "web\n",
            },
            {
                "type": "diff",
                "path": link_dir.join("ignored.txt"),
                "oldText": null,
                "newText": "nope\n",
            }
        ])),
    );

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
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settling_records_file_diff_in_encrypted_roost_workspace_and_write_evidence() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let plain_dir = tmp.path().join("plain-roost");
    fs::create_dir_all(&plain_dir).expect("create plain");
    fs::write(plain_dir.join("written.txt"), "new1\nnew2\n").expect("write");

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-roost".into());
    let sid = "s-roost";
    let tid = "t-roost-1";
    let aid = "assistant-t-roost-1";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, true).await;
    slot.lock().turn_file_evidence.record_write_text_file(
        plain_dir.join("written.txt").to_string_lossy().to_string(),
        Some("old1\n".to_string()),
        "new1\nnew2\n".to_string(),
    );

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
            Some(plain_dir),
            &slot,
            &sink,
            true,
        )
        .await;

    let entry = read_assistant_entry(&hub, &ws, sid, aid, true);
    let diffs = file_diff_map(&entry);
    assert_eq!(diffs.get("written.txt"), Some(&(2, 1)));
    assert_eq!(entry["items"][0]["text"].as_str(), Some("Done editing."));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unresolvable_non_git_old_text_skips_file_without_failing_turn() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let plain_dir = tmp.path().join("plain-skip");
    fs::create_dir_all(&plain_dir).expect("create plain");
    fs::write(plain_dir.join("dup.txt"), "same\nsame\n").expect("write dup");

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-skip".into());
    let sid = "s-skip";
    let tid = "t-skip";
    let aid = "assistant-t-skip";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    // Ambiguous replacement ("same" occurs twice) -> old text cannot be established.
    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-ambig",
        "completed",
        Some("edit"),
        Some(json!({
            "path": plain_dir.join("dup.txt"),
            "old_string": "old",
            "new_string": "same",
        })),
        None,
        None,
    );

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
            Some(plain_dir),
            &slot,
            &sink,
            true,
        )
        .await;

    assert!(matches!(slot.lock().state.phase, SessionPhase::Idle { .. }));
    let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
    assert!(file_diff_map(&entry).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plain_folder_repeated_diff_on_in_progress_and_completed_gives_one_file() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let plain_dir = tmp.path().join("plain-dup-diff");
    fs::create_dir_all(&plain_dir).expect("create plain");
    let file_path = plain_dir.join("doc.txt");
    fs::write(&file_path, "line1\nupdated\n").expect("write final");

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-dup-diff".into());
    let sid = "s-dup-diff";
    let tid = "t-dup-diff";
    let aid = "assistant-t-dup-diff";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    let content = json!([{
        "type": "diff",
        "path": file_path,
        "oldText": "line1\norig\n",
        "newText": "line1\nupdated\n",
    }]);
    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-repeat",
        "in_progress",
        Some("edit"),
        None,
        None,
        Some(content.clone()),
    );
    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-repeat",
        "completed",
        Some("edit"),
        None,
        None,
        Some(content),
    );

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
            Some(plain_dir),
            &slot,
            &sink,
            true,
        )
        .await;

    let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
    let diffs = file_diff_map(&entry);
    assert_eq!(diffs.len(), 1, "expected 1 file entry: {diffs:?}");
    assert_eq!(diffs.get("doc.txt"), Some(&(1, 1)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plain_folder_two_different_edits_combine_counts() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let plain_dir = tmp.path().join("plain-two-edits");
    fs::create_dir_all(&plain_dir).expect("create plain");
    let file_path = plain_dir.join("multi.txt");
    fs::write(&file_path, "one\ntwo_v3\nthree_new\nfour\n").expect("write final");

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-two-edits".into());
    let sid = "s-two-edits";
    let tid = "t-two-edits";
    let aid = "assistant-t-two-edits";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    // Edit 1: two -> two_v3
    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-1",
        "completed",
        Some("edit"),
        None,
        None,
        Some(json!([{
            "type": "diff",
            "path": file_path,
            "oldText": "one\ntwo\nthree\nfour\n",
            "newText": "one\ntwo_v3\nthree\nfour\n",
        }])),
    );
    // Edit 2: three -> three_new
    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-2",
        "completed",
        Some("edit"),
        None,
        None,
        Some(json!([{
            "type": "diff",
            "path": file_path,
            "oldText": "one\ntwo_v3\nthree\nfour\n",
            "newText": "one\ntwo_v3\nthree_new\nfour\n",
        }])),
    );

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
            Some(plain_dir),
            &slot,
            &sink,
            true,
        )
        .await;

    let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
    let diffs = file_diff_map(&entry);
    assert_eq!(diffs.get("multi.txt"), Some(&(2, 2)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plain_folder_codex_unified_diff_update_and_delete_give_exact_counts() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let plain_dir = tmp.path().join("plain-codex");
    fs::create_dir_all(&plain_dir).expect("create plain");
    fs::write(plain_dir.join("app.txt"), "alpha\nbeta_new\ndelta\ngamma\n").expect("write app");

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-codex".into());
    let sid = "s-codex";
    let tid = "t-codex";
    let aid = "assistant-t-codex";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    let update_patch = concat!(
        "--- a/app.txt\n",
        "+++ b/app.txt\n",
        "@@ -1,3 +1,4 @@\n",
        " alpha\n",
        "-beta\n",
        "+beta_new\n",
        "+delta\n",
        " gamma\n",
    );
    let delete_patch = concat!(
        "--- a/gone.txt\n",
        "+++ /dev/null\n",
        "@@ -1,2 +0,0 @@\n",
        "-bye1\n",
        "-bye2\n",
    );
    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-codex",
        "completed",
        Some("edit"),
        None,
        Some(json!({
            "changes": {
                "app.txt": { "type": "update", "unified_diff": update_patch },
                "gone.txt": { "type": "delete", "unified_diff": delete_patch },
            }
        })),
        None,
    );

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
            Some(plain_dir),
            &slot,
            &sink,
            true,
        )
        .await;

    let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
    let diffs = file_diff_map(&entry);
    assert_eq!(
        diffs.get("app.txt"),
        Some(&(2, 1)),
        "update counts: {diffs:?}"
    );
    assert_eq!(
        diffs.get("gone.txt"),
        Some(&(0, 2)),
        "delete counts: {diffs:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plain_folder_mismatched_unified_diff_skips_file_without_failing_turn() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let plain_dir = tmp.path().join("plain-mismatch");
    fs::create_dir_all(&plain_dir).expect("create plain");
    fs::write(plain_dir.join("app.txt"), "actual_line\n").expect("write app");

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-mismatch".into());
    let sid = "s-mismatch";
    let tid = "t-mismatch";
    let aid = "assistant-t-mismatch";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    let bad_patch = concat!(
        "--- a/app.txt\n",
        "+++ b/app.txt\n",
        "@@ -1,1 +1,1 @@\n",
        "-old\n",
        "+does_not_match_disk\n",
    );
    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-bad",
        "completed",
        Some("edit"),
        None,
        Some(json!({
            "changes": {
                "app.txt": { "type": "update", "unified_diff": bad_patch },
            }
        })),
        None,
    );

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
            Some(plain_dir),
            &slot,
            &sink,
            true,
        )
        .await;

    assert!(matches!(slot.lock().state.phase, SessionPhase::Idle { .. }));
    let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
    assert!(file_diff_map(&entry).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plain_folder_crlf_unified_diff_update_gives_exact_counts() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let plain_dir = tmp.path().join("plain-crlf");
    fs::create_dir_all(&plain_dir).expect("create plain");
    fs::write(plain_dir.join("win.txt"), "alpha\r\nbeta_new\r\ngamma\r\n").expect("write crlf");

    let hub = LoroEngineHub::in_memory(MachineId("m-diff-test".into()));
    let diff_store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let runner = make_runner(tmp.path(), Arc::clone(&hub), Arc::clone(&diff_store));
    let ws = WorkspaceId("ws-crlf".into());
    let sid = "s-crlf";
    let tid = "t-crlf";
    let aid = "assistant-t-crlf";

    let (slot, sink) = prepare_settling_slot(&runner, &hub, &ws, sid, tid, aid, false).await;
    let crlf_patch = concat!(
        "--- a/win.txt\r\n",
        "+++ b/win.txt\r\n",
        "@@ -1,3 +1,3 @@\r\n",
        " alpha\r\n",
        "-beta\r\n",
        "+beta_new\r\n",
        " gamma\r\n",
    );
    emit_tool_detail(
        &slot,
        &ws,
        sid,
        "tc-crlf",
        "completed",
        Some("edit"),
        None,
        Some(json!({
            "changes": {
                "win.txt": { "type": "update", "unified_diff": crlf_patch },
            }
        })),
        None,
    );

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
            Some(plain_dir),
            &slot,
            &sink,
            true,
        )
        .await;

    let entry = read_assistant_entry(&hub, &ws, sid, aid, false);
    let diffs = file_diff_map(&entry);
    assert_eq!(
        diffs.get("win.txt"),
        Some(&(1, 1)),
        "CRLF unified_diff must keep \\r in hunk lines: {diffs:?}"
    );
}
