//! Removes on-disk git worktrees for archived root sessions after closing resources, running any
//! cleanup script, and creating a backup commit.
//!
//! Matches `worktree-gc.ts` archive removal plus the agreed Rust keep conditions:
//! - Waits until the workspace's first full Meta sync has completed.
//! - Never removes a worktree for an unknown session, a child session, a foreign machine's
//!   session, or a session with an active turn, active descendant, or open PTY terminal.
//! - Runs the project's cleanup script before backup; a failed script does not block removal.
//! - Keeps the worktree when the repository cannot be resolved, HEAD is detached, the backup
//!   commit fails (including a failing hook), or the worktree is still dirty after backup.
//! - Writes the real branch name reported by Git back to session metadata when it changed.
//! - Re-reads archived state and re-checks active session/child/terminal state right before
//!   deleting, in case the user unarchived while the cleanup script ran.
//! - Discards ignored files and sibling `reclaimed/` / `artifact-cleaned/` entries on removal
//!   (same as TS); always keeps the Git branch.

use crate::loro_session_lifecycle::{dp_list_machine_sessions_checked, dp_read_session_meta_entry};
use crate::loro_session_runner::LoroSessionRunner;
use crate::loro_workdir::ts_local_repo_keys;
use crate::worktree_script::{ScriptPhase, WorktreeScript, run_worktree_script};
use crate::worktree_setup::{ScriptProject, resolve_script};
use lody_ports::{
    ArchiveBackupOutcome, DataPlaneRoom, LoroMetaSessionInfo, SessionId, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const RETRY_BASE_MS: u64 = 30_000;
const RETRY_MAX_MS: u64 = 60 * 60 * 1000;
const WORKTREE_SWEEP_INTERVAL: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct WorktreeSweepSummary {
    pub scanned: usize,
    pub removed: usize,
    pub skipped: usize,
    pub retained: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ArchiveWorktreeOutcome {
    Skipped(&'static str),
    Retained(&'static str),
    Removed {
        paths_removed: usize,
        branch_name: Option<String>,
        backup_commit_created: bool,
    },
}

/// Tracks per-workspace Meta sync readiness, in-flight archive removals, retry backoff,
/// and coalesced disk sweeps.
#[derive(Default)]
pub(crate) struct WorktreeArchiveState {
    initial_meta_sync_done: Mutex<BTreeSet<String>>,
    in_flight: Mutex<BTreeSet<(String, String)>>,
    retry_state: Mutex<BTreeMap<(String, String), (u64, u32)>>,
    sweep_loop_started: AtomicBool,
    sweep_in_flight: AtomicBool,
    pending_sweep_workspaces: Mutex<BTreeSet<String>>,
}

struct InFlightGuard {
    state: Arc<WorktreeArchiveState>,
    key: (String, String),
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.state.in_flight.lock().remove(&self.key);
    }
}

impl WorktreeArchiveState {
    pub(crate) fn mark_initial_meta_sync_done(&self, workspace_id: &str) {
        self.initial_meta_sync_done
            .lock()
            .insert(workspace_id.to_string());
    }

    pub(crate) fn is_initial_meta_sync_done(&self, workspace_id: &str) -> bool {
        self.initial_meta_sync_done.lock().contains(workspace_id)
    }

    pub(crate) fn clear_retry(&self, workspace_id: &str, session_id: &str) {
        self.retry_state
            .lock()
            .remove(&(workspace_id.to_string(), session_id.to_string()));
    }

    pub(crate) fn is_retry_due(&self, workspace_id: &str, session_id: &str, now_ms: u64) -> bool {
        self.retry_state
            .lock()
            .get(&(workspace_id.to_string(), session_id.to_string()))
            .is_none_or(|(not_before, _)| now_ms >= *not_before)
    }

    pub(crate) fn schedule_retry(&self, workspace_id: &str, session_id: &str, now_ms: u64) {
        let key = (workspace_id.to_string(), session_id.to_string());
        let mut map = self.retry_state.lock();
        let attempt = map.get(&key).map(|(_, a)| *a).unwrap_or(0);
        let shift = attempt.min(7);
        let delay = RETRY_BASE_MS
            .saturating_mul(1u64 << shift)
            .min(RETRY_MAX_MS);
        map.insert(
            key,
            (now_ms.saturating_add(delay), attempt.saturating_add(1)),
        );
    }

    fn try_begin(self: &Arc<Self>, workspace_id: &str, session_id: &str) -> Option<InFlightGuard> {
        let key = (workspace_id.to_string(), session_id.to_string());
        if !self.in_flight.lock().insert(key.clone()) {
            return None;
        }
        Some(InFlightGuard {
            state: Arc::clone(self),
            key,
        })
    }
}

pub(crate) fn is_safe_worktree_segment(raw: &str) -> bool {
    !raw.is_empty()
        && raw.trim() == raw
        && raw != "."
        && raw != ".."
        && !raw.contains(['/', '\\', '\0'])
        && !raw.contains("..")
}

pub(crate) fn github_worktree_repo_key(repo_full_name: &str) -> Option<String> {
    let sanitized = repo_full_name
        .trim()
        .to_ascii_lowercase()
        .replace('/', "---");
    is_safe_worktree_segment(&sanitized).then(|| format!("github---{sanitized}"))
}

fn collect_descendant_ids(root_session_id: &str, sessions: &[LoroMetaSessionInfo]) -> Vec<String> {
    let mut children_by_parent: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for info in sessions {
        if let Some(parent) = info.parent_session_id.as_deref() {
            children_by_parent
                .entry(parent)
                .or_default()
                .push(info.session_id.as_str());
        }
    }
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut stack = vec![root_session_id];
    let mut out = Vec::new();
    while let Some(current) = stack.pop() {
        if let Some(children) = children_by_parent.get(current) {
            for child in children {
                if seen.insert((*child).to_string()) {
                    out.push((*child).to_string());
                    stack.push(child);
                }
            }
        }
    }
    out
}

fn is_archive_candidate(info: &LoroMetaSessionInfo, machine_id: &str) -> bool {
    info.machine_id == machine_id
        && (info.is_archived || info.is_deleted)
        && info.parent_session_id.is_none()
        && (info.use_worktree || info.is_worktree)
        && is_safe_worktree_segment(&info.session_id)
}

fn list_managed_worktree_session_ids(repos_root: &std::path::Path) -> Vec<String> {
    let mut session_ids: BTreeSet<String> = BTreeSet::new();
    let Ok(repo_entries) = std::fs::read_dir(repos_root) else {
        return Vec::new();
    };
    for repo_entry in repo_entries.flatten() {
        let repo_name = repo_entry.file_name();
        let Some(repo_str) = repo_name.to_str() else {
            continue;
        };
        if !is_safe_worktree_segment(repo_str) || repo_str.starts_with("project-") {
            continue;
        }
        let Ok(repo_meta) = repo_entry.path().symlink_metadata() else {
            continue;
        };
        if repo_meta.is_symlink() || !repo_meta.is_dir() {
            continue;
        }
        let worktrees_dir = repo_entry.path().join("worktrees");
        let Ok(wt_dir_meta) = worktrees_dir.symlink_metadata() else {
            continue;
        };
        if wt_dir_meta.is_symlink() || !wt_dir_meta.is_dir() {
            continue;
        }
        let Ok(session_entries) = std::fs::read_dir(&worktrees_dir) else {
            continue;
        };
        for session_entry in session_entries.flatten() {
            let sid_name = session_entry.file_name();
            let Some(sid_str) = sid_name.to_str() else {
                continue;
            };
            if !is_safe_worktree_segment(sid_str) {
                continue;
            }
            let Ok(wt_meta) = session_entry.path().symlink_metadata() else {
                continue;
            };
            if wt_meta.is_symlink() || !wt_meta.is_dir() {
                continue;
            }
            session_ids.insert(sid_str.to_string());
        }
    }
    session_ids.into_iter().collect()
}

impl LoroSessionRunner {
    pub(crate) async fn worktree_candidate_repo_keys(
        &self,
        workspace_id: &WorkspaceId,
        info: &LoroMetaSessionInfo,
    ) -> Vec<String> {
        let mut candidate_keys: Vec<String> = Vec::new();
        if let Some(pid) = info
            .local_project_id
            .as_deref()
            .filter(|p| is_safe_worktree_segment(p))
        {
            candidate_keys.push(pid.to_string());
        }
        if let Some(project_root) = self
            .resolve_local_project_root_for_cleanup(workspace_id, info)
            .await
        {
            for ts_key in ts_local_repo_keys(&project_root) {
                if !candidate_keys.contains(&ts_key) {
                    candidate_keys.push(ts_key);
                }
            }
        }
        if let Some(repo) = info.repo_full_name.as_deref()
            && let Some(key) = github_worktree_repo_key(repo)
            && !candidate_keys.contains(&key)
        {
            candidate_keys.push(key);
        }
        candidate_keys
    }

    pub(crate) fn schedule_archived_worktree_removal(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        if !self
            .worktree_archive
            .is_initial_meta_sync_done(&workspace_id.0)
        {
            return;
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        if !self
            .worktree_archive
            .is_retry_due(&workspace_id.0, session_id, now_ms)
        {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let runner = self.clone();
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        self.spawn_tracked_task(&handle, async move {
            let outcome = runner
                .remove_archived_session_worktree_if_eligible(&ws, &sid)
                .await;
            lody_telemetry::tracing::debug!(
                workspace_id = %ws.0,
                session_id = %sid,
                outcome = ?outcome,
                "worktree_archive.completed"
            );
        });
    }

    fn slot_is_active(&self, workspace_id: &WorkspaceId, session_id: &str, now_ms: u64) -> bool {
        let Some(slot) = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned()
        else {
            return false;
        };
        let guard = slot.lock();
        guard.in_flight_turn_id.is_some()
            || guard.state.is_busy()
            || guard.state.has_live_out_of_turn_work(now_ms)
    }

    fn active_blocker_for_session_tree(
        &self,
        workspace_id: &WorkspaceId,
        root_session_id: &str,
        sessions: &[LoroMetaSessionInfo],
    ) -> Option<&'static str> {
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        if self.slot_is_active(workspace_id, root_session_id, now_ms) {
            return Some("session_active");
        }
        if !self
            .deps
            .pty
            .list_session_terminals(&SessionId(root_session_id.to_string()))
            .is_empty()
        {
            return Some("terminal_active");
        }
        for child_sid in collect_descendant_ids(root_session_id, sessions) {
            if self.slot_is_active(workspace_id, &child_sid, now_ms) {
                return Some("child_active");
            }
            if !self
                .deps
                .pty
                .list_session_terminals(&SessionId(child_sid))
                .is_empty()
            {
                return Some("terminal_active");
            }
        }
        None
    }

    async fn write_back_branch_name(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        branch_name: &str,
    ) {
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        let branch = branch_name.to_string();
        let res = tokio::task::spawn_blocking(move || {
            let mut fields = BTreeMap::new();
            fields.insert("branchName".to_string(), json!(branch));
            dp.update_loro_session_meta_fields(&ws, &sid, &fields)
        })
        .await;
        match res {
            Ok(Ok(())) => {
                self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);
            }
            Ok(Err(err)) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = %session_id,
                    error = %err,
                    "worktree_archive.branch_writeback_failed"
                );
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = %session_id,
                    error = %err,
                    "worktree_archive.branch_writeback_join_failed"
                );
            }
        }
    }

    async fn run_archive_cleanup_script(
        &self,
        workspace_id: &WorkspaceId,
        info: &LoroMetaSessionInfo,
        workdir: &std::path::Path,
        cancel: &CancellationToken,
    ) {
        let is_roost = info.history_backend.as_deref() == Some("roost");
        let sink = self.history_sink_for(workspace_id, &info.session_id, is_roost);
        let project = ScriptProject::of(info);
        let config = match resolve_script(
            &self.deps,
            self.data_dir.as_deref(),
            ScriptPhase::Cleanup,
            &project,
            info,
            &sink,
        )
        .await
        {
            Ok(Some(config)) => config,
            Ok(None) => return,
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = %info.session_id,
                    error = %err,
                    "worktree_archive.cleanup_script_load_failed"
                );
                return;
            }
        };
        let branch = info.branch_name.as_deref().unwrap_or("");
        if let Err(err) = run_worktree_script(WorktreeScript {
            phase: ScriptPhase::Cleanup,
            config: &config,
            workdir,
            branch,
            repo_full_name: info.repo_full_name.as_deref(),
            local_project_id: project.local_id(),
            sink: &sink,
            before_turn_id: None,
            cancel,
        })
        .await
        {
            // A failed cleanup script does not stop archive removal (matches TS).
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                session_id = %info.session_id,
                error = ?err,
                "worktree_archive.cleanup_script_failed"
            );
        }
    }

    pub(crate) async fn remove_archived_session_worktree_if_eligible(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> ArchiveWorktreeOutcome {
        if self.shutdown_token.is_cancelled() {
            return ArchiveWorktreeOutcome::Skipped("shutdown");
        }
        if !self
            .worktree_archive
            .is_initial_meta_sync_done(&workspace_id.0)
        {
            return ArchiveWorktreeOutcome::Skipped("meta_sync_incomplete");
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        if !self
            .worktree_archive
            .is_retry_due(&workspace_id.0, session_id, now_ms)
        {
            return ArchiveWorktreeOutcome::Skipped("retry_backoff");
        }
        let Some(_guard) = self.worktree_archive.try_begin(&workspace_id.0, session_id) else {
            return ArchiveWorktreeOutcome::Skipped("in_flight");
        };

        let meta = match dp_read_session_meta_entry(
            Arc::clone(&self.data_plane),
            workspace_id.clone(),
            session_id.to_string(),
        )
        .await
        {
            Ok(Some(meta)) => meta,
            Ok(None) => return ArchiveWorktreeOutcome::Skipped("unknown_session"),
            Err(_) => return ArchiveWorktreeOutcome::Skipped("meta_unavailable"),
        };
        let mid = self.deps.machine_id.0.as_str();
        if meta.machine_id != mid {
            return ArchiveWorktreeOutcome::Skipped("foreign_machine");
        }
        if !meta.is_archived && !meta.is_deleted {
            self.worktree_archive
                .clear_retry(&workspace_id.0, session_id);
            return ArchiveWorktreeOutcome::Skipped("not_archived");
        }
        if meta.parent_session_id.is_some() {
            return ArchiveWorktreeOutcome::Skipped("child_session");
        }
        if !is_archive_candidate(&meta, mid) {
            return ArchiveWorktreeOutcome::Skipped("not_worktree");
        }

        let sessions = match dp_list_machine_sessions_checked(
            Arc::clone(&self.data_plane),
            workspace_id.clone(),
            mid.to_string(),
        )
        .await
        {
            Ok(sessions) => sessions,
            Err(_) => return ArchiveWorktreeOutcome::Skipped("meta_unavailable"),
        };
        if let Some(reason) =
            self.active_blocker_for_session_tree(workspace_id, session_id, &sessions)
        {
            self.worktree_archive
                .schedule_retry(&workspace_id.0, session_id, now_ms);
            return ArchiveWorktreeOutcome::Skipped(reason);
        }

        let candidate_keys = self.worktree_candidate_repo_keys(workspace_id, &meta).await;
        let sid = SessionId(session_id.to_string());
        let mut candidate_paths: Vec<PathBuf> = Vec::new();
        let mut seen_paths: BTreeSet<PathBuf> = BTreeSet::new();
        for repo_key in candidate_keys {
            if let Ok(wt_path) = self
                .deps
                .worktree
                .resolve_session_worktree_path(&repo_key, &sid)
                && seen_paths.insert(wt_path.clone())
            {
                candidate_paths.push(wt_path);
            }
        }
        if candidate_paths.is_empty() {
            return ArchiveWorktreeOutcome::Skipped("no_worktree");
        }

        let mut paths_removed = 0usize;
        let mut reported_branch: Option<String> = None;
        let mut any_backup = false;
        let mut first_retained: Option<&'static str> = None;

        for wt_path in candidate_paths {
            if wt_path.symlink_metadata().is_err() {
                let wt_port = Arc::clone(&self.deps.worktree);
                let path_discard = wt_path.clone();
                if let Ok(res) = tokio::task::spawn_blocking(move || {
                    wt_port.discard_worktree_local_artifacts(&path_discard)
                })
                .await
                {
                    res.log_debug_if_err("worktree_archive.discard_artifacts");
                }
                continue;
            }

            if !meta.is_deleted {
                self.run_archive_cleanup_script(
                    workspace_id,
                    &meta,
                    &wt_path,
                    &self.shutdown_token,
                )
                .await;
                if self.shutdown_token.is_cancelled() {
                    return ArchiveWorktreeOutcome::Skipped("shutdown");
                }
            }

            let wt_port = Arc::clone(&self.deps.worktree);
            let path_backup = wt_path.clone();
            let sid_backup = session_id.to_string();
            let backup_res = tokio::task::spawn_blocking(move || {
                wt_port.inspect_and_backup_worktree_for_archive(&path_backup, &sid_backup)
            })
            .await;

            let (branch_name, backup_commit_created) = match backup_res {
                Ok(Ok(ArchiveBackupOutcome::Missing)) => {
                    let wt_port = Arc::clone(&self.deps.worktree);
                    let path_discard = wt_path.clone();
                    if let Ok(res) = tokio::task::spawn_blocking(move || {
                        wt_port.discard_worktree_local_artifacts(&path_discard)
                    })
                    .await
                    {
                        res.log_debug_if_err("worktree_archive.discard_artifacts");
                    }
                    continue;
                }
                Ok(Ok(ArchiveBackupOutcome::Retained {
                    reason,
                    branch_name,
                    ..
                })) => {
                    if let Some(branch) = branch_name.as_deref()
                        && meta.branch_name.as_deref() != Some(branch)
                    {
                        self.write_back_branch_name(workspace_id, session_id, branch)
                            .await;
                    }
                    first_retained.get_or_insert(reason);
                    continue;
                }
                Ok(Ok(ArchiveBackupOutcome::ReadyToRemove {
                    branch_name,
                    backup_commit_created,
                })) => (branch_name, backup_commit_created),
                Ok(Err(err)) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id.0,
                        session_id = %session_id,
                        error = %err,
                        "worktree_archive.backup_error"
                    );
                    first_retained.get_or_insert("backup_error");
                    continue;
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id.0,
                        session_id = %session_id,
                        error = %err,
                        "worktree_archive.backup_join_failed"
                    );
                    first_retained.get_or_insert("backup_error");
                    continue;
                }
            };

            if meta.branch_name.as_deref() != Some(branch_name.as_str()) {
                self.write_back_branch_name(workspace_id, session_id, &branch_name)
                    .await;
            }

            // Re-read archived state and active blockers just before deleting (user may have
            // unarchived or opened a terminal while the cleanup script or backup commit ran).
            let latest = match dp_read_session_meta_entry(
                Arc::clone(&self.data_plane),
                workspace_id.clone(),
                session_id.to_string(),
            )
            .await
            {
                Ok(Some(latest)) => latest,
                Ok(None) => return ArchiveWorktreeOutcome::Skipped("unknown_session"),
                Err(_) => return ArchiveWorktreeOutcome::Skipped("meta_unavailable"),
            };
            if latest.machine_id != mid {
                return ArchiveWorktreeOutcome::Skipped("foreign_machine");
            }
            if !latest.is_archived && !latest.is_deleted {
                self.worktree_archive
                    .clear_retry(&workspace_id.0, session_id);
                return ArchiveWorktreeOutcome::Skipped("unarchived_during_cleanup");
            }
            if latest.parent_session_id.is_some() {
                return ArchiveWorktreeOutcome::Skipped("child_session");
            }
            let latest_sessions = match dp_list_machine_sessions_checked(
                Arc::clone(&self.data_plane),
                workspace_id.clone(),
                mid.to_string(),
            )
            .await
            {
                Ok(sessions) => sessions,
                Err(_) => return ArchiveWorktreeOutcome::Skipped("meta_unavailable"),
            };
            if let Some(reason) =
                self.active_blocker_for_session_tree(workspace_id, session_id, &latest_sessions)
            {
                self.worktree_archive
                    .schedule_retry(&workspace_id.0, session_id, now_ms);
                return ArchiveWorktreeOutcome::Skipped(reason);
            }

            let wt_port = Arc::clone(&self.deps.worktree);
            let path_remove = wt_path.clone();
            let sid_remove = session_id.to_string();
            let expected_branch = branch_name.clone();
            match tokio::task::spawn_blocking(move || {
                wt_port.remove_archived_worktree(&path_remove, &sid_remove, &expected_branch)
            })
            .await
            {
                Ok(Ok(())) => {
                    paths_removed += 1;
                    any_backup |= backup_commit_created;
                    reported_branch = Some(branch_name);
                }
                Ok(Err(err)) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id.0,
                        session_id = %session_id,
                        error = %err,
                        "worktree_archive.remove_failed"
                    );
                    first_retained.get_or_insert("remove_failed");
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id.0,
                        session_id = %session_id,
                        error = %err,
                        "worktree_archive.remove_join_failed"
                    );
                    first_retained.get_or_insert("remove_failed");
                }
            }
        }

        if let Some(reason) = first_retained {
            self.worktree_archive
                .schedule_retry(&workspace_id.0, session_id, now_ms);
            return ArchiveWorktreeOutcome::Retained(reason);
        }
        self.worktree_archive
            .clear_retry(&workspace_id.0, session_id);
        if paths_removed == 0 {
            return ArchiveWorktreeOutcome::Skipped("no_worktree");
        }
        ArchiveWorktreeOutcome::Removed {
            paths_removed,
            branch_name: reported_branch,
            backup_commit_created: any_backup,
        }
    }

    /// Scans managed `<repos_root>/<repo>/worktrees/<session_id>` directories and removes
    /// any tied to an archived or deleted root session owned by this machine, reusing the
    /// exact same backup commit and keep conditions as live archive removal. Missing session
    /// rows and metadata read errors are always kept.
    pub(crate) async fn sweep_managed_worktrees_for_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> WorktreeSweepSummary {
        let mut summary = WorktreeSweepSummary::default();
        if self.shutdown_token.is_cancelled()
            || !self
                .worktree_archive
                .is_initial_meta_sync_done(&workspace_id.0)
        {
            return summary;
        }
        let Some(repos_root) = self.deps.worktree.managed_repos_root().map(PathBuf::from) else {
            return summary;
        };
        let Ok(session_ids) =
            tokio::task::spawn_blocking(move || list_managed_worktree_session_ids(&repos_root))
                .await
        else {
            return summary;
        };
        let mid = self.deps.machine_id.0.as_str();
        for sid in session_ids {
            if self.shutdown_token.is_cancelled() {
                break;
            }
            summary.scanned += 1;
            let meta = match dp_read_session_meta_entry(
                Arc::clone(&self.data_plane),
                workspace_id.clone(),
                sid.clone(),
            )
            .await
            {
                Ok(Some(meta)) => meta,
                // Missing row (may belong to another workspace) or failed read: always keep.
                Ok(None) | Err(_) => {
                    summary.skipped += 1;
                    continue;
                }
            };
            if meta.machine_id != mid || meta.parent_session_id.is_some() {
                summary.skipped += 1;
                continue;
            }
            if !meta.is_archived && !meta.is_deleted {
                self.worktree_archive.clear_retry(&workspace_id.0, &sid);
                summary.skipped += 1;
                continue;
            }
            match self
                .remove_archived_session_worktree_if_eligible(workspace_id, &sid)
                .await
            {
                ArchiveWorktreeOutcome::Removed { .. } => summary.removed += 1,
                ArchiveWorktreeOutcome::Retained(_) => summary.retained += 1,
                ArchiveWorktreeOutcome::Skipped(_) => summary.skipped += 1,
            }
        }
        summary
    }

    /// Starts the periodic managed-worktree sweep loop once per runner (matches TS 10m timer).
    pub(crate) fn start_worktree_archive_sweep_loop(&self, handle: &tokio::runtime::Handle) {
        if self
            .worktree_archive
            .sweep_loop_started
            .swap(true, Ordering::SeqCst)
        {
            return;
        }
        let runner = self.clone();
        self.spawn_tracked_service(handle, "runtime.worktree_archive_sweep", move |cancel| {
            let runner = runner.clone();
            async move {
                let mut interval = tokio::time::interval(WORKTREE_SWEEP_INTERVAL);
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                // Skip immediate startup tick; initial full Meta sync triggers the first sweep.
                interval.tick().await;
                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = interval.tick() => {
                            let workspaces: Vec<String> = runner
                                .worktree_archive
                                .initial_meta_sync_done
                                .lock()
                                .iter()
                                .cloned()
                                .collect();
                            for ws_id in workspaces {
                                if cancel.is_cancelled() {
                                    break;
                                }
                                runner.schedule_worktree_archive_sweep(&WorkspaceId(ws_id));
                            }
                        }
                    }
                }
            }
        });
    }

    /// Schedules a coalesced disk sweep for `workspace_id`. Concurrent requests across one or
    /// more workspaces are queued by workspace ID and drained in turn.
    pub(crate) fn schedule_worktree_archive_sweep(&self, workspace_id: &WorkspaceId) {
        if self.shutdown_token.is_cancelled()
            || !self
                .worktree_archive
                .is_initial_meta_sync_done(&workspace_id.0)
        {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        self.start_worktree_archive_sweep_loop(&handle);
        self.worktree_archive
            .pending_sweep_workspaces
            .lock()
            .insert(workspace_id.0.clone());
        if self
            .worktree_archive
            .sweep_in_flight
            .swap(true, Ordering::SeqCst)
        {
            return;
        }
        let runner = self.clone();
        self.spawn_tracked_task(&handle, async move {
            loop {
                let next_ws = runner
                    .worktree_archive
                    .pending_sweep_workspaces
                    .lock()
                    .pop_first();
                let Some(ws_id) = next_ws else {
                    runner
                        .worktree_archive
                        .sweep_in_flight
                        .store(false, Ordering::SeqCst);
                    let has_more = !runner
                        .worktree_archive
                        .pending_sweep_workspaces
                        .lock()
                        .is_empty();
                    if has_more
                        && !runner.shutdown_token.is_cancelled()
                        && !runner
                            .worktree_archive
                            .sweep_in_flight
                            .swap(true, Ordering::SeqCst)
                    {
                        continue;
                    }
                    break;
                };
                if runner.shutdown_token.is_cancelled() {
                    runner
                        .worktree_archive
                        .sweep_in_flight
                        .store(false, Ordering::SeqCst);
                    break;
                }
                let ws = WorkspaceId(ws_id);
                let summary = runner.sweep_managed_worktrees_for_workspace(&ws).await;
                if summary.removed > 0 || summary.retained > 0 {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %ws.0,
                        scanned = summary.scanned,
                        removed = summary.removed,
                        retained = summary.retained,
                        skipped = summary.skipped,
                        "worktree_archive.sweep_completed"
                    );
                }
            }
        });
    }
}
