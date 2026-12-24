use crate::DaemonRuntime;
use crate::loro_workdir::ts_local_repo_keys;
use crate::project_group::ProjectRun;
use crate::project_ops;
use lody_app::{
    CODE_COLLAB_V3_CAPABILITY_GENERATION, CodeCollabCallContext, CodeCollabCheckPathsOk,
    CodeCollabCheckPathsRequest, CodeCollabErrorCode, CodeCollabFileIndexSnapshot,
    CodeCollabInitDirectoryOk, CodeCollabInitDirectoryRequest, CodeCollabListDirOk,
    CodeCollabOpenDiffManifestRequest, CodeCollabOpenDiffManifestResponse, CodeCollabOpenTextOk,
    CodeCollabReadBlobOk, CodeCollabReadBlobRequest, CodeCollabRefreshTextRequest,
    CodeCollabRefreshTextResponse, CodeCollabRpcError, CodeCollabRpcPort, CodeCollabRpcResult,
    CodeCollabSaveTextRequest, CodeCollabSaveTextResponse, CodeCollabSearchFilesOk,
    CodeCollabV3ContextRequest, CodeCollabV3ContextResponse, CodeCollabV3DiffReadRequest,
    CodeCollabV3DiffReadResponse, CodeCollabV3DiffRequest, CodeCollabV3DiffResponse,
    CodeCollabV3ErrorCode, CodeCollabV3MessageBudget, CodeCollabV3QueryRequest,
    CodeCollabV3QueryResponse, CodeCollabV3ReadRequest, CodeCollabV3ReadResponse,
    CodeCollabV3SaveRequest, CodeCollabV3SaveResponse, LocalProjectId, PortResult, SessionId,
    VerifiedPrincipal, WorkspaceId,
};
use lody_ports::{CodeCollabAllChangesScope, CodeCollabFilesPort, SessionRunStatus};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

impl DaemonRuntime {
    pub fn code_collab_v3_host_instance(&self) -> &str {
        &self.code_collab_v3_host_instance
    }

    pub fn e2ee_code_collab_v3_context_snapshot(
        &self,
    ) -> lody_ports::E2eeCodeCollabV3ContextSnapshot {
        lody_ports::E2eeCodeCollabV3ContextSnapshot {
            host_instance: self.code_collab_v3_host_instance.clone(),
            capability_generation: CODE_COLLAB_V3_CAPABILITY_GENERATION,
            capabilities: if self.realtime_journal().is_some() && self.ready_save_ledger().is_some()
            {
                lody_ports::CodeCollabV3Capabilities::e2ee_save_plane()
            } else {
                lody_ports::CodeCollabV3Capabilities::e2ee_body_read_plane()
            },
        }
    }
}

#[cfg(test)]
#[path = "code_collab_rpc/tests/browse_tests.rs"]
mod browse_tests;
mod browse_v3;
mod diff;
mod diff_detail_v3;
mod diff_list_v3;
mod file_and_diff;
mod file_links_and_attachments;
mod files_v3;
#[cfg(test)]
#[path = "code_collab_rpc/tests/files_v3_tests.rs"]
mod files_v3_tests;
mod project_group;
mod remote_sensitive_path;

pub(crate) use browse_v3::BrowseV3Registry;
pub(crate) use diff_detail_v3::DiffDetailV3Registry;
pub(crate) use diff_list_v3::DiffV3Registry;
pub(crate) use file_links_and_attachments::{
    encrypted_markdown_link_error, parse_local_attachment,
};
pub(crate) use files_v3::FilesV3Registry;

/// Authorized session + root context shared by v3 Browse (`browse_v3`) and v3 Diff (`diff_list_v3`).
#[derive(Debug, Clone)]
pub(crate) struct ResolvedV3Session {
    pub(crate) principal_key: String,
    pub(crate) workspace_id: WorkspaceId,
    pub(crate) session_id: SessionId,
    pub(crate) owner_session_id: String,
    pub(crate) root_id: String,
    pub(crate) root: PathBuf,
    pub(crate) default_scope: CodeCollabAllChangesScope,
    group: Option<Arc<[project_group::GroupRepository]>>,
    pub(crate) is_remote: bool,
    pub(crate) e2ee_requires_exclusive_current: bool,
}

impl ResolvedV3Session {
    /// Uploads, receipts and their conflict handles belong to one machine admission.
    fn bind_e2ee_save_authority(&mut self, genesis: &[u8; 32], generation: &str) {
        self.principal_key
            .push_str(&format!(":{}:{}", hex::encode(genesis), generation));
    }
}

/// An authorized session file root.
pub(super) struct ResolvedCodeCollabSession {
    owner_session_id: String,
    root: PathBuf,
    /// `Branch` for worktree and repository sessions, `Uncommitted` otherwise.
    default_scope: CodeCollabAllChangesScope,
    group: Option<Arc<[project_group::GroupRepository]>>,
}

pub(crate) struct RuntimeCodeCollabRpc {
    runtime: DaemonRuntime,
}

#[derive(Clone, Copy)]
enum CallerAccess {
    LocalOnly,
    ConnectedMember,
    RemoteMember,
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
        access: CallerAccess,
    ) -> PortResult<CodeCollabRpcResult<(String, PathBuf)>> {
        Ok(self
            .resolve_session_with_policy(
                caller,
                workspace_id,
                session_id,
                owner_session_id_hint,
                root_id,
                access,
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
            CallerAccess::RemoteMember,
        )
    }

    fn resolve_session(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
        access: CallerAccess,
    ) -> PortResult<CodeCollabRpcResult<ResolvedCodeCollabSession>> {
        self.resolve_session_with_policy(
            caller,
            workspace_id,
            session_id,
            owner_session_id_hint,
            root_id,
            access,
        )
    }

    fn resolve_session_with_policy(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        owner_session_id_hint: Option<&str>,
        root_id: Option<&str>,
        access: CallerAccess,
    ) -> PortResult<CodeCollabRpcResult<ResolvedCodeCollabSession>> {
        if let Err(err) = authorize_caller(caller, workspace_id, access) {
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

        let default_scope = if rid_is_main(&root_id)
            && (owner_meta.use_worktree
                || owner_meta.is_worktree
                || owner_meta.project_group.is_some()
                || owner_meta.repo_full_name.is_some())
        {
            CodeCollabAllChangesScope::Branch
        } else {
            CodeCollabAllChangesScope::Uncommitted
        };
        if let Some(rid) = root_id
            && rid != "main"
        {
            if let Some(member_id) = rid.strip_prefix("member:")
                && let Some(member) = owner_meta.project_run_members.get(member_id)
            {
                return match self.resolve_project_member_root(workspace_id, member)? {
                    Ok(root) => Ok(Ok(ResolvedCodeCollabSession {
                        owner_session_id,
                        root,
                        default_scope,
                        group: None,
                    })),
                    Err(err) => Ok(Err(err)),
                };
            }
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::PermissionDenied,
                "Session file root is unavailable.",
            )));
        }
        match self.resolve_owner_workspace_root(workspace_id, &owner_session_id, &owner_meta)? {
            Ok(root) => Ok(Ok(ResolvedCodeCollabSession {
                owner_session_id,
                root,
                default_scope,
                group: owner_meta.project_group.map(|group| group.repositories),
            })),
            Err(err) => Ok(Err(err)),
        }
    }

    pub(crate) fn host_instance(&self) -> &str {
        &self.runtime.code_collab_v3_host_instance
    }

    pub(crate) fn v3_error_for_caller(
        &self,
        caller: &VerifiedPrincipal,
        code: CodeCollabV3ErrorCode,
    ) -> lody_app::CodeCollabV3ErrorResponse {
        if code == CodeCollabV3ErrorCode::ContextMismatch
            && matches!(caller, VerifiedPrincipal::EncryptedMember { .. })
        {
            lody_app::CodeCollabV3ErrorResponse::context_mismatch(
                self.host_instance(),
                CODE_COLLAB_V3_CAPABILITY_GENERATION,
                self.runtime
                    .e2ee_code_collab_v3_context_snapshot()
                    .capabilities,
            )
        } else {
            lody_app::CodeCollabV3ErrorResponse::new(code)
        }
    }

    fn purge_v3_session(&self, workspace: &str, session: &str) {
        self.runtime
            .code_collab_v3_browse
            .purge_session(workspace, session);
        self.runtime
            .code_collab_v3_diff
            .lock()
            .purge_session(workspace, session);
        self.runtime
            .code_collab_v3_files
            .purge_session(workspace, session);
        self.runtime
            .code_collab_v3_diff_detail
            .lock()
            .purge_session(workspace, session);
    }

    pub(crate) fn purge_v3_principal(&self, workspace: &str, session: &str, principal_key: &str) {
        self.runtime
            .code_collab_v3_browse
            .purge_principal(workspace, session, principal_key);
        self.runtime
            .code_collab_v3_diff
            .lock()
            .purge_principal(workspace, session, principal_key);
        self.runtime
            .code_collab_v3_files
            .purge_principal(workspace, session, principal_key);
        self.runtime
            .code_collab_v3_diff_detail
            .lock()
            .purge_principal(workspace, session, principal_key);
    }

    fn resolve_v3_session_with_principal(
        &self,
        principal_key: String,
        workspace_id: &WorkspaceId,
        owner_session_id_hint: Option<&str>,
        session_id: &str,
        root_id: &str,
    ) -> PortResult<Result<(String, SessionId, ReadonlySessionMeta, String), CodeCollabV3ErrorCode>>
    {
        let sid = SessionId(session_id.trim().to_string());
        if workspace_id.0.trim().is_empty() || workspace_id.0 == "*" {
            return Ok(Err(CodeCollabV3ErrorCode::Unavailable));
        }

        let Some(meta) = self.read_session_meta_readonly(workspace_id, &sid)? else {
            self.purge_v3_session(&workspace_id.0, &sid.0);
            return Ok(Err(CodeCollabV3ErrorCode::Unavailable));
        };
        if let Err(err) = self.validate_session_scope(workspace_id, &sid, &meta) {
            self.purge_v3_session(&workspace_id.0, &sid.0);
            return Ok(Err(map_v2_auth_error(err.code)));
        }

        let (owner_session_id, owner_meta) = if let Some(parent_id) = &meta.parent_session_id {
            if parent_id == &sid.0 {
                self.purge_v3_session(&workspace_id.0, &sid.0);
                return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
            }
            let parent_sid = SessionId(parent_id.clone());
            let Some(parent_meta) = self.read_session_meta_readonly(workspace_id, &parent_sid)?
            else {
                self.purge_v3_session(&workspace_id.0, &sid.0);
                return Ok(Err(CodeCollabV3ErrorCode::Unavailable));
            };
            if let Err(err) = self.validate_session_scope(workspace_id, &parent_sid, &parent_meta) {
                self.purge_v3_session(&workspace_id.0, &sid.0);
                return Ok(Err(map_v2_auth_error(err.code)));
            }
            if parent_meta.parent_session_id.is_some() {
                self.purge_v3_session(&workspace_id.0, &sid.0);
                return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
            }
            (parent_id.clone(), parent_meta)
        } else {
            (sid.0.clone(), meta)
        };

        if let Some(expected_owner) = owner_session_id_hint
            && expected_owner != owner_session_id
        {
            return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
        }

        if root_id != "main" {
            let valid_member = root_id
                .strip_prefix("member:")
                .is_some_and(|id| owner_meta.project_run_members.contains_key(id));
            if !valid_member {
                return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
            }
        }

        Ok(Ok((principal_key, sid, owner_meta, owner_session_id)))
    }

    fn resolve_v3_session_authorized(
        &self,
        ctx: CodeCollabCallContext<'_>,
        session_id: &str,
        root_id: &str,
    ) -> PortResult<Result<(String, SessionId, ReadonlySessionMeta, String), CodeCollabV3ErrorCode>>
    {
        let sid = SessionId(session_id.trim().to_string());
        let Some(principal_key) = v3_principal_key(
            ctx.caller,
            ctx.workspace_id,
            &sid,
            &self.runtime.deps.machine_id.0,
        ) else {
            return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
        };
        self.resolve_v3_session_with_principal(
            principal_key,
            ctx.workspace_id,
            ctx.owner_session_id_hint,
            session_id,
            root_id,
        )
    }

    pub(crate) fn authorize_v3_context(
        &self,
        ctx: CodeCollabCallContext<'_>,
        session_id: &str,
    ) -> PortResult<Result<(), CodeCollabV3ErrorCode>> {
        if !matches!(ctx.caller, VerifiedPrincipal::LocalHost { .. }) {
            return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
        }
        match self.resolve_v3_session_authorized(ctx, session_id, "main")? {
            Ok(_) => Ok(Ok(())),
            Err(code) => Ok(Err(code)),
        }
    }

    fn finish_resolve_v3_session(
        &self,
        workspace_id: &WorkspaceId,
        authorized: (String, SessionId, ReadonlySessionMeta, String),
        root_id: &str,
        host_instance: &str,
        capability_generation: u64,
        is_remote: bool,
    ) -> PortResult<Result<ResolvedV3Session, CodeCollabV3ErrorCode>> {
        let (principal_key, sid, owner_meta, owner_session_id) = authorized;
        if host_instance != self.host_instance()
            || capability_generation != CODE_COLLAB_V3_CAPABILITY_GENERATION
        {
            return Ok(Err(CodeCollabV3ErrorCode::ContextMismatch));
        }

        let default_scope = if root_id == "main"
            && (owner_meta.use_worktree
                || owner_meta.is_worktree
                || owner_meta.project_group.is_some()
                || owner_meta.repo_full_name.is_some())
        {
            CodeCollabAllChangesScope::Branch
        } else {
            CodeCollabAllChangesScope::Uncommitted
        };

        let root_res = if root_id == "main" {
            self.resolve_owner_workspace_root(workspace_id, &owner_session_id, &owner_meta)?
        } else if let Some(member_id) = root_id.strip_prefix("member:")
            && let Some(member) = owner_meta.project_run_members.get(member_id)
        {
            self.resolve_project_member_root(workspace_id, member)?
        } else {
            Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::PermissionDenied,
                "Session file root is unavailable.",
            ))
        };

        match root_res {
            Ok(root) => Ok(Ok(ResolvedV3Session {
                principal_key,
                workspace_id: workspace_id.clone(),
                session_id: sid,
                owner_session_id,
                root_id: root_id.to_string(),
                root: match root.canonicalize() {
                    Ok(path) => path,
                    Err(_) => return Ok(Err(CodeCollabV3ErrorCode::Unavailable)),
                },
                default_scope,
                group: owner_meta
                    .project_group
                    .filter(|_| root_id == "main")
                    .map(|group| group.repositories),
                is_remote,
                e2ee_requires_exclusive_current: false,
            })),
            Err(err) => {
                self.purge_v3_session(&workspace_id.0, &sid.0);
                Ok(Err(map_v2_auth_error(err.code)))
            }
        }
    }

    /// Authorizes local caller + session + root, verifies `hostInstance` and `capabilityGeneration`,
    /// and resolves the physical root directory on disk without side effects.
    pub(crate) fn authorize_and_resolve_v3(
        &self,
        ctx: CodeCollabCallContext<'_>,
        session_id: &str,
        root_id: &str,
        host_instance: &str,
        capability_generation: u64,
    ) -> PortResult<Result<ResolvedV3Session, CodeCollabV3ErrorCode>> {
        let authorized = match self.resolve_v3_session_authorized(ctx, session_id, root_id)? {
            Ok(v) => v,
            Err(code) => return Ok(Err(code)),
        };
        self.finish_resolve_v3_session(
            ctx.workspace_id,
            authorized,
            root_id,
            host_instance,
            capability_generation,
            matches!(ctx.caller, VerifiedPrincipal::EncryptedMember { .. }),
        )
    }

    /// Authorizes an unforgeable verified plain-Streams caller grant (never spoofable via
    /// `ProfileId`/`UserId` prefixes) and marks `is_remote = true` so sensitive-path filtering applies.
    pub(crate) fn authorize_and_resolve_v3_streams(
        &self,
        caller: &lody_app::CodeCollabV3VerifiedStreamsCaller,
        session_id: &str,
        root_id: &str,
        host_instance: &str,
        capability_generation: u64,
    ) -> PortResult<Result<ResolvedV3Session, CodeCollabV3ErrorCode>> {
        if caller.machine_id != self.runtime.deps.machine_id.0
            || caller.session_id != session_id.trim()
            || caller.subject_user_id.0.trim().is_empty()
            || caller.caller_device_id.trim().is_empty()
            || caller.auth_generation.trim().is_empty()
        {
            return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
        }
        let now_ms = u64::try_from(self.runtime.deps.clock.now_epoch_ms().as_i64()).unwrap_or(0);
        if caller.expires_at_ms <= now_ms {
            self.purge_v3_principal(
                &caller.workspace_id.0,
                &caller.session_id,
                &caller.principal_key(),
            );
            return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
        }
        let authorized = match self.resolve_v3_session_with_principal(
            caller.principal_key(),
            &caller.workspace_id,
            Some(&caller.owner_session_id),
            session_id,
            root_id,
        )? {
            Ok(v) => v,
            Err(code) => return Ok(Err(code)),
        };
        self.finish_resolve_v3_session(
            &caller.workspace_id,
            authorized,
            root_id,
            host_instance,
            capability_generation,
            true,
        )
    }

    /// Re-checks live authorization and root validity before delivering any page or cached replay.
    pub(crate) fn reverify_v3_access(
        &self,
        resolved: &ResolvedV3Session,
    ) -> PortResult<Result<(), CodeCollabV3ErrorCode>> {
        let Some(meta) =
            self.read_session_meta_readonly(&resolved.workspace_id, &resolved.session_id)?
        else {
            self.purge_v3_session(&resolved.workspace_id.0, &resolved.session_id.0);
            return Ok(Err(CodeCollabV3ErrorCode::Unavailable));
        };
        if let Err(err) =
            self.validate_session_scope(&resolved.workspace_id, &resolved.session_id, &meta)
        {
            self.purge_v3_session(&resolved.workspace_id.0, &resolved.session_id.0);
            return Ok(Err(map_v2_auth_error(err.code)));
        }
        let owner_meta = if let Some(parent_id) = &meta.parent_session_id {
            let parent_sid = SessionId(parent_id.clone());
            let Some(pm) = self.read_session_meta_readonly(&resolved.workspace_id, &parent_sid)?
            else {
                self.purge_v3_session(&resolved.workspace_id.0, &resolved.session_id.0);
                return Ok(Err(CodeCollabV3ErrorCode::Unavailable));
            };
            if let Err(err) = self.validate_session_scope(&resolved.workspace_id, &parent_sid, &pm)
            {
                self.purge_v3_session(&resolved.workspace_id.0, &resolved.session_id.0);
                return Ok(Err(map_v2_auth_error(err.code)));
            }
            if parent_id != &resolved.owner_session_id {
                self.purge_v3_session(&resolved.workspace_id.0, &resolved.session_id.0);
                return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
            }
            pm
        } else {
            if resolved.session_id.0 != resolved.owner_session_id {
                self.purge_v3_session(&resolved.workspace_id.0, &resolved.session_id.0);
                return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
            }
            meta
        };

        let root_check = if resolved.root_id == "main" {
            self.resolve_owner_workspace_root(
                &resolved.workspace_id,
                &resolved.owner_session_id,
                &owner_meta,
            )?
        } else if let Some(member_id) = resolved.root_id.strip_prefix("member:")
            && let Some(member) = owner_meta.project_run_members.get(member_id)
        {
            self.resolve_project_member_root(&resolved.workspace_id, member)?
        } else {
            Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::PermissionDenied,
                "Session file root is unavailable.",
            ))
        };
        match root_check {
            Ok(current_root)
                if current_root
                    .canonicalize()
                    .is_ok_and(|path| path == resolved.root) =>
            {
                Ok(Ok(()))
            }
            Ok(_) => {
                self.purge_v3_session(&resolved.workspace_id.0, &resolved.session_id.0);
                Ok(Err(CodeCollabV3ErrorCode::Stale))
            }
            Err(err) => {
                self.purge_v3_session(&resolved.workspace_id.0, &resolved.session_id.0);
                Ok(Err(map_v2_auth_error(err.code)))
            }
        }
    }

    /// Re-verifies whether `resolved`'s live root is currently provably session-exclusive
    /// (dedicated worktree distinct from shared project root, or per-session chat directory).
    /// Fails closed (`Ok(false)`) when isolation cannot be proven or if the root was rebound.
    pub(crate) fn is_resolved_v3_root_exclusive(
        &self,
        resolved: &ResolvedV3Session,
    ) -> PortResult<bool> {
        if resolved.root_id != "main" {
            return Ok(false);
        }
        let Some(meta) =
            self.read_session_meta_readonly(&resolved.workspace_id, &resolved.session_id)?
        else {
            return Ok(false);
        };
        if self
            .validate_session_scope(&resolved.workspace_id, &resolved.session_id, &meta)
            .is_err()
        {
            return Ok(false);
        }
        let owner_meta = if let Some(parent_id) = &meta.parent_session_id {
            if parent_id != &resolved.owner_session_id {
                return Ok(false);
            }
            let parent_sid = SessionId(parent_id.clone());
            let Some(pm) = self.read_session_meta_readonly(&resolved.workspace_id, &parent_sid)?
            else {
                return Ok(false);
            };
            if self
                .validate_session_scope(&resolved.workspace_id, &parent_sid, &pm)
                .is_err()
                || pm.parent_session_id.is_some()
            {
                return Ok(false);
            }
            pm
        } else {
            if resolved.session_id.0 != resolved.owner_session_id {
                return Ok(false);
            }
            meta
        };
        let Ok(root) = self.resolve_owner_workspace_root(
            &resolved.workspace_id,
            &resolved.owner_session_id,
            &owner_meta,
        )?
        else {
            return Ok(false);
        };
        let Ok(canonical_root) = root.canonicalize() else {
            return Ok(false);
        };
        if canonical_root != resolved.root {
            return Ok(false);
        }
        self.check_meta_root_exclusive(
            &resolved.workspace_id,
            &resolved.owner_session_id,
            &owner_meta,
            &canonical_root,
        )
    }

    fn check_meta_root_exclusive(
        &self,
        workspace_id: &WorkspaceId,
        owner_session_id: &str,
        owner_meta: &ReadonlySessionMeta,
        canonical_root: &std::path::Path,
    ) -> PortResult<bool> {
        let wants_worktree = owner_meta.use_worktree || owner_meta.is_worktree;
        let owner_sid = SessionId(owner_session_id.to_string());
        if let Some(group) = &owner_meta.project_group {
            return Ok(self
                .project_group_dir(group, &owner_sid)
                .is_some_and(|dir| dir == canonical_root));
        }

        if owner_meta.project_kind.as_deref() == Some("local")
            || owner_meta.local_project_id.is_some()
        {
            if !wants_worktree {
                return Ok(false);
            }
            let Some(pid) = &owner_meta.local_project_id else {
                return Ok(false);
            };
            let project_id = LocalProjectId(pid.clone());
            let Some(project) =
                project_ops::get_session_project(&self.runtime.deps, workspace_id, &project_id)?
            else {
                return Ok(false);
            };
            let Ok(canonical_project_root) = project.root_path.canonicalize() else {
                return Ok(false);
            };
            if canonical_root == canonical_project_root {
                return Ok(false);
            }
            for ts_key in ts_local_repo_keys(&project.root_path) {
                if let Ok(wt) = self
                    .runtime
                    .deps
                    .worktree
                    .resolve_session_worktree_path(&ts_key, &owner_sid)
                    && wt.canonicalize().is_ok_and(|p| p == canonical_root)
                {
                    return Ok(true);
                }
            }
            if let Some(safe_pid) = sanitize_segment(pid)
                && let Ok(wt) = self
                    .runtime
                    .deps
                    .worktree
                    .resolve_session_worktree_path(safe_pid, &owner_sid)
                && wt.canonicalize().is_ok_and(|p| p == canonical_root)
            {
                return Ok(true);
            }
            return Ok(false);
        }

        if let Some(repo) = &owner_meta.repo_full_name {
            let replaced = repo.trim().replace('/', "---");
            let Some(safe_repo) = sanitize_segment(&replaced) else {
                return Ok(false);
            };
            let repo_key = format!("github---{safe_repo}");
            return Ok(self
                .runtime
                .deps
                .worktree
                .resolve_session_worktree_path(&repo_key, &owner_sid)
                .ok()
                .and_then(|wt| wt.canonicalize().ok())
                .is_some_and(|p| p == canonical_root));
        }

        if owner_meta.project_kind.is_none() && !wants_worktree {
            let Some(safe_sid) = sanitize_segment(owner_session_id) else {
                return Ok(false);
            };
            let Some(data_dir) = &self.runtime.project_catalog_data_dir else {
                return Ok(false);
            };
            let chat_dir = data_dir.join("chats").join(safe_sid);
            return Ok(chat_dir.canonicalize().is_ok_and(|p| p == canonical_root));
        }

        Ok(false)
    }

    fn resolve_project_member_root(
        &self,
        workspace_id: &WorkspaceId,
        member: &ProjectRunMemberSpec,
    ) -> PortResult<CodeCollabRpcResult<PathBuf>> {
        if member.machine_id != self.runtime.deps.machine_id.0 {
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::PermissionDenied,
                "Project group directory member belongs to another machine.",
            )));
        }
        let project_id = LocalProjectId(member.local_project_id.clone());
        let Some(project) =
            project_ops::get_session_project(&self.runtime.deps, workspace_id, &project_id)?
        else {
            return Ok(Err(CodeCollabRpcError::new(
                CodeCollabErrorCode::WorkspaceRootUnavailable,
                "Project group directory member is unavailable.",
            )));
        };
        Ok(ensure_existing_dir(
            project.root_path,
            "Project group directory member is unavailable.",
        ))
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
            CallerAccess::ConnectedMember,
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
            group: resolved.group.as_deref(),
            default_scope: resolved.default_scope,
            now_ms: self.runtime.deps.clock.now_epoch_ms().as_i64(),
        }
    }

    fn read_session_meta_readonly(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Option<ReadonlySessionMeta>> {
        let dp = self
            .runtime
            .data_plane
            .clone()
            .or_else(|| self.runtime.data_plane_slot.read().clone());
        if let Some(dp) = dp {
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
            project_run_members: BTreeMap::new(),
            project_group: None,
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

    fn project_group_dir(&self, group: &ProjectGroupMeta, owner: &SessionId) -> Option<PathBuf> {
        self.runtime
            .deps
            .worktree
            .project_group_dir(group.root.as_deref()?, owner, false)
            .ok()
            .flatten()
    }

    fn resolve_owner_workspace_root(
        &self,
        workspace_id: &WorkspaceId,
        owner_session_id: &str,
        owner_meta: &ReadonlySessionMeta,
    ) -> PortResult<CodeCollabRpcResult<PathBuf>> {
        let wants_worktree = owner_meta.use_worktree || owner_meta.is_worktree;
        let owner_sid = SessionId(owner_session_id.to_string());
        if let Some(group) = &owner_meta.project_group {
            return Ok(self.project_group_dir(group, &owner_sid).ok_or_else(|| {
                CodeCollabRpcError::new(
                    CodeCollabErrorCode::WorkspaceRootUnavailable,
                    "Project group directory is unavailable.",
                )
            }));
        }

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
            CallerAccess::LocalOnly,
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
            CallerAccess::ConnectedMember,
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
            CallerAccess::ConnectedMember,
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
            CallerAccess::ConnectedMember,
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

    fn v3_context(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabV3ContextRequest,
    ) -> PortResult<CodeCollabV3ContextResponse> {
        self.v3_context_impl(ctx, req)
    }

    fn v3_query(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabV3QueryRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        self.v3_query_impl(ctx, req, budget)
    }

    fn v3_diff(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabV3DiffRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3DiffResponse> {
        let requests_diff_detail = req.path.is_some()
            || req.paths.is_some()
            || req.focus_path.is_some()
            || req.comparison_id.is_some()
            || req.inline_budget_bytes.is_some()
            || req.known_keys.is_some()
            || req.accept_encodings.is_some();
        // E2EE detail requests through the generic `v3_diff` port fail closed as non-machine-owner
        // (`sessionRead`-only: `current` requires a session-exclusive root). Callers with verified
        // machine-owner authority use `v3_e2ee_diff(..., caller_is_owner)`.
        if requests_diff_detail && matches!(ctx.caller, VerifiedPrincipal::EncryptedMember { .. }) {
            return self.v3_e2ee_diff(ctx, false, req, budget);
        }
        if let Err(e) = lody_app::validate_v3_diff_request(req) {
            return Ok(*e);
        }
        let resolved = match self.authorize_and_resolve_v3(
            ctx,
            &req.session_id,
            &req.root_id,
            &req.host_instance,
            req.capability_generation,
        )? {
            Ok(session) => session,
            Err(code) => {
                return Ok(CodeCollabV3DiffResponse::Error(
                    self.v3_error_for_caller(ctx.caller, code),
                ));
            }
        };
        if requests_diff_detail && !matches!(ctx.caller, VerifiedPrincipal::LocalHost { .. }) {
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::PermissionDenied,
            ));
        }
        let result = diff_list_v3::execute(self, &resolved, req, budget)?;
        if let Err(code) = self.reverify_v3_access(&resolved)? {
            return Ok(CodeCollabV3DiffResponse::error(code));
        }
        Ok(result)
    }

    fn v3_e2ee_diff(
        &self,
        ctx: CodeCollabCallContext<'_>,
        caller_is_owner: bool,
        req: &CodeCollabV3DiffRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3DiffResponse> {
        if !matches!(ctx.caller, VerifiedPrincipal::EncryptedMember { .. }) {
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::PermissionDenied,
            ));
        }
        if let Err(e) = lody_app::validate_v3_diff_request(req) {
            return Ok(*e);
        }
        let mut resolved = match self.authorize_and_resolve_v3(
            ctx,
            &req.session_id,
            &req.root_id,
            &req.host_instance,
            req.capability_generation,
        )? {
            Ok(session) => session,
            Err(code) => {
                return Ok(CodeCollabV3DiffResponse::Error(
                    self.v3_error_for_caller(ctx.caller, code),
                ));
            }
        };
        resolved.e2ee_requires_exclusive_current = !caller_is_owner;
        let needs_exclusive_root = resolved.e2ee_requires_exclusive_current
            && matches!(req.source, lody_app::CodeCollabV3DiffSource::Current { .. });
        if needs_exclusive_root && !self.is_resolved_v3_root_exclusive(&resolved)? {
            self.purge_v3_principal(
                &resolved.workspace_id.0,
                &resolved.session_id.0,
                &resolved.principal_key,
            );
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::PermissionDenied,
            ));
        }
        let result = diff_list_v3::execute(self, &resolved, req, budget)?;
        if let Err(code) = self.reverify_v3_access(&resolved)? {
            return Ok(CodeCollabV3DiffResponse::error(code));
        }
        if needs_exclusive_root && !self.is_resolved_v3_root_exclusive(&resolved)? {
            self.purge_v3_principal(
                &resolved.workspace_id.0,
                &resolved.session_id.0,
                &resolved.principal_key,
            );
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::PermissionDenied,
            ));
        }
        Ok(result)
    }

    fn v3_e2ee_diff_read(
        &self,
        ctx: CodeCollabCallContext<'_>,
        caller_is_owner: bool,
        req: &CodeCollabV3DiffReadRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3DiffReadResponse> {
        if !matches!(ctx.caller, VerifiedPrincipal::EncryptedMember { .. }) {
            return Ok(CodeCollabV3DiffReadResponse::error(
                CodeCollabV3ErrorCode::PermissionDenied,
            ));
        }
        if let Err(e) = lody_app::validate_v3_diff_read_request(req) {
            return Ok(*e);
        }
        let mut resolved = match self.authorize_and_resolve_v3(
            ctx,
            &req.session_id,
            &req.root_id,
            &req.host_instance,
            req.capability_generation,
        )? {
            Ok(session) => session,
            Err(code) => {
                return Ok(CodeCollabV3DiffReadResponse::Error(
                    self.v3_error_for_caller(ctx.caller, code),
                ));
            }
        };
        resolved.e2ee_requires_exclusive_current = !caller_is_owner;
        let result = diff_detail_v3::execute_diff_read(self, &resolved, req, budget)?;
        if let Err(code) = self.reverify_v3_access(&resolved)? {
            return Ok(CodeCollabV3DiffReadResponse::error(code));
        }
        Ok(result)
    }

    fn v3_streams_capabilities(&self) -> lody_app::CodeCollabV3Capabilities {
        lody_app::CodeCollabV3Capabilities::streams_read_only()
    }

    fn v3_streams_save_ready(&self) -> bool {
        self.runtime.ready_save_ledger().is_some()
    }

    fn v3_streams_save(
        &self,
        caller: &lody_app::CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3SaveRequest,
        budget: CodeCollabV3MessageBudget,
        guard: &(dyn Fn() -> bool + Sync),
    ) -> PortResult<CodeCollabV3SaveResponse> {
        self.v3_streams_save_impl(caller, req, budget, guard)
    }

    fn v3_streams_query(
        &self,
        caller: &lody_app::CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3QueryRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        self.v3_streams_query_impl(caller, req, budget)
    }

    fn v3_streams_diff(
        &self,
        caller: &lody_app::CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3DiffRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3DiffResponse> {
        if let Err(e) = lody_app::validate_v3_diff_request(req) {
            return Ok(*e);
        }
        let resolved = match self.authorize_and_resolve_v3_streams(
            caller,
            &req.session_id,
            &req.root_id,
            &req.host_instance,
            req.capability_generation,
        )? {
            Ok(session) => session,
            Err(CodeCollabV3ErrorCode::ContextMismatch) => {
                return Ok(CodeCollabV3DiffResponse::Error(
                    lody_app::CodeCollabV3ErrorResponse::context_mismatch(
                        self.host_instance(),
                        CODE_COLLAB_V3_CAPABILITY_GENERATION,
                        lody_app::CodeCollabV3Capabilities::streams_read_only(),
                    ),
                ));
            }
            Err(code) => return Ok(CodeCollabV3DiffResponse::error(code)),
        };
        let result = diff_list_v3::execute(self, &resolved, req, budget)?;
        if let Err(code) = self.reverify_v3_access(&resolved)? {
            return Ok(CodeCollabV3DiffResponse::error(code));
        }
        Ok(result)
    }

    fn v3_streams_diff_read(
        &self,
        caller: &lody_app::CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3DiffReadRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3DiffReadResponse> {
        if let Err(e) = lody_app::validate_v3_diff_read_request(req) {
            return Ok(*e);
        }
        let resolved = match self.authorize_and_resolve_v3_streams(
            caller,
            &req.session_id,
            &req.root_id,
            &req.host_instance,
            req.capability_generation,
        )? {
            Ok(session) => session,
            Err(CodeCollabV3ErrorCode::ContextMismatch) => {
                return Ok(CodeCollabV3DiffReadResponse::Error(
                    lody_app::CodeCollabV3ErrorResponse::context_mismatch(
                        self.host_instance(),
                        CODE_COLLAB_V3_CAPABILITY_GENERATION,
                        lody_app::CodeCollabV3Capabilities::streams_read_only(),
                    ),
                ));
            }
            Err(code) => return Ok(CodeCollabV3DiffReadResponse::error(code)),
        };
        let result = diff_detail_v3::execute_diff_read(self, &resolved, req, budget)?;
        if let Err(code) = self.reverify_v3_access(&resolved)? {
            return Ok(CodeCollabV3DiffReadResponse::error(code));
        }
        Ok(result)
    }

    fn v3_read(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabV3ReadRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3ReadResponse> {
        self.v3_read_impl(ctx, req, budget)
    }

    fn v3_streams_read(
        &self,
        caller: &lody_app::CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3ReadRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3ReadResponse> {
        self.v3_streams_read_impl(caller, req, budget)
    }

    fn v3_e2ee_save(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabV3SaveRequest,
        genesis: &[u8; 32],
        generation: &str,
    ) -> PortResult<CodeCollabV3SaveResponse> {
        use CodeCollabV3ErrorCode::{InvalidRequest, PermissionDenied};
        if !lody_ports::validate_v3_save_request(req) {
            return Ok(CodeCollabV3SaveResponse::error(InvalidRequest));
        }
        let VerifiedPrincipal::EncryptedMember {
            account_id,
            device_pubkey_hex,
            ..
        } = ctx.caller
        else {
            return Ok(CodeCollabV3SaveResponse::error(PermissionDenied));
        };
        let mut device_id = [0; 32];
        if hex::decode_to_slice(device_pubkey_hex, &mut device_id).is_err() {
            return Ok(CodeCollabV3SaveResponse::error(PermissionDenied));
        }
        let authorized = || {
            let trust = self.runtime.e2ee_gateway().trust_port();
            let Ok(Some(state)) = trust.workspace_trust(ctx.workspace_id) else {
                return false;
            };
            state.genesis == *genesis
                && state.generation == generation
                && self.runtime.e2ee_gateway().owner_write_still_admitted(
                    ctx.workspace_id,
                    *genesis,
                    &device_id,
                )
                && matches!(trust.resolve_device(ctx.workspace_id, &device_id), Ok(Some(device))
                    if device.is_owner && !device.revoked && !device.is_recovery &&
                       device.membership_id == state.owner_membership_id && device.user_id == *account_id)
        };
        if !authorized() {
            return Ok(CodeCollabV3SaveResponse::error(PermissionDenied));
        }
        let (session, root, host, capability, _) = req.routing();
        let mut resolved =
            match self.authorize_and_resolve_v3(ctx, session, root, host, capability)? {
                Ok(value) => value,
                Err(code) => {
                    return Ok(CodeCollabV3SaveResponse::Error(
                        self.make_v3_error_for_caller(ctx.caller, code),
                    ));
                }
            };
        resolved.bind_e2ee_save_authority(genesis, generation);
        self.execute_remote_save(
            resolved,
            req,
            CodeCollabV3MessageBudget::E2EE_FEATURE_RPC,
            &authorized,
        )
    }

    fn v3_save(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabV3SaveRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3SaveResponse> {
        self.v3_save_impl(ctx, req, budget)
    }

    fn v3_diff_read(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabV3DiffReadRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3DiffReadResponse> {
        if matches!(ctx.caller, VerifiedPrincipal::EncryptedMember { .. }) {
            return self.v3_e2ee_diff_read(ctx, false, req, budget);
        }
        if let Err(e) = lody_app::validate_v3_diff_read_request(req) {
            return Ok(*e);
        }
        let resolved = match self.authorize_and_resolve_v3(
            ctx,
            &req.session_id,
            &req.root_id,
            &req.host_instance,
            req.capability_generation,
        )? {
            Ok(session) => session,
            Err(code) => return Ok(CodeCollabV3DiffReadResponse::error(code)),
        };
        if !matches!(ctx.caller, VerifiedPrincipal::LocalHost { .. }) {
            return Ok(CodeCollabV3DiffReadResponse::error(
                CodeCollabV3ErrorCode::PermissionDenied,
            ));
        }
        let result = diff_detail_v3::execute_diff_read(self, &resolved, req, budget)?;
        if let Err(code) = self.reverify_v3_access(&resolved)? {
            return Ok(CodeCollabV3DiffReadResponse::error(code));
        }
        Ok(result)
    }

    fn v3_host_instance(&self) -> Option<String> {
        Some(self.host_instance().to_string())
    }

    fn purge_v3_principal_caches(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        principal_key: &str,
    ) {
        self.purge_v3_principal(&workspace_id.0, session_id, principal_key);
    }

    fn v3_root_is_session_exclusive(
        &self,
        ctx: CodeCollabCallContext<'_>,
        session_id: &str,
        root_id: &str,
    ) -> PortResult<bool> {
        // Member roots always point to shared local project directories.
        if root_id != "main" {
            return Ok(false);
        }
        let Ok((_, _sid, owner_meta, owner_session_id)) =
            self.resolve_v3_session_authorized(ctx, session_id, root_id)?
        else {
            return Ok(false);
        };
        let Ok(root) =
            self.resolve_owner_workspace_root(ctx.workspace_id, &owner_session_id, &owner_meta)?
        else {
            return Ok(false);
        };
        let Ok(canonical_root) = root.canonicalize() else {
            return Ok(false);
        };
        self.check_meta_root_exclusive(
            ctx.workspace_id,
            &owner_session_id,
            &owner_meta,
            &canonical_root,
        )
    }
}

struct ProjectRunMemberSpec {
    machine_id: String,
    local_project_id: String,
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
    project_run_members: BTreeMap<String, ProjectRunMemberSpec>,
    project_group: Option<ProjectGroupMeta>,
}

/// `root` is `None` for a group this version cannot read.
struct ProjectGroupMeta {
    root: Option<String>,
    repositories: Arc<[project_group::GroupRepository]>,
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
    let mut project_run_members = BTreeMap::new();
    if let Some(members) = fields
        .get("projectRun")
        .and_then(|pr| pr.get("members"))
        .and_then(Value::as_object)
    {
        for (id, member) in members {
            let access = member.get("access").and_then(Value::as_str);
            if !matches!(access, Some("additional" | "link")) {
                continue;
            }
            let src = member.get("src");
            let placement_kind = member
                .get("placement")
                .and_then(|p| p.get("kind"))
                .and_then(Value::as_str);
            if src.and_then(|s| s.get("kind")).and_then(Value::as_str) != Some("local")
                || placement_kind != Some("root")
            {
                continue;
            }
            let Some(m_machine_id) = non_empty_trimmed_str(src.and_then(|s| s.get("machineId")))
            else {
                continue;
            };
            let Some(m_local_project_id) =
                non_empty_trimmed_str(src.and_then(|s| s.get("localProjectId")))
            else {
                continue;
            };
            project_run_members.insert(
                id.clone(),
                ProjectRunMemberSpec {
                    machine_id: m_machine_id,
                    local_project_id: m_local_project_id,
                },
            );
        }
    }

    let project_group = match ProjectRun::from_fields(&fields) {
        Ok(None) => None,
        Ok(Some(run)) => Some(ProjectGroupMeta {
            repositories: project_group::repositories(&run),
            root: Some(run.root),
        }),
        Err(_) => Some(ProjectGroupMeta {
            root: None,
            repositories: Arc::new([]),
        }),
    };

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
        project_run_members,
        project_group,
    }
}

fn rid_is_main(root_id: &Option<&str>) -> bool {
    matches!(root_id, None | Some("main"))
}

fn map_v2_auth_error(code: CodeCollabErrorCode) -> CodeCollabV3ErrorCode {
    match code {
        CodeCollabErrorCode::PermissionDenied => CodeCollabV3ErrorCode::PermissionDenied,
        CodeCollabErrorCode::Stale => CodeCollabV3ErrorCode::Stale,
        CodeCollabErrorCode::InvalidPath => CodeCollabV3ErrorCode::InvalidRequest,
        CodeCollabErrorCode::SessionNotFound
        | CodeCollabErrorCode::WorkspaceRootUnavailable
        | CodeCollabErrorCode::MachineOffline
        | CodeCollabErrorCode::FileNotFound
        | CodeCollabErrorCode::PathConflict
        | CodeCollabErrorCode::UnsupportedBinary
        | CodeCollabErrorCode::UnsupportedSkipped
        | CodeCollabErrorCode::TooLarge
        | CodeCollabErrorCode::DecodeError
        | CodeCollabErrorCode::DigestMismatch
        | CodeCollabErrorCode::TransientIo
        | CodeCollabErrorCode::LspNotWired => CodeCollabV3ErrorCode::Unavailable,
    }
}

fn v3_principal_key(
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    host_machine_id: &str,
) -> Option<String> {
    match caller {
        VerifiedPrincipal::LocalHost { account_id, .. } => Some(format!(
            "local:{}",
            account_id.as_ref().map_or("", |u| u.0.as_str())
        )),
        VerifiedPrincipal::AgentSession {
            workspace_id: caller_ws,
            session_id: caller_sid,
            machine_id: caller_mid,
            account_id,
        } => {
            if caller_ws == workspace_id
                && caller_sid == session_id
                && caller_mid.0 == host_machine_id
            {
                Some(format!(
                    "agent:{}:{}:{}:{}",
                    caller_ws.0,
                    caller_sid.0,
                    caller_mid.0,
                    account_id.as_ref().map_or("", |u| u.0.as_str())
                ))
            } else {
                None
            }
        }
        VerifiedPrincipal::EncryptedMember {
            account_id,
            execution_user_id,
            device_pubkey_hex,
            ..
        } => {
            if device_pubkey_hex.len() == 64
                && device_pubkey_hex
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            {
                Some(format!(
                    "e2ee:{}:{}:{}:{}",
                    workspace_id.0.replace('%', "%25").replace(':', "%3A"),
                    account_id.0.replace('%', "%25").replace(':', "%3A"),
                    execution_user_id.0.replace('%', "%25").replace(':', "%3A"),
                    device_pubkey_hex
                ))
            } else {
                None
            }
        }
        VerifiedPrincipal::ConnectedMember { .. } => None,
    }
}

fn authorize_caller(
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    access: CallerAccess,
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
        VerifiedPrincipal::ConnectedMember { .. } => {
            if matches!(
                access,
                CallerAccess::ConnectedMember | CallerAccess::RemoteMember
            ) {
                Ok(())
            } else {
                Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::PermissionDenied,
                    "Remote principal is not permitted on local Code Collab RPC.",
                )
                .with_retryable(false))
            }
        }
        VerifiedPrincipal::EncryptedMember { .. } => {
            if matches!(access, CallerAccess::RemoteMember) {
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
#[path = "code_collab_rpc/tests.rs"]
mod tests;
