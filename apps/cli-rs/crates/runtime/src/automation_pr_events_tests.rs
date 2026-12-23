use crate::test_support::{
    NoopAcp, NoopArtifacts, NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
};
use crate::{DaemonDependencies, DaemonRuntime, PrPollTargetSpec, SystemClock, SystemIdGenerator};
use lody_app::{MachineId, WorkspaceId};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_kernel::pull_request_checkpoint_id;
use lody_ports::{
    AutomationReceiptState, AutomationStorePort, AutomationWorkspaceScope, DataPlaneSyncPort,
    EnginePort, GithubPollError, GithubPollerClientPort, GithubPullRequestSnapshot,
    GithubWorkflowRunsSnapshot, ManagedArtifactSource, SessionId, SessionMetaSnapshot,
    SessionPullRequestLink, SessionRunStatus, StaticMachineIdentity, StorageLeaseMode,
    UnavailableAutomationSandbox, UnavailableScheduleLedger, UnavailableScheduleRepo, UserId,
};
use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout, SqlitePrPollerStore};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

struct StubGithubClient {
    snap: Arc<Mutex<GithubPullRequestSnapshot>>,
}

impl GithubPollerClientPort for StubGithubClient {
    fn fetch_pull_request(
        &self,
        _repo: &str,
        _pr_number: u64,
        _token: Option<&str>,
    ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
        Ok(self.snap.lock().clone())
    }

    fn fetch_workflow_runs(
        &self,
        repository: &str,
        head_sha: &str,
        _token: Option<&str>,
    ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
        Ok(GithubWorkflowRunsSnapshot {
            repository: repository.to_string(),
            head_sha: head_sha.to_string(),
            revision: "wf-empty".to_string(),
            observed_at_ms: 1_000,
            gap: None,
            runs: Vec::new(),
        })
    }
}

fn pr_snapshot(
    url: &str,
    status: &str,
    merged: bool,
    updated_at_ms: i64,
) -> GithubPullRequestSnapshot {
    GithubPullRequestSnapshot {
        url: url.to_string(),
        repository: "org/repo".to_string(),
        pr_number: 42,
        state: status.to_string(),
        draft: false,
        merged,
        head_sha: "b".repeat(40),
        branch: Some("feat/archive".to_string()),
        head_repository: Some("org/repo".to_string()),
        updated_at_ms,
        ci_state: Some("s".to_string()),
        merge_state: Some("c".to_string()),
        queued_for_merge: false,
        merge_queue_failure: None,
    }
}

fn session_snapshot(
    ws: &WorkspaceId,
    sid: &SessionId,
    uid: &UserId,
    mid: &MachineId,
    queued_count: usize,
    prs: Vec<SessionPullRequestLink>,
) -> SessionMetaSnapshot {
    SessionMetaSnapshot {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        root_session_id: sid.clone(),
        owner_user_id: uid.clone(),
        owner_machine_id: mid.clone(),
        deleted: false,
        local_project_id: None,
        base_branch: None,
        title: None,
        status: SessionRunStatus::Idle,
        queue_paused: false,
        queued_count,
        agent_config_id: None,
        agent_config_fingerprint: None,
        latest_user_msg_id: None,
        last_handled_user_msg_id: None,
        linked_pull_requests: prs,
    }
}

fn build_test_runtime(
    temp: &tempfile::TempDir,
    mid: &MachineId,
    engine: Arc<RepoEngineClient>,
    store: Arc<SqliteAutomationStore>,
    pr_store: Arc<SqlitePrPollerStore>,
    gh: Arc<StubGithubClient>,
) -> DaemonRuntime {
    let deps = DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid.clone())),
        default_cwd: temp.path().to_path_buf(),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine,
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: store,
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: pr_store,
        github_poller: gh,
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(SystemClock::new()),
        ids: Arc::new(SystemIdGenerator::new()),
    };
    DaemonRuntime::with_settling_timeout(deps, Duration::from_millis(200))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn archive_after_merge_emits_event_waits_for_contained_group_and_archives_session() {
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_archive_merge".to_string());
    let ws = WorkspaceId("ws_archive_merge".to_string());
    let root = SessionId("root-archive".to_string());
    let child = SessionId("child-archive".to_string());
    let uid = UserId("u_archive_merge".to_string());
    let pr_url = "https://github.com/org/repo/pull/42".to_string();

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    engine
        .upsert_session_meta(&session_snapshot(
            &ws,
            &root,
            &uid,
            &mid,
            0,
            vec![SessionPullRequestLink {
                url: pr_url.clone(),
                status: "open".to_string(),
            }],
        ))
        .unwrap();
    engine
        .upsert_session_meta(&session_snapshot(&ws, &child, &uid, &mid, 1, Vec::new()))
        .unwrap();
    let mut parent_patch = BTreeMap::new();
    parent_patch.insert("parentSessionId".to_string(), json!(root.0));
    DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &child.0, &parent_patch)
        .unwrap();

    let layout = SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone());
    let store = Arc::new(SqliteAutomationStore::new(layout));
    let pr_store =
        Arc::new(SqlitePrPollerStore::open(temp.path().join("pr_poller.sqlite")).unwrap());
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    store
        .configure_session_settings(
            &scope,
            &root,
            &uid,
            &json!({ "archiveAfterMerge": true }),
            1_000,
        )
        .unwrap();

    let snap_cell = Arc::new(Mutex::new(pr_snapshot(&pr_url, "open", false, 1_000)));
    let gh = Arc::new(StubGithubClient {
        snap: Arc::clone(&snap_cell),
    });
    let runtime = build_test_runtime(
        &temp,
        &mid,
        Arc::clone(&engine),
        Arc::clone(&store),
        pr_store,
        gh,
    );
    *runtime.data_plane_slot.write() = Some(hub as Arc<dyn DataPlaneSyncPort>);

    let spec = PrPollTargetSpec {
        workspace_id: ws.clone(),
        session_id: root.clone(),
        checkpoint_session_ids: vec![root.clone()],
        pr_url: pr_url.clone(),
        scope_key: format!("{}:{}", ws.0, uid.0),
        interval_ms: 10_000,
        token: Some("tok".to_string()),
    };

    // First poll: open PR establishes checkpoint without emitting a merged event.
    crate::poll_github_targets(&runtime, std::slice::from_ref(&spec), 1_000)
        .await
        .unwrap();
    assert!(
        store
            .actionable_receipts(&scope, i64::MAX, 16)
            .unwrap()
            .is_empty()
    );

    // Second poll: transition open -> merged emits github.pr.merged and creates session.archive receipt.
    *snap_cell.lock() = pr_snapshot(&pr_url, "merged", true, 20_000);
    crate::poll_github_targets(&runtime, std::slice::from_ref(&spec), 20_000)
        .await
        .unwrap();
    // Mirror `reconcile_session_pr_meta` (which requires `loro_runner` in the full daemon).
    engine
        .upsert_session_meta(&session_snapshot(
            &ws,
            &root,
            &uid,
            &mid,
            0,
            vec![SessionPullRequestLink {
                url: pr_url.clone(),
                status: "merged".to_string(),
            }],
        ))
        .unwrap();

    let receipts = store.actionable_receipts(&scope, i64::MAX, 16).unwrap();
    assert_eq!(receipts.len(), 1, "expected one session.archive receipt");
    let receipt = &receipts[0];
    assert_eq!(
        receipt.event.get("type").and_then(Value::as_str),
        Some("github.pr.merged")
    );
    assert_eq!(
        receipt
            .intent
            .pointer("/action/kind")
            .and_then(Value::as_str),
        Some("session.archive")
    );

    // Child tab still has a queued message: receipt must remain blocked and neither session archived.
    crate::automation_dispatch::dispatch_actionable_receipts(&runtime, &scope, 20_000)
        .await
        .unwrap();
    let after_busy = store.get_receipt(&scope, &receipt.id).unwrap().unwrap();
    assert_eq!(after_busy.state, AutomationReceiptState::Blocked);
    assert_eq!(after_busy.reason.as_deref(), Some("queue_pending"));
    assert_ne!(
        engine
            .read_session_meta(&ws, &root)
            .unwrap()
            .unwrap()
            .status,
        SessionRunStatus::Archived
    );
    assert_ne!(
        engine
            .read_session_meta(&ws, &child)
            .unwrap()
            .unwrap()
            .status,
        SessionRunStatus::Archived
    );

    // Child tab settles: receipt settles and both root and child are archived.
    engine
        .upsert_session_meta(&session_snapshot(&ws, &child, &uid, &mid, 0, Vec::new()))
        .unwrap();
    crate::automation_dispatch::dispatch_actionable_receipts(&runtime, &scope, 60_000)
        .await
        .unwrap();
    let after_settled = store.get_receipt(&scope, &receipt.id).unwrap().unwrap();
    assert_eq!(after_settled.state, AutomationReceiptState::Settled);
    assert_eq!(after_settled.reason.as_deref(), Some("session_archived"));
    assert_eq!(
        engine
            .read_session_meta(&ws, &root)
            .unwrap()
            .unwrap()
            .status,
        SessionRunStatus::Archived
    );
    assert_eq!(
        engine
            .read_session_meta(&ws, &child)
            .unwrap()
            .unwrap()
            .status,
        SessionRunStatus::Archived
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn enabling_archive_after_merge_with_existing_merged_checkpoint_admits_receipt() {
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_archive_existing".to_string());
    let ws = WorkspaceId("ws_archive_existing".to_string());
    let sid = SessionId("s-archive-existing".to_string());
    let uid = UserId("u_archive_existing".to_string());
    let pr_url = "https://github.com/org/repo/pull/99".to_string();

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    engine
        .upsert_session_meta(&session_snapshot(
            &ws,
            &sid,
            &uid,
            &mid,
            0,
            vec![SessionPullRequestLink {
                url: pr_url.clone(),
                status: "merged".to_string(),
            }],
        ))
        .unwrap();

    let layout = SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone());
    let store = Arc::new(SqliteAutomationStore::new(layout));
    let pr_store =
        Arc::new(SqlitePrPollerStore::open(temp.path().join("pr_poller.sqlite")).unwrap());
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    store
        .write_source_checkpoint(
            &scope,
            &pull_request_checkpoint_id(&sid.0, &pr_url),
            &json!({
                "revision": "merged:true",
                "observedAt": 1_000,
                "data": {
                    "provider": "github",
                    "prUrl": pr_url,
                    "status": "merged",
                }
            }),
        )
        .unwrap();

    let gh = Arc::new(StubGithubClient {
        snap: Arc::new(Mutex::new(pr_snapshot(&pr_url, "merged", true, 1_000))),
    });
    let runtime = build_test_runtime(
        &temp,
        &mid,
        Arc::clone(&engine),
        Arc::clone(&store),
        pr_store,
        gh,
    );
    *runtime.data_plane_slot.write() = Some(hub as Arc<dyn DataPlaneSyncPort>);

    crate::delivery_runner::configure_session_settings_with_delivery(
        &runtime,
        scope.clone(),
        sid.clone(),
        uid,
        json!({ "archiveAfterMerge": true }),
        2_000,
    )
    .await
    .unwrap();

    let receipts = store.actionable_receipts(&scope, i64::MAX, 16).unwrap();
    assert_eq!(receipts.len(), 1);
    assert_eq!(
        receipts[0].event.get("type").and_then(Value::as_str),
        Some("session.archive.enabled_with_merged_pr")
    );

    crate::automation_dispatch::dispatch_actionable_receipts(&runtime, &scope, 2_000)
        .await
        .unwrap();
    let settled = store.get_receipt(&scope, &receipts[0].id).unwrap().unwrap();
    assert_eq!(settled.state, AutomationReceiptState::Settled);
    assert_eq!(
        engine.read_session_meta(&ws, &sid).unwrap().unwrap().status,
        SessionRunStatus::Archived
    );
    runtime.shutdown().await;
}
