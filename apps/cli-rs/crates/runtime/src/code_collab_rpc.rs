use crate::DaemonRuntime;
use crate::loro_workdir::ts_local_repo_keys;
use crate::project_ops;
use lody_app::{
    CodeCollabCallContext, CodeCollabCheckPathsOk, CodeCollabCheckPathsRequest,
    CodeCollabErrorCode, CodeCollabFileIndexSnapshot, CodeCollabInitDirectoryOk,
    CodeCollabInitDirectoryRequest, CodeCollabListDirOk, CodeCollabOpenDiffManifestRequest,
    CodeCollabOpenDiffManifestResponse, CodeCollabOpenTextOk, CodeCollabReadBlobOk,
    CodeCollabReadBlobRequest, CodeCollabRefreshTextRequest, CodeCollabRefreshTextResponse,
    CodeCollabRpcError, CodeCollabRpcPort, CodeCollabRpcResult, CodeCollabSaveTextRequest,
    CodeCollabSaveTextResponse, CodeCollabSearchFilesOk, LocalProjectId, PortResult, SessionId,
    VerifiedPrincipal, WorkspaceId,
};
use lody_ports::{CodeCollabAllChangesScope, CodeCollabFilesPort, SessionRunStatus};
use serde_json::Value;
use std::path::PathBuf;

mod diff;
mod file_and_diff;

/// An authorized session file root.
pub(super) struct ResolvedCodeCollabSession {
    owner_session_id: String,
    root: PathBuf,
    /// `Branch` for worktree and repository sessions, `Uncommitted` otherwise.
    default_scope: CodeCollabAllChangesScope,
}

pub(crate) struct RuntimeCodeCollabRpc {
    runtime: DaemonRuntime,
}

impl RuntimeCodeCollabRpc {
    pub(crate) fn new(runtime: DaemonRuntime) -> Self {
        Self { runtime }
    }

    fn resolve_session_workspace(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<(String, PathBuf)>> {
        Ok(self
            .resolve_session_with_policy(
                caller,
                workspace_id,
                session_id,
                owner_session_id_hint,
                root_id,
                false,
            )?
            .map(|r| (r.owner_session_id, r.root)))
    }

    pub(super) fn resolve_session_extended(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<ResolvedCodeCollabSession>> {
        self.resolve_session_with_policy(
            caller,
            workspace_id,
            session_id,
            owner_session_id_hint,
            root_id,
            true,
        )
    }

    fn resolve_session(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<ResolvedCodeCollabSession>> {
        self.resolve_session_with_policy(
            caller,
            workspace_id,
            session_id,
            owner_session_id_hint,
            root_id,
            false,
        )
    }

    fn resolve_session_with_policy(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
        allow_remote_member: bool,
    ) -> PortResult<CodeCollabRpcResult<ResolvedCodeCollabSession>> {
        if let Err(err) = authorize_caller(caller, workspace_id, allow_remote_member) {
            return Ok(Err(err));
        }

        if workspace_id.0.trim().is_empty() || workspace_id.0 == "*" {
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::SessionNotFound,
                "Session metadata is not available.",
            )));
        }

        let meta = match self.read_session_meta_readonly(workspace_id, session_id)? {
            Some(meta) => meta,
            None => {
                return Ok(Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::SessionNotFound,
                    "Session metadata is not available.",
                )));
            }
        };

        if let Err(err) = self.validate_session_scope(workspace_id, session_id, &meta) {
            return Ok(Err(err));
        }

        let (owner_session_id, owner_meta) = if let Some(parent_id) = &meta.parent_session_id {
            if parent_id == &session_id.0 {
                return Ok(Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::PermissionDenied,
                    "Session ownership cycle detected.",
                )));
            }
            let parent_sid = SessionId(parent_id.clone());
            let Some(parent_meta) = self.read_session_meta_readonly(workspace_id, &parent_sid)?
            else {
                return Ok(Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::SessionNotFound,
                    "Owner session metadata is not available.",
                )));
            };
            if let Err(err) = self.validate_session_scope(workspace_id, &parent_sid, &parent_meta) {
                return Ok(Err(err));
            }
            if parent_meta.parent_session_id.is_some() {
                return Ok(Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::PermissionDenied,
                    "Nested child session ownership is invalid.",
                )));
            }
            (parent_id.clone(), parent_meta)
        } else {
            (session_id.0.clone(), meta)
        };

        if let Some(expected_owner) = owner_session_id_hint
            && expected_owner != owner_session_id
        {
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::PermissionDenied,
                "Code Collab RPC owner session mismatch.",
            )
            .with_retryable(false)));
        }

        if let Some(rid) = root_id
            && rid != "main"
        {
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::PermissionDenied,
                "Session file root is unavailable.",
            )));
        }

        let default_scope = if owner_meta.use_worktree
            || owner_meta.is_worktree
            || owner_meta.repo_full_name.is_some()
        {
            CodeCollabAllChangesScope::Branch
        } else {
            CodeCollabAllChangesScope::Uncommitted
        };
        match self.resolve_owner_workspace_root(workspace_id, &owner_session_id, &owner_meta)? {
            Ok(root) => Ok(Ok(ResolvedCodeCollabSession {
                owner_session_id,
                root,
                default_scope,
            })),
            Err(err) => Ok(Err(err)),
        }
    }

    fn files(&self) -> CodeCollabRpcResult<&dyn CodeCollabFilesPort> {
        self.runtime
            .deps
            .worktree
            .code_collab_files()
            .ok_or_else(|| {
                CodeCollabRpcError::new(
                    CodeCollabErrorCode::WorkspaceRootUnavailable,
                    "Code Collab file operations are unavailable.",
                )
            })
    }

    /// Resolves the session root and runs `op` against the filesystem port.
    fn with_session_files<T>(
        &self,
        ctx: CodeCollabCallContext<'_>,
        session_id: &str,
        root_id: Option<&str>,
        op: impl FnOnce(
            &dyn CodeCollabFilesPort,
            &ResolvedCodeCollabSession,
            &SessionId,
        ) -> PortResult<CodeCollabRpcResult<T>>,
    ) -> PortResult<CodeCollabRpcResult<T>> {
        let sid = SessionId(session_id.trim().to_string());
        let resolved = match self.resolve_session(
            ctx.caller,
            ctx.workspace_id,
            &sid,
            ctx.owner_session_id_hint,
            root_id,
        )? {
            Ok(resolved) => resolved,
            Err(err) => return Ok(Err(err)),
        };
        let files = match self.files() {
            Ok(files) => files,
            Err(err) => return Ok(Err(err)),
        };
        op(files, &resolved, &sid)
    }

    fn diff_context<'a>(
        &'a self,
        files: &'a dyn CodeCollabFilesPort,
        ctx: CodeCollabCallContext<'a>,
        resolved: &'a ResolvedCodeCollabSession,
        session_id: &'a SessionId,
    ) -> diff::DiffContext<'a> {
        diff::DiffContext {
            files,
            diff_store: self.runtime.deps.diff_store.as_ref(),
            workspace_id: ctx.workspace_id,
            session_id,
            owner_session_id: &resolved.owner_session_id,
            root: &resolved.root,
            default_scope: resolved.default_scope,
            now_ms: self.runtime.deps.clock.now_epoch_ms().as_i64(),
        }
    }

    fn read_session_meta_readonly(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Option<ReadonlySessionMeta>> {
        if let Some(dp) = &self.runtime.data_plane {
            let Some(fields) = dp.read_session_meta_fields_map(workspace_id, &session_id.0)? else {
                return Ok(None);
            };
            return Ok(Some(parse_readonly_meta(fields)));
        }

        let Some(snap) = self
            .runtime
            .deps
            .engine
            .read_session_meta(workspace_id, session_id)?
        else {
            return Ok(None);
        };
        let parent_session_id =
            (snap.root_session_id != snap.session_id).then(|| snap.root_session_id.0.clone());
        Ok(Some(ReadonlySessionMeta {
            machine_id: snap.owner_machine_id.0,
            is_archived: snap.status == SessionRunStatus::Archived,
            is_deleted: snap.deleted,
            parent_session_id,
            project_kind: snap.local_project_id.as_ref().map(|_| "local".to_string()),
            local_project_id: snap.local_project_id.map(|id| id.0),
            use_worktree: snap.base_branch.is_some(),
            is_worktree: snap.base_branch.is_some(),
            repo_full_name: None,
        }))
    }

    fn validate_session_scope(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        meta: &ReadonlySessionMeta,
    ) -> CodeCollabRpcResult<()> {
        if meta.is_deleted {
            return Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::SessionNotFound,
                "Session metadata is not available.",
            ));
        }
        let runtime_archived = self.runtime.is_session_archived(workspace_id, session_id)
            || self
                .runtime
                .loro_runner
                .as_ref()
                .is_some_and(|r| r.is_session_archived(workspace_id, &session_id.0));
        if meta.is_archived || runtime_archived {
            return Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::PermissionDenied,
                "Session is archived.",
            ));
        }
        if meta.machine_id != self.runtime.deps.machine_id.0 {
            return Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::PermissionDenied,
                "Session workspace belongs to another machine.",
            ));
        }
        Ok(())
    }

    fn resolve_owner_workspace_root(
        &self,
        workspace_id: &WorkspaceId,
        owner_session_id: &str,
        owner_meta: &ReadonlySessionMeta,
    ) -> PortResult<CodeCollabRpcResult<PathBuf>> {
        let wants_worktree = owner_meta.use_worktree || owner_meta.is_worktree;
        let owner_sid = SessionId(owner_session_id.to_string());

        if owner_meta.project_kind.as_deref() == Some("local")
            || owner_meta.local_project_id.is_some()
        {
            let Some(pid) = &owner_meta.local_project_id else {
                return Ok(Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::WorkspaceRootUnavailable,
                    "Session local project identifier is missing.",
                )));
            };
            let project_id = LocalProjectId(pid.clone());
            let Some(project) =
                project_ops::get_session_project(&self.runtime.deps, workspace_id, &project_id)?
            else {
                return Ok(Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::WorkspaceRootUnavailable,
                    format!("Local project not found in workspace: {pid}"),
                )));
            };
            if !wants_worktree {
                return Ok(ensure_existing_dir(
                    project.root_path,
                    "Local project directory is unavailable.",
                ));
            }
            for ts_key in ts_local_repo_keys(&project.root_path) {
                if let Ok(wt) = self
                    .runtime
                    .deps
                    .worktree
                    .resolve_session_worktree_path(&ts_key, &owner_sid)
                    && wt.is_dir()
                {
                    return Ok(Ok(wt));
                }
            }
            if let Some(safe_pid) = sanitize_segment(pid)
                && let Ok(wt) = self
                    .runtime
                    .deps
                    .worktree
                    .resolve_session_worktree_path(safe_pid, &owner_sid)
                && wt.is_dir()
            {
                return Ok(Ok(wt));
            }
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::WorkspaceRootUnavailable,
                "Session worktree directory is unavailable.",
            )));
        }

        if let Some(repo) = &owner_meta.repo_full_name {
            let replaced = repo.trim().replace('/', "---");
            let Some(safe_repo) = sanitize_segment(&replaced) else {
                return Ok(Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::WorkspaceRootUnavailable,
                    "Session repository identifier is invalid.",
                )));
            };
            let repo_key = format!("github---{safe_repo}");
            if let Ok(wt) = self
                .runtime
                .deps
                .worktree
                .resolve_session_worktree_path(&repo_key, &owner_sid)
                && wt.is_dir()
            {
                return Ok(Ok(wt));
            }
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::WorkspaceRootUnavailable,
                "Session worktree directory is unavailable.",
            )));
        }

        if owner_meta.project_kind.is_some() {
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::WorkspaceRootUnavailable,
                "Session project kind is unsupported.",
            )));
        }
        if wants_worktree {
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::WorkspaceRootUnavailable,
                "Session worktree is unavailable without a project.",
            )));
        }

        let Some(safe_sid) = sanitize_segment(owner_session_id) else {
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::WorkspaceRootUnavailable,
                "Session identifier is invalid for workspace lookup.",
            )));
        };
        let Some(data_dir) = &self.runtime.project_catalog_data_dir else {
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::WorkspaceRootUnavailable,
                "Session chat workspace directory is unavailable.",
            )));
        };
        let chat_dir = data_dir.join("chats").join(safe_sid);
        Ok(ensure_existing_dir(
            chat_dir,
            "Session chat workspace directory is unavailable.",
        ))
    }

    pub(super) fn list_dir_extended(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        path: &str,
        limit: Option<usize>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabListDirOk>> {
        let resolved = match self.resolve_session_extended(
            caller,
            workspace_id,
            session_id,
            owner_session_id_hint,
            None,
        )? {
            Ok(resolved) => resolved,
            Err(err) => return Ok(Err(err)),
        };
        Ok(self
            .runtime
            .deps
            .worktree
            .code_collab_list_dir(&resolved.root, path, limit, None))
    }
}

impl CodeCollabRpcPort for RuntimeCodeCollabRpc {
    fn get_file_index(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabFileIndexSnapshot>> {
        let (owner_session_id, root) = match self.resolve_session_workspace(
            caller,
            workspace_id,
            session_id,
            owner_session_id_hint,
            root_id,
        )? {
            Ok(resolved) => resolved,
            Err(err) => return Ok(Err(err)),
        };
        let now_ms = self.runtime.deps.clock.now_epoch_ms().as_u64();
        Ok(self
            .runtime
            .deps
            .worktree
            .code_collab_get_file_index(&root, &owner_session_id, now_ms))
    }

    fn list_dir(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
        path: &str,
        limit: Option<usize>,
        cursor: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabListDirOk>> {
        let (_owner_session_id, root) = match self.resolve_session_workspace(
            caller,
            workspace_id,
            session_id,
            owner_session_id_hint,
            root_id,
        )? {
            Ok(resolved) => resolved,
            Err(err) => return Ok(Err(err)),
        };
        Ok(self
            .runtime
            .deps
            .worktree
            .code_collab_list_dir(&root, path, limit, cursor))
    }

    fn search_files(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
        query: &str,
        limit: Option<usize>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabSearchFilesOk>> {
        let (_owner_session_id, root) = match self.resolve_session_workspace(
            caller,
            workspace_id,
            session_id,
            owner_session_id_hint,
            root_id,
        )? {
            Ok(resolved) => resolved,
            Err(err) => return Ok(Err(err)),
        };
        Ok(self
            .runtime
            .deps
            .worktree
            .code_collab_search_files(&root, query, limit))
    }

    fn open_text(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
        path: &str,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabOpenTextOk>> {
        let (_owner_session_id, root) = match self.resolve_session_workspace(
            caller,
            workspace_id,
            session_id,
            owner_session_id_hint,
            root_id,
        )? {
            Ok(resolved) => resolved,
            Err(err) => return Ok(Err(err)),
        };
        Ok(self
            .runtime
            .deps
            .worktree
            .code_collab_open_text(&root, path))
    }

    fn refresh_text(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabRefreshTextRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabRefreshTextResponse>> {
        self.with_session_files(
            ctx,
            &req.session_id,
            req.root_id.as_deref(),
            |files, r, _| Ok(files.refresh_text(&r.root, &req.path, &req.digest)),
        )
    }

    fn save_text(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabSaveTextRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabSaveTextResponse>> {
        self.with_session_files(
            ctx,
            &req.session_id,
            req.root_id.as_deref(),
            |files, r, _| {
                Ok(files.save_text(
                    &r.root,
                    &req.path,
                    &req.base_digest,
                    &req.text,
                    req.format.as_ref(),
                ))
            },
        )
    }

    fn init_directory(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabInitDirectoryRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabInitDirectoryOk>> {
        self.with_session_files(
            ctx,
            &req.session_id,
            req.root_id.as_deref(),
            |files, r, _| Ok(files.init_directory(&r.root, &req.path)),
        )
    }

    fn check_paths(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabCheckPathsRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabCheckPathsOk>> {
        self.with_session_files(
            ctx,
            &req.session_id,
            req.root_id.as_deref(),
            |files, r, _| Ok(files.check_paths(&r.root, &req.paths)),
        )
    }

    fn open_diff_manifest(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabOpenDiffManifestRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabOpenDiffManifestResponse>> {
        self.with_session_files(
            ctx,
            &req.session_id,
            req.root_id.as_deref(),
            |files, r, sid| {
                self.diff_context(files, ctx, r, sid)
                    .open_diff_manifest(req)
            },
        )
    }

    fn read_blob(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabReadBlobRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabReadBlobOk>> {
        self.with_session_files(
            ctx,
            &req.session_id,
            req.root_id.as_deref(),
            |files, r, sid| Ok(self.diff_context(files, ctx, r, sid).read_blob(req)),
        )
    }
}

struct ReadonlySessionMeta {
    machine_id: String,
    is_archived: bool,
    is_deleted: bool,
    parent_session_id: Option<String>,
    project_kind: Option<String>,
    local_project_id: Option<String>,
    use_worktree: bool,
    is_worktree: bool,
    repo_full_name: Option<String>,
}

fn non_empty_trimmed_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn parse_readonly_meta(fields: serde_json::Map<String, Value>) -> ReadonlySessionMeta {
    let machine_id = fields
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let is_archived_field = fields.get("isArchived").and_then(Value::as_bool);
    let status_archived = fields
        .get("status")
        .and_then(|v| v.get("type").or(Some(v)))
        .and_then(Value::as_str)
        == Some("archived")
        && is_archived_field != Some(false);
    let is_archived = is_archived_field.unwrap_or(false) || status_archived;
    let is_deleted = fields
        .get("deleted")
        .or_else(|| fields.get("isDeleted"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let project_obj = fields.get("project");
    let project_kind =
        non_empty_trimmed_str(project_obj.and_then(|p| p.get("kind").or_else(|| p.get("type"))));
    let local_project_id = if project_kind.as_deref() == Some("local") {
        non_empty_trimmed_str(
            project_obj.and_then(|p| p.get("localProjectId").or_else(|| p.get("id"))),
        )
    } else {
        None
    };
    let use_worktree = project_obj
        .and_then(|p| p.get("useWorktree"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let is_worktree = fields
        .get("isWorktree")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let parent_session_id = non_empty_trimmed_str(fields.get("parentSessionId"));
    let repo_full_name = non_empty_trimmed_str(fields.get("repoFullName").or_else(|| {
        project_obj.and_then(|p| {
            p.get("repoFullName")
                .or_else(|| p.get("githubRepoFullName"))
        })
    }));

    ReadonlySessionMeta {
        machine_id,
        is_archived,
        is_deleted,
        parent_session_id,
        project_kind,
        local_project_id,
        use_worktree,
        is_worktree,
        repo_full_name,
    }
}

fn authorize_caller(
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    allow_remote_member: bool,
) -> CodeCollabRpcResult<()> {
    match caller {
        VerifiedPrincipal::LocalHost { .. } => Ok(()),
        VerifiedPrincipal::AgentSession {
            workspace_id: caller_ws,
            ..
        } => {
            if caller_ws == workspace_id {
                Ok(())
            } else {
                Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::PermissionDenied,
                    "Agent session principal cannot access another workspace.",
                )
                .with_retryable(false))
            }
        }
        VerifiedPrincipal::ConnectedMember { .. } | VerifiedPrincipal::EncryptedMember { .. } => {
            if allow_remote_member {
                Ok(())
            } else {
                Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::PermissionDenied,
                    "Remote principal is not permitted on local Code Collab RPC.",
                )
                .with_retryable(false))
            }
        }
    }
}

fn sanitize_segment(raw: &str) -> Option<&str> {
    if raw.is_empty()
        || raw.trim() != raw
        || raw == "."
        || raw == ".."
        || raw.contains(['/', '\\', '\0'])
        || raw.contains("..")
    {
        None
    } else {
        Some(raw)
    }
}

fn ensure_existing_dir(path: PathBuf, missing_message: &str) -> CodeCollabRpcResult<PathBuf> {
    if path.is_dir() {
        Ok(path)
    } else {
        Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            missing_message,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DaemonDependencies, DaemonRuntime, SystemClock, SystemIdGenerator};
    use lody_app::{CodeCollabEncodedTextPayload, MachineId, ProfileId, TurnId, UserId};
    use lody_ports::{
        AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmittedTurnInput,
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult, EnginePort,
        EpochKeyMaterial, HistoryPort, HistoryTurnRecord, InboxStorePort, InstalledArtifact,
        LocalProjectRecord, ManagedArtifactSource, PortError, PortErrorKind, ProjectStorePort,
        QueuedDraftItem, SessionMetaSnapshot, StaticMachineIdentity, StorageLeaseMode,
        TurnDiffSummary, UnavailableAutomationSandbox, UnavailableAutomationStore,
        UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailablePtyPort,
        UnavailableScheduleLedger, UnavailableScheduleRepo, WorkspaceSecurityMode,
    };
    use lody_worktree::GitWorktreeManager;
    use parking_lot::Mutex;
    use serde_json::{Map, json};
    use std::collections::BTreeMap;
    use std::path::Path;
    use std::sync::Arc;
    use std::time::Duration;

    #[derive(Default)]
    struct TestDataPlane {
        metas: Mutex<BTreeMap<(String, String), Map<String, Value>>>,
    }

    impl DataPlaneSyncPort for TestDataPlane {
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

    struct ScopedMemoryProjects {
        by_workspace: Mutex<BTreeMap<(String, String), LocalProjectRecord>>,
    }

    impl ScopedMemoryProjects {
        fn new() -> Self {
            Self {
                by_workspace: Mutex::new(BTreeMap::new()),
            }
        }

        fn insert(&self, workspace_id: &str, record: LocalProjectRecord) {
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

        fn get_project(
            &self,
            project_id: &LocalProjectId,
        ) -> PortResult<Option<LocalProjectRecord>> {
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
        fn for_workspace(
            &self,
            workspace_id: &WorkspaceId,
        ) -> Option<Box<dyn ProjectStorePort + '_>> {
            Some(Box::new(ScopedView {
                store: self,
                workspace_id: workspace_id.0.clone(),
            }))
        }

        fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
            Err(PortError::new(PortErrorKind::Unavailable, "readonly"))
        }

        fn get_project(
            &self,
            project_id: &LocalProjectId,
        ) -> PortResult<Option<LocalProjectRecord>> {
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
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
        ) -> PortResult<bool> {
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

    struct NoopDiff;
    impl lody_ports::DiffStorePort for NoopDiff {
        fn capture_turn_snapshot(
            &self,
            _: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
            _: &Path,
            _: &lody_ports::DiffCaptureScope,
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

    fn build_code_collab_test_runtime(
        data_dir: PathBuf,
        default_cwd: PathBuf,
        projects: Arc<ScopedMemoryProjects>,
        data_plane: Arc<TestDataPlane>,
    ) -> DaemonRuntime {
        let mid = MachineId("m_here".to_string());
        let repos_root = data_dir.join("repos");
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
                diff_store: Arc::new(NoopDiff),
                artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
                acp: Arc::new(NoopAcp),
                pty: Arc::new(UnavailablePtyPort),
                worktree: Arc::new(GitWorktreeManager::new(repos_root)),
                backend: None,
                clock: Arc::new(SystemClock::new()),
                ids: Arc::new(SystemIdGenerator::new()),
            },
            Duration::from_millis(50),
        )
        .with_data_dir(data_dir)
        .with_data_plane(data_plane)
    }

    fn meta_map(pairs: Vec<(&str, Value)>) -> Map<String, Value> {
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
    }
}
