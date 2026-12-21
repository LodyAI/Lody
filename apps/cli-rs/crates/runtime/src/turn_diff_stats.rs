use crate::DaemonDependencies;
use crate::loro_workdir::ts_local_repo_keys;
use lody_ports::{
    ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, LocalProjectId, PortError,
    PortResult, SessionId, WorkspaceDiffGitResult, WorkspaceDiffLineCounts, WorkspaceDiffSummary,
    WorkspaceDiffSummaryScope, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::{Mutex, RwLock};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::{Semaphore, watch};
use tokio_util::sync::CancellationToken;

const DIFF_STATS_MAX_CONCURRENCY: usize = 4;
const DIFF_STATS_MAX_PENDING: usize = 64;
const DIFF_STATS_COMPUTE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
const MAX_PARENT_HOPS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PersistedDiffCount {
    add: u64,
    del: u64,
    files: u64,
}

impl PersistedDiffCount {
    fn from_summary(summary: WorkspaceDiffSummary, previous: Option<Self>) -> Self {
        Self {
            add: summary
                .all_change
                .map(|c| c.add)
                .or_else(|| previous.map(|p| p.add))
                .unwrap_or(0),
            del: summary
                .all_change
                .map(|c| c.del)
                .or_else(|| previous.map(|p| p.del))
                .unwrap_or(0),
            files: summary.files,
        }
    }

    fn from_value(value: Option<&Value>) -> Option<Self> {
        let obj = value?.as_object()?;
        let add = obj.get("add")?.as_u64()?;
        let del = obj.get("del")?.as_u64()?;
        let files = obj.get("files")?.as_u64()?;
        Some(Self { add, del, files })
    }

    fn to_json(self) -> Value {
        json!({
            "add": self.add,
            "del": self.del,
            "files": self.files,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ResolvedRootPolicy {
    Single {
        scope: WorkspaceDiffSummaryScope,
        base_branch: Option<String>,
        workdir: Option<PathBuf>,
    },
    ProjectRun {
        members: BTreeMap<String, ProjectRunMemberSpec>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProjectRunMemberSpec {
    base_branch: Option<String>,
    dir: Option<PathBuf>,
}

enum ComputedStatsOutcome {
    Single {
        summary: Option<WorkspaceDiffSummary>,
    },
    ProjectRun {
        member_summaries: BTreeMap<String, Option<WorkspaceDiffSummary>>,
        all_changes: Option<WorkspaceDiffSummary>,
        complete: bool,
    },
    Canceled,
}

#[derive(Default)]
struct OwnerState {
    dirty: bool,
    active_cancel: Option<Arc<AtomicBool>>,
}

struct TaskCounterGuard {
    coordinator: Arc<DiffStatsCoordinator>,
}

impl Drop for TaskCounterGuard {
    fn drop(&mut self) {
        self.coordinator
            .pending_tx
            .send_modify(|count| *count = count.saturating_sub(1));
    }
}

struct OwnerWorkerGuard {
    coordinator: Arc<DiffStatsCoordinator>,
    key: Option<(String, String)>,
}

impl Drop for OwnerWorkerGuard {
    fn drop(&mut self) {
        if let Some(key) = &self.key {
            self.coordinator.owners.lock().remove(key);
        }
    }
}

/// Bounded, coalesced, non-blocking publisher for `SessionMeta` workspace diff statistics.
pub(crate) struct DiffStatsCoordinator {
    deps: Arc<DaemonDependencies>,
    data_plane_slot: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
    push_sink_slot: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    data_dir: RwLock<Option<PathBuf>>,
    shutdown_token: CancellationToken,
    semaphore: Arc<Semaphore>,
    pending_tx: watch::Sender<usize>,
    owners: Mutex<HashMap<(String, String), OwnerState>>,
}

impl DiffStatsCoordinator {
    /// Creates a cycle-free coordinator backed by shared daemon dependencies and data-plane slots.
    pub(crate) fn new(
        deps: Arc<DaemonDependencies>,
        data_plane_slot: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
        push_sink_slot: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
        data_dir: Option<PathBuf>,
        shutdown_token: CancellationToken,
    ) -> Self {
        let (pending_tx, _pending_rx) = watch::channel(0usize);
        Self {
            deps,
            data_plane_slot,
            push_sink_slot,
            data_dir: RwLock::new(data_dir),
            shutdown_token,
            semaphore: Arc::new(Semaphore::new(DIFF_STATS_MAX_CONCURRENCY)),
            pending_tx,
            owners: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn set_data_dir(&self, data_dir: Option<PathBuf>) {
        *self.data_dir.write() = data_dir;
    }

    pub(crate) fn cancel_all(&self) {
        self.shutdown_token.cancel();
        let guard = self.owners.lock();
        for state in guard.values() {
            if let Some(flag) = &state.active_cancel {
                flag.store(true, Ordering::Release);
            }
        }
    }

    /// Schedules an asynchronous diff-stats refresh without opening FI/FIS or blocking settlement.
    pub(crate) fn schedule_for_session_turn(
        self: &Arc<Self>,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        if self.shutdown_token.is_cancelled() || session_id.trim().is_empty() {
            return;
        }
        if self.data_plane_slot.read().is_none() {
            return;
        }
        // Bound unresolved lookups as well as active Git operations. A dropped
        // best-effort refresh preserves the last confirmed summary.
        if !self.pending_tx.send_if_modified(|count| {
            if *count >= DIFF_STATS_MAX_PENDING {
                return false;
            }
            *count += 1;
            true
        }) {
            return;
        }

        let coordinator = Arc::clone(self);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        let guard = TaskCounterGuard {
            coordinator: Arc::clone(&coordinator),
        };
        drop(tokio::spawn(async move {
            let _task_guard = guard;
            coordinator.process_session_trigger(ws, sid).await;
        }));
    }

    #[cfg(test)]
    pub(crate) async fn wait_until_idle(&self) {
        let mut rx = self.pending_tx.subscribe();
        drop(rx.wait_for(|&count| count == 0).await);
    }

    async fn process_session_trigger(
        self: &Arc<Self>,
        workspace_id: WorkspaceId,
        session_id: String,
    ) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let Some(data_plane) = self.data_plane_slot.read().clone() else {
            return;
        };
        let deps = Arc::clone(&self.deps);
        let ws = workspace_id.clone();
        let sid = session_id.clone();
        let dp_read = Arc::clone(&data_plane);
        let owner_res = tokio::task::spawn_blocking(move || {
            resolve_authoritative_owner(dp_read.as_ref(), &deps.machine_id.0, &ws, &sid)
        })
        .await;
        let Ok(Ok(Some((owner_sid, _owner_fields)))) = owner_res else {
            return;
        };

        let key = (workspace_id.0.clone(), owner_sid.clone());
        {
            let mut owners = self.owners.lock();
            if let Some(state) = owners.get_mut(&key) {
                state.dirty = true;
                if let Some(flag) = &state.active_cancel {
                    flag.store(true, Ordering::Release);
                }
                return;
            }
            owners.insert(key.clone(), OwnerState::default());
        }
        let mut worker_guard = OwnerWorkerGuard {
            coordinator: Arc::clone(self),
            key: Some(key.clone()),
        };

        loop {
            if self.shutdown_token.is_cancelled() {
                break;
            }

            let cancel_flag = Arc::new(AtomicBool::new(false));
            {
                let mut owners = self.owners.lock();
                let Some(state) = owners.get_mut(&key) else {
                    break;
                };
                state.dirty = false;
                state.active_cancel = Some(Arc::clone(&cancel_flag));
            }

            let permit = tokio::select! {
                biased;
                _ = self.shutdown_token.cancelled() => break,
                res = Arc::clone(&self.semaphore).acquire_owned() => match res {
                    Ok(permit) => permit,
                    Err(_) => break,
                }
            };

            self.run_single_owner_refresh(&data_plane, &workspace_id, &owner_sid, &cancel_flag)
                .await;
            drop(permit);
            let mut owners = self.owners.lock();
            if !owners.get(&key).is_some_and(|state| state.dirty) {
                // Retirement and last-trigger admission must use the same lock.
                owners.remove(&key);
                worker_guard.key = None;
                break;
            }
        }
    }

    async fn run_single_owner_refresh(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        owner_sid: &str,
        cancel_flag: &Arc<AtomicBool>,
    ) {
        let initial_policy = match self
            .resolve_owner_policy(data_plane, workspace_id, owner_sid)
            .await
        {
            Ok(Some(policy)) => policy,
            _ => return,
        };

        if self.shutdown_token.is_cancelled() || cancel_flag.load(Ordering::Acquire) {
            return;
        }

        let dp_compute = Arc::clone(data_plane);
        let owner_compute = owner_sid.to_owned();
        let deps_compute = Arc::clone(&self.deps);
        let ws_compute = workspace_id.clone();
        let cancel_compute = Arc::clone(cancel_flag);
        let policy_compute = initial_policy.clone();
        let mut computation = tokio::task::spawn_blocking(move || {
            compute_stats_for_policy(
                &deps_compute,
                &ws_compute,
                dp_compute.as_ref(),
                &owner_compute,
                &policy_compute,
                &cancel_compute,
            )
        });
        // Keep the permit until the blocking worker has observed cancellation.
        let computed =
            match tokio::time::timeout(DIFF_STATS_COMPUTE_TIMEOUT, &mut computation).await {
                Ok(result) => result,
                Err(_) => {
                    cancel_flag.store(true, Ordering::Release);
                    computation.await
                }
            };

        let Ok(outcome) = computed else {
            return;
        };
        if matches!(outcome, ComputedStatsOutcome::Canceled) {
            return;
        }

        if self.shutdown_token.is_cancelled() || cancel_flag.load(Ordering::Acquire) {
            return;
        }

        let (fresh_fields, fresh_policy) = match self
            .resolve_fresh_owner_fields_and_policy(data_plane, workspace_id, owner_sid)
            .await
        {
            Ok(Some(pair)) => pair,
            _ => return,
        };
        if fresh_policy != initial_policy
            || !self
                .data_plane_slot
                .read()
                .as_ref()
                .is_some_and(|dp| Arc::ptr_eq(dp, data_plane))
        {
            return;
        }

        let Some(patch) = build_session_meta_diff_patch(&fresh_fields, outcome) else {
            return;
        };

        let dp_write = Arc::clone(data_plane);
        let ws_write = workspace_id.clone();
        let owner_write = owner_sid.to_string();
        let cancel_write = Arc::clone(cancel_flag);
        let shutdown = self.shutdown_token.clone();
        let write_res = tokio::task::spawn_blocking(move || {
            if shutdown.is_cancelled() || cancel_write.load(Ordering::Acquire) {
                return Ok(false);
            }
            dp_write.compare_and_update_diff_stats(&ws_write, &owner_write, &fresh_fields, &patch)
        })
        .await;

        match write_res {
            Ok(Ok(false)) => {}
            Ok(Ok(true)) => {
                if let Some(sink) = self.push_sink_slot.read().clone() {
                    sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
                }
            }
            Ok(Err(err)) => {
                Err::<(), _>(err).log_warn_if_err("turn_diff_stats.update_loro_session_meta");
            }
            Err(err) => {
                Err::<(), _>(err).log_warn_if_err("turn_diff_stats.update_meta_join");
            }
        }
    }

    async fn resolve_owner_policy(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        owner_sid: &str,
    ) -> PortResult<Option<ResolvedRootPolicy>> {
        self.resolve_fresh_owner_fields_and_policy(data_plane, workspace_id, owner_sid)
            .await
            .map(|opt| opt.map(|(_, policy)| policy))
    }

    async fn resolve_fresh_owner_fields_and_policy(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        owner_sid: &str,
    ) -> PortResult<Option<(Map<String, Value>, ResolvedRootPolicy)>> {
        let dp = Arc::clone(data_plane);
        let deps = Arc::clone(&self.deps);
        let data_dir = self.data_dir.read().clone();
        let ws = workspace_id.clone();
        let sid = owner_sid.to_string();

        tokio::task::spawn_blocking(move || {
            let Some((resolved_owner_sid, fields)) =
                resolve_authoritative_owner(dp.as_ref(), &deps.machine_id.0, &ws, &sid)?
            else {
                return Ok(None);
            };
            if resolved_owner_sid != sid {
                return Ok(None);
            }
            let policy = resolve_root_policy_from_owner_fields(
                &deps,
                data_dir.as_deref(),
                &ws,
                &resolved_owner_sid,
                &fields,
            );
            Ok(Some((fields, policy)))
        })
        .await
        .unwrap_or_else(|err| {
            Err(PortError::new(
                lody_ports::PortErrorKind::Internal,
                format!("diff-stats policy task failed: {err}"),
            ))
        })
    }
}

fn collect_diff_store_session_ids(
    dp: &dyn DataPlaneSyncPort,
    ws: &WorkspaceId,
    owner: &str,
    machine: &str,
) -> Option<Vec<SessionId>> {
    let mut ids = vec![SessionId(owner.to_string())];
    if let Some(children) = dp.list_diff_children(ws, machine, owner).ok()? {
        ids.extend(children);
        return Some(ids);
    }
    for (sid, fields) in dp.list_workspace_session_meta_fields(ws).ok()? {
        if !is_deleted_fields(&fields)
            && is_machine_authorized(&fields, machine)
            && non_empty_str(fields.get("parentSessionId")).as_deref() == Some(owner)
        {
            ids.push(SessionId(sid));
        }
    }
    Some(ids)
}

fn non_empty_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn is_deleted_fields(fields: &Map<String, Value>) -> bool {
    fields
        .get("deleted")
        .or_else(|| fields.get("isDeleted"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || fields.get("deletedAt").is_some_and(|v| !v.is_null())
}

fn is_archived_fields(fields: &Map<String, Value>) -> bool {
    fields
        .get("isArchived")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || fields.get("archivedAt").is_some_and(|v| !v.is_null())
        || (fields.get("isArchived").and_then(Value::as_bool) != Some(false)
            && fields
                .get("status")
                .and_then(|v| v.get("type").unwrap_or(v).as_str())
                == Some("archived"))
}

fn is_machine_authorized(fields: &Map<String, Value>, expected_machine_id: &str) -> bool {
    !expected_machine_id.is_empty()
        && fields.get("machineId").and_then(Value::as_str) == Some(expected_machine_id)
}

fn resolve_authoritative_owner(
    data_plane: &dyn DataPlaneSyncPort,
    expected_machine_id: &str,
    workspace_id: &WorkspaceId,
    start_session_id: &str,
) -> PortResult<Option<(String, Map<String, Value>)>> {
    let mut visited = BTreeSet::new();
    let mut current_sid = start_session_id.to_string();

    for _ in 0..MAX_PARENT_HOPS {
        if !visited.insert(current_sid.clone()) {
            return Ok(None);
        }
        let Some(fields) = data_plane.read_session_meta_fields_map(workspace_id, &current_sid)?
        else {
            return Ok(None);
        };
        if is_deleted_fields(&fields)
            || is_archived_fields(&fields)
            || !is_machine_authorized(&fields, expected_machine_id)
        {
            return Ok(None);
        }
        if let Some(parent_sid) = non_empty_str(fields.get("parentSessionId")) {
            current_sid = parent_sid;
            continue;
        }
        return Ok(Some((current_sid, fields)));
    }
    Ok(None)
}

fn sanitize_safe_segment(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains(['/', '\\', '\0'])
        || trimmed.contains("..")
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn sanitize_worktree_session_segment(session_id: &str) -> Option<String> {
    let safe = sanitize_safe_segment(session_id)?;
    let filtered: String = safe
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if filtered.is_empty() || filtered != session_id {
        return None;
    }
    Some(filtered)
}

fn validate_relative_member_path(rel_path: &str) -> Option<String> {
    if rel_path.is_empty() || rel_path.contains('\0') || rel_path.starts_with('/') {
        return None;
    }
    let mut normalized = Vec::new();
    for component in Path::new(rel_path).components() {
        match component {
            Component::Normal(part) => {
                let s = part.to_str()?;
                if s.is_empty() || s == ".git" {
                    return None;
                }
                normalized.push(s.to_string());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if normalized.is_empty() {
        return None;
    }
    Some(normalized.join("/"))
}

fn resolve_contained_member_dir(group_root: &Path, member_rel_path: &str) -> Option<PathBuf> {
    let expected_rel = validate_relative_member_path(member_rel_path)?;
    let canonical_root = std::fs::canonicalize(group_root).ok()?;
    let candidate = canonical_root.join(&expected_rel);
    let canonical_member = std::fs::canonicalize(&candidate).ok()?;
    if !canonical_member.is_dir() {
        return None;
    }
    let rel = canonical_member.strip_prefix(&canonical_root).ok()?;
    let rel_posix: String = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str().map(ToOwned::to_owned),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");
    if rel_posix != expected_rel {
        return None;
    }
    Some(canonical_member)
}

fn resolve_local_project_root_ro(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    project_obj: &Map<String, Value>,
) -> Option<PathBuf> {
    let pid = LocalProjectId(non_empty_str(
        project_obj
            .get("localProjectId")
            .or_else(|| project_obj.get("id")),
    )?);
    let record = crate::project_ops::get_session_project(deps, workspace_id, &pid).ok()??;
    (record.project_id == pid && record.root_path.is_absolute()).then_some(record.root_path)
}

fn verified_worktree(data_dir: Option<&Path>, path: &Path) -> Option<PathBuf> {
    let base = data_dir?;
    let suffix = path.strip_prefix(base.join("repos")).ok()?;
    let resolved = std::fs::canonicalize(path).ok()?;
    let expected = std::fs::canonicalize(base).ok()?.join("repos").join(suffix);
    (resolved.is_dir() && resolved == expected).then_some(resolved)
}

fn resolve_root_policy_from_owner_fields(
    deps: &DaemonDependencies,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    owner_sid: &str,
    fields: &Map<String, Value>,
) -> ResolvedRootPolicy {
    if let Some(project_run) = fields.get("projectRun").and_then(Value::as_object) {
        let group_root = non_empty_str(project_run.get("root"))
            .and_then(|root| sanitize_safe_segment(&root))
            .and_then(|safe_root| {
                let safe_sid = sanitize_worktree_session_segment(owner_sid)?;
                data_dir.map(|dir| {
                    dir.join("repos")
                        .join(safe_root)
                        .join("worktrees")
                        .join(safe_sid)
                })
            })
            .and_then(|root| verified_worktree(data_dir, &root));

        let mut members = BTreeMap::new();
        if let Some(raw_members) = project_run.get("members").and_then(Value::as_object) {
            for (member_id, member) in raw_members {
                let Some(member_obj) = member.as_object() else {
                    continue;
                };
                let access = non_empty_str(member_obj.get("access"));
                if matches!(access.as_deref(), Some("additional" | "link")) {
                    continue;
                }
                let base_branch = non_empty_str(member_obj.get("base"));
                let member_rel_path = non_empty_str(member_obj.get("path"));
                let resolved_dir = group_root.as_deref().and_then(|root| {
                    member_rel_path
                        .as_deref()
                        .and_then(|rel| resolve_contained_member_dir(root, rel))
                });
                members.insert(
                    member_id.clone(),
                    ProjectRunMemberSpec {
                        base_branch,
                        dir: resolved_dir,
                    },
                );
            }
        }
        return ResolvedRootPolicy::ProjectRun { members };
    }

    let project_obj = fields.get("project").and_then(Value::as_object);
    let project_kind =
        project_obj.and_then(|p| non_empty_str(p.get("kind").or_else(|| p.get("type"))));
    let use_worktree = project_obj
        .and_then(|p| p.get("useWorktree"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || fields
            .get("isWorktree")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let base_branch = non_empty_str(fields.get("baseBranch"))
        .or_else(|| project_obj.and_then(|p| non_empty_str(p.get("branch"))));
    let repo_full_name = non_empty_str(fields.get("repoFullName")).or_else(|| {
        project_obj.and_then(|p| {
            non_empty_str(
                p.get("repoFullName")
                    .or_else(|| p.get("githubRepoFullName")),
            )
        })
    });

    let scope = if project_kind.as_deref() == Some("github")
        || (project_kind.as_deref() == Some("local") && use_worktree)
    {
        WorkspaceDiffSummaryScope::Branch
    } else {
        WorkspaceDiffSummaryScope::Uncommitted
    };

    let workdir = match project_kind.as_deref() {
        Some("local") => {
            let root =
                project_obj.and_then(|p| resolve_local_project_root_ro(deps, workspace_id, p));
            match root {
                Some(project_root) if use_worktree => {
                    let sid = SessionId(owner_sid.to_string());
                    ts_local_repo_keys(&project_root)
                        .into_iter()
                        .filter_map(|key| {
                            deps.worktree.resolve_session_worktree_path(&key, &sid).ok()
                        })
                        .find_map(|p| verified_worktree(data_dir, &p))
                }
                Some(project_root) if project_root.is_dir() => Some(project_root),
                _ => None,
            }
        }
        Some("github") => repo_full_name
            .as_deref()
            .filter(|repo| lody_ports::backend::GithubRepository::valid_full_name(repo))
            .and_then(|repo| {
                let key = format!("github---{}", repo.to_ascii_lowercase().replace('/', "---"));
                deps.worktree
                    .resolve_session_worktree_path(&key, &SessionId(owner_sid.to_string()))
                    .ok()
            })
            .and_then(|p| verified_worktree(data_dir, &p)),
        Some(_) => None,
        None if use_worktree || project_obj.is_some() => None,
        None => data_dir.and_then(|dir| {
            let base = std::fs::canonicalize(dir).ok()?;
            let path = base.join("chats").join(sanitize_safe_segment(owner_sid)?);
            (path.is_dir() && std::fs::canonicalize(&path).ok()? == path).then_some(path)
        }),
    };

    let canonical_dir = workdir
        .as_deref()
        .and_then(|dir| std::fs::canonicalize(dir).ok());
    ResolvedRootPolicy::Single {
        scope,
        base_branch,
        workdir: canonical_dir,
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_single_root_summary(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    dp: &dyn DataPlaneSyncPort,
    owner_sid: &str,
    workdir: &Path,
    scope: WorkspaceDiffSummaryScope,
    base_branch: Option<&str>,
    cancel: &AtomicBool,
) -> Result<Option<WorkspaceDiffSummary>, ()> {
    let clock: &dyn ClockPort = deps.clock.as_ref();
    match deps.worktree.compute_git_diff_summary(
        workdir,
        scope,
        base_branch,
        Some(clock),
        Some(cancel),
    ) {
        WorkspaceDiffGitResult::Ready(summary) => Ok(Some(summary)),
        WorkspaceDiffGitResult::Canceled => Err(()),
        WorkspaceDiffGitResult::Unavailable(_) => Ok(None),
        WorkspaceDiffGitResult::NotAGitWorktree | WorkspaceDiffGitResult::NoCommits => {
            if cancel.load(Ordering::Acquire) {
                return Err(());
            }
            let Some(related_sessions) =
                collect_diff_store_session_ids(dp, workspace_id, owner_sid, &deps.machine_id.0)
            else {
                return Ok(None);
            };
            let now_ms = i64::try_from(deps.clock.now_epoch_ms().as_u64()).unwrap_or(i64::MAX);
            Ok(deps.worktree.compute_diff_store_summary(
                deps.diff_store.as_ref(),
                workspace_id,
                &related_sessions,
                workdir,
                now_ms,
                Some(cancel),
            ))
        }
    }
}

fn compute_stats_for_policy(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    dp: &dyn DataPlaneSyncPort,
    owner_sid: &str,
    policy: &ResolvedRootPolicy,
    cancel: &AtomicBool,
) -> ComputedStatsOutcome {
    if cancel.load(Ordering::Acquire) {
        return ComputedStatsOutcome::Canceled;
    }
    match policy {
        ResolvedRootPolicy::Single {
            scope,
            base_branch,
            workdir,
            ..
        } => {
            let Some(dir) = workdir.as_deref() else {
                return ComputedStatsOutcome::Single { summary: None };
            };
            match compute_single_root_summary(
                deps,
                workspace_id,
                dp,
                owner_sid,
                dir,
                *scope,
                base_branch.as_deref(),
                cancel,
            ) {
                Ok(summary) => ComputedStatsOutcome::Single { summary },
                Err(()) => ComputedStatsOutcome::Canceled,
            }
        }
        ResolvedRootPolicy::ProjectRun { members, .. } => {
            let clock: &dyn ClockPort = deps.clock.as_ref();
            let mut member_summaries = BTreeMap::new();
            let mut complete = !members.is_empty();
            let mut total_files = 0u64;
            let mut total_add = 0u64;
            let mut total_del = 0u64;
            let mut all_lines_known = true;

            for (member_id, spec) in members {
                if cancel.load(Ordering::Acquire) {
                    return ComputedStatsOutcome::Canceled;
                }
                let Some(dir) = spec.dir.as_deref() else {
                    complete = false;
                    member_summaries.insert(member_id.clone(), None);
                    continue;
                };
                match deps.worktree.compute_git_diff_summary(
                    dir,
                    WorkspaceDiffSummaryScope::Branch,
                    spec.base_branch.as_deref(),
                    Some(clock),
                    Some(cancel),
                ) {
                    WorkspaceDiffGitResult::Ready(summary) => {
                        total_files = total_files.saturating_add(summary.files);
                        if let Some(lines) = summary.all_change {
                            total_add = total_add.saturating_add(lines.add);
                            total_del = total_del.saturating_add(lines.del);
                        } else {
                            all_lines_known = false;
                        }
                        member_summaries.insert(member_id.clone(), Some(summary));
                    }
                    WorkspaceDiffGitResult::Canceled => return ComputedStatsOutcome::Canceled,
                    WorkspaceDiffGitResult::NotAGitWorktree
                    | WorkspaceDiffGitResult::NoCommits
                    | WorkspaceDiffGitResult::Unavailable(_) => {
                        complete = false;
                        member_summaries.insert(member_id.clone(), None);
                    }
                }
            }

            let all_changes = complete.then_some(WorkspaceDiffSummary {
                all_change: all_lines_known.then_some(WorkspaceDiffLineCounts {
                    add: total_add,
                    del: total_del,
                }),
                files: total_files,
            });
            ComputedStatsOutcome::ProjectRun {
                member_summaries,
                all_changes,
                complete,
            }
        }
    }
}

fn build_session_meta_diff_patch(
    fresh_fields: &Map<String, Value>,
    outcome: ComputedStatsOutcome,
) -> Option<BTreeMap<String, Value>> {
    let current_all_change = PersistedDiffCount::from_value(
        fresh_fields
            .get("diffStats")
            .and_then(|v| v.get("allChange")),
    );

    let mut patch = BTreeMap::new();
    match outcome {
        ComputedStatsOutcome::Canceled => return None,
        ComputedStatsOutcome::Single { summary } => {
            if fresh_fields.contains_key("projectRun") {
                return None;
            }
            let summary = summary?;
            let next = PersistedDiffCount::from_summary(summary, current_all_change);
            if current_all_change == Some(next) {
                return None;
            }
            let mut diff_stats_obj = fresh_fields
                .get("diffStats")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            diff_stats_obj.insert("allChange".to_string(), next.to_json());
            patch.insert("diffStats".to_string(), Value::Object(diff_stats_obj));
        }
        ComputedStatsOutcome::ProjectRun {
            member_summaries,
            all_changes,
            complete,
        } => {
            let mut run_obj = fresh_fields
                .get("projectRun")
                .and_then(Value::as_object)?
                .clone();
            let mut members_changed = false;
            if let Some(members_obj) = run_obj.get_mut("members").and_then(Value::as_object_mut) {
                for (member_id, maybe_summary) in member_summaries {
                    let Some(summary) = maybe_summary else {
                        continue;
                    };
                    let Some(member_obj) = members_obj
                        .get_mut(&member_id)
                        .and_then(Value::as_object_mut)
                    else {
                        continue;
                    };
                    let prev_member_diff = PersistedDiffCount::from_value(member_obj.get("diff"));
                    let next_member_diff =
                        PersistedDiffCount::from_summary(summary, prev_member_diff);
                    if prev_member_diff == Some(next_member_diff) {
                        continue;
                    }
                    member_obj.insert("diff".to_string(), next_member_diff.to_json());
                    members_changed = true;
                }
            }
            if members_changed {
                patch.insert("projectRun".to_string(), Value::Object(run_obj));
            }
            if complete && let Some(summary) = all_changes {
                let next_total = PersistedDiffCount::from_summary(summary, current_all_change);
                if current_all_change != Some(next_total) {
                    let mut diff_stats_obj = fresh_fields
                        .get("diffStats")
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_default();
                    diff_stats_obj.insert("allChange".to_string(), next_total.to_json());
                    patch.insert("diffStats".to_string(), Value::Object(diff_stats_obj));
                }
            }
        }
    }

    if patch.is_empty() { None } else { Some(patch) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{SystemClock, SystemIdGenerator};
    use lody_ports::execution::{WorktreeLease, WorktreePort};
    use lody_ports::{
        AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmittedTurnInput,
        AgentConfigRecord, ArtifactRegistryPort, DataPlaneDelta, DataPlaneSyncResult, EnginePort,
        EpochKeyMaterial, HistoryPort, HistoryTurnRecord, InboxStorePort, InstalledArtifact,
        LocalProjectRecord, MachineId, ManagedArtifactSource, McpServerMount, PortErrorKind,
        QueuedDraftItem, SessionMetaSnapshot, StaticMachineIdentity, StorageLeaseMode, TurnId,
        UnavailableAutomationSandbox, UnavailableAutomationStore, UnavailableGithubPollerClient,
        UnavailablePrPollerStore, UnavailablePtyPort, UnavailableScheduleLedger,
        UnavailableScheduleRepo, WorkspaceSecurityMode,
    };
    use std::process::Command;
    use std::sync::atomic::AtomicUsize;
    use std::time::Duration;
    use tempfile::TempDir;

    struct RecordingPushSink {
        rooms: Mutex<Vec<(String, DataPlaneRoom)>>,
    }

    impl RecordingPushSink {
        fn new() -> Self {
            Self {
                rooms: Mutex::new(Vec::new()),
            }
        }

        fn meta_notifications(&self) -> usize {
            self.rooms
                .lock()
                .iter()
                .filter(|(_, r)| matches!(r, DataPlaneRoom::Meta))
                .count()
        }
    }

    impl DataPlanePushSink for RecordingPushSink {
        fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
            self.rooms.lock().push((workspace_id.to_string(), room));
        }

        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    struct FiSpyDataPlane {
        inner: Arc<lody_engine::LoroEngineHub>,
        opened_fi_rooms: Mutex<Vec<String>>,
    }

    impl FiSpyDataPlane {
        fn new(inner: Arc<lody_engine::LoroEngineHub>) -> Self {
            Self {
                inner,
                opened_fi_rooms: Mutex::new(Vec::new()),
            }
        }

        fn record_room(&self, room: &DataPlaneRoom) {
            if let DataPlaneRoom::FlockDoc { flock_doc_id } = room
                && (flock_doc_id.contains(":fi:") || flock_doc_id.contains(":fis:"))
            {
                self.opened_fi_rooms.lock().push(flock_doc_id.clone());
            }
        }
    }

    impl DataPlaneSyncPort for FiSpyDataPlane {
        fn export_room_delta(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
            have_version: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            self.record_room(room);
            DataPlaneSyncPort::export_room_delta(
                self.inner.as_ref(),
                workspace_id,
                room,
                have_version,
            )
        }

        fn import_room_delta(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
            payload: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            self.record_room(room);
            DataPlaneSyncPort::import_room_delta(self.inner.as_ref(), workspace_id, room, payload)
        }

        fn flock_put_batch(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
            entries: &[(&[&str], &Value)],
        ) -> PortResult<()> {
            self.record_room(room);
            DataPlaneSyncPort::flock_put_batch(self.inner.as_ref(), workspace_id, room, entries)
        }

        fn flock_scan_prefix(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
            prefix: &[&str],
        ) -> PortResult<Vec<(Vec<String>, Value)>> {
            self.record_room(room);
            DataPlaneSyncPort::flock_scan_prefix(self.inner.as_ref(), workspace_id, room, prefix)
        }

        fn list_workspace_session_meta_fields(
            &self,
            workspace_id: &WorkspaceId,
        ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
            DataPlaneSyncPort::list_workspace_session_meta_fields(self.inner.as_ref(), workspace_id)
        }

        fn read_session_meta_fields_map(
            &self,
            workspace_id: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Option<serde_json::Map<String, Value>>> {
            DataPlaneSyncPort::read_session_meta_fields_map(
                self.inner.as_ref(),
                workspace_id,
                session_id,
            )
        }

        fn compare_and_update_diff_stats(
            &self,
            workspace_id: &WorkspaceId,
            session_id: &str,
            expected: &serde_json::Map<String, Value>,
            fields: &BTreeMap<String, Value>,
        ) -> PortResult<bool> {
            self.inner
                .compare_and_update_diff_stats(workspace_id, session_id, expected, fields)
        }

        fn update_loro_session_meta_fields(
            &self,
            workspace_id: &WorkspaceId,
            session_id: &str,
            fields: &BTreeMap<String, Value>,
        ) -> PortResult<()> {
            DataPlaneSyncPort::update_loro_session_meta_fields(
                self.inner.as_ref(),
                workspace_id,
                session_id,
                fields,
            )
        }

        fn read_local_project_root(
            &self,
            workspace_id: &WorkspaceId,
            machine_id: &str,
            local_project_id: &str,
        ) -> PortResult<Option<PathBuf>> {
            DataPlaneSyncPort::read_local_project_root(
                self.inner.as_ref(),
                workspace_id,
                machine_id,
                local_project_id,
            )
        }

        fn mutate_loro_session_doc(
            &self,
            workspace_id: &WorkspaceId,
            session_id: &str,
            is_roost: bool,
            mutation: &lody_ports::LoroSessionDocMutation,
        ) -> PortResult<Option<String>> {
            DataPlaneSyncPort::mutate_loro_session_doc(
                self.inner.as_ref(),
                workspace_id,
                session_id,
                is_roost,
                mutation,
            )
        }
    }

    struct StubEngine;
    impl EnginePort for StubEngine {
        fn is_connected(&self) -> bool {
            false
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
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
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

    struct StubHistory;
    impl HistoryPort for StubHistory {
        fn backend_name(&self) -> &'static str {
            "stub"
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
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
        ) -> PortResult<bool> {
            Ok(true)
        }
    }

    struct StubInbox;
    impl InboxStorePort for StubInbox {
        fn store_name(&self) -> &'static str {
            "stub"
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
        fn record_delegated_result(
            &self,
            _: &lody_ports::DelegatedResultRecord,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
            Ok(())
        }
    }

    struct StubArtifacts;
    impl ArtifactRegistryPort for StubArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &ManagedArtifactSource::Disabled
        }
        fn resolve_acp_launch_spec(
            &self,
            cfg: &AgentConfigRecord,
            cwd: &Path,
            _: Vec<McpServerMount>,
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

                source_version: None,
            })
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::new(PortErrorKind::Unavailable, "stub"))
        }
    }

    struct StubAcp;
    impl AcpLauncherPort for StubAcp {
        fn max_concurrent_starts(&self) -> usize {
            2
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Err(PortError::new(PortErrorKind::Unavailable, "stub"))
        }
    }

    struct UnavailableGitWorktreePort;
    impl WorktreePort for UnavailableGitWorktreePort {
        fn supports_git_worktree(&self) -> bool {
            false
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
                branch_name: format!("branch-{}", sid.0),
                base_branch: base_branch.map(ToOwned::to_owned),
            })
        }
        fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
            Ok(())
        }
        fn compute_git_diff_summary(
            &self,
            _workdir: &Path,
            _scope: WorkspaceDiffSummaryScope,
            _base_branch: Option<&str>,
            _clock: Option<&dyn ClockPort>,
            _cancel: Option<&AtomicBool>,
        ) -> WorkspaceDiffGitResult {
            WorkspaceDiffGitResult::Unavailable("simulated failure".to_string())
        }
    }

    struct GatedCancelWorktreePort {
        started: std::sync::mpsc::Sender<()>,
        release: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        calls: AtomicUsize,
    }

    impl WorktreePort for GatedCancelWorktreePort {
        fn supports_git_worktree(&self) -> bool {
            false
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
                branch_name: format!("branch-{}", sid.0),
                base_branch: base_branch.map(ToOwned::to_owned),
            })
        }
        fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
            Ok(())
        }
        fn compute_git_diff_summary(
            &self,
            _workdir: &Path,
            _scope: WorkspaceDiffSummaryScope,
            _base_branch: Option<&str>,
            _clock: Option<&dyn ClockPort>,
            cancel: Option<&AtomicBool>,
        ) -> WorkspaceDiffGitResult {
            let idx = self.calls.fetch_add(1, Ordering::AcqRel);
            if idx == 0 {
                let _sent = self.started.send(());
                if let Some(rx) = self.release.lock().take() {
                    let _released = rx.recv();
                }
                if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                    return WorkspaceDiffGitResult::Canceled;
                }
                return WorkspaceDiffGitResult::Ready(WorkspaceDiffSummary {
                    all_change: Some(WorkspaceDiffLineCounts { add: 99, del: 99 }),
                    files: 99,
                });
            }
            WorkspaceDiffGitResult::Ready(WorkspaceDiffSummary {
                all_change: Some(WorkspaceDiffLineCounts { add: 2, del: 1 }),
                files: 1,
            })
        }
    }

    fn git(workdir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(["-C"])
            .arg(workdir)
            .args(args)
            .output()
            .expect("git run");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn init_git_repo(dir: &Path) {
        git(dir, &["init", "-b", "main"]);
        git(dir, &["config", "user.name", "Test"]);
        git(dir, &["config", "user.email", "test@example.com"]);
        std::fs::write(dir.join("base.txt"), "one\ntwo\n").expect("write base");
        git(dir, &["add", "base.txt"]);
        git(dir, &["commit", "-m", "init"]);
    }

    fn build_deps(
        hub: Arc<lody_engine::LoroEngineHub>,
        data_dir: Option<&Path>,
        override_worktree: Option<Arc<dyn WorktreePort>>,
    ) -> Arc<DaemonDependencies> {
        let mid = MachineId("machine-test".to_string());
        let diff_store: Arc<dyn lody_ports::DiffStorePort> = match data_dir {
            Some(dir) => Arc::new(lody_worktree::LocalTurnDiffStore::new(dir)),
            None => Arc::new(lody_worktree::LocalTurnDiffStore::new(
                std::env::temp_dir().join("lody-diff-stats-unused"),
            )),
        };
        let worktree: Arc<dyn WorktreePort> = override_worktree.unwrap_or_else(|| {
            Arc::new(lody_worktree::GitWorktreeManager::new(
                data_dir
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| std::env::temp_dir().join("lody-wt-unused")),
            ))
        });
        Arc::new(DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(StubEngine),
            history: Arc::new(StubHistory),
            inbox: Arc::new(StubInbox),
            projects: Arc::new(lody_engine::FlockProjectStore::local(hub)),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store,
            artifacts: Arc::new(StubArtifacts),
            acp: Arc::new(StubAcp),
            pty: Arc::new(UnavailablePtyPort),
            worktree,
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        })
    }

    fn setup_coordinator(
        data_dir: Option<PathBuf>,
        override_worktree: Option<Arc<dyn WorktreePort>>,
    ) -> (
        Arc<FiSpyDataPlane>,
        Arc<RecordingPushSink>,
        Arc<DiffStatsCoordinator>,
    ) {
        let hub = lody_engine::LoroEngineHub::in_memory(MachineId("machine-test".to_owned()));
        let deps = build_deps(Arc::clone(&hub), data_dir.as_deref(), override_worktree);
        let spy = Arc::new(FiSpyDataPlane::new(hub));
        let dp_dyn: Arc<dyn DataPlaneSyncPort> = spy.clone();
        let sink = Arc::new(RecordingPushSink::new());
        let dp_slot = Arc::new(RwLock::new(Some(dp_dyn)));
        let sink_slot: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>> =
            Arc::new(RwLock::new(Some(sink.clone())));
        let coordinator = Arc::new(DiffStatsCoordinator::new(
            deps,
            dp_slot,
            sink_slot,
            data_dir,
            CancellationToken::new(),
        ));
        (spy, sink, coordinator)
    }

    fn insert_session(
        dp: &dyn DataPlaneSyncPort,
        ws: &WorkspaceId,
        sid: &str,
        extra: BTreeMap<String, Value>,
    ) {
        if let Some(project) = extra.get("project")
            && let Some(pid) = project.get("localProjectId").and_then(Value::as_str)
            && let Some(path) = project.get("path").and_then(Value::as_str)
        {
            let record = LocalProjectRecord {
                project_id: LocalProjectId(pid.to_owned()),
                name: "fixture".into(),
                root_path: PathBuf::from(path),
                git_summary: None,
            };
            dp.flock_put_batch(
                ws,
                &DataPlaneRoom::FlockDoc {
                    flock_doc_id: format!("{}:mf:machine-test", ws.0),
                },
                &[(&["localProject", pid], &json!(record))],
            )
            .expect("register local project");
        }
        let room_id = format!("session-{sid}");
        let mut owned_entries: Vec<(Vec<&str>, Value)> = vec![
            (vec!["e", &room_id], json!(true)),
            (vec!["m", &room_id, "sessionId"], json!(sid)),
            (vec!["m", &room_id, "machineId"], json!("machine-test")),
            (vec!["m", &room_id, "cliType"], json!("builtin")),
            (vec!["m", &room_id, "agentType"], json!("codex")),
        ];
        for (k, v) in &extra {
            owned_entries.push((vec!["m", &room_id, k.as_str()], v.clone()));
        }
        let borrowed: Vec<(&[&str], &Value)> = owned_entries
            .iter()
            .map(|(k, v)| (k.as_slice(), v))
            .collect();
        dp.flock_put_batch(ws, &DataPlaneRoom::Meta, &borrowed)
            .expect("seed session meta");
    }

    #[tokio::test]
    async fn missing_registration_or_machine_does_not_publish_and_stale_run_patch_is_atomic() {
        let repo = TempDir::new().unwrap();
        init_git_repo(repo.path());
        std::fs::write(repo.path().join("extra"), "one").unwrap();
        let (spy, sink, coordinator) = setup_coordinator(None, None);
        let ws = WorkspaceId("ws-scope".into());
        insert_session(spy.as_ref(), &ws, "owner", BTreeMap::new());
        let project = json!({"kind":"local","localProjectId":"missing","path":repo.path()});
        spy.update_loro_session_meta_fields(
            &ws,
            "owner",
            &BTreeMap::from([("project".to_owned(), project)]),
        )
        .unwrap();
        coordinator.schedule_for_session_turn(&ws, "owner");
        coordinator.wait_until_idle().await;
        let initial = spy
            .read_session_meta_fields_map(&ws, "owner")
            .unwrap()
            .unwrap();
        assert!(!initial.contains_key("diffStats"));
        assert!(coordinator.owners.lock().is_empty());
        let current = json!({"members":{"a":{"path":"new"}}});
        spy.update_loro_session_meta_fields(
            &ws,
            "owner",
            &BTreeMap::from([
                ("machineId".to_owned(), Value::Null),
                ("projectRun".to_owned(), current.clone()),
            ]),
        )
        .unwrap();
        let stale = BTreeMap::from([
            ("projectRun".to_owned(), json!({"members":{}})),
            ("diffStats".to_owned(), json!({"allChange":{"files":1}})),
        ]);
        assert!(
            !spy.compare_and_update_diff_stats(&ws, "owner", &initial, &stale)
                .unwrap()
        );
        assert!(
            resolve_authoritative_owner(spy.as_ref(), "machine-test", &ws, "owner")
                .unwrap()
                .is_none()
        );
        let after = spy
            .read_session_meta_fields_map(&ws, "owner")
            .unwrap()
            .unwrap();
        assert_eq!(after.get("projectRun"), Some(&current));
        assert!(!after.contains_key("diffStats"));
        assert!(sink.rooms.lock().is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn single_root_publishes_idempotently_and_never_opens_fi_rooms() {
        let repo_dir = TempDir::new().expect("repo dir");
        init_git_repo(repo_dir.path());
        std::fs::write(repo_dir.path().join("base.txt"), "one\nchanged\nadded\n").expect("modify");

        let (spy, sink, coordinator) = setup_coordinator(None, None);
        let ws = WorkspaceId("ws-single".to_string());
        insert_session(
            spy.as_ref(),
            &ws,
            "s-main",
            BTreeMap::from([(
                "project".to_string(),
                json!({
                    "kind": "local",
                    "localProjectId": "proj-1",
                    "path": repo_dir.path().to_string_lossy(),
                    "useWorktree": false
                }),
            )]),
        );

        coordinator.schedule_for_session_turn(&ws, "s-main");
        coordinator.wait_until_idle().await;

        let fields = spy
            .read_session_meta_fields_map(&ws, "s-main")
            .expect("read meta")
            .expect("exists");
        assert_eq!(
            fields.get("diffStats"),
            Some(&json!({ "allChange": { "add": 2, "del": 1, "files": 1 } }))
        );
        assert_eq!(sink.meta_notifications(), 1);
        assert!(
            spy.opened_fi_rooms.lock().is_empty(),
            "must never open or create :fi:/:fis: rooms"
        );

        coordinator.schedule_for_session_turn(&ws, "s-main");
        coordinator.wait_until_idle().await;
        assert_eq!(sink.meta_notifications(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unknown_line_counts_preserve_prior_add_del_and_unavailable_keeps_existing_stats() {
        let repo_dir = TempDir::new().expect("repo dir");
        init_git_repo(repo_dir.path());
        std::fs::write(repo_dir.path().join("base.txt"), "one\ntwo\nthree\nfour\n")
            .expect("modify text");

        let (spy, _sink, coordinator) = setup_coordinator(None, None);
        let ws = WorkspaceId("ws-unknown".to_string());
        insert_session(
            spy.as_ref(),
            &ws,
            "s-u",
            BTreeMap::from([(
                "project".to_string(),
                json!({
                    "kind": "local",
                    "localProjectId": "proj-u",
                    "path": repo_dir.path().to_string_lossy(),
                    "useWorktree": false
                }),
            )]),
        );

        coordinator.schedule_for_session_turn(&ws, "s-u");
        coordinator.wait_until_idle().await;
        let first = spy
            .read_session_meta_fields_map(&ws, "s-u")
            .expect("read")
            .expect("exists");
        assert_eq!(
            first.get("diffStats"),
            Some(&json!({ "allChange": { "add": 2, "del": 0, "files": 1 } }))
        );

        std::fs::write(repo_dir.path().join("bad.bin"), b"\xff\xfe\xfd").expect("write non-utf8");
        coordinator.schedule_for_session_turn(&ws, "s-u");
        coordinator.wait_until_idle().await;
        let second = spy
            .read_session_meta_fields_map(&ws, "s-u")
            .expect("read")
            .expect("exists");
        assert_eq!(
            second.get("diffStats"),
            Some(&json!({ "allChange": { "add": 2, "del": 0, "files": 2 } }))
        );

        let (spy2, _s2, coord2) =
            setup_coordinator(None, Some(Arc::new(UnavailableGitWorktreePort)));
        insert_session(
            spy2.as_ref(),
            &ws,
            "s-u",
            BTreeMap::from([
                (
                    "project".to_string(),
                    json!({
                        "kind": "local",
                        "localProjectId": "proj-u",
                        "path": repo_dir.path().to_string_lossy(),
                        "useWorktree": false
                    }),
                ),
                (
                    "diffStats".to_string(),
                    json!({ "allChange": { "add": 5, "del": 1, "files": 3 } }),
                ),
            ]),
        );
        coord2.schedule_for_session_turn(&ws, "s-u");
        coord2.wait_until_idle().await;
        let kept = spy2
            .read_session_meta_fields_map(&ws, "s-u")
            .expect("read")
            .expect("exists");
        assert_eq!(
            kept.get("diffStats"),
            Some(&json!({ "allChange": { "add": 5, "del": 1, "files": 3 } }))
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn child_session_attributes_stats_to_owner_and_non_git_falls_back_to_diff_store() {
        let data_dir = TempDir::new().expect("data dir");
        let work_dir = TempDir::new().expect("work dir");
        std::fs::write(work_dir.path().join("doc.txt"), "a\nb\nc\n").expect("write live doc");

        let ws = WorkspaceId("ws-child".to_string());
        let db_path = lody_worktree::workspace_diff_db_path(data_dir.path(), &ws.0);
        let raw_db = lody_worktree::SqliteTurnDiffStore::open(
            lody_worktree::TurnDiffStoreConfig::new(db_path),
        )
        .expect("open diff db");
        let now_ms = i64::try_from(SystemClock::new().now_epoch_ms().as_u64()).unwrap_or(1_000_000);
        raw_db
            .record_turn(
                "child-1",
                "t-child-1",
                None,
                now_ms,
                now_ms,
                &[lody_ports::TurnDiffEventInput {
                    path: "doc.txt".to_string(),
                    old_text: Some("a\n".to_string()),
                    new_text: Some("a\nb\nc\n".to_string()),
                    new_is_current: false,
                    head_proof: None,
                    additions: 2,
                    deletions: 0,
                }],
            )
            .expect("record child turn");

        let (spy, _sink, coordinator) =
            setup_coordinator(Some(data_dir.path().to_path_buf()), None);
        insert_session(
            spy.as_ref(),
            &ws,
            "owner-1",
            BTreeMap::from([(
                "project".to_string(),
                json!({
                    "kind": "local",
                    "localProjectId": "proj-ng",
                    "path": work_dir.path().to_string_lossy(),
                    "useWorktree": false
                }),
            )]),
        );
        insert_session(
            spy.as_ref(),
            &ws,
            "child-1",
            BTreeMap::from([("parentSessionId".to_string(), json!("owner-1"))]),
        );

        coordinator.schedule_for_session_turn(&ws, "child-1");
        coordinator.wait_until_idle().await;

        let owner_fields = spy
            .read_session_meta_fields_map(&ws, "owner-1")
            .expect("read owner")
            .expect("exists");
        assert_eq!(
            owner_fields.get("diffStats"),
            Some(&json!({ "allChange": { "add": 2, "del": 0, "files": 1 } }))
        );
        let child_fields = spy
            .read_session_meta_fields_map(&ws, "child-1")
            .expect("read child")
            .expect("exists");
        assert_eq!(
            child_fields.get("diffStats"),
            None,
            "child session meta must stay clean while owner receives diffStats"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn project_run_updates_members_partially_on_failure_and_ignores_link_members() {
        let data_dir = TempDir::new().expect("data dir");
        let group_dir = data_dir
            .path()
            .join("repos")
            .join("group-1")
            .join("worktrees")
            .join("owner-pr");
        let repo_a = group_dir.join("repo-a");
        let missing_b = group_dir.join("missing-b");
        let link_c = group_dir.join("link-c");
        std::fs::create_dir_all(&repo_a).expect("mkdir a");
        std::fs::create_dir_all(&link_c).expect("mkdir link c");
        init_git_repo(&repo_a);
        git(&repo_a, &["checkout", "-b", "feat"]);
        std::fs::write(repo_a.join("base.txt"), "one\ntwo\nthree\n").expect("modify a");

        let (spy, _sink, coordinator) =
            setup_coordinator(Some(data_dir.path().to_path_buf()), None);
        let ws = WorkspaceId("ws-pr".to_string());
        insert_session(
            spy.as_ref(),
            &ws,
            "owner-pr",
            BTreeMap::from([
                (
                    "diffStats".to_string(),
                    json!({ "allChange": { "add": 10, "del": 4, "files": 3 } }),
                ),
                (
                    "projectRun".to_string(),
                    json!({
                        "root": "group-1",
                        "members": {
                            "m-a": { "o": 0, "path": "repo-a", "base": "main", "access": "worktree" },
                            "m-b": { "o": 1, "path": "missing-b", "base": "main", "access": "worktree" },
                            "m-link": { "o": 2, "path": "link-c", "base": "main", "access": "link" }
                        }
                    }),
                ),
            ]),
        );

        coordinator.schedule_for_session_turn(&ws, "owner-pr");
        coordinator.wait_until_idle().await;

        let fields = spy
            .read_session_meta_fields_map(&ws, "owner-pr")
            .expect("read")
            .expect("exists");
        let run = fields.get("projectRun").expect("projectRun");
        assert_eq!(
            run["members"]["m-a"]["diff"],
            json!({ "add": 1, "del": 0, "files": 1 })
        );
        assert!(run["members"]["m-b"].get("diff").is_none());
        assert!(run["members"]["m-link"].get("diff").is_none());
        assert_eq!(
            fields.get("diffStats"),
            Some(&json!({ "allChange": { "add": 10, "del": 4, "files": 3 } }))
        );

        std::fs::create_dir_all(&missing_b).expect("mkdir b");
        init_git_repo(&missing_b);
        git(&missing_b, &["checkout", "-b", "feat"]);
        std::fs::write(missing_b.join("new.txt"), "hello\n").expect("write b");

        coordinator.schedule_for_session_turn(&ws, "owner-pr");
        coordinator.wait_until_idle().await;

        let updated = spy
            .read_session_meta_fields_map(&ws, "owner-pr")
            .expect("read")
            .expect("exists");
        assert_eq!(
            updated["projectRun"]["members"]["m-b"]["diff"],
            json!({ "add": 1, "del": 0, "files": 1 })
        );
        assert_eq!(
            updated.get("diffStats"),
            Some(&json!({ "allChange": { "add": 2, "del": 0, "files": 2 } }))
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn late_superseded_and_unauthorized_results_are_rejected_and_settlement_never_blocks() {
        let repo_dir = TempDir::new().expect("repo dir");
        std::fs::create_dir_all(repo_dir.path()).expect("mkdir");
        let (tx_started, rx_started) = std::sync::mpsc::channel();
        let (tx_release, rx_release) = std::sync::mpsc::channel();
        let gated_wt = Arc::new(GatedCancelWorktreePort {
            started: tx_started,
            release: Mutex::new(Some(rx_release)),
            calls: AtomicUsize::new(0),
        });

        let (spy, _sink, coordinator) = setup_coordinator(None, Some(gated_wt));
        let ws = WorkspaceId("ws-fence".to_string());
        insert_session(
            spy.as_ref(),
            &ws,
            "s-fence",
            BTreeMap::from([(
                "project".to_string(),
                json!({
                    "kind": "local",
                    "localProjectId": "proj-f",
                    "path": repo_dir.path().to_string_lossy(),
                    "useWorktree": false
                }),
            )]),
        );

        coordinator.schedule_for_session_turn(&ws, "s-fence");
        tokio::task::spawn_blocking(move || rx_started.recv().expect("started"))
            .await
            .expect("join");

        coordinator.schedule_for_session_turn(&ws, "s-fence");
        tx_release.send(()).expect("release");
        coordinator.wait_until_idle().await;

        let fields = spy
            .read_session_meta_fields_map(&ws, "s-fence")
            .expect("read")
            .expect("exists");
        assert_eq!(
            fields.get("diffStats"),
            Some(&json!({ "allChange": { "add": 2, "del": 1, "files": 1 } }))
        );

        insert_session(
            spy.as_ref(),
            &ws,
            "s-other-machine",
            BTreeMap::from([
                ("machineId".to_string(), json!("another-machine")),
                (
                    "project".to_string(),
                    json!({
                        "kind": "local",
                        "localProjectId": "proj-f",
                        "path": repo_dir.path().to_string_lossy(),
                        "useWorktree": false
                    }),
                ),
            ]),
        );
        insert_session(
            spy.as_ref(),
            &ws,
            "s-archived",
            BTreeMap::from([
                ("isArchived".to_string(), json!(true)),
                (
                    "project".to_string(),
                    json!({
                        "kind": "local",
                        "localProjectId": "proj-f",
                        "path": repo_dir.path().to_string_lossy(),
                        "useWorktree": false
                    }),
                ),
            ]),
        );
        coordinator.schedule_for_session_turn(&ws, "s-other-machine");
        coordinator.schedule_for_session_turn(&ws, "s-archived");
        coordinator.wait_until_idle().await;

        assert_eq!(
            spy.read_session_meta_fields_map(&ws, "s-other-machine")
                .expect("read")
                .expect("exists")
                .get("diffStats"),
            None
        );
        assert_eq!(
            spy.read_session_meta_fields_map(&ws, "s-archived")
                .expect("read")
                .expect("exists")
                .get("diffStats"),
            None
        );

        // End-to-end LoroSessionRunner settling triggers async diff stats without blocking turn completion.
        let (tx_runner_started, rx_runner_started) = std::sync::mpsc::channel();
        let (tx_runner_release, rx_runner_release) = std::sync::mpsc::channel();
        let runner_wt = Arc::new(GatedCancelWorktreePort {
            started: tx_runner_started,
            release: Mutex::new(Some(rx_runner_release)),
            calls: AtomicUsize::new(0),
        });
        let hub = lody_engine::LoroEngineHub::in_memory(MachineId("machine-test".to_owned()));
        let deps = build_deps(Arc::clone(&hub), None, Some(runner_wt));
        let runner_spy = Arc::new(FiSpyDataPlane::new(hub));
        insert_session(
            runner_spy.as_ref(),
            &ws,
            "s-runner",
            BTreeMap::from([(
                "project".to_string(),
                json!({
                    "kind": "local",
                    "localProjectId": "proj-r",
                    "path": repo_dir.path().to_string_lossy(),
                    "useWorktree": false
                }),
            )]),
        );
        let attach_tmp = TempDir::new().expect("attach tmp");
        let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
            deps.machine_id.0.clone(),
            attach_tmp.path().to_path_buf(),
            Arc::clone(&deps.clock),
            Arc::clone(&deps.ids),
        ));
        let runner = crate::loro_session_runner::LoroSessionRunner::new(
            deps,
            runner_spy.clone(),
            attachments,
            Arc::new(RwLock::new(None)),
            None,
            Duration::from_millis(50),
            Duration::from_millis(50),
            Duration::from_millis(50),
        );
        let sid = "s-runner";
        drop(
            runner
                .handle_kernel_event(
                    &ws,
                    sid,
                    lody_kernel::KernelEvent::SubmitInput {
                        invocation: lody_kernel::FrozenTurnInvocation {
                            turn_id: "t-run-1".to_string(),
                            requester_user_id: "u-host".to_string(),
                            prompt_text: "hi".to_string(),
                            source: lody_kernel::TurnSourceKind::Human,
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
                    lody_kernel::KernelEvent::AgentPrepared {
                        generation: lody_kernel::Generation(1),
                        agent: lody_kernel::WarmAgentHandle {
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
                    &ws,
                    sid,
                    lody_kernel::KernelEvent::AgentPromptFinished {
                        generation: lody_kernel::Generation(1),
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
        let sink = runner.history_sink_for(&ws, sid, false);
        runner
            .run_settling(
                &ws,
                sid,
                "t-run-1",
                "a-run-1",
                lody_kernel::Generation(1),
                lody_kernel::TurnTerminalReason::Completed,
                lody_kernel::TurnOutcome::Completed,
                lody_kernel::FinalizationContext {
                    has_visible_output: true,
                    prompt_started: true,
                    has_pending_permissions: false,
                    has_native_background_work: false,
                    has_worktree_or_project: true,
                    is_delegated_child: false,
                    is_encrypted_workspace: false,
                    cancel_outcome_already_persisted: false,
                },
                None,
                Some(repo_dir.path().to_path_buf()),
                &slot,
                &sink,
                true,
            )
            .await;

        // Turn settled into Idle BEFORE releasing the blocked git computation!
        assert!(
            matches!(
                slot.lock().state.phase,
                lody_kernel::SessionPhase::Idle { .. }
            ),
            "turn must finish settling to Idle without waiting on diff stats"
        );
        tokio::task::spawn_blocking(move || rx_runner_started.recv().expect("stats started"))
            .await
            .expect("join");
        tx_runner_release.send(()).expect("release runner git");
        runner.diff_stats.wait_until_idle().await;

        let runner_meta = runner_spy
            .read_session_meta_fields_map(&ws, sid)
            .expect("read runner meta")
            .expect("exists");
        assert_eq!(
            runner_meta.get("diffStats"),
            Some(&json!({ "allChange": { "add": 99, "del": 99, "files": 99 } }))
        );
        assert!(runner_spy.opened_fi_rooms.lock().is_empty());
    }
}
