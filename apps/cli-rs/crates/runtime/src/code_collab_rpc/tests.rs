use super::*;
use crate::{DaemonDependencies, DaemonRuntime, SystemClock, SystemIdGenerator};
use lody_app::{CodeCollabEncodedTextPayload, MachineId, ProfileId, TurnId, UserId};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmittedTurnInput, DataPlaneDelta,
    DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult, EnginePort, EpochKeyMaterial,
    HistoryPort, HistoryTurnRecord, InboxStorePort, InstalledArtifact, LocalProjectRecord,
    ManagedArtifactSource, PortError, PortErrorKind, ProjectStorePort, QueuedDraftItem,
    SessionMetaSnapshot, StaticMachineIdentity, StorageLeaseMode, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
    UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo, WorkspaceSecurityMode,
};
use lody_worktree::GitWorktreeManager;
use parking_lot::Mutex;
use serde_json::{Map, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

#[derive(Default)]
pub(super) struct TestDataPlane {
    index_writes: Mutex<Vec<String>>,
    pub(super) metas: Mutex<BTreeMap<(String, String), Map<String, Value>>>,
}

impl TestDataPlane {
    fn record_write(&self, room: &DataPlaneRoom) {
        if let DataPlaneRoom::FlockDoc { flock_doc_id } = room
            && (flock_doc_id.contains(":fi:") || flock_doc_id.contains(":fis:"))
        {
            self.index_writes.lock().push(flock_doc_id.clone());
        }
    }

    pub(super) fn assert_no_index_writes(&self) {
        assert_eq!(self.index_writes.lock().as_slice(), &[] as &[String]);
    }
}

impl DataPlaneSyncPort for TestDataPlane {
    fn flock_put_batch(
        &self,
        _: &WorkspaceId,
        room: &DataPlaneRoom,
        _: &[(&[&str], &Value)],
    ) -> PortResult<()> {
        self.record_write(room);
        Ok(())
    }

    fn flock_delete_key(
        &self,
        _: &WorkspaceId,
        room: &DataPlaneRoom,
        _: &[&str],
    ) -> PortResult<()> {
        self.record_write(room);
        Ok(())
    }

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
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Option<Map<String, Value>>> {
        Ok(self
            .metas
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned())
    }
}

pub(super) struct ScopedMemoryProjects {
    by_workspace: Mutex<BTreeMap<(String, String), LocalProjectRecord>>,
}

impl ScopedMemoryProjects {
    pub(super) fn new() -> Self {
        Self {
            by_workspace: Mutex::new(BTreeMap::new()),
        }
    }

    pub(super) fn insert(&self, workspace_id: &str, record: LocalProjectRecord) {
        self.by_workspace.lock().insert(
            (workspace_id.to_string(), record.project_id.0.clone()),
            record,
        );
    }
}

struct ScopedView<'a> {
    store: &'a ScopedMemoryProjects,
    workspace_id: String,
}

impl ProjectStorePort for ScopedView<'_> {
    fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
        Err(PortError::new(PortErrorKind::Unavailable, "readonly"))
    }

    fn get_project(&self, project_id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self
            .store
            .by_workspace
            .lock()
            .get(&(self.workspace_id.clone(), project_id.0.clone()))
            .cloned())
    }

    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(self
            .store
            .by_workspace
            .lock()
            .iter()
            .filter(|((ws, _), _)| ws == &self.workspace_id)
            .map(|(_, r)| r.clone())
            .collect())
    }
}

impl ProjectStorePort for ScopedMemoryProjects {
    fn for_workspace(&self, workspace_id: &WorkspaceId) -> Option<Box<dyn ProjectStorePort + '_>> {
        Some(Box::new(ScopedView {
            store: self,
            workspace_id: workspace_id.0.clone(),
        }))
    }

    fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
        Err(PortError::new(PortErrorKind::Unavailable, "readonly"))
    }

    fn get_project(&self, project_id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self
            .by_workspace
            .lock()
            .get(&("local".to_string(), project_id.0.clone()))
            .cloned())
    }

    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(Vec::new())
    }
}

struct StubEngine;
impl EnginePort for StubEngine {
    fn is_connected(&self) -> bool {
        true
    }
    fn read_workspace_security_mode(&self, _: &WorkspaceId) -> PortResult<WorkspaceSecurityMode> {
        Ok(WorkspaceSecurityMode::Plaintext)
    }
    fn read_session_meta(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<SessionMetaSnapshot>> {
        Ok(None)
    }
    fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
        Ok(())
    }
    fn promote_next_queued_draft(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<QueuedDraftItem>> {
        Ok(None)
    }
    fn set_message_queue_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }
    fn install_workspace_epoch_keys(
        &self,
        _: &WorkspaceId,
        _: &[EpochKeyMaterial],
    ) -> PortResult<()> {
        Ok(())
    }
}

struct NoopHistory;
impl HistoryPort for NoopHistory {
    fn backend_name(&self) -> &'static str {
        "noop"
    }
    fn upsert_turn_record(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &HistoryTurnRecord,
    ) -> PortResult<()> {
        Ok(())
    }
    fn read_session_turns(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        Ok(Vec::new())
    }
    fn is_user_turn_durable(&self, _: &WorkspaceId, _: &SessionId, _: &TurnId) -> PortResult<bool> {
        Ok(true)
    }
}

struct NoopInbox;
impl InboxStorePort for NoopInbox {
    fn store_name(&self) -> &'static str {
        "noop"
    }
    fn admit_turn(&self, _: &AdmittedTurnInput) -> PortResult<lody_ports::AdmissionVerdict> {
        Ok(lody_ports::AdmissionVerdict::Admitted)
    }
    fn update_submission_stage(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: lody_ports::SubmissionStage,
    ) -> PortResult<()> {
        Ok(())
    }
    fn claim_next_runnable(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        Ok(None)
    }
    fn record_delegated_result(&self, _: &lody_ports::DelegatedResultRecord) -> PortResult<bool> {
        Ok(true)
    }
    fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }
}

struct NoopArtifacts(ManagedArtifactSource);
impl lody_ports::ArtifactRegistryPort for NoopArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &self.0
    }
    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        _: Vec<lody_ports::McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: cfg.agent_type.clone(),
            command: PathBuf::from("true"),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: cwd.to_path_buf(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,
        })
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

struct NoopAcp;
impl AcpLauncherPort for NoopAcp {
    fn max_concurrent_starts(&self) -> usize {
        2
    }
    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        _: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

use lody_ports::{ClockPort, DiffStorePort, WorktreePort};
pub(super) fn build_code_collab_test_runtime_with(
    data_dir: PathBuf,
    default_cwd: PathBuf,
    projects: Arc<ScopedMemoryProjects>,
    data_plane: Arc<TestDataPlane>,
    diff_store: Arc<dyn DiffStorePort>,
    worktree: Arc<dyn WorktreePort>,
    clock: Arc<dyn ClockPort>,
) -> DaemonRuntime {
    let mid = MachineId("m_here".to_string());
    DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd,
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(StubEngine),
            history: Arc::new(NoopHistory),
            inbox: Arc::new(NoopInbox),
            projects,
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store,
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(NoopAcp),
            pty: Arc::new(UnavailablePtyPort),
            worktree,
            backend: None,
            clock,
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    )
    .with_data_dir(data_dir)
    .with_data_plane(data_plane)
}

pub(super) fn build_code_collab_test_runtime(
    data_dir: PathBuf,
    default_cwd: PathBuf,
    projects: Arc<ScopedMemoryProjects>,
    data_plane: Arc<TestDataPlane>,
) -> DaemonRuntime {
    let repos_root = data_dir.join("repos");
    let store = lody_worktree::LocalTurnDiffStore::new(&data_dir);
    build_code_collab_test_runtime_with(
        data_dir,
        default_cwd,
        projects,
        data_plane,
        Arc::new(store),
        Arc::new(GitWorktreeManager::new(repos_root)),
        Arc::new(SystemClock::new()),
    )
}

pub(super) fn meta_map(pairs: Vec<(&str, Value)>) -> Map<String, Value> {
    let mut map = Map::new();
    for (k, v) in pairs {
        map.insert(k.to_string(), v);
    }
    map
}

#[test]
fn runtime_code_collab_enforces_scope_ownership_and_no_home_fallback() {
    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("mkdir data_dir");

    // Decoy default_cwd ("HOME") with a matching file that must never be served.
    let decoy_home = temp.path().join("decoy-home");
    std::fs::create_dir_all(decoy_home.join("src")).expect("mkdir decoy src");
    std::fs::write(decoy_home.join("src/hello.ts"), "decoy").expect("write decoy");

    // Registered local project repo in workspace "ws_a".
    let repo_dir = temp.path().join("project-a");
    std::fs::create_dir_all(repo_dir.join("src")).expect("mkdir repo src");
    std::fs::write(repo_dir.join("src/hello.ts"), "export const hello = 1;\n")
        .expect("write repo file");

    let projects = Arc::new(ScopedMemoryProjects::new());
    projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: LocalProjectId("proj-a".to_string()),
            name: "project-a".to_string(),
            root_path: repo_dir.clone(),
            git_summary: None,
        },
    );

    let dp = Arc::new(TestDataPlane::default());
    {
        let mut metas = dp.metas.lock();
        metas.insert(
            ("ws_a".to_string(), "s_main".to_string()),
            meta_map(vec![
                ("machineId", json!("m_here")),
                ("isArchived", json!(false)),
                ("isDeleted", json!(false)),
                (
                    "project",
                    json!({ "kind": "local", "localProjectId": "proj-a", "useWorktree": false }),
                ),
            ]),
        );
        metas.insert(
            ("ws_a".to_string(), "s_child".to_string()),
            meta_map(vec![
                ("machineId", json!("m_here")),
                ("parentSessionId", json!("s_main")),
            ]),
        );
        metas.insert(
            ("ws_a".to_string(), "s_wt".to_string()),
            meta_map(vec![
                ("machineId", json!("m_here")),
                (
                    "project",
                    json!({ "kind": "local", "localProjectId": "proj-a", "useWorktree": true }),
                ),
            ]),
        );
        metas.insert(
            ("ws_a".to_string(), "s_chat".to_string()),
            meta_map(vec![("machineId", json!("m_here"))]),
        );
        metas.insert(
            ("ws_a".to_string(), "s_archived".to_string()),
            meta_map(vec![
                ("machineId", json!("m_here")),
                ("isArchived", json!(true)),
                (
                    "project",
                    json!({ "kind": "local", "localProjectId": "proj-a", "useWorktree": false }),
                ),
            ]),
        );
        metas.insert(
            ("ws_a".to_string(), "s_deleted".to_string()),
            meta_map(vec![
                ("machineId", json!("m_here")),
                ("isDeleted", json!(true)),
            ]),
        );
        metas.insert(
            ("ws_a".to_string(), "s_other_machine".to_string()),
            meta_map(vec![
                ("machineId", json!("m_other")),
                (
                    "project",
                    json!({ "kind": "local", "localProjectId": "proj-a", "useWorktree": false }),
                ),
            ]),
        );
    }

    let runtime = build_code_collab_test_runtime(
        data_dir.clone(),
        decoy_home.clone(),
        Arc::clone(&projects),
        Arc::clone(&dp),
    );
    let rpc = RuntimeCodeCollabRpc::new(runtime);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(100),
        account_id: None,
    };
    let ws_a = WorkspaceId("ws_a".to_string());
    let ws_b = WorkspaceId("ws_b".to_string());

    // 1. Active local project (useWorktree: false) reads real repo.
    let idx = rpc
        .get_file_index(
            &caller,
            &ws_a,
            &SessionId("s_main".into()),
            Some("s_main"),
            None,
        )
        .expect("port ok")
        .expect("domain ok");
    assert_eq!(idx.owner_session_id, "s_main");
    assert!(idx.file_index.contains_key("src/hello.ts"));

    // Older clients validate the entire directory response before showing entries.
    let directory = rpc
        .dispatch_extended_rpc(
            &caller,
            &ws_a,
            Some("s_main"),
            "file/list-dir",
            &json!({"v": 3, "sessionId": "s_main", "path": "src/"}),
        )
        .expect("list project directory");
    assert_eq!(
        directory,
        json!({
            "status": "ok",
            "v": 3,
            "path": "src",
            "entries": [{"name": "hello.ts", "type": "file"}],
            "truncated": false,
        })
    );

    let opened = rpc
        .open_text(
            &caller,
            &ws_a,
            &SessionId("s_main".into()),
            Some("s_main"),
            None,
            "src/hello.ts",
        )
        .expect("port ok")
        .expect("domain ok");
    let CodeCollabEncodedTextPayload::Plain { text, raw_bytes } = opened.text else {
        panic!("expected plain text payload");
    };
    assert_eq!(text, "export const hello = 1;\n");
    assert_eq!(raw_bytes, text.len());

    // 2. Child session resolves parent owner & rejects wrong ownerSessionId.
    let child_idx = rpc
        .get_file_index(
            &caller,
            &ws_a,
            &SessionId("s_child".into()),
            Some("s_main"),
            None,
        )
        .expect("port ok")
        .expect("child ok");
    assert_eq!(child_idx.owner_session_id, "s_main");

    let wrong_owner = rpc
        .get_file_index(
            &caller,
            &ws_a,
            &SessionId("s_child".into()),
            Some("s_child"),
            None,
        )
        .expect("port ok")
        .expect_err("wrong ownerSessionId must fail");
    assert_eq!(wrong_owner.code, CodeCollabErrorCode::PermissionDenied);

    // 3. Missing worktree fails without creating dir or reading HOME decoy.
    let wt_err = rpc
        .search_files(
            &caller,
            &ws_a,
            &SessionId("s_wt".into()),
            Some("s_wt"),
            None,
            "hello",
            None,
        )
        .expect("port ok")
        .expect_err("missing worktree must fail");
    assert_eq!(wt_err.code, CodeCollabErrorCode::WorkspaceRootUnavailable);

    // Once the TS-compatible worktree dir exists, reads target the worktree, not main repo.
    let ts_keys = ts_local_repo_keys(&repo_dir);
    let wt_dir = data_dir
        .join("repos")
        .join(&ts_keys[0])
        .join("worktrees")
        .join("s_wt");
    std::fs::create_dir_all(wt_dir.join("src")).expect("mkdir wt");
    std::fs::write(wt_dir.join("src/wt_only.ts"), "wt").expect("write wt");
    let wt_search = rpc
        .search_files(
            &caller,
            &ws_a,
            &SessionId("s_wt".into()),
            Some("s_wt"),
            None,
            "wt_only",
            None,
        )
        .expect("port ok")
        .expect("existing wt ok");
    assert_eq!(wt_search.paths, vec!["src/wt_only.ts"]);

    // 4. Unactivated chat dir fails without creating chats/<sid> or falling back to HOME.
    let chat_dir = data_dir.join("chats").join("s_chat");
    let chat_err = rpc
        .list_dir(
            &caller,
            &ws_a,
            &SessionId("s_chat".into()),
            Some("s_chat"),
            None,
            "",
            None,
            None,
        )
        .expect("port ok")
        .expect_err("missing chat dir must fail");
    assert_eq!(chat_err.code, CodeCollabErrorCode::WorkspaceRootUnavailable);
    assert!(!chat_dir.exists(), "pure-read must not mkdir chats/<sid>");

    std::fs::create_dir_all(chat_dir.join("notes")).expect("mkdir chat notes");
    let chat_list = rpc
        .list_dir(
            &caller,
            &ws_a,
            &SessionId("s_chat".into()),
            Some("s_chat"),
            None,
            "",
            None,
            None,
        )
        .expect("port ok")
        .expect("activated chat dir ok");
    assert_eq!(chat_list.entries.len(), 1);
    assert_eq!(chat_list.entries[0].name, "notes");

    // 5. Archived, deleted, cross-machine, cross-workspace, non-main rootId, and remote caller.
    let archived_err = rpc
        .get_file_index(
            &caller,
            &ws_a,
            &SessionId("s_archived".into()),
            Some("s_archived"),
            None,
        )
        .expect("port ok")
        .expect_err("archived fails");
    assert_eq!(archived_err.code, CodeCollabErrorCode::PermissionDenied);

    let deleted_err = rpc
        .get_file_index(
            &caller,
            &ws_a,
            &SessionId("s_deleted".into()),
            Some("s_deleted"),
            None,
        )
        .expect("port ok")
        .expect_err("deleted fails");
    assert_eq!(deleted_err.code, CodeCollabErrorCode::SessionNotFound);

    let machine_err = rpc
        .get_file_index(
            &caller,
            &ws_a,
            &SessionId("s_other_machine".into()),
            Some("s_other_machine"),
            None,
        )
        .expect("port ok")
        .expect_err("cross-machine fails");
    assert_eq!(machine_err.code, CodeCollabErrorCode::PermissionDenied);

    // Cross-workspace session lookup AND cross-workspace project catalog isolation.
    dp.metas.lock().insert(
        ("ws_b".to_string(), "s_main_wsb".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "proj-a", "useWorktree": false }),
            ),
        ]),
    );
    let ws_miss = rpc
        .get_file_index(
            &caller,
            &ws_b,
            &SessionId("s_main".into()),
            Some("s_main"),
            None,
        )
        .expect("port ok")
        .expect_err("session from ws_a cannot be read via ws_b");
    assert_eq!(ws_miss.code, CodeCollabErrorCode::SessionNotFound);

    let proj_cross_ws = rpc
        .get_file_index(
            &caller,
            &ws_b,
            &SessionId("s_main_wsb".into()),
            Some("s_main_wsb"),
            None,
        )
        .expect("port ok")
        .expect_err("proj-a in ws_a must not resolve inside ws_b");
    assert_eq!(
        proj_cross_ws.code,
        CodeCollabErrorCode::WorkspaceRootUnavailable
    );

    let root_err = rpc
        .list_dir(
            &caller,
            &ws_a,
            &SessionId("s_main".into()),
            Some("s_main"),
            Some("member:docs"),
            "",
            None,
            None,
        )
        .expect("port ok")
        .expect_err("non-main rootId rejected");
    assert_eq!(root_err.code, CodeCollabErrorCode::PermissionDenied);

    let remote_caller = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("p_remote".into()),
        user_id: UserId("u_remote".into()),
    };
    let remote_err = rpc
        .get_file_index(
            &remote_caller,
            &ws_a,
            &SessionId("s_main".into()),
            Some("s_main"),
            None,
        )
        .expect("port ok")
        .expect_err("remote principal rejected");
    assert_eq!(remote_err.code, CodeCollabErrorCode::PermissionDenied);
    dp.assert_no_index_writes();
}

#[test]
fn v3_context_and_query_enforce_auth_revocation_context_paging_budgets_and_member_roots() {
    use lody_app::{
        CodeCollabV3CheckEntryKind, CodeCollabV3CommonParams, CodeCollabV3Consistency,
        CodeCollabV3Coverage, CodeCollabV3DiffRequest, CodeCollabV3DiffResponse,
        CodeCollabV3DiffSource, CodeCollabV3EntryOrTooLarge, CodeCollabV3ErrorCode,
        CodeCollabV3MessageBudget, CodeCollabV3QueryKind, CodeCollabV3QueryRequest,
        CodeCollabV3QueryResponse, CodeCollabV3SearchOrder,
    };

    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("data");
    let decoy_home = sandbox.path().join("home");
    let repo_dir = sandbox.path().join("repo");
    let docs_dir = sandbox.path().join("member-docs");
    let cold_dir = repo_dir.join("cold");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&decoy_home).unwrap();
    std::fs::create_dir_all(repo_dir.join("src")).unwrap();
    std::fs::create_dir_all(&cold_dir).unwrap();
    std::fs::create_dir_all(&docs_dir).unwrap();
    std::fs::write(repo_dir.join("src/a.rs"), "pub fn a() {}\n").unwrap();
    std::fs::write(docs_dir.join("guide.md"), "# Guide\n").unwrap();
    for i in 0..1_200usize {
        std::fs::write(cold_dir.join(format!("item_{i:04}.txt")), "").unwrap();
    }

    let projects = Arc::new(ScopedMemoryProjects::new());
    projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: LocalProjectId("proj-a".to_string()),
            name: "project-a".to_string(),
            root_path: repo_dir.clone(),
            git_summary: None,
        },
    );
    projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: LocalProjectId("proj-docs".to_string()),
            name: "project-docs".to_string(),
            root_path: docs_dir.clone(),
            git_summary: None,
        },
    );

    let dp = Arc::new(TestDataPlane::default());
    dp.metas.lock().insert(
        ("ws_a".to_string(), "s_main".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            ("isArchived", json!(false)),
            ("isDeleted", json!(false)),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "proj-a", "useWorktree": false }),
            ),
        ]),
    );
    let member = |order: u32, project: &str, dir: &str| {
        json!({
            "o": order,
            "access": "additional",
            "src": { "kind": "local", "machineId": "m_here", "localProjectId": project },
            "placement": { "kind": "root", "dir": dir },
            "path": dir,
            "base": "HEAD"
        })
    };
    dp.metas.lock().insert(
        ("ws_a".to_string(), "s_group".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            ("isArchived", json!(false)),
            ("isDeleted", json!(false)),
            (
                "projectRun",
                json!({
                    "id": "group1",
                    "name": "Group",
                    "root": "project-group-group1",
                    "members": {
                        "docs": member(1, "proj-docs", "docs"),
                        "app": member(2, "proj-a", "app")
                    }
                }),
            ),
        ]),
    );

    let runtime = build_code_collab_test_runtime(
        data_dir,
        decoy_home,
        Arc::clone(&projects),
        Arc::clone(&dp),
    );
    let rpc = RuntimeCodeCollabRpc::new(runtime);
    let ws_a = WorkspaceId("ws_a".to_string());
    let local_caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u1".to_string())),
    };
    let local_ctx = CodeCollabCallContext {
        caller: &local_caller,
        workspace_id: &ws_a,
        owner_session_id_hint: Some("s_main"),
    };

    // 1. v3-context rejects non-LocalHost and returns LocalBrowse=1 (without LocalDiffList).
    let agent_caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws_a.clone(),
        session_id: SessionId("s_main".into()),
        machine_id: MachineId("m_here".into()),
        account_id: None,
    };
    let agent_ctx_resp = rpc
        .v3_context(
            CodeCollabCallContext {
                caller: &agent_caller,
                workspace_id: &ws_a,
                owner_session_id_hint: None,
            },
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap();
    assert!(matches!(
        agent_ctx_resp,
        CodeCollabV3ContextResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    let ctx_ok = match rpc
        .v3_context(
            local_ctx,
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap()
    {
        CodeCollabV3ContextResponse::Ok(ok) => ok,
        other => panic!("expected ok context, got {other:?}"),
    };
    assert_eq!(ctx_ok.host_instance.len(), 32);
    assert!(
        ctx_ok
            .host_instance
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    );
    assert_eq!(ctx_ok.capability_generation, 1);
    assert_eq!(ctx_ok.capabilities.code_collab_v3_local_browse, Some(1));
    assert_eq!(ctx_ok.capabilities.code_collab_v3_local_diff_list, Some(1));

    let make_common =
        |root_id: &str, limit: Option<usize>, cursor: Option<String>, if_rev: Option<String>| {
            CodeCollabV3CommonParams {
                session_id: "s_main".to_string(),
                root_id: root_id.to_string(),
                host_instance: ctx_ok.host_instance.clone(),
                capability_generation: 1,
                limit,
                cursor,
                if_revision: if_rev,
            }
        };

    // 2. Context mismatch checked after auth; permission_denied still wins over context_mismatch.
    let bad_ctx_req = CodeCollabV3QueryRequest {
        common: CodeCollabV3CommonParams {
            host_instance: "0".repeat(32),
            ..make_common("main", None, None, None)
        },
        kind: CodeCollabV3QueryKind::Dir {
            path: "".to_string(),
        },
    };
    assert!(matches!(
        rpc.v3_query(local_ctx, &bad_ctx_req, CodeCollabV3MessageBudget::LOCAL_IPC)
            .unwrap(),
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::ContextMismatch
    ));
    let wrong_owner_and_ctx = rpc
        .v3_query(
            CodeCollabCallContext {
                caller: &local_caller,
                workspace_id: &ws_a,
                owner_session_id_hint: Some("other-owner"),
            },
            &bad_ctx_req,
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        wrong_owner_and_ctx,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // 3. member:<id> root works for registered member and rejects unknown member.
    let group_ctx = CodeCollabCallContext {
        caller: &local_caller,
        workspace_id: &ws_a,
        owner_session_id_hint: Some("s_group"),
    };
    let member_dir = rpc
        .v3_query(
            group_ctx,
            &CodeCollabV3QueryRequest {
                common: CodeCollabV3CommonParams {
                    session_id: "s_group".to_string(),
                    ..make_common("member:docs", None, None, None)
                },
                kind: CodeCollabV3QueryKind::Dir {
                    path: "".to_string(),
                },
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    let CodeCollabV3QueryResponse::Dir(member_page) = member_dir else {
        panic!("expected dir page");
    };
    assert_eq!(member_page.next_cursor, None);
    assert_eq!(member_page.coverage, CodeCollabV3Coverage::Complete);
    assert!(member_page.entries.iter().any(|e| matches!(
        e,
        CodeCollabV3EntryOrTooLarge::Entry(d) if d.name == "guide.md"
    )));

    let unknown_member = rpc
        .v3_query(
            group_ctx,
            &CodeCollabV3QueryRequest {
                common: CodeCollabV3CommonParams {
                    session_id: "s_group".to_string(),
                    ..make_common("member:unknown", None, None, None)
                },
                kind: CodeCollabV3QueryKind::Dir {
                    path: "".to_string(),
                },
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        unknown_member,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // 4. Cold dir pagination + replay + shrunk budget -> stale + param mismatch -> stale.
    let p1 = match rpc
        .v3_query(
            local_ctx,
            &CodeCollabV3QueryRequest {
                common: make_common("main", Some(50), None, None),
                kind: CodeCollabV3QueryKind::Dir {
                    path: "cold".to_string(),
                },
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    {
        CodeCollabV3QueryResponse::Dir(page) => page,
        other => panic!("expected dir page 1, got {other:?}"),
    };
    assert_eq!(p1.entries.len(), 50);
    assert_eq!(p1.coverage, CodeCollabV3Coverage::Partial);
    assert_eq!(p1.consistency, CodeCollabV3Consistency::Live);
    let c1 = p1.next_cursor.expect("page 1 cursor");

    // Changing limit with c1 returns stale.
    let bad_limit = rpc
        .v3_query(
            local_ctx,
            &CodeCollabV3QueryRequest {
                common: make_common("main", Some(51), Some(c1.clone()), None),
                kind: CodeCollabV3QueryKind::Dir {
                    path: "cold".to_string(),
                },
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        bad_limit,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));

    // Page 2 with c1, then replay c1 -> identical logical page & nextCursor; smaller budget on replay -> stale.
    let p2_req = CodeCollabV3QueryRequest {
        common: make_common("main", Some(50), Some(c1.clone()), None),
        kind: CodeCollabV3QueryKind::Dir {
            path: "cold".to_string(),
        },
    };
    let CodeCollabV3QueryResponse::Dir(p2) = rpc
        .v3_query(local_ctx, &p2_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected dir page 2");
    };
    let CodeCollabV3QueryResponse::Dir(p2_replay) = rpc
        .v3_query(local_ctx, &p2_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected dir page 2 replay");
    };
    assert_eq!(p2, p2_replay);

    let project_key = ("ws_a".to_owned(), "proj-a".to_owned());
    projects
        .by_workspace
        .lock()
        .get_mut(&project_key)
        .unwrap()
        .root_path = docs_dir.clone();
    let rebound = rpc
        .v3_query(local_ctx, &p2_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    assert!(matches!(
        rebound,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));
    projects
        .by_workspace
        .lock()
        .get_mut(&project_key)
        .unwrap()
        .root_path = repo_dir.clone();

    let shrunk = CodeCollabV3MessageBudget {
        max_message_bytes: 300,
        envelope_overhead_bytes: 21,
        encoding: lody_app::CodeCollabV3MessageEncoding::PlainJson,
    };
    let replay_shrunk = rpc.v3_query(local_ctx, &p2_req, shrunk).unwrap();
    assert!(matches!(
        replay_shrunk,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));

    // 5. Cold search >1024 entries uses Discovery + Live, and check supports ifRevision unchanged.
    let CodeCollabV3QueryResponse::Search(s1) = rpc
        .v3_query(
            local_ctx,
            &CodeCollabV3QueryRequest {
                common: make_common("main", Some(10), None, None),
                kind: CodeCollabV3QueryKind::Search {
                    q: "item".to_string(),
                },
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected search page");
    };
    assert_eq!(s1.order, CodeCollabV3SearchOrder::Discovery);
    assert_eq!(s1.consistency, CodeCollabV3Consistency::Live);
    assert!(s1.next_cursor.is_some());

    let check_req = CodeCollabV3QueryRequest {
        common: make_common("main", Some(10), None, None),
        kind: CodeCollabV3QueryKind::Check {
            paths: vec!["src/a.rs".to_string(), "missing.rs".to_string()],
        },
    };
    let CodeCollabV3QueryResponse::Check(c_page) = rpc
        .v3_query(local_ctx, &check_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected check page");
    };
    assert_eq!(c_page.consistency, CodeCollabV3Consistency::Snapshot);
    assert_eq!(
        c_page.entries[0],
        CodeCollabV3EntryOrTooLarge::Entry(lody_app::CodeCollabV3CheckEntry {
            index: 0,
            kind: CodeCollabV3CheckEntryKind::File,
        })
    );
    let unchanged = rpc
        .v3_query(
            local_ctx,
            &CodeCollabV3QueryRequest {
                common: make_common("main", Some(10), None, Some(c_page.revision.clone())),
                kind: check_req.kind.clone(),
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        unchanged,
        CodeCollabV3QueryResponse::Unchanged(u) if u.revision == c_page.revision
    ));

    // 6. item_too_large placeholder when 1st item exceeds tiny budget, and budget_too_small when even placeholder doesn't fit.
    let long_dir = repo_dir.join("long_item");
    std::fs::create_dir_all(&long_dir).unwrap();
    std::fs::write(long_dir.join("a".repeat(200)), "").unwrap();
    let tiny_budget = CodeCollabV3MessageBudget {
        max_message_bytes: 320,
        envelope_overhead_bytes: 21,
        encoding: lody_app::CodeCollabV3MessageEncoding::PlainJson,
    };
    let too_large_page = rpc
        .v3_query(
            local_ctx,
            &CodeCollabV3QueryRequest {
                common: make_common("main", Some(1), None, None),
                kind: CodeCollabV3QueryKind::Dir {
                    path: "long_item".to_string(),
                },
            },
            tiny_budget,
        )
        .unwrap();
    let CodeCollabV3QueryResponse::Dir(tl) = too_large_page else {
        panic!("expected item_too_large dir page, got {too_large_page:?}");
    };
    assert_eq!(tl.coverage, CodeCollabV3Coverage::Limited);
    assert_eq!(tl.limited_reason.as_deref(), Some("item_too_large"));
    assert!(matches!(
        tl.entries.as_slice(),
        [CodeCollabV3EntryOrTooLarge::TooLarge(_)]
    ));

    let impossible_budget = CodeCollabV3MessageBudget {
        max_message_bytes: 60,
        envelope_overhead_bytes: 21,
        encoding: lody_app::CodeCollabV3MessageEncoding::PlainJson,
    };
    let budget_err = rpc
        .v3_query(
            local_ctx,
            &CodeCollabV3QueryRequest {
                common: make_common("main", Some(1), None, None),
                kind: CodeCollabV3QueryKind::Dir {
                    path: "long_item".to_string(),
                },
            },
            impossible_budget,
        )
        .unwrap();
    assert!(matches!(
        budget_err,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::BudgetTooSmall
    ));

    // 7. Diff lists use the same authorized session as directory browsing.
    let diff_resp = rpc
        .v3_diff(
            local_ctx,
            &CodeCollabV3DiffRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: ctx_ok.host_instance.clone(),
                capability_generation: 1,
                limit: None,
                cursor: None,
                if_revision: None,
                source: CodeCollabV3DiffSource::Current { scope: None },
                comparison_id: None,
                focus_path: None,
                path: None,
                paths: None,
                inline_budget_bytes: None,
                known_keys: None,
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(diff_resp, CodeCollabV3DiffResponse::Ok(_)));

    // 8. Revocation (archiving session) blocks cursor replay/continuation, ifRevision, and v3-context.
    let c2 = p2.next_cursor.expect("page 2 cursor");
    dp.metas
        .lock()
        .get_mut(&("ws_a".to_string(), "s_main".to_string()))
        .unwrap()
        .insert("isArchived".to_string(), json!(true));
    let revoked_replay = rpc
        .v3_query(local_ctx, &p2_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    assert!(matches!(
        revoked_replay,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));
    let revoked_next = rpc
        .v3_query(
            local_ctx,
            &CodeCollabV3QueryRequest {
                common: make_common("main", Some(50), Some(c2), None),
                kind: CodeCollabV3QueryKind::Dir {
                    path: "cold".to_string(),
                },
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        revoked_next,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));
    let revoked_if_rev = rpc
        .v3_query(
            local_ctx,
            &CodeCollabV3QueryRequest {
                common: make_common("main", Some(10), None, Some(c_page.revision)),
                kind: check_req.kind,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        revoked_if_rev,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));
}

#[test]
fn v3_plain_streams_rejects_prefix_spoofing_isolates_principals_and_filters_sensitive_paths() {
    use lody_app::{
        CodeCollabV3CheckEntryKind, CodeCollabV3CommonParams, CodeCollabV3DiffRequest,
        CodeCollabV3DiffResponse, CodeCollabV3DiffSource, CodeCollabV3EntryOrTooLarge,
        CodeCollabV3ErrorCode, CodeCollabV3MessageBudget, CodeCollabV3QueryKind,
        CodeCollabV3QueryRequest, CodeCollabV3QueryResponse, CodeCollabV3StreamsAuthKind,
        CodeCollabV3VerifiedStreamsCaller,
    };

    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let decoy_home = tmp.path().join("home");
    let repo_dir = tmp.path().join("repo");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&decoy_home).unwrap();
    std::fs::create_dir_all(repo_dir.join("cold")).unwrap();
    std::fs::create_dir_all(repo_dir.join("src")).unwrap();
    std::fs::create_dir_all(repo_dir.join(".ssh")).unwrap();
    for i in 0..80 {
        std::fs::write(repo_dir.join("cold").join(format!("f_{i:03}.txt")), "x").unwrap();
    }
    std::fs::write(repo_dir.join("src/app.rs"), "fn main() {}\n").unwrap();
    std::fs::write(repo_dir.join(".ssh/id_rsa"), "PRIVATE KEY").unwrap();

    // Initialize a git repository so diff_list_v3 exercises GitCurrent sensitive filtering.
    let run_git = |args: &[&str]| {
        let status = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo_dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .status()
            .expect("spawn git");
        assert!(status.success(), "git {args:?} failed");
    };
    run_git(&["init", "-q"]);
    run_git(&["add", "src/app.rs"]);
    run_git(&["commit", "-q", "-m", "init"]);
    // Modify src/app.rs and leave .ssh/id_rsa untracked.
    std::fs::write(
        repo_dir.join("src/app.rs"),
        "fn main() { println!(\"hi\"); }\n",
    )
    .unwrap();

    let projects = Arc::new(ScopedMemoryProjects::new());
    projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: LocalProjectId("p_main".to_string()),
            name: "main".to_string(),
            root_path: repo_dir.clone(),
            git_summary: None,
        },
    );
    let dp = Arc::new(TestDataPlane::default());
    dp.metas.lock().insert(
        ("ws_a".to_string(), "s_main".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            ("isArchived", json!(false)),
            ("isDeleted", json!(false)),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "p_main", "useWorktree": false }),
            ),
        ]),
    );
    let rt = build_code_collab_test_runtime(data_dir, decoy_home, projects, dp);
    let rpc = RuntimeCodeCollabRpc::new(rt);
    let host = rpc.v3_host_instance().expect("host instance");
    let ws = WorkspaceId("ws_a".to_string());
    let streams_budget = CodeCollabV3MessageBudget::plain_streams(320);

    let spoofed_connected = VerifiedPrincipal::ConnectedMember {
        profile_id: lody_app::ProfileId("streams-v3:gen-1".to_string()),
        user_id: lody_app::UserId("u_guest_a".to_string()),
    };

    let make_caller =
        |user: &str, device: &str, auth_gen: &str| CodeCollabV3VerifiedStreamsCaller {
            workspace_id: ws.clone(),
            machine_id: "m_here".to_string(),
            session_id: "s_main".to_string(),
            owner_session_id: "s_main".to_string(),
            subject_user_id: lody_app::UserId(user.to_string()),
            caller_device_id: device.to_string(),
            auth_generation: auth_gen.to_string(),
            scope: CodeCollabV3StreamsAuthKind::SessionRead,
            expires_at_ms: u64::MAX,
        };
    let guest_a_gen1 = make_caller("u_guest_a", "dev_a", "gen-1");
    let guest_a_gen2 = make_caller("u_guest_a", "dev_a", "gen-2");
    let guest_b = make_caller("u_guest_b", "dev_b", "gen-b");

    let make_dir_req = |path: &str, cursor: Option<String>| CodeCollabV3QueryRequest {
        common: CodeCollabV3CommonParams {
            session_id: "s_main".to_string(),
            root_id: "main".to_string(),
            host_instance: host.clone(),
            capability_generation: 1,
            limit: Some(10),
            cursor,
            if_revision: None,
        },
        kind: CodeCollabV3QueryKind::Dir {
            path: path.to_string(),
        },
    };

    // 1. Spoofed ConnectedMember with "streams-v3:" profile_id prefix is rejected on BOTH v3_context and v3_query.
    let ctx_denied = rpc
        .v3_context(
            CodeCollabCallContext {
                caller: &spoofed_connected,
                workspace_id: &ws,
                owner_session_id_hint: Some("s_main"),
            },
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap();
    assert!(matches!(
        ctx_denied,
        CodeCollabV3ContextResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    let spoofed_query = rpc
        .v3_query(
            CodeCollabCallContext {
                caller: &spoofed_connected,
                workspace_id: &ws,
                owner_session_id_hint: Some("s_main"),
            },
            &make_dir_req("cold", None),
            streams_budget,
        )
        .unwrap();
    assert!(matches!(
        spoofed_query,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // 2. Both Guest A and Guest B open paginated cursors on the same session.
    let CodeCollabV3QueryResponse::Dir(a_page1) = rpc
        .v3_streams_query(&guest_a_gen1, &make_dir_req("cold", None), streams_budget)
        .unwrap()
    else {
        panic!("expected dir page for guest A");
    };
    let a_cursor = a_page1.next_cursor.expect("guest A cursor");

    let CodeCollabV3QueryResponse::Dir(b_page1) = rpc
        .v3_streams_query(&guest_b, &make_dir_req("cold", None), streams_budget)
        .unwrap()
    else {
        panic!("expected dir page for guest B");
    };
    let b_cursor = b_page1.next_cursor.expect("guest B cursor");

    // 3. Unauthorized spoofed call MUST NOT purge Guest B's cursor; revoking Guest A MUST NOT purge Guest B's cursor.
    let spoofed_response = rpc
        .v3_query(
            CodeCollabCallContext {
                caller: &spoofed_connected,
                workspace_id: &ws,
                owner_session_id_hint: Some("s_main"),
            },
            &make_dir_req("cold", None),
            streams_budget,
        )
        .unwrap();
    assert!(matches!(
        spoofed_response,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));
    rpc.purge_v3_principal_caches(&ws, "s_main", &guest_a_gen1.principal_key());

    // Guest A's cursor is now purged -> Stale.
    let a_after_purge = rpc
        .v3_streams_query(
            &guest_a_gen1,
            &make_dir_req("cold", Some(a_cursor)),
            streams_budget,
        )
        .unwrap();
    assert!(matches!(
        a_after_purge,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));

    // Guest B's cursor is STILL valid!
    let b_page2 = rpc
        .v3_streams_query(
            &guest_b,
            &make_dir_req("cold", Some(b_cursor)),
            streams_budget,
        )
        .unwrap();
    assert!(matches!(b_page2, CodeCollabV3QueryResponse::Dir(_)));

    // 4. Cursor from gen-1 cannot be replayed after auth_generation rotates to gen-2.
    let CodeCollabV3QueryResponse::Dir(a_fresh) = rpc
        .v3_streams_query(&guest_a_gen1, &make_dir_req("cold", None), streams_budget)
        .unwrap()
    else {
        panic!("expected fresh dir page for guest A");
    };
    let cross_gen = rpc
        .v3_streams_query(
            &guest_a_gen2,
            &make_dir_req("cold", a_fresh.next_cursor),
            streams_budget,
        )
        .unwrap();
    assert!(matches!(
        cross_gen,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));

    // 5. Verified guest with stale hostInstance receives context_mismatch with Streams capabilities only.
    let mismatch = rpc
        .v3_streams_query(
            &guest_b,
            &CodeCollabV3QueryRequest {
                common: CodeCollabV3CommonParams {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: "f".repeat(32),
                    capability_generation: 1,
                    limit: Some(10),
                    cursor: None,
                    if_revision: None,
                },
                kind: CodeCollabV3QueryKind::Dir {
                    path: "cold".to_string(),
                },
            },
            streams_budget,
        )
        .unwrap();
    let CodeCollabV3QueryResponse::Error(err) = mismatch else {
        panic!("expected context_mismatch error");
    };
    assert_eq!(err.code, CodeCollabV3ErrorCode::ContextMismatch);
    assert_eq!(err.host_instance.as_deref(), Some(host.as_str()));
    assert_eq!(err.capability_generation, Some(1));
    assert_eq!(
        err.capabilities
            .as_ref()
            .and_then(|c| c.code_collab_v3_streams_browse),
        Some(1)
    );
    assert_eq!(
        err.capabilities
            .as_ref()
            .and_then(|c| c.code_collab_v3_local_browse),
        None
    );

    // 6. Remote sensitive-path filtering across dir, search, check, and diff.
    // 6a. Opening sensitive dir ".ssh" returns PermissionDenied.
    let ssh_dir = rpc
        .v3_streams_query(&guest_b, &make_dir_req(".ssh", None), streams_budget)
        .unwrap();
    assert!(matches!(
        ssh_dir,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // 6b. Listing root omits ".ssh" while keeping "src" and "cold".
    let CodeCollabV3QueryResponse::Dir(root_dir) = rpc
        .v3_streams_query(&guest_b, &make_dir_req("", None), streams_budget)
        .unwrap()
    else {
        panic!("expected root dir listing");
    };
    let root_names: Vec<&str> = root_dir
        .entries
        .iter()
        .filter_map(|e| match e {
            CodeCollabV3EntryOrTooLarge::Entry(d) => Some(d.name.as_str()),
            CodeCollabV3EntryOrTooLarge::TooLarge(_) => None,
        })
        .collect();
    assert!(root_names.contains(&"src"));
    assert!(!root_names.iter().any(|name| name.contains(".ssh")));

    // 6c. Search omits ".ssh/id_rsa" while returning "src/app.rs".
    let CodeCollabV3QueryResponse::Search(search_ssh) = rpc
        .v3_streams_query(
            &guest_b,
            &CodeCollabV3QueryRequest {
                common: CodeCollabV3CommonParams {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    limit: Some(20),
                    cursor: None,
                    if_revision: None,
                },
                kind: CodeCollabV3QueryKind::Search {
                    q: "id_rsa".to_string(),
                },
            },
            streams_budget,
        )
        .unwrap()
    else {
        panic!("expected search response");
    };
    assert!(
        search_ssh.entries.is_empty(),
        "sensitive .ssh/id_rsa must be hidden from search"
    );

    // 6d. Check reports BOTH existing and non-existing sensitive paths as Unavailable (never Missing),
    //     while ordinary non-existing path is Missing.
    let check_paths = vec![
        ".ssh/id_rsa".to_string(),
        ".ssh/does_not_exist".to_string(),
        "src/app.rs".to_string(),
        "src/does_not_exist.rs".to_string(),
    ];
    let CodeCollabV3QueryResponse::Check(check_resp) = rpc
        .v3_streams_query(
            &guest_b,
            &CodeCollabV3QueryRequest {
                common: CodeCollabV3CommonParams {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    limit: Some(10),
                    cursor: None,
                    if_revision: None,
                },
                kind: CodeCollabV3QueryKind::Check {
                    paths: check_paths.clone(),
                },
            },
            streams_budget,
        )
        .unwrap()
    else {
        panic!("expected check response");
    };
    let kind_for = |idx: usize| {
        check_resp.entries.iter().find_map(|e| match e {
            CodeCollabV3EntryOrTooLarge::Entry(c) if c.index == idx => Some(c.kind),
            _ => None,
        })
    };
    assert_eq!(kind_for(0), Some(CodeCollabV3CheckEntryKind::Unavailable));
    assert_eq!(kind_for(1), Some(CodeCollabV3CheckEntryKind::Unavailable));
    assert_eq!(kind_for(2), Some(CodeCollabV3CheckEntryKind::File));
    assert_eq!(kind_for(3), Some(CodeCollabV3CheckEntryKind::Missing));

    // 6e. Diff list omits sensitive untracked ".ssh/id_rsa" while including modified "src/app.rs".
    let mut diff_paths: Vec<String> = Vec::new();
    let mut diff_cursor: Option<String> = None;
    loop {
        let CodeCollabV3DiffResponse::Ok(diff_resp) = rpc
            .v3_streams_diff(
                &guest_b,
                &CodeCollabV3DiffRequest {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    limit: Some(64),
                    cursor: diff_cursor,
                    if_revision: None,
                    path: None,
                    paths: None,
                    focus_path: None,
                    comparison_id: None,
                    inline_budget_bytes: None,
                    accept_encodings: None,
                    known_keys: None,
                    source: CodeCollabV3DiffSource::Current { scope: None },
                },
                streams_budget,
            )
            .unwrap()
        else {
            panic!("expected diff response");
        };
        for entry in diff_resp.entries {
            if let CodeCollabV3EntryOrTooLarge::Entry(d) = entry {
                diff_paths.push(d.path);
            }
        }
        diff_cursor = diff_resp.next_cursor;
        if diff_cursor.is_none() {
            break;
        }
    }
    assert!(
        diff_paths.iter().any(|p| p == "src/app.rs"),
        "expected modified src/app.rs in remote diff list, got {diff_paths:?}"
    );
    assert!(
        !diff_paths.iter().any(|p| p.contains(".ssh")),
        "sensitive .ssh/id_rsa must be hidden from remote diff list"
    );
}
