#![forbid(unsafe_code)]
//! Owner-checked local project listing, inspection, removal, and dialog-selected registration.
//!
//! Mirrors the trust boundary in `local_conversation.rs`: only the verified local host owner's
//! default plaintext local workspace on this machine is eligible, and renderer-facing responses
//! never include absolute disk paths.

use std::path::Path;

use lody_app::{AppResponse, VerifiedPrincipal};
use lody_ports::{
    BranchListPage, BranchListQuery, LocalProjectGitSummary, LocalProjectId, LocalProjectRecord,
    LocalProjectRemovalPreflight, LocalProjectWorktreeCleanupItem, MachineId, PortError,
    PortErrorKind, PortResult, ProjectLocalMemberProbe, WorkspaceId, WorkspaceSecurityMode,
    is_local_workspace_id,
};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};

use crate::{DaemonRuntime, project_ops};

const DEFAULT_PROJECT_PAGE: usize = 20;
const MAX_PROJECT_PAGE: usize = 50;
const MAX_ID_BYTES: usize = 128;
const MAX_NAME_BYTES: usize = 256;
const MAX_LABEL_BYTES: usize = 256;
const MAX_BRANCH_QUERY_BYTES: usize = 128;
const DEFAULT_BRANCH_PAGE: usize = 20;
const MAX_BRANCH_PAGE: usize = 50;
const MAX_SUBMODULES: usize = 50;
const MAX_PREFLIGHT_ITEMS_PER_BUCKET: usize = 50;
const MAX_MESSAGE_BYTES: usize = 256;

fn err(kind: PortErrorKind, message: &str) -> PortError {
    PortError::new(kind, message)
}

fn truncate_utf8(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw.get(..end).unwrap_or_default().to_string()
}

fn opt_truncated(raw: Option<&str>, max_bytes: usize) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_utf8(s, max_bytes))
}

fn validate_project_id(raw: &str) -> PortResult<LocalProjectId> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_ID_BYTES || trimmed.contains('\0') {
        return Err(err(PortErrorKind::InvalidInput, "invalid project id"));
    }
    Ok(LocalProjectId(trimmed.to_string()))
}

fn validate_cursor(raw: Option<&str>, label: &str) -> PortResult<Option<String>> {
    match raw {
        None => Ok(None),
        Some(value) => {
            if value.trim().is_empty() || value.len() > MAX_ID_BYTES || value.contains('\0') {
                return Err(err(PortErrorKind::InvalidInput, label));
            }
            Ok(Some(value.to_string()))
        }
    }
}

fn validate_chosen_path(selected_path: &Path) -> PortResult<()> {
    let raw = selected_path.to_string_lossy();
    if !selected_path.is_absolute() || raw.trim().is_empty() || raw.contains('\0') {
        return Err(err(
            PortErrorKind::InvalidInput,
            "an absolute directory path selected by the host is required",
        ));
    }
    Ok(())
}

fn normalize_path_str(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if raw == "/" {
        return "/".to_string();
    }
    if cfg!(windows) && raw.len() == 3 && raw.ends_with(":\\") {
        return raw.into_owned();
    }
    raw.trim_end_matches(['/', '\\']).to_string()
}

fn canonical_path_matches(candidate: &Path, canonical_target: &Path) -> bool {
    let resolved = std::fs::canonicalize(candidate).unwrap_or_else(|_| candidate.to_path_buf());
    normalize_path_str(&resolved) == normalize_path_str(canonical_target)
}

fn find_existing_project(
    list: Vec<LocalProjectRecord>,
    derived_id: &LocalProjectId,
    canonical_root: &Path,
) -> Option<LocalProjectRecord> {
    let mut by_id = None;
    for record in list {
        // Prefer an existing canonical-path row so legacy TS IDs and names are preserved.
        if canonical_path_matches(&record.root_path, canonical_root) {
            return Some(record);
        }
        if by_id.is_none() && record.project_id == *derived_id {
            by_id = Some(record);
        }
    }
    by_id
}

fn capabilities_json() -> Value {
    json!({
        "projects": true,
        "createViaDialog": true,
        "remove": true,
        "archive": false,
        "enable": false,
        "stop": false,
    })
}

fn sanitize_git_summary(summary: &LocalProjectGitSummary) -> Value {
    let remote_repo = summary.remote_repo.as_ref().map(|repo| {
        json!({
            "provider": truncate_utf8(&repo.provider, 64),
            "baseUrl": truncate_utf8(&repo.base_url, MAX_LABEL_BYTES),
            "repoPath": truncate_utf8(&repo.repo_path, MAX_LABEL_BYTES),
        })
    });
    json!({
        "git": summary.git,
        "currentBranch": opt_truncated(summary.current_branch.as_deref(), MAX_LABEL_BYTES),
        "defaultBranch": opt_truncated(summary.default_branch.as_deref(), MAX_LABEL_BYTES),
        "githubRepoFullName": opt_truncated(summary.github_repo_full_name.as_deref(), MAX_LABEL_BYTES),
        "remoteRepo": remote_repo,
        "unmatchedRemoteHost": opt_truncated(summary.unmatched_remote_host.as_deref(), MAX_LABEL_BYTES),
    })
}

fn sanitize_project(record: &LocalProjectRecord) -> Value {
    let id = record.project_id.0.trim();
    let name = record.name.trim();
    json!({
        "projectId": truncate_utf8(id, MAX_ID_BYTES),
        "name": truncate_utf8(if name.is_empty() { id } else { name }, MAX_NAME_BYTES),
        "gitSummary": record.git_summary.as_ref().map(sanitize_git_summary),
    })
}

fn sanitize_probe(probe: &ProjectLocalMemberProbe) -> Value {
    let total = probe.submodules.len();
    let submodules: Vec<Value> = probe
        .submodules
        .iter()
        .take(MAX_SUBMODULES)
        .map(|sub| {
            json!({
                "path": truncate_utf8(&sub.path, MAX_LABEL_BYTES),
                "url": truncate_utf8(&sub.url, MAX_LABEL_BYTES),
                "repoFullName": opt_truncated(sub.repo_full_name.as_deref(), MAX_LABEL_BYTES),
            })
        })
        .collect();
    json!({
        "isGit": probe.is_git,
        "repoFullName": opt_truncated(probe.repo_full_name.as_deref(), MAX_LABEL_BYTES),
        "submodules": submodules,
        "submodulesTruncated": total > MAX_SUBMODULES,
    })
}

fn sanitize_branches(page: &BranchListPage) -> Value {
    let branches: Vec<String> = page
        .branches
        .iter()
        .take(MAX_BRANCH_PAGE)
        .map(|b| truncate_utf8(b, MAX_LABEL_BYTES))
        .collect();
    let pinned: Vec<String> = page
        .pinned_branches
        .iter()
        .take(MAX_BRANCH_PAGE)
        .map(|b| truncate_utf8(b, MAX_LABEL_BYTES))
        .collect();
    json!({
        "git": page.git,
        "currentBranch": opt_truncated(page.current_branch.as_deref(), MAX_LABEL_BYTES),
        "defaultBranch": opt_truncated(page.default_branch.as_deref(), MAX_LABEL_BYTES),
        "pinnedBranches": pinned,
        "branches": branches,
        "truncated": page.truncated || page.branches.len() > MAX_BRANCH_PAGE,
        "nextCursor": opt_truncated(page.next_cursor.as_deref(), MAX_LABEL_BYTES),
        "totalCount": page.total_count,
    })
}

fn sanitize_preflight_bucket(items: &[LocalProjectWorktreeCleanupItem]) -> (Vec<Value>, bool) {
    let projected = items
        .iter()
        .take(MAX_PREFLIGHT_ITEMS_PER_BUCKET)
        .map(|item| {
            json!({
                "sessionId": truncate_utf8(&item.session_id, MAX_ID_BYTES),
                "title": truncate_utf8(&item.title, MAX_NAME_BYTES),
                "message": opt_truncated(item.message.as_deref(), MAX_MESSAGE_BYTES),
            })
        })
        .collect();
    (projected, items.len() > MAX_PREFLIGHT_ITEMS_PER_BUCKET)
}

fn validate_confirm_token(raw: &str) -> PortResult<&str> {
    if raw.len() != 64 || !raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(err(
            PortErrorKind::InvalidInput,
            "invalid project removal confirmation token",
        ));
    }
    Ok(raw)
}

fn hash_bytes(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_le_bytes());
    hasher.update(bytes);
}

fn hash_bucket(hasher: &mut Sha256, label: &[u8], items: &[LocalProjectWorktreeCleanupItem]) {
    let mut rows: Vec<(&str, &str, &str, &str)> = items
        .iter()
        .map(|item| {
            (
                item.session_id.as_str(),
                item.title.as_str(),
                item.path.as_str(),
                item.message.as_deref().unwrap_or(""),
            )
        })
        .collect();
    rows.sort_unstable();
    hash_bytes(hasher, label);
    hasher.update((rows.len() as u64).to_le_bytes());
    for (sid, title, path, msg) in rows {
        hash_bytes(hasher, sid.as_bytes());
        hash_bytes(hasher, title.as_bytes());
        hash_bytes(hasher, path.as_bytes());
        hash_bytes(hasher, msg.as_bytes());
    }
}

fn compute_removal_token(
    ws: &WorkspaceId,
    record: &LocalProjectRecord,
    linked_session_ids: &[String],
    preflight: &LocalProjectRemovalPreflight,
) -> String {
    let canonical =
        std::fs::canonicalize(&record.root_path).unwrap_or_else(|_| record.root_path.clone());
    let mut hasher = Sha256::new();
    hash_bytes(&mut hasher, b"lody-next-project-remove-v1");
    hash_bytes(&mut hasher, ws.0.as_bytes());
    hash_bytes(&mut hasher, record.project_id.0.as_bytes());
    hash_bytes(&mut hasher, record.name.as_bytes());
    hash_bytes(&mut hasher, normalize_path_str(&canonical).as_bytes());
    let mut linked: Vec<&str> = linked_session_ids.iter().map(String::as_str).collect();
    linked.sort_unstable();
    hash_bytes(&mut hasher, b"sessions");
    hasher.update((linked.len() as u64).to_le_bytes());
    for sid in linked {
        hash_bytes(&mut hasher, sid.as_bytes());
    }
    hash_bucket(&mut hasher, b"clean", &preflight.clean);
    hash_bucket(&mut hasher, b"dirty", &preflight.dirty);
    hash_bucket(&mut hasher, b"failed", &preflight.failed);
    hex::encode(hasher.finalize())
}

fn sanitize_preflight(
    project_id: &LocalProjectId,
    preflight: &LocalProjectRemovalPreflight,
    linked_session_count: usize,
    confirm_token: String,
) -> Value {
    let (clean, clean_trunc) = sanitize_preflight_bucket(&preflight.clean);
    let (dirty, dirty_trunc) = sanitize_preflight_bucket(&preflight.dirty);
    let (failed, failed_trunc) = sanitize_preflight_bucket(&preflight.failed);
    json!({
        "projectId": truncate_utf8(&project_id.0, MAX_ID_BYTES),
        "confirmToken": confirm_token,
        "linkedSessionCount": linked_session_count,
        "cleanCount": preflight.clean.len(),
        "dirtyCount": preflight.dirty.len(),
        "failedCount": preflight.failed.len(),
        "clean": clean,
        "dirty": dirty,
        "failed": failed,
        "truncated": clean_trunc || dirty_trunc || failed_trunc,
    })
}

impl DaemonRuntime {
    fn authorize_local_project(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
    ) -> PortResult<()> {
        let VerifiedPrincipal::LocalHost {
            account_id: Some(uid),
            ..
        } = caller
        else {
            return Err(err(
                PortErrorKind::Forbidden,
                "local host owner is required",
            ));
        };
        let owner = uid.0.trim();
        if !owner.starts_with("local:") || owner.len() <= "local:".len() {
            return Err(err(
                PortErrorKind::Forbidden,
                "local owner identity is required",
            ));
        }
        if !is_local_workspace_id(&ws.0)
            || machine.0.trim().is_empty()
            || machine != &self.deps.machine_id
            || self
                .local_workspaces
                .as_ref()
                .is_some_and(|lw| lw.directory(ws).is_some())
        {
            return Err(err(
                PortErrorKind::Forbidden,
                "default local workspace on this machine is required",
            ));
        }
        if !matches!(
            self.deps.engine.read_workspace_security_mode(ws)?,
            WorkspaceSecurityMode::Plaintext
        ) {
            return Err(err(
                PortErrorKind::Forbidden,
                "plaintext local workspace is required",
            ));
        }
        if self.data_plane.is_none() {
            return Err(err(
                PortErrorKind::Unavailable,
                "session data plane is unavailable",
            ));
        }
        if self.loro_runner.is_none() {
            return Err(err(
                PortErrorKind::Unavailable,
                "local session runner is not running",
            ));
        }
        Ok(())
    }

    fn local_projects_page_inner(
        &self,
        ws: &WorkspaceId,
        after: Option<&str>,
        limit: Option<usize>,
    ) -> PortResult<Value> {
        let cursor = validate_cursor(after, "invalid project cursor")?;
        let page_size = limit
            .unwrap_or(DEFAULT_PROJECT_PAGE)
            .clamp(1, MAX_PROJECT_PAGE);
        let mut projects =
            project_ops::with_project_store(&self.deps, ws, |store| store.list_projects())?;
        projects.sort_by(|a, b| a.project_id.0.cmp(&b.project_id.0));
        let mut rows: Vec<LocalProjectRecord> = projects
            .into_iter()
            .filter(|p| {
                let id = p.project_id.0.trim();
                !id.is_empty()
                    && id.len() <= MAX_ID_BYTES
                    && cursor.as_deref().is_none_or(|c| id > c)
            })
            .take(page_size + 1)
            .collect();
        let has_more = rows.len() > page_size;
        rows.truncate(page_size);
        let next = if has_more {
            rows.last().map(|p| p.project_id.0.trim().to_string())
        } else {
            None
        };
        let items: Vec<Value> = rows.iter().map(sanitize_project).collect();
        Ok(json!({
            "items": items,
            "next": next,
            "capabilities": capabilities_json(),
        }))
    }

    #[allow(clippy::too_many_arguments)]
    fn local_project_detail_inner(
        &self,
        ws: &WorkspaceId,
        project_id: &str,
        include_branches: bool,
        branch_query: Option<&str>,
        branch_cursor: Option<&str>,
        branch_limit: Option<usize>,
    ) -> PortResult<Value> {
        let pid = validate_project_id(project_id)?;
        let query = match branch_query {
            None => None,
            Some(raw) if raw.len() <= MAX_BRANCH_QUERY_BYTES && !raw.contains('\0') => {
                let trimmed = raw.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_string())
            }
            Some(_) => return Err(err(PortErrorKind::InvalidInput, "invalid branch query")),
        };
        let cursor = validate_cursor(branch_cursor, "invalid branch cursor")?;
        let limit = branch_limit
            .unwrap_or(DEFAULT_BRANCH_PAGE)
            .clamp(1, MAX_BRANCH_PAGE);
        let record =
            project_ops::with_project_store(&self.deps, ws, |store| store.get_project(&pid))?
                .ok_or_else(|| err(PortErrorKind::NotFound, "Local project not found"))?;
        let descriptors = project_ops::git_host_descriptors(self);
        let git_summary = self
            .deps
            .worktree
            .inspect_git_summary_with_hosts(&record.root_path, &descriptors);
        let member_probe = self
            .deps
            .worktree
            .probe_local_project_member(&record.root_path);
        let branches = if include_branches {
            let page = self.deps.worktree.list_branches(
                &record.root_path,
                &BranchListQuery {
                    query,
                    limit,
                    cursor,
                },
            )?;
            Some(sanitize_branches(&page))
        } else {
            None
        };
        Ok(json!({
            "project": sanitize_project(&record),
            "gitSummary": sanitize_git_summary(&git_summary),
            "memberProbe": sanitize_probe(&member_probe),
            "branches": branches,
            "capabilities": capabilities_json(),
        }))
    }

    fn inspect_project_removal(
        &self,
        ws: &WorkspaceId,
        pid: &LocalProjectId,
    ) -> PortResult<(
        LocalProjectRecord,
        Vec<String>,
        LocalProjectRemovalPreflight,
    )> {
        let record =
            project_ops::with_project_store(&self.deps, ws, |store| store.get_project(pid))?
                .ok_or_else(|| err(PortErrorKind::NotFound, "Local project not found"))?;
        // Fail closed when session associations cannot be read instead of treating them as empty.
        let linked_session_ids: Vec<String> = self
            .deps
            .engine
            .list_session_metas(ws)?
            .into_iter()
            .filter(|s| !s.deleted && s.local_project_id.as_ref() == Some(pid))
            .map(|s| s.session_id.0)
            .collect();
        let preflight = project_ops::preflight_project_removal(&self.deps, ws, pid)?;
        Ok((record, linked_session_ids, preflight))
    }

    fn preflight_local_project_removal_inner(
        &self,
        ws: &WorkspaceId,
        project_id: &str,
    ) -> PortResult<Value> {
        let pid = validate_project_id(project_id)?;
        let (record, linked_session_ids, preflight) = self.inspect_project_removal(ws, &pid)?;
        let token = compute_removal_token(ws, &record, &linked_session_ids, &preflight);
        Ok(sanitize_preflight(
            &pid,
            &preflight,
            linked_session_ids.len(),
            token,
        ))
    }

    fn remove_local_project_inner(
        &self,
        ws: &WorkspaceId,
        project_id: &str,
        confirm_token: &str,
    ) -> PortResult<Value> {
        let pid = validate_project_id(project_id)?;
        let token = validate_confirm_token(confirm_token)?;
        let (record, linked_session_ids, preflight) = self.inspect_project_removal(ws, &pid)?;
        let expected = compute_removal_token(ws, &record, &linked_session_ids, &preflight);
        if expected != token {
            return Err(err(
                PortErrorKind::Conflict,
                "project state changed since confirmation",
            ));
        }
        let removed = project_ops::delete_project(&self.deps, ws, &pid)?;
        self.notify_project_catalog_changed(ws);
        Ok(json!({
            "removed": true,
            "projectId": truncate_utf8(removed.project_id.0.trim(), MAX_ID_BYTES),
            "name": truncate_utf8(removed.name.trim(), MAX_NAME_BYTES),
        }))
    }

    fn find_existing_project_in_store(
        &self,
        ws: &WorkspaceId,
        derived_id: &LocalProjectId,
        canonical_root: &Path,
        allow_unavailable: bool,
    ) -> PortResult<Option<LocalProjectRecord>> {
        match project_ops::with_project_store(&self.deps, ws, |store| store.list_projects()) {
            Ok(list) => Ok(find_existing_project(list, derived_id, canonical_root)),
            Err(e) if allow_unavailable && e.kind == PortErrorKind::Unavailable => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn prepare_local_project_add_inner(
        &self,
        ws: &WorkspaceId,
        selected_path: &Path,
        inspect: bool,
    ) -> PortResult<Value> {
        validate_chosen_path(selected_path)?;
        let (local_project_id, name, canonical_root) =
            self.deps.worktree.prepare_project_root(selected_path)?;
        let existing =
            self.find_existing_project_in_store(ws, &local_project_id, &canonical_root, true)?;
        let (resolved_id, resolved_name, already_registered) = match existing {
            Some(record) => {
                let id = record.project_id;
                let existing_name = record.name.trim().to_string();
                let display_name = if existing_name.is_empty() {
                    id.0.clone()
                } else {
                    existing_name
                };
                (id, display_name, true)
            }
            None => (local_project_id, name, false),
        };
        let inspection = inspect.then(|| {
            sanitize_probe(
                &self
                    .deps
                    .worktree
                    .probe_local_project_member(&canonical_root),
            )
        });
        Ok(json!({
            "localProjectId": truncate_utf8(resolved_id.0.trim(), MAX_ID_BYTES),
            "name": truncate_utf8(resolved_name.trim(), MAX_NAME_BYTES),
            "alreadyRegistered": already_registered,
            "inspection": inspection,
        }))
    }

    fn register_local_project_inner(
        &self,
        ws: &WorkspaceId,
        selected_path: &Path,
        name: Option<&str>,
    ) -> PortResult<Value> {
        validate_chosen_path(selected_path)?;
        let (derived_id, default_name, canonical_root) =
            self.deps.worktree.prepare_project_root(selected_path)?;
        let final_name = match name {
            None => {
                if let Some(existing) =
                    self.find_existing_project_in_store(ws, &derived_id, &canonical_root, false)?
                {
                    return Ok(json!({
                        "project": sanitize_project(&existing),
                        "capabilities": capabilities_json(),
                    }));
                }
                default_name
            }
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() || trimmed.len() > MAX_NAME_BYTES || trimmed.contains('\0') {
                    return Err(err(PortErrorKind::InvalidInput, "invalid project name"));
                }
                trimmed.to_string()
            }
        };
        let AppResponse::ProjectRegistered(record) =
            self.register_workspace_project(ws, Some(&final_name), &canonical_root)?
        else {
            return Err(err(
                PortErrorKind::Internal,
                "unexpected response registering local project",
            ));
        };
        Ok(json!({
            "project": sanitize_project(&record),
            "capabilities": capabilities_json(),
        }))
    }

    /// Lists registered local projects for this owner workspace in deterministic ID order without
    /// exposing raw filesystem paths.
    pub fn local_projects_page(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        after: Option<&str>,
        limit: Option<usize>,
    ) -> PortResult<Value> {
        self.authorize_local_project(caller, machine, ws)?;
        self.local_projects_page_inner(ws, after, limit)
    }

    /// Inspects one registered local project by ID without exposing raw filesystem paths.
    #[allow(clippy::too_many_arguments)]
    pub fn local_project_detail(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        project_id: &str,
        include_branches: bool,
        branch_query: Option<&str>,
        branch_cursor: Option<&str>,
        branch_limit: Option<usize>,
    ) -> PortResult<Value> {
        self.authorize_local_project(caller, machine, ws)?;
        self.local_project_detail_inner(
            ws,
            project_id,
            include_branches,
            branch_query,
            branch_cursor,
            branch_limit,
        )
    }

    /// Summarizes session worktree state prior to removing a registered local project.
    pub fn preflight_local_project_removal(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        project_id: &str,
    ) -> PortResult<Value> {
        self.authorize_local_project(caller, machine, ws)?;
        self.preflight_local_project_removal_inner(ws, project_id)
    }

    /// Removes a registered local project row by ID after verifying the preflight confirmation
    /// token, without deleting files on disk.
    pub fn remove_local_project(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        project_id: &str,
        confirm_token: &str,
    ) -> PortResult<Value> {
        self.authorize_local_project(caller, machine, ws)?;
        self.remove_local_project_inner(ws, project_id, confirm_token)
    }

    /// Inspects an exact directory selected by a trusted main-process dialog before registration.
    pub fn prepare_local_project_add(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        selected_path: &Path,
        inspect: bool,
    ) -> PortResult<Value> {
        self.authorize_local_project(caller, machine, ws)?;
        self.prepare_local_project_add_inner(ws, selected_path, inspect)
    }

    /// Registers an exact directory selected by a trusted main-process dialog in this workspace.
    pub fn register_local_project(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        selected_path: &Path,
        name: Option<&str>,
    ) -> PortResult<Value> {
        self.authorize_local_project(caller, machine, ws)?;
        self.register_local_project_inner(ws, selected_path, name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonDependencies;
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult, EnginePort,
        GitHostInstanceDescriptor, LocalWorkspace, LocalWorkspacesPort, ProfileId,
        ProjectStorePort, ProjectSubmoduleProbe, RemoteRepoRef, SessionId, SessionMetaSnapshot,
        UserId, WorkspaceMove, WorkspaceMovePort, WorkspaceMoveProgress, WorktreeLease,
        WorktreePort,
    };
    use parking_lot::Mutex;
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::Arc;

    struct MemoryProjectStore {
        ws: String,
        rows: Arc<Mutex<BTreeMap<(String, String), LocalProjectRecord>>>,
    }

    impl MemoryProjectStore {
        fn new(ws: &str) -> Self {
            Self {
                ws: ws.to_string(),
                rows: Arc::new(Mutex::new(BTreeMap::new())),
            }
        }
    }

    impl ProjectStorePort for MemoryProjectStore {
        fn for_workspace(
            &self,
            workspace_id: &WorkspaceId,
        ) -> Option<Box<dyn ProjectStorePort + '_>> {
            Some(Box::new(Self {
                ws: workspace_id.0.clone(),
                rows: Arc::clone(&self.rows),
            }))
        }

        fn register_project(&self, name: &str, root_path: &Path) -> PortResult<LocalProjectRecord> {
            self.register_project_with_git_summary(name, root_path, 0, None)
        }

        fn register_project_with_git_summary(
            &self,
            name: &str,
            root_path: &Path,
            _now_ms: u64,
            git_summary: Option<&LocalProjectGitSummary>,
        ) -> PortResult<LocalProjectRecord> {
            use sha2::{Digest as _, Sha256};
            let canonical =
                std::fs::canonicalize(root_path).unwrap_or_else(|_| root_path.to_path_buf());
            let mut rows = self.rows.lock();
            let existing_id = rows.iter().find_map(|((ws, id), rec)| {
                (ws == &self.ws && canonical_path_matches(&rec.root_path, &canonical))
                    .then(|| LocalProjectId(id.clone()))
            });
            let id = existing_id.unwrap_or_else(|| {
                let raw = canonical.to_string_lossy();
                let digest = Sha256::digest(raw.trim_end_matches('/').as_bytes());
                LocalProjectId(format!("local-project-{}", &hex::encode(digest)[..24]))
            });
            let record = LocalProjectRecord {
                project_id: id.clone(),
                name: name.to_string(),
                root_path: canonical,
                git_summary: git_summary.cloned(),
            };
            rows.insert((self.ws.clone(), id.0), record.clone());
            Ok(record)
        }

        fn get_project(
            &self,
            project_id: &LocalProjectId,
        ) -> PortResult<Option<LocalProjectRecord>> {
            Ok(self
                .rows
                .lock()
                .get(&(self.ws.clone(), project_id.0.clone()))
                .cloned())
        }

        fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
            Ok(self
                .rows
                .lock()
                .iter()
                .filter(|((ws, _), _)| ws == &self.ws)
                .map(|(_, rec)| rec.clone())
                .collect())
        }

        fn delete_project(
            &self,
            project_id: &LocalProjectId,
        ) -> PortResult<Option<LocalProjectRecord>> {
            Ok(self
                .rows
                .lock()
                .remove(&(self.ws.clone(), project_id.0.clone())))
        }
    }

    struct FakeWorktree;

    impl WorktreePort for FakeWorktree {
        fn supports_git_worktree(&self) -> bool {
            true
        }

        fn acquire_worktree(
            &self,
            _: &LocalProjectId,
            _: &Path,
            _: &SessionId,
            _: Option<&str>,
        ) -> PortResult<WorktreeLease> {
            unreachable!()
        }

        fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
            Ok(())
        }

        fn prepare_project_root(
            &self,
            root: &Path,
        ) -> PortResult<(LocalProjectId, String, PathBuf)> {
            use sha2::{Digest as _, Sha256};
            let canonical = std::fs::canonicalize(root)
                .map_err(|_| err(PortErrorKind::NotFound, "missing dir"))?;
            if !canonical.is_dir() {
                return Err(err(PortErrorKind::InvalidInput, "not a directory"));
            }
            let raw = canonical.to_string_lossy();
            let digest = Sha256::digest(raw.trim_end_matches('/').as_bytes());
            let id = LocalProjectId(format!("local-project-{}", &hex::encode(digest)[..24]));
            let name = canonical
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("project")
                .to_string();
            Ok((id, name, canonical))
        }

        fn inspect_git_summary_with_hosts(
            &self,
            _: &Path,
            _: &[GitHostInstanceDescriptor],
        ) -> LocalProjectGitSummary {
            LocalProjectGitSummary {
                git: true,
                current_branch: Some("main".to_string()),
                default_branch: Some("main".to_string()),
                github_repo_full_name: Some("lodyai/demo".to_string()),
                remote_repo: Some(RemoteRepoRef {
                    provider: "github".to_string(),
                    base_url: "https://github.com".to_string(),
                    repo_path: "lodyai/demo".to_string(),
                }),
                unmatched_remote_host: None,
            }
        }

        fn probe_local_project_member(&self, _: &Path) -> ProjectLocalMemberProbe {
            ProjectLocalMemberProbe {
                is_git: true,
                repo_full_name: Some("lodyai/demo".to_string()),
                submodules: vec![ProjectSubmoduleProbe {
                    path: "vendor/lib".to_string(),
                    url: "https://github.com/org/lib".to_string(),
                    repo_full_name: Some("org/lib".to_string()),
                }],
            }
        }

        fn list_branches(&self, _: &Path, query: &BranchListQuery) -> PortResult<BranchListPage> {
            let all = ["feat/a", "feat/b", "main"];
            let filtered: Vec<String> = all
                .iter()
                .filter(|b| query.query.as_deref().is_none_or(|q| b.contains(q)))
                .filter(|b| query.cursor.as_deref().is_none_or(|c| **b > c))
                .map(|b| (*b).to_string())
                .collect();
            let truncated = filtered.len() > query.limit;
            let branches: Vec<String> = filtered.into_iter().take(query.limit).collect();
            let next_cursor = truncated.then(|| branches.last().cloned()).flatten();
            Ok(BranchListPage {
                git: true,
                current_branch: Some("main".to_string()),
                default_branch: Some("main".to_string()),
                pinned_branches: vec!["main".to_string()],
                branches,
                truncated,
                next_cursor,
                total_count: all.len(),
            })
        }
    }

    struct ModeEngine(WorkspaceSecurityMode);

    impl EnginePort for ModeEngine {
        fn is_connected(&self) -> bool {
            true
        }

        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(self.0.clone())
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

        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
            Ok(())
        }
    }

    struct NoopDataPlane;

    impl DataPlaneSyncPort for NoopDataPlane {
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
    }

    struct ExternalFolderWorkspaces(WorkspaceId);

    impl WorkspaceMovePort for ExternalFolderWorkspaces {
        fn move_conversations(
            &self,
            _: &WorkspaceMove,
            _: &mut dyn WorkspaceMoveProgress,
        ) -> PortResult<usize> {
            Ok(0)
        }

        fn check_target(&self, _: &WorkspaceId) -> PortResult<()> {
            Ok(())
        }

        fn move_catalog(&self, _: &WorkspaceMove) -> PortResult<()> {
            Ok(())
        }
    }

    impl LocalWorkspacesPort for ExternalFolderWorkspaces {
        fn list(&self) -> Vec<LocalWorkspace> {
            Vec::new()
        }

        fn create(&self, _: &WorkspaceId, _: &Path, _: &str) -> PortResult<LocalWorkspace> {
            unreachable!()
        }

        fn open(&self, _: &Path) -> PortResult<LocalWorkspace> {
            unreachable!()
        }

        fn close(&self, _: &WorkspaceId) -> PortResult<()> {
            Ok(())
        }

        fn set_moved(&self, _: &WorkspaceId, _: &WorkspaceId) -> PortResult<()> {
            Ok(())
        }

        fn directory(&self, workspace_id: &WorkspaceId) -> Option<PathBuf> {
            (workspace_id == &self.0).then(|| PathBuf::from("/tmp/external-ws"))
        }
    }

    fn runtime_with(
        machine: &str,
        engine: Arc<dyn EnginePort>,
        projects: Arc<MemoryProjectStore>,
    ) -> DaemonRuntime {
        let deps = DaemonDependencies {
            projects,
            worktree: Arc::new(FakeWorktree),
            engine,
            ..crate::test_support::noop_deps(MachineId(machine.to_string()))
        };
        DaemonRuntime::new(deps)
    }

    #[test]
    fn authorize_local_project_enforces_local_conversation_boundaries() {
        let machine = MachineId("m-local".to_string());
        let ws = WorkspaceId("lw_default".to_string());
        let local_owner = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("local:alice".to_string())),
        };
        let store = Arc::new(MemoryProjectStore::new("local"));
        let mut rt = runtime_with(
            "m-local",
            Arc::new(ModeEngine(WorkspaceSecurityMode::Plaintext)),
            Arc::clone(&store),
        );

        assert_eq!(
            rt.authorize_local_project(
                &VerifiedPrincipal::ConnectedMember {
                    profile_id: ProfileId::local_default(),
                    user_id: UserId("user-1".to_string()),
                },
                &machine,
                &ws,
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            rt.authorize_local_project(
                &VerifiedPrincipal::LocalHost {
                    caller_pid: None,
                    account_id: Some(UserId("cloud:bob".to_string())),
                },
                &machine,
                &ws,
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            rt.authorize_local_project(&local_owner, &machine, &WorkspaceId("ws_cloud".into()))
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            rt.authorize_local_project(&local_owner, &MachineId("m-other".into()), &ws)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        rt.local_workspaces = Some(Arc::new(ExternalFolderWorkspaces(ws.clone())));
        assert_eq!(
            rt.authorize_local_project(&local_owner, &machine, &ws)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        rt.local_workspaces = None;
        assert_eq!(
            rt.authorize_local_project(&local_owner, &machine, &ws)
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
        rt.data_plane = Some(Arc::new(NoopDataPlane));
        assert_eq!(
            rt.authorize_local_project(&local_owner, &machine, &ws)
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );

        let encrypted_rt = runtime_with(
            "m-local",
            Arc::new(ModeEngine(WorkspaceSecurityMode::Encrypted {
                genesis_hash: "gen".to_string(),
            })),
            store,
        );
        assert_eq!(
            encrypted_rt
                .authorize_local_project(&local_owner, &machine, &ws)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
    }

    #[test]
    fn lists_inspects_registers_and_removes_without_leaking_disk_paths() {
        let dir = tempfile::tempdir().expect("tempdir");
        let proj_a = dir.path().join("alpha");
        let proj_b = dir.path().join("beta");
        let proj_c = dir.path().join("gamma");
        std::fs::create_dir_all(&proj_a).expect("mkdir alpha");
        std::fs::create_dir_all(&proj_b).expect("mkdir beta");
        std::fs::create_dir_all(&proj_c).expect("mkdir gamma");

        let ws = WorkspaceId("lw_default".to_string());
        let store = Arc::new(MemoryProjectStore::new("local"));
        let rt = runtime_with(
            "m-local",
            Arc::new(ModeEngine(WorkspaceSecurityMode::Plaintext)),
            Arc::clone(&store),
        );

        // Relative path rejected.
        assert_eq!(
            rt.prepare_local_project_add_inner(&ws, Path::new("alpha"), true)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );
        assert_eq!(
            rt.register_local_project_inner(&ws, Path::new("alpha"), None)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );

        let before = rt
            .prepare_local_project_add_inner(&ws, &proj_a, true)
            .expect("prepare before");
        assert_eq!(before["alreadyRegistered"], json!(false));
        assert!(before.get("rootPath").is_none());

        let reg_a = rt
            .register_local_project_inner(&ws, &proj_a, Some("Alpha"))
            .expect("register alpha");
        let id_a = reg_a["project"]["projectId"]
            .as_str()
            .expect("id_a")
            .to_string();
        assert_eq!(reg_a["project"]["name"], json!("Alpha"));
        assert!(reg_a["project"].get("rootPath").is_none());

        // Scoped `lw_default` check catches registration (unlike legacy `local`-only store).
        let after = rt
            .prepare_local_project_add_inner(&ws, &proj_a, false)
            .expect("prepare after");
        assert_eq!(after["alreadyRegistered"], json!(true));
        let legacy_empty = rt
            .prepare_local_project_add_inner(&WorkspaceId("local".into()), &proj_a, false)
            .expect("prepare legacy");
        assert_eq!(legacy_empty["alreadyRegistered"], json!(false));

        let _ = rt
            .register_local_project_inner(&ws, &proj_b, Some("Beta"))
            .expect("register beta");
        let _ = rt
            .register_local_project_inner(&ws, &proj_c, Some("Gamma"))
            .expect("register gamma");

        // Paginate 2 then 1.
        let page1 = rt
            .local_projects_page_inner(&ws, None, Some(2))
            .expect("page1");
        let items1 = page1["items"].as_array().expect("items1");
        assert_eq!(items1.len(), 2);
        for item in items1 {
            assert!(item.get("rootPath").is_none());
        }
        let cursor = page1["next"].as_str().expect("next cursor");
        let page2 = rt
            .local_projects_page_inner(&ws, Some(cursor), Some(2))
            .expect("page2");
        assert_eq!(page2["items"].as_array().expect("items2").len(), 1);
        assert!(page2["next"].is_null());

        // Detail with bounded branches and no absolute root path.
        let detail = rt
            .local_project_detail_inner(&ws, &id_a, true, Some("feat"), None, Some(1))
            .expect("detail");
        assert!(detail["project"].get("rootPath").is_none());
        assert_eq!(detail["branches"]["branches"], json!(["feat/a"]));
        assert_eq!(detail["branches"]["truncated"], json!(true));
        assert_eq!(detail["branches"]["nextCursor"], json!("feat/a"));
        assert_eq!(detail["capabilities"]["archive"], json!(false));

        // Preflight & remove require matching confirmation token and leave directory on disk.
        let preflight = rt
            .preflight_local_project_removal_inner(&ws, &id_a)
            .expect("preflight");
        assert_eq!(preflight["dirtyCount"], json!(0));
        assert_eq!(preflight["linkedSessionCount"], json!(0));
        let token = preflight["confirmToken"]
            .as_str()
            .expect("confirmToken")
            .to_string();
        assert_eq!(token.len(), 64);

        // Bad or mismatched confirmation tokens fail without removing the project.
        assert_eq!(
            rt.remove_local_project_inner(&ws, &id_a, "bad-token")
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );
        let stale_token = "0".repeat(64);
        assert_eq!(
            rt.remove_local_project_inner(&ws, &id_a, &stale_token)
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );
        assert!(
            rt.local_project_detail_inner(&ws, &id_a, false, None, None, None)
                .is_ok()
        );

        // Changing project metadata after preflight invalidates the confirmation token.
        let _ = rt
            .register_local_project_inner(&ws, &proj_a, Some("Alpha Renamed"))
            .expect("rename alpha");
        assert_eq!(
            rt.remove_local_project_inner(&ws, &id_a, &token)
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );
        let fresh = rt
            .preflight_local_project_removal_inner(&ws, &id_a)
            .expect("fresh preflight");
        let fresh_token = fresh["confirmToken"].as_str().expect("fresh token");
        let removed = rt
            .remove_local_project_inner(&ws, &id_a, fresh_token)
            .expect("remove");
        assert_eq!(removed["removed"], json!(true));
        assert!(proj_a.is_dir());
        assert_eq!(
            rt.local_project_detail_inner(&ws, &id_a, false, None, None, None)
                .unwrap_err()
                .kind,
            PortErrorKind::NotFound
        );
    }

    #[test]
    fn removal_fails_closed_when_session_associations_are_unavailable() {
        struct UnavailableSessionsEngine;
        impl EnginePort for UnavailableSessionsEngine {
            fn is_connected(&self) -> bool {
                true
            }
            fn read_workspace_security_mode(
                &self,
                _: &WorkspaceId,
            ) -> PortResult<WorkspaceSecurityMode> {
                Ok(WorkspaceSecurityMode::Plaintext)
            }
            fn list_session_metas(&self, _: &WorkspaceId) -> PortResult<Vec<SessionMetaSnapshot>> {
                Err(err(PortErrorKind::Unavailable, "meta unavailable"))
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
            fn set_message_queue_paused(
                &self,
                _: &WorkspaceId,
                _: &SessionId,
                _: bool,
            ) -> PortResult<()> {
                Ok(())
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let proj = dir.path().join("demo");
        std::fs::create_dir_all(&proj).expect("mkdir demo");
        let ws = WorkspaceId("lw_default".to_string());
        let store = Arc::new(MemoryProjectStore::new("local"));
        let rt = runtime_with("m-local", Arc::new(UnavailableSessionsEngine), store);
        let reg = rt
            .register_local_project_inner(&ws, &proj, Some("Demo"))
            .expect("register");
        let id = reg["project"]["projectId"].as_str().expect("id");

        assert_eq!(
            rt.preflight_local_project_removal_inner(&ws, id)
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
        assert_eq!(
            rt.remove_local_project_inner(&ws, id, &"a".repeat(64))
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
        assert!(proj.is_dir());
        assert!(
            rt.local_project_detail_inner(&ws, id, false, None, None, None)
                .is_ok()
        );
    }

    #[test]
    fn preserves_legacy_ts_project_id_and_name_on_same_path() {
        let dir = tempfile::tempdir().expect("tempdir");
        let legacy_dir = dir.path().join("legacy-folder");
        std::fs::create_dir_all(&legacy_dir).expect("mkdir legacy");
        let canonical = std::fs::canonicalize(&legacy_dir).expect("canon legacy");

        let ws = WorkspaceId("lw_default".to_string());
        let store = Arc::new(MemoryProjectStore::new("local"));
        store.rows.lock().insert(
            (ws.0.clone(), "legacy-ts-proj-1".to_string()),
            LocalProjectRecord {
                project_id: LocalProjectId("legacy-ts-proj-1".to_string()),
                name: "Legacy Custom Name".to_string(),
                root_path: canonical,
                git_summary: None,
            },
        );
        let rt = runtime_with(
            "m-local",
            Arc::new(ModeEngine(WorkspaceSecurityMode::Plaintext)),
            Arc::clone(&store),
        );

        let prepared = rt
            .prepare_local_project_add_inner(&ws, &legacy_dir, false)
            .expect("prepare legacy");
        assert_eq!(prepared["alreadyRegistered"], json!(true));
        assert_eq!(prepared["localProjectId"], json!("legacy-ts-proj-1"));
        assert_eq!(prepared["name"], json!("Legacy Custom Name"));
        assert!(prepared.get("rootPath").is_none());

        #[cfg(unix)]
        {
            let alias = dir.path().join("legacy-alias");
            std::os::unix::fs::symlink(&legacy_dir, &alias).expect("symlink");
            let via_alias = rt
                .prepare_local_project_add_inner(&ws, &alias, false)
                .expect("prepare symlink alias");
            assert_eq!(via_alias["alreadyRegistered"], json!(true));
            assert_eq!(via_alias["localProjectId"], json!("legacy-ts-proj-1"));
            assert_eq!(via_alias["name"], json!("Legacy Custom Name"));
        }

        let registered = rt
            .register_local_project_inner(&ws, &legacy_dir, None)
            .expect("register existing without name");
        assert_eq!(
            registered["project"]["projectId"],
            json!("legacy-ts-proj-1")
        );
        assert_eq!(registered["project"]["name"], json!("Legacy Custom Name"));
        assert_eq!(store.rows.lock().len(), 1);
    }
}
