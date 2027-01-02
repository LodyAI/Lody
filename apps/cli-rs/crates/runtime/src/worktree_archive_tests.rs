#![expect(clippy::disallowed_methods, reason = "test helper task")]
use crate::loro_session_runner::LoroSessionRunner;
use crate::worktree_archive::{ArchiveWorktreeOutcome, github_worktree_repo_key};
use crate::{DaemonDependencies, SystemClock, SystemIdGenerator};
use lody_app::{MachineId, WorkspaceId};
use lody_ports::{
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult, LocalProjectId,
    LoroMetaSessionInfo, PortResult, PtyPort, SessionId, TerminalAttachReplay, TerminalEventSink,
    TerminalOpenOutcome, TerminalOpenSpec, TerminalSnapshot, WorktreePort,
};
use lody_worktree::GitWorktreeManager;
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

#[derive(Default)]
struct FakePty {
    open_terminals: Mutex<BTreeSet<String>>,
}
impl PtyPort for FakePty {
    fn list_session_terminals(&self, sid: &SessionId) -> Vec<TerminalSnapshot> {
        if self.open_terminals.lock().contains(&sid.0) {
            vec![TerminalSnapshot {
                terminal_id: format!("term-{}", sid.0),
                title: "bash".to_string(),
                cwd: None,
            }]
        } else {
            Vec::new()
        }
    }
    fn open_terminal(&self, _: TerminalOpenSpec) -> PortResult<TerminalOpenOutcome> {
        unreachable!()
    }
    fn attach_terminal(&self, _: &str, _: u16, _: u16) -> PortResult<TerminalAttachReplay> {
        unreachable!()
    }
    fn write_terminal_input(&self, _: &str, _: &str) -> PortResult<()> {
        Ok(())
    }
    fn resize_terminal(&self, _: &str, _: u16, _: u16) -> PortResult<()> {
        Ok(())
    }
    fn close_terminal(&self, _: &str) -> PortResult<()> {
        Ok(())
    }
    fn close_session_terminals(&self, sid: &SessionId) {
        self.open_terminals.lock().remove(&sid.0);
    }
    fn close_all_terminals(&self) {
        self.open_terminals.lock().clear();
    }
    fn register_sink(&self, _: u64, _: Arc<dyn TerminalEventSink>) {}
    fn unregister_sink(&self, _: u64) {}
}

#[derive(Default)]
struct ArchiveFakeDataPlane {
    sessions: Mutex<BTreeMap<(String, String), serde_json::Map<String, Value>>>,
    fail_reads: std::sync::atomic::AtomicBool,
}

impl ArchiveFakeDataPlane {
    fn set_session(&self, ws: &str, sid: &str, fields: Value) {
        let map = fields.as_object().cloned().unwrap_or_default();
        self.sessions
            .lock()
            .insert((ws.to_string(), sid.to_string()), map);
    }

    fn info_from(sid: &str, fields: &serde_json::Map<String, Value>) -> LoroMetaSessionInfo {
        LoroMetaSessionInfo {
            session_id: sid.to_string(),
            machine_id: fields
                .get("machineId")
                .and_then(Value::as_str)
                .unwrap_or("m1")
                .to_string(),
            owner_user_id: fields
                .get("userId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            agent_config_id: None,
            cli_type: "custom".to_string(),
            agent_type: "ok".to_string(),
            project_kind: fields
                .get("projectKind")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            local_project_id: fields
                .get("localProjectId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            local_project_path: fields
                .get("localProjectPath")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            use_worktree: fields
                .get("useWorktree")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            is_worktree: fields
                .get("isWorktree")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            project_branch: None,
            project_new_branch: None,
            base_branch: None,
            branch_name: fields
                .get("branchName")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            parent_session_id: fields
                .get("parentSessionId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            repo_full_name: fields
                .get("repoFullName")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            gitlab_base_url: None,
            gitlab_repo_path: None,
            acp_session_id: None,
            history_backend: None,
            message_queue_updated_at: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: fields
                .get("isArchived")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            is_deleted: fields
                .get("isDeleted")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }
    }
}

impl DataPlaneSyncPort for ArchiveFakeDataPlane {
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
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<serde_json::Map<String, Value>>> {
        Ok(self
            .sessions
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned())
    }
    fn read_session_meta_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<LoroMetaSessionInfo>> {
        if self.fail_reads.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(lody_ports::PortError::new(
                lody_ports::PortErrorKind::Unavailable,
                "simulated metadata read failure",
            ));
        }
        Ok(self
            .sessions
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .map(|f| Self::info_from(sid, f)))
    }
    fn update_loro_session_meta_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        let mut guard = self.sessions.lock();
        let entry = guard.entry((ws.0.clone(), sid.to_string())).or_default();
        for (k, v) in fields {
            entry.insert(k.clone(), v.clone());
        }
        Ok(())
    }
    fn list_machine_sessions_needing_dispatch(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<LoroMetaSessionInfo>> {
        Ok(self
            .sessions
            .lock()
            .iter()
            .filter(|((w, _), fields)| {
                w == &ws.0 && fields.get("machineId").and_then(Value::as_str) == Some(machine_id)
            })
            .map(|((_, sid), fields)| Self::info_from(sid, fields))
            .collect())
    }

    fn scan_machine_session_lifecycle(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<lody_ports::MachineSessionLifecycleScan> {
        Ok(lody_ports::MachineSessionLifecycleScan {
            active: self.list_machine_sessions_needing_dispatch(ws, machine_id)?,
            tombstoned: Vec::new(),
        })
    }
}

fn git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("git runs");
    assert!(status.success(), "git {args:?} failed");
}

struct Harness {
    _tmp: tempfile::TempDir,
    data_dir: PathBuf,
    project_root: PathBuf,
    worktree_mgr: Arc<GitWorktreeManager>,
    dp: Arc<ArchiveFakeDataPlane>,
    pty: Arc<FakePty>,
    runner: LoroSessionRunner,
    ws: WorkspaceId,
}

impl Harness {
    fn new() -> Self {
        let tmp = tempfile::tempdir().expect("tempdir");
        let repos_root = tmp.path().join("repos");
        let data_dir = tmp.path().join("data");
        let project_root = tmp.path().join("project");
        fs::create_dir_all(&repos_root).expect("mkdir repos");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        fs::create_dir_all(&project_root).expect("mkdir project");
        git(&project_root, &["init", "-b", "main"]);
        fs::write(project_root.join("README.md"), "hello\n").expect("write readme");
        git(&project_root, &["add", "."]);
        git(&project_root, &["commit", "-m", "init"]);

        let mid = MachineId("m1".to_string());
        let pty = Arc::new(FakePty::default());
        let dp = Arc::new(ArchiveFakeDataPlane::default());
        let worktree_mgr = Arc::new(GitWorktreeManager::new(&repos_root));
        let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
            mid.0.clone(),
            data_dir.join("attachments"),
            Arc::new(SystemClock::new()),
            Arc::new(SystemIdGenerator::new()),
        ));
        let deps = Arc::new(DaemonDependencies {
            default_cwd: project_root.clone(),
            pty: Arc::clone(&pty) as Arc<dyn PtyPort>,
            worktree: Arc::clone(&worktree_mgr) as Arc<dyn WorktreePort>,
            ..crate::test_support::noop_deps(mid.clone())
        });
        let mut runner = LoroSessionRunner::new(
            deps,
            Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            attachments,
            Arc::new(RwLock::new(None)),
            None,
            Duration::from_millis(50),
            Duration::from_secs(1),
            Duration::from_millis(50),
        );
        runner.data_dir = Some(data_dir.clone());
        Self {
            _tmp: tmp,
            data_dir,
            project_root,
            worktree_mgr,
            dp,
            pty,
            runner,
            ws: WorkspaceId("ws-arch".to_string()),
        }
    }

    fn acquire_wt(&self, repo_key: &str, sid: &str) -> (PathBuf, String) {
        let lease = self
            .worktree_mgr
            .acquire_worktree(
                &LocalProjectId(repo_key.to_string()),
                &self.project_root,
                &SessionId(sid.to_string()),
                Some("main"),
            )
            .expect("acquire worktree");
        (lease.worktree_path, lease.branch_name)
    }

    fn write_cleanup_script(&self, project_id: &str, bash_script: &str) {
        let dir = self.data_dir.join("local-project-setup").join(project_id);
        fs::create_dir_all(&dir).expect("mkdir setup dir");
        fs::write(
            dir.join("cleanup.json"),
            serde_json::to_vec(&json!({ "scripts": { "bash": bash_script } })).expect("json"),
        )
        .expect("write cleanup.json");
    }
}

#[tokio::test]
async fn keeps_worktree_before_initial_meta_sync_completes() {
    let h = Harness::new();
    let (wt, branch) = h.acquire_wt("local-project-1", "s-nosync");
    h.dp.set_session(
        &h.ws.0,
        "s-nosync",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-1",
            "isWorktree": true,
            "isArchived": true,
            "branchName": branch,
        }),
    );
    let outcome = h
        .runner
        .remove_archived_session_worktree_if_eligible(&h.ws, "s-nosync")
        .await;
    assert_eq!(
        outcome,
        ArchiveWorktreeOutcome::Skipped("meta_sync_incomplete")
    );
    assert!(wt.exists());
}

#[tokio::test]
async fn keeps_worktree_for_unknown_session() {
    let h = Harness::new();
    h.runner
        .worktree_archive
        .mark_initial_meta_sync_done(&h.ws.0);
    let (wt, _branch) = h.acquire_wt("local-project-1", "s-unknown");
    let outcome = h
        .runner
        .remove_archived_session_worktree_if_eligible(&h.ws, "s-unknown")
        .await;
    assert_eq!(outcome, ArchiveWorktreeOutcome::Skipped("unknown_session"));
    assert!(wt.exists());
}

#[tokio::test]
async fn keeps_worktree_when_root_session_is_active() {
    let h = Harness::new();
    h.runner
        .worktree_archive
        .mark_initial_meta_sync_done(&h.ws.0);
    let (wt, branch) = h.acquire_wt("local-project-1", "s-busy");
    h.dp.set_session(
        &h.ws.0,
        "s-busy",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-1",
            "isWorktree": true,
            "isArchived": true,
            "branchName": branch,
        }),
    );
    h.runner.slot_for(&h.ws, "s-busy").lock().in_flight_turn_id = Some("t-1".to_string());

    let outcome = h
        .runner
        .remove_archived_session_worktree_if_eligible(&h.ws, "s-busy")
        .await;
    assert_eq!(outcome, ArchiveWorktreeOutcome::Skipped("session_active"));
    assert!(wt.exists());
}

#[tokio::test]
async fn keeps_worktree_when_child_session_or_terminal_is_active() {
    let h = Harness::new();
    h.runner
        .worktree_archive
        .mark_initial_meta_sync_done(&h.ws.0);
    let (wt, branch) = h.acquire_wt("local-project-1", "s-parent");
    h.dp.set_session(
        &h.ws.0,
        "s-parent",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-1",
            "isWorktree": true,
            "isArchived": true,
            "branchName": branch,
        }),
    );
    h.dp.set_session(
        &h.ws.0,
        "s-child",
        json!({
            "machineId": "m1",
            "parentSessionId": "s-parent",
            "isArchived": false,
        }),
    );

    // Active child turn keeps parent worktree.
    h.runner.slot_for(&h.ws, "s-child").lock().in_flight_turn_id = Some("t-c".to_string());
    let outcome = h
        .runner
        .remove_archived_session_worktree_if_eligible(&h.ws, "s-parent")
        .await;
    assert_eq!(outcome, ArchiveWorktreeOutcome::Skipped("child_active"));
    assert!(wt.exists());

    // Clear child turn and retry backoff; open terminal on child still keeps parent worktree.
    h.runner.slot_for(&h.ws, "s-child").lock().in_flight_turn_id = None;
    h.runner.worktree_archive.clear_retry(&h.ws.0, "s-parent");
    h.pty.open_terminals.lock().insert("s-child".to_string());
    let outcome = h
        .runner
        .remove_archived_session_worktree_if_eligible(&h.ws, "s-parent")
        .await;
    assert_eq!(outcome, ArchiveWorktreeOutcome::Skipped("terminal_active"));
    assert!(wt.exists());
}

#[tokio::test]
async fn child_archive_never_touches_parent_worktree() {
    let h = Harness::new();
    h.runner
        .worktree_archive
        .mark_initial_meta_sync_done(&h.ws.0);
    let (wt, branch) = h.acquire_wt("local-project-1", "s-root");
    h.dp.set_session(
        &h.ws.0,
        "s-root",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-1",
            "isWorktree": true,
            "isArchived": false,
            "branchName": branch,
        }),
    );
    h.dp.set_session(
        &h.ws.0,
        "s-child-arch",
        json!({
            "machineId": "m1",
            "parentSessionId": "s-root",
            "localProjectId": "local-project-1",
            "isWorktree": true,
            "isArchived": true,
        }),
    );
    let outcome = h
        .runner
        .remove_archived_session_worktree_if_eligible(&h.ws, "s-child-arch")
        .await;
    assert_eq!(outcome, ArchiveWorktreeOutcome::Skipped("child_session"));
    assert!(wt.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn keeps_worktree_when_unarchived_during_cleanup_script() {
    let h = Harness::new();
    h.runner
        .worktree_archive
        .mark_initial_meta_sync_done(&h.ws.0);
    let (wt, branch) = h.acquire_wt("local-project-unarch", "s-unarch");
    h.dp.set_session(
        &h.ws.0,
        "s-unarch",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-unarch",
            "isWorktree": true,
            "isArchived": true,
            "branchName": branch,
        }),
    );
    let started = h.data_dir.join("cleanup-started");
    let release = h.data_dir.join("cleanup-release");
    h.write_cleanup_script(
        "local-project-unarch",
        &format!(
            "touch {}\nwhile [ ! -f {} ]; do sleep 0.01; done",
            started.display(),
            release.display()
        ),
    );

    let runner = h.runner.clone();
    let ws = h.ws.clone();
    let task = tokio::spawn(async move {
        runner
            .remove_archived_session_worktree_if_eligible(&ws, "s-unarch")
            .await
    });

    tokio::time::timeout(Duration::from_secs(10), async {
        while !started.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("cleanup script started");

    h.dp.set_session(
        &h.ws.0,
        "s-unarch",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-unarch",
            "isWorktree": true,
            "isArchived": false,
            "branchName": branch,
        }),
    );
    fs::write(&release, "go\n").expect("release cleanup script");

    let outcome = task.await.expect("join");
    assert_eq!(
        outcome,
        ArchiveWorktreeOutcome::Skipped("unarchived_during_cleanup")
    );
    assert!(wt.exists(), "unarchived worktree must remain on disk");
}

#[cfg(unix)]
#[tokio::test]
async fn failed_cleanup_script_does_not_stop_removal_and_writes_back_renamed_branch() {
    let h = Harness::new();
    h.runner
        .worktree_archive
        .mark_initial_meta_sync_done(&h.ws.0);
    let (wt, old_branch) = h.acquire_wt("local-project-fail", "s-failscript");
    git(&wt, &["checkout", "-m", "-b", "renamed-by-user"]);
    fs::write(wt.join("dirty.txt"), "backed up\n").expect("write dirty");

    let marker = h.data_dir.join("cleanup-ran");
    h.write_cleanup_script(
        "local-project-fail",
        &format!("touch {}\nexit 7", marker.display()),
    );
    h.dp.set_session(
        &h.ws.0,
        "s-failscript",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-fail",
            "isWorktree": true,
            "isArchived": true,
            "branchName": old_branch,
        }),
    );

    let outcome = h
        .runner
        .remove_archived_session_worktree_if_eligible(&h.ws, "s-failscript")
        .await;
    assert_eq!(
        outcome,
        ArchiveWorktreeOutcome::Removed {
            paths_removed: 1,
            branch_name: Some("renamed-by-user".to_string()),
            backup_commit_created: true,
        }
    );
    assert!(
        marker.exists(),
        "cleanup script must have run before removal"
    );
    assert!(
        !wt.exists(),
        "worktree must be removed even when cleanup script fails"
    );

    let meta =
        h.dp.read_session_meta_entry(&h.ws, "s-failscript")
            .expect("read meta")
            .expect("meta present");
    assert_eq!(meta.branch_name.as_deref(), Some("renamed-by-user"));

    let show = Command::new("git")
        .args(["show", "renamed-by-user:dirty.txt"])
        .current_dir(&h.project_root)
        .output()
        .expect("git show");
    assert!(show.status.success());
    assert_eq!(String::from_utf8_lossy(&show.stdout), "backed up\n");
}

#[test]
fn github_repo_key_is_lowercased_consistently() {
    assert_eq!(
        github_worktree_repo_key("OctoCat/Hello-World"),
        Some("github---octocat---hello-world".to_string())
    );
}

#[tokio::test]
async fn removes_worktree_under_ts_local_repo_key() {
    let h = Harness::new();
    h.runner
        .worktree_archive
        .mark_initial_meta_sync_done(&h.ws.0);
    let ts_key = crate::loro_workdir::ts_local_repo_keys(&h.project_root)[0].clone();
    let (wt, branch) = h.acquire_wt(&ts_key, "s-tskey");
    h.dp.set_session(
        &h.ws.0,
        "s-tskey",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-ts",
            "localProjectPath": h.project_root.to_string_lossy(),
            "isWorktree": true,
            "isArchived": true,
            "branchName": branch,
        }),
    );

    let outcome = h
        .runner
        .remove_archived_session_worktree_if_eligible(&h.ws, "s-tskey")
        .await;
    assert_eq!(
        outcome,
        ArchiveWorktreeOutcome::Removed {
            paths_removed: 1,
            branch_name: Some(branch),
            backup_commit_created: false,
        }
    );
    assert!(!wt.exists());
}

#[tokio::test]
async fn sweep_skips_before_initial_meta_sync_completes() {
    let h = Harness::new();
    let (wt, branch) = h.acquire_wt("local-project-sweep-1", "s-sw-nosync");
    h.dp.set_session(
        &h.ws.0,
        "s-sw-nosync",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-sweep-1",
            "isWorktree": true,
            "isArchived": true,
            "branchName": branch,
        }),
    );
    let summary = h.runner.sweep_managed_worktrees_for_workspace(&h.ws).await;
    assert_eq!(summary.scanned, 0);
    assert_eq!(summary.removed, 0);
    assert!(wt.exists());
}

#[tokio::test]
async fn sweep_keeps_missing_row_and_read_error_worktrees() {
    let h = Harness::new();
    h.runner
        .worktree_archive
        .mark_initial_meta_sync_done(&h.ws.0);
    let (wt_missing, _) = h.acquire_wt("local-project-sweep-2", "s-sw-missing");

    // Missing session row: always kept.
    let summary = h.runner.sweep_managed_worktrees_for_workspace(&h.ws).await;
    assert_eq!(summary.scanned, 1);
    assert_eq!(summary.removed, 0);
    assert_eq!(summary.skipped, 1);
    assert!(wt_missing.exists());

    // Read failure on an archived row: always kept.
    let (wt_err, branch) = h.acquire_wt("local-project-sweep-2", "s-sw-err");
    h.dp.set_session(
        &h.ws.0,
        "s-sw-err",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-sweep-2",
            "isWorktree": true,
            "isArchived": true,
            "branchName": branch,
        }),
    );
    h.dp.fail_reads
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let summary = h.runner.sweep_managed_worktrees_for_workspace(&h.ws).await;
    assert_eq!(summary.scanned, 2);
    assert_eq!(summary.removed, 0);
    assert_eq!(summary.skipped, 2);
    assert!(wt_err.exists());
    assert!(wt_missing.exists());
}

#[tokio::test]
async fn sweep_keeps_active_child_foreign_and_terminal_worktrees() {
    let h = Harness::new();
    h.runner
        .worktree_archive
        .mark_initial_meta_sync_done(&h.ws.0);

    let (wt_active, b_active) = h.acquire_wt("local-project-sweep-3", "s-sw-active");
    let (wt_term, b_term) = h.acquire_wt("local-project-sweep-3", "s-sw-term");
    let (wt_child, b_child) = h.acquire_wt("local-project-sweep-3", "s-sw-child");
    let (wt_foreign, b_foreign) = h.acquire_wt("local-project-sweep-3", "s-sw-foreign");

    h.dp.set_session(
        &h.ws.0,
        "s-sw-active",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-sweep-3",
            "isWorktree": true,
            "isArchived": false,
            "branchName": b_active,
        }),
    );
    h.dp.set_session(
        &h.ws.0,
        "s-sw-term",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-sweep-3",
            "isWorktree": true,
            "isArchived": true,
            "branchName": b_term,
        }),
    );
    h.pty.open_terminals.lock().insert("s-sw-term".to_string());
    h.dp.set_session(
        &h.ws.0,
        "s-sw-child",
        json!({
            "machineId": "m1",
            "parentSessionId": "s-sw-active",
            "localProjectId": "local-project-sweep-3",
            "isWorktree": true,
            "isArchived": true,
            "branchName": b_child,
        }),
    );
    h.dp.set_session(
        &h.ws.0,
        "s-sw-foreign",
        json!({
            "machineId": "other-machine",
            "localProjectId": "local-project-sweep-3",
            "isWorktree": true,
            "isArchived": true,
            "branchName": b_foreign,
        }),
    );

    let summary = h.runner.sweep_managed_worktrees_for_workspace(&h.ws).await;
    assert_eq!(summary.scanned, 4);
    assert_eq!(summary.removed, 0);
    assert_eq!(summary.skipped, 4);
    assert!(wt_active.exists());
    assert!(wt_term.exists());
    assert!(wt_child.exists());
    assert!(wt_foreign.exists());
}

#[tokio::test]
async fn sweep_removes_offline_archived_and_deleted_with_backup_and_retains_detached() {
    let h = Harness::new();
    h.runner
        .worktree_archive
        .mark_initial_meta_sync_done(&h.ws.0);

    let (wt_arch, b_arch) = h.acquire_wt("local-project-sweep-4", "s-sw-arch");
    let (wt_del, b_del) = h.acquire_wt("local-project-sweep-4", "s-sw-del");
    let (wt_det, b_det) = h.acquire_wt("local-project-sweep-4", "s-sw-det");

    fs::write(wt_arch.join("arch.txt"), "saved-arch\n").expect("write arch");
    fs::write(wt_del.join("del.txt"), "saved-del\n").expect("write del");
    git(&wt_det, &["checkout", "--detach", "HEAD"]);
    fs::write(wt_det.join("det.txt"), "keep-detached\n").expect("write det");

    // Also place a symlink inside worktrees/ — sweep must ignore it.
    #[cfg(unix)]
    {
        let target = h.data_dir.join("outside-target");
        fs::create_dir_all(&target).expect("mkdir target");
        let link = wt_arch.parent().expect("worktrees dir").join("s-sw-link");
        std::os::unix::fs::symlink(&target, &link).expect("symlink");
    }

    h.dp.set_session(
        &h.ws.0,
        "s-sw-arch",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-sweep-4",
            "isWorktree": true,
            "isArchived": true,
            "branchName": b_arch,
        }),
    );
    h.dp.set_session(
        &h.ws.0,
        "s-sw-del",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-sweep-4",
            "isWorktree": true,
            "isDeleted": true,
            "branchName": b_del,
        }),
    );
    h.dp.set_session(
        &h.ws.0,
        "s-sw-det",
        json!({
            "machineId": "m1",
            "localProjectId": "local-project-sweep-4",
            "isWorktree": true,
            "isArchived": true,
            "branchName": b_det,
        }),
    );

    let summary = h.runner.sweep_managed_worktrees_for_workspace(&h.ws).await;
    assert_eq!(summary.scanned, 3);
    assert_eq!(summary.removed, 2);
    assert_eq!(summary.retained, 1);
    assert!(!wt_arch.exists());
    assert!(!wt_del.exists());
    assert!(wt_det.exists());

    // Backup commits preserved on both branches.
    let show_arch = Command::new("git")
        .args(["show", &format!("{b_arch}:arch.txt")])
        .current_dir(&h.project_root)
        .output()
        .expect("git show arch");
    assert!(show_arch.status.success());
    assert_eq!(String::from_utf8_lossy(&show_arch.stdout), "saved-arch\n");

    let show_del = Command::new("git")
        .args(["show", &format!("{b_del}:del.txt")])
        .current_dir(&h.project_root)
        .output()
        .expect("git show del");
    assert!(show_del.status.success());
    assert_eq!(String::from_utf8_lossy(&show_del.stdout), "saved-del\n");
}

#[tokio::test(start_paused = true)]
async fn item56_worktree_archive_sweep_loop_and_tracked_service_restart_and_stop_on_shutdown() {
    let h = Harness::new();
    let handle = tokio::runtime::Handle::current();

    let runs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let runs_task = Arc::clone(&runs);
    h.runner
        .spawn_tracked_service(&handle, "test.worktree_service", move |cancel| {
            let runs = Arc::clone(&runs_task);
            async move {
                let n = runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                if n == 1 {
                    panic!("simulated worktree sweep panic");
                }
                if n == 2 {
                    return;
                }
                cancel.cancelled().await;
            }
        });

    for _ in 0..4 {
        tokio::task::yield_now().await;
    }
    assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 1);

    // First restart after initial 100ms backoff.
    tokio::time::advance(Duration::from_millis(120)).await;
    for _ in 0..4 {
        tokio::task::yield_now().await;
    }
    assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 2);

    // Second restart after doubled 200ms backoff.
    tokio::time::advance(Duration::from_millis(220)).await;
    for _ in 0..4 {
        tokio::task::yield_now().await;
    }
    assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 3);

    // Starting the actual periodic worktree archive sweep loop registers inside background_tasks
    // and exits cleanly when the runner shuts down.
    h.runner.start_worktree_archive_sweep_loop(&handle);
    assert!(
        h.runner.background_task_count() >= 2,
        "supervised sweep loop must be tracked"
    );

    h.runner.shutdown().await;
    assert_eq!(
        h.runner.background_task_count(),
        0,
        "shutdown must stop and drain supervised worktree services"
    );
    tokio::time::advance(Duration::from_secs(60)).await;
    for _ in 0..4 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        runs.load(std::sync::atomic::Ordering::SeqCst),
        3,
        "shutdown must not restart supervised services"
    );
}
