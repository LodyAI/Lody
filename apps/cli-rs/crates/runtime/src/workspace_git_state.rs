use crate::session_history_sink::LoroHistorySink;
use lody_ports::{DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, WorkspaceId};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::RwLock;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

fn non_empty_trimmed(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Matches `resolveProjectRemoteRepo` in `packages/shared/src/project.ts`.
pub(crate) fn has_observable_remote(project: Option<&Value>) -> bool {
    let Some(obj) = project.and_then(Value::as_object) else {
        return false;
    };
    let kind = non_empty_trimmed(obj.get("kind"));
    match kind {
        Some("github") => non_empty_trimmed(obj.get("repoFullName")).is_some(),
        Some("gitlab") => valid_remote_repo(obj.get("remoteRepo"), Some("gitlab")),
        Some("local") => {
            valid_remote_repo(obj.get("remoteRepo"), None)
                || non_empty_trimmed(obj.get("githubRepoFullName")).is_some()
        }
        _ => false,
    }
}

fn valid_remote_repo(value: Option<&Value>, required_provider: Option<&str>) -> bool {
    let Some(obj) = value.and_then(Value::as_object) else {
        return false;
    };
    let (Some(provider), Some(_base_url), Some(_repo_path)) = (
        non_empty_trimmed(obj.get("provider")),
        non_empty_trimmed(obj.get("baseUrl")),
        non_empty_trimmed(obj.get("repoPath")),
    ) else {
        return false;
    };
    match required_provider {
        Some(expected) => provider.eq_ignore_ascii_case(expected),
        None => true,
    }
}

fn run_git_stdout(dir: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8(output.stdout).ok()
}

/// Returns `None` when git cannot be queried so durable state is never overwritten
/// with a stale `false`.
fn probe_workspace_dirty(dir: &Path) -> Option<bool> {
    let stdout = run_git_stdout(dir, &["status", "--porcelain"])?;
    Some(!stdout.trim().is_empty())
}

/// Returns `None` when git fails or the branch has no upstream tracking ref (`@{u}`).
fn probe_workspace_unpushed(dir: &Path) -> Option<bool> {
    let stdout = run_git_stdout(dir, &["rev-list", "@{u}..HEAD", "--count"])?;
    let count = stdout.trim().parse::<u64>().ok()?;
    Some(count > 0)
}

fn is_project_run(fields: &Map<String, Value>) -> bool {
    fields.get("projectRun").is_some_and(Value::is_object)
}

fn resolve_owner_and_gate(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> Option<String> {
    let active_fields = data_plane
        .read_session_meta_fields_map(workspace_id, session_id)
        .ok()??;
    let owner_session_id =
        non_empty_trimmed(active_fields.get("parentSessionId")).unwrap_or(session_id);
    let owner_fields = if owner_session_id == session_id {
        active_fields.clone()
    } else {
        data_plane
            .read_session_meta_fields_map(workspace_id, owner_session_id)
            .ok()??
    };
    if is_project_run(&owner_fields) {
        return None;
    }
    let project = active_fields
        .get("project")
        .filter(|v| !v.is_null())
        .or_else(|| owner_fields.get("project").filter(|v| !v.is_null()));
    if !has_observable_remote(project) {
        return None;
    }
    Some(owner_session_id.to_owned())
}

fn build_changed_patch(
    owner_fields: &Map<String, Value>,
    dirty: Option<bool>,
    unpushed: Option<bool>,
) -> BTreeMap<String, Value> {
    let mut patch = BTreeMap::new();
    if let Some(d) = dirty
        && owner_fields.get("workspaceDirty").and_then(Value::as_bool) != Some(d)
    {
        patch.insert("workspaceDirty".to_owned(), json!(d));
    }
    if let Some(u) = unpushed
        && owner_fields
            .get("workspaceUnpushed")
            .and_then(Value::as_bool)
            != Some(u)
    {
        patch.insert("workspaceUnpushed".to_owned(), json!(u));
    }
    patch
}

pub(crate) async fn sync_sink(sink: &LoroHistorySink, workdir: &Path) {
    sync_workspace_git_state(
        &sink.data_plane,
        &sink.push_sink,
        &sink.workspace_id,
        &sink.session_id,
        workdir,
    )
    .await;
}

/// Probes `workspaceDirty` and `workspaceUnpushed` independently and persists
/// only changed fields to the owner session's meta (matching TS
/// `turn-post-processing-service.ts::syncWorkspaceGitState`).
pub(crate) async fn sync_workspace_git_state(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    push_sink: &Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    workdir: &Path,
) {
    let dp_gate = Arc::clone(data_plane);
    let ws_gate = workspace_id.clone();
    let sid_gate = session_id.to_owned();
    let owner_session_id = match tokio::task::spawn_blocking(move || {
        resolve_owner_and_gate(dp_gate.as_ref(), &ws_gate, &sid_gate)
    })
    .await
    {
        Ok(Some(owner)) => owner,
        Ok(None) => return,
        Err(err) => {
            Err::<(), _>(err).log_debug_if_err("workspace_git_state.gate_join");
            return;
        }
    };

    let dir_dirty: PathBuf = workdir.to_path_buf();
    let dir_unpushed: PathBuf = workdir.to_path_buf();
    let (dirty_res, unpushed_res) = tokio::join!(
        tokio::task::spawn_blocking(move || probe_workspace_dirty(&dir_dirty)),
        tokio::task::spawn_blocking(move || probe_workspace_unpushed(&dir_unpushed)),
    );
    let dirty = dirty_res.ok().flatten();
    let unpushed = unpushed_res.ok().flatten();
    lody_telemetry::tracing::debug!(
        session_id = %session_id,
        dirty = ?dirty,
        unpushed = ?unpushed,
        "workspace_git_state.probed"
    );
    if dirty.is_none() && unpushed.is_none() {
        return;
    }

    let dp_write = Arc::clone(data_plane);
    let ws_write = workspace_id.clone();
    let owner_write = owner_session_id.clone();
    let wrote = tokio::task::spawn_blocking(move || -> bool {
        let Ok(Some(fresh_owner)) = dp_write.read_session_meta_fields_map(&ws_write, &owner_write)
        else {
            return false;
        };
        if is_project_run(&fresh_owner) {
            return false;
        }
        let patch = build_changed_patch(&fresh_owner, dirty, unpushed);
        if patch.is_empty() {
            return false;
        }
        match dp_write.update_loro_session_meta_fields(&ws_write, &owner_write, &patch) {
            Ok(()) => true,
            Err(err) => {
                lody_telemetry::tracing::debug!(
                    session_id = %owner_write,
                    error = %err,
                    "workspace_git_state.update_meta"
                );
                false
            }
        }
    })
    .await;

    if matches!(wrote, Ok(true))
        && let Some(sink) = push_sink.read().clone()
    {
        sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::finalize_runner::{
        FinalizationHooks, FinalizationRunnerInput, FinalizationStageBudgets,
        run_finalization_pipeline,
    };
    use lody_kernel::{FinalizationContext, TurnOutcome, TurnTerminalReason};
    use lody_ports::{
        ClockPort, DataPlaneDelta, DiffCaptureScope, DiffStorePort, PortResult, SessionId,
        TurnDiffSummary, TurnId, VirtualClock,
    };
    use parking_lot::Mutex;
    use std::collections::HashMap;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    #[derive(Default)]
    struct MockMetaDataPlane {
        metas: Mutex<HashMap<(String, String), Map<String, Value>>>,
        writes: Mutex<Vec<(String, BTreeMap<String, Value>)>>,
    }

    impl MockMetaDataPlane {
        fn seed(&self, ws: &str, sid: &str, fields: Value) {
            let map = fields.as_object().cloned().unwrap_or_default();
            self.metas
                .lock()
                .insert((ws.to_owned(), sid.to_owned()), map);
        }

        fn take_git_writes(&self) -> Vec<(String, BTreeMap<String, Value>)> {
            std::mem::take(&mut *self.writes.lock())
                .into_iter()
                .filter_map(|(sid, fields)| {
                    let git_only: BTreeMap<String, Value> = fields
                        .into_iter()
                        .filter(|(k, _)| k == "workspaceDirty" || k == "workspaceUnpushed")
                        .collect();
                    (!git_only.is_empty()).then_some((sid, git_only))
                })
                .collect()
        }

        fn get_bool(&self, ws: &str, sid: &str, key: &str) -> Option<bool> {
            self.metas
                .lock()
                .get(&(ws.to_owned(), sid.to_owned()))
                .and_then(|m| m.get(key))
                .and_then(Value::as_bool)
        }
    }

    impl DataPlaneSyncPort for MockMetaDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<lody_ports::DataPlaneSyncResult> {
            Ok(lody_ports::DataPlaneSyncResult {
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
        ) -> PortResult<Option<Map<String, Value>>> {
            Ok(self
                .metas
                .lock()
                .get(&(ws.0.clone(), sid.to_owned()))
                .cloned())
        }
        fn update_loro_session_meta_fields(
            &self,
            ws: &WorkspaceId,
            sid: &str,
            fields: &BTreeMap<String, Value>,
        ) -> PortResult<()> {
            self.writes.lock().push((sid.to_owned(), fields.clone()));
            let mut guard = self.metas.lock();
            let entry = guard.entry((ws.0.clone(), sid.to_owned())).or_default();
            for (k, v) in fields {
                entry.insert(k.clone(), v.clone());
            }
            Ok(())
        }
    }

    struct CountingPushSink(AtomicUsize);

    impl DataPlanePushSink for CountingPushSink {
        fn notify_room_updated(&self, _: &str, room: DataPlaneRoom) {
            if matches!(room, DataPlaneRoom::Meta) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    struct NoopDiffStore;

    impl DiffStorePort for NoopDiffStore {
        fn capture_turn_snapshot(
            &self,
            _: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
            _: &Path,
            _: &DiffCaptureScope,
            _: i64,
        ) -> PortResult<TurnDiffSummary> {
            Ok(TurnDiffSummary {
                session_id: sid.clone(),
                turn_id: tid.clone(),
                files: Vec::new(),
            })
        }
        fn read_turn_diff(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: i64,
        ) -> PortResult<Option<TurnDiffSummary>> {
            Ok(None)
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
            .output()
            .expect("spawn git");
        assert!(
            status.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&status.stderr)
        );
    }

    fn make_repo_with_upstream() -> (TempDir, PathBuf) {
        let tmp = TempDir::new().expect("tempdir");
        let bare = tmp.path().join("remote.git");
        let work = tmp.path().join("work");
        fs::create_dir_all(&bare).unwrap();
        git(&bare, &["init", "--bare", "-b", "main"]);
        git(tmp.path(), &["clone", bare.to_str().unwrap(), "work"]);
        git(&work, &["checkout", "-B", "main"]);
        fs::write(work.join("README.md"), "hello\n").unwrap();
        git(&work, &["add", "README.md"]);
        git(&work, &["commit", "-m", "init"]);
        git(&work, &["push", "-u", "origin", "main"]);
        (tmp, work)
    }

    fn make_sink(
        dp: &Arc<MockMetaDataPlane>,
        push: &Arc<CountingPushSink>,
        ws: &WorkspaceId,
        sid: &str,
    ) -> LoroHistorySink {
        let dp_dyn: Arc<dyn DataPlaneSyncPort> = dp.clone();
        let push_dyn: Arc<dyn DataPlanePushSink> = push.clone();
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_000));
        LoroHistorySink {
            data_plane: dp_dyn,
            push_sink: Arc::new(RwLock::new(Some(push_dyn))),
            roost_mutated: Arc::new(RwLock::new(None)),
            clock,
            workspace_id: ws.clone(),
            session_id: sid.to_owned(),
            is_roost: false,
            writer: None,
            unconfirmed_write_error: Arc::new(Mutex::new(None)),
            pending_tool_details: Default::default(),
        }
    }

    async fn run_finalize(
        ws: &WorkspaceId,
        sid: &str,
        sink: &LoroHistorySink,
        dir: &Path,
        outcome: TurnOutcome,
    ) {
        let diff_store: Arc<dyn DiffStorePort> = Arc::new(NoopDiffStore);
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_000));
        let reason = match outcome {
            TurnOutcome::Canceled => TurnTerminalReason::Canceled,
            _ => TurnTerminalReason::Completed,
        };
        let _report = run_finalization_pipeline(
            FinalizationRunnerInput {
                workspace_id: ws,
                session_id: sid,
                turn_id: "t-1",
                assistant_id: "a-1",
                outcome,
                reason: &reason,
                finalization_ctx: FinalizationContext {
                    has_visible_output: true,
                    prompt_started: true,
                    has_pending_permissions: false,
                    has_native_background_work: false,
                    has_worktree_or_project: true,
                    is_delegated_child: false,
                    is_encrypted_workspace: false,
                    cancel_outcome_already_persisted: true,
                },
                error_text: None,
                error_failure: None,
                workdir: Some(dir.to_path_buf()),
                diff_scope: DiffCaptureScope::UncommittedOnly,
                diff_store: &diff_store,
                clock: &clock,
                sink,
                cancel_signal: None,
                phase_before: "settling",
                phase_after: "idle",
                budgets: FinalizationStageBudgets::default(),
            },
            FinalizationHooks::default(),
        )
        .await;
    }

    #[tokio::test]
    async fn finalize_syncs_dirty_and_unpushed_only_when_changed() {
        let (_tmp, work) = make_repo_with_upstream();
        let ws = WorkspaceId("ws-1".to_owned());
        let dp = Arc::new(MockMetaDataPlane::default());
        let push = Arc::new(CountingPushSink(AtomicUsize::new(0)));
        dp.seed(
            "ws-1",
            "s-owner",
            json!({ "project": { "kind": "github", "repoFullName": "org/repo" } }),
        );
        let sink = make_sink(&dp, &push, &ws, "s-owner");

        // Clean + pushed: writes false/false once (EndAcpState + SetIdle + git state = 3 meta notifies).
        run_finalize(&ws, "s-owner", &sink, &work, TurnOutcome::Completed).await;
        let writes = dp.take_git_writes();
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].0, "s-owner");
        assert_eq!(writes[0].1.get("workspaceDirty"), Some(&json!(false)));
        assert_eq!(writes[0].1.get("workspaceUnpushed"), Some(&json!(false)));
        let notifies_after_first = push.0.load(Ordering::SeqCst);
        assert_eq!(notifies_after_first, 3);

        // Repeat with no change: zero git-state writes, and only EndAcpState + SetIdle notify (2).
        run_finalize(&ws, "s-owner", &sink, &work, TurnOutcome::Completed).await;
        assert!(dp.take_git_writes().is_empty());
        let notifies_after_noop = push.0.load(Ordering::SeqCst);
        assert_eq!(notifies_after_noop - notifies_after_first, 2);

        // Uncommitted edit + cancelled turn: writes ONLY workspaceDirty=true (SetIdle + git state = 2).
        fs::write(work.join("dirty.txt"), "wip\n").unwrap();
        run_finalize(&ws, "s-owner", &sink, &work, TurnOutcome::Canceled).await;
        let writes = dp.take_git_writes();
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].1.len(), 1);
        assert_eq!(writes[0].1.get("workspaceDirty"), Some(&json!(true)));
        assert_eq!(push.0.load(Ordering::SeqCst) - notifies_after_noop, 2);

        // Commit without pushing: flips dirty=false and unpushed=true.
        git(&work, &["add", "dirty.txt"]);
        git(&work, &["commit", "-m", "local commit"]);
        run_finalize(&ws, "s-owner", &sink, &work, TurnOutcome::Completed).await;
        let writes = dp.take_git_writes();
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].1.get("workspaceDirty"), Some(&json!(false)));
        assert_eq!(writes[0].1.get("workspaceUnpushed"), Some(&json!(true)));
        assert_eq!(
            dp.get_bool("ws-1", "s-owner", "workspaceUnpushed"),
            Some(true)
        );
    }

    #[tokio::test]
    async fn child_tab_writes_to_owner_and_skips_local_only_or_project_run() {
        let (_tmp, work) = make_repo_with_upstream();
        let ws = WorkspaceId("ws-1".to_owned());
        let dp = Arc::new(MockMetaDataPlane::default());
        let push = Arc::new(CountingPushSink(AtomicUsize::new(0)));
        dp.seed(
            "ws-1",
            "s-owner",
            json!({
                "project": {
                    "kind": "local",
                    "localProjectId": "p1",
                    "remoteRepo": { "provider": "gitlab", "baseUrl": "https://gitlab.example", "repoPath": "team/app" }
                }
            }),
        );
        dp.seed("ws-1", "s-child", json!({ "parentSessionId": "s-owner" }));
        fs::write(work.join("wip.txt"), "x").unwrap();

        let child_sink = make_sink(&dp, &push, &ws, "s-child");
        run_finalize(&ws, "s-child", &child_sink, &work, TurnOutcome::Completed).await;
        let writes = dp.take_git_writes();
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].0, "s-owner");
        assert_eq!(writes[0].1.get("workspaceDirty"), Some(&json!(true)));

        // Local project without remoteRepo: skipped.
        dp.seed(
            "ws-1",
            "s-local",
            json!({ "project": { "kind": "local", "localProjectId": "p2" } }),
        );
        let local_sink = make_sink(&dp, &push, &ws, "s-local");
        run_finalize(&ws, "s-local", &local_sink, &work, TurnOutcome::Completed).await;
        assert!(dp.take_git_writes().is_empty());

        // Project-group root: skipped.
        dp.seed(
            "ws-1",
            "s-group",
            json!({
                "project": { "kind": "github", "repoFullName": "org/repo" },
                "projectRun": { "members": {} }
            }),
        );
        let group_sink = make_sink(&dp, &push, &ws, "s-group");
        run_finalize(&ws, "s-group", &group_sink, &work, TurnOutcome::Completed).await;
        assert!(dp.take_git_writes().is_empty());
    }

    #[tokio::test]
    async fn inconclusive_unpushed_preserves_existing_durable_value() {
        let (_tmp, work) = make_repo_with_upstream();
        // Detach from upstream so `rev-list @{u}..HEAD` fails.
        git(&work, &["branch", "--unset-upstream"]);
        let ws = WorkspaceId("ws-1".to_owned());
        let dp = Arc::new(MockMetaDataPlane::default());
        let push = Arc::new(CountingPushSink(AtomicUsize::new(0)));
        dp.seed(
            "ws-1",
            "s-1",
            json!({
                "project": { "kind": "github", "repoFullName": "org/repo" },
                "workspaceUnpushed": true
            }),
        );
        fs::write(work.join("a.txt"), "dirty").unwrap();
        let sink = make_sink(&dp, &push, &ws, "s-1");
        run_finalize(&ws, "s-1", &sink, &work, TurnOutcome::Completed).await;
        let writes = dp.take_git_writes();
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].1.get("workspaceDirty"), Some(&json!(true)));
        assert!(!writes[0].1.contains_key("workspaceUnpushed"));
        assert_eq!(dp.get_bool("ws-1", "s-1", "workspaceUnpushed"), Some(true));
    }
}
