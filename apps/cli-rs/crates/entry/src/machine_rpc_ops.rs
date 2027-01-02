use crate::ipc::ServerState;
use lody_app::{
    AppQuery, AppResponse, BranchListQuery, LocalProjectId, PortError, PortErrorKind, PortResult,
    SessionId, VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode,
};
use lody_wire::{
    LocalProjectBranchListPayloadWire, LocalProjectGitStatePayloadWire,
    LocalProjectGitStateRpcResponse, LocalProjectListBranchesRpcResponse, SessionLiveActivityWire,
    SessionLiveStateWire, SessionLiveStatusErrResponse, SessionLiveStatusOkResponse,
    SessionPreviewConnectionWire, SessionPreviewRevokeResponse, SessionPreviewStatusResponse,
    SessionPreviewTargetWire,
};
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;

#[derive(Clone)]
pub(crate) struct MachineRpcHost {
    pub(crate) service: Arc<dyn lody_app::ApplicationService>,
    pub(crate) machine_id: String,
    pub(crate) local_user_id: String,
}

impl MachineRpcHost {
    fn for_workspace(st: &ServerState, workspace_id: &WorkspaceId) -> Self {
        Self {
            service: Arc::clone(&st.service),
            machine_id: st.machine_id.clone(),
            local_user_id: st.user_id_in(&workspace_id.0),
        }
    }
}

pub(crate) enum MachineRpcOpOutcome {
    Ok(Value),
    Err200(String),
}

pub(crate) fn is_sorbet_rpc_method(method: &str) -> bool {
    matches!(
        method,
        "sorbet/credentials-list"
            | "sorbet/credentials-logout"
            | "sorbet/providers-list"
            | "sorbet/providers-create"
            | "sorbet/providers-update"
            | "sorbet/providers-delete"
            | "sorbet/providers-refresh"
            | "sorbet/models-list"
            | "sorbet/provider-endpoints-list"
            | "sorbet/provider-endpoints-set"
            | "sorbet/provider-endpoints-reset"
            | "sorbet/local-providers-probe"
            | "sorbet/host-settings-get"
            | "sorbet/host-settings-update"
            | "sorbet/plugins-scan"
            | "sorbet/plugins-config-get"
            | "sorbet/plugins-config-update"
            | "sorbet/plugins-entry-configure"
    )
}

fn serialize_wire_value<T: Serialize>(value: T) -> PortResult<Value> {
    serde_json::to_value(value).map_err(|err| {
        PortError::from_source(PortErrorKind::Internal, "wire serialize failed", err)
    })
}

fn parse_nonempty_str(params: &Value, key: &str) -> PortResult<String> {
    match params.get(key) {
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("params.{key} must not be empty"),
                ));
            }
            Ok(trimmed.to_string())
        }
        _ => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("missing params.{key}"),
        )),
    }
}

fn reject_wildcard_workspace(workspace_id: &WorkspaceId) -> PortResult<()> {
    let trimmed = workspace_id.0.trim();
    if trimmed.is_empty() || trimmed == "*" {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "workspaceId must be an explicit non-wildcard workspace",
        ));
    }
    Ok(())
}

fn assert_owner_session_matches(
    owner_session_id: Option<&str>,
    target_session_id: &str,
) -> PortResult<()> {
    if let Some(owner) = owner_session_id
        && owner != target_session_id
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ownerSessionId mismatch",
        ));
    }
    Ok(())
}

pub(crate) async fn workspace_is_encrypted(
    service: &Arc<dyn lody_app::ApplicationService>,
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
) -> PortResult<bool> {
    let service = Arc::clone(service);
    let caller_owned = caller.clone();
    let res = tokio::task::spawn_blocking(move || {
        service.query(&caller_owned, AppQuery::ListAttachedWorkspaces)
    })
    .await
    .map_err(|err| {
        PortError::from_source(PortErrorKind::Internal, "workspace query join failed", err)
    })??;
    if let AppResponse::AttachedWorkspacesListed { workspaces } = res {
        return Ok(workspaces.into_iter().any(|ws| {
            &ws.workspace_id == workspace_id
                && matches!(ws.security_mode, WorkspaceSecurityMode::Encrypted { .. })
        }));
    }
    Ok(false)
}

async fn handle_rpc_preview_status(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<MachineRpcOpOutcome> {
    reject_wildcard_workspace(&workspace_id)?;
    let sid_str = parse_nonempty_str(params, "sessionId")?;
    assert_owner_session_matches(owner_session_id, &sid_str)?;
    let session_id = SessionId(sid_str.clone());

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let ws_check = workspace_id.clone();
    let sid_check = session_id.clone();
    let exists = tokio::task::spawn_blocking(move || {
        service.session_exists_in_workspace(&caller_owned, &ws_check, &sid_check)
    })
    .await
    .map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            "session existence check failed",
            err,
        )
    })??;

    if !exists {
        let val = serialize_wire_value(SessionPreviewStatusResponse {
            kind: "session/preview-status_response".to_string(),
            session_id: sid_str.clone(),
            success: false,
            expires_at: None,
            connection: None,
            error: Some("session_not_found".to_string()),
            message: Some(format!("Session not found: {sid_str}")),
        })?;
        return Ok(MachineRpcOpOutcome::Ok(val));
    }

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let user_id = st.user_id_in(&workspace_id.0);
    let q = AppQuery::ListPreviewCandidates { workspace_id };
    let res = tokio::task::spawn_blocking(move || service.query(&caller_owned, q))
        .await
        .map_err(|err| {
            PortError::from_source(PortErrorKind::Internal, "preview query join failed", err)
        })??;

    let connection = match res {
        AppResponse::PreviewCandidatesListed { candidates } => candidates
            .into_iter()
            .find(|c| c.session_id == session_id)
            .map(|cand| {
                let proto = if cand.protocol.trim().is_empty() {
                    "http".to_string()
                } else {
                    cand.protocol.trim().to_string()
                };
                let url_host = if cand.host.contains(':')
                    && !(cand.host.starts_with('[') && cand.host.ends_with(']'))
                {
                    format!("[{}]", cand.host)
                } else {
                    cand.host.clone()
                };
                let url_path = match cand
                    .path
                    .as_deref()
                    .map(str::trim)
                    .filter(|p| !p.is_empty())
                {
                    Some(p) if p.starts_with('/') => p.to_string(),
                    Some(p) => format!("/{p}"),
                    None => String::new(),
                };
                let public_url = format!("{proto}://{url_host}:{}{url_path}", cand.port);
                let endpoint_id = format!("preview-{}-{}", cand.session_id.0, cand.port);
                SessionPreviewConnectionWire {
                    status: "active".to_string(),
                    endpoint_id: Some(endpoint_id),
                    public_url: Some(public_url),
                    closed_reason: None,
                    target: Some(SessionPreviewTargetWire {
                        protocol: proto,
                        host: cand.host,
                        port: cand.port,
                        path: cand.path,
                    }),
                    approved_by_user_id: Some(user_id),
                }
            }),
        _ => None,
    };

    let val = serialize_wire_value(SessionPreviewStatusResponse {
        kind: "session/preview-status_response".to_string(),
        session_id: sid_str,
        success: true,
        expires_at: None,
        connection,
        error: None,
        message: None,
    })?;
    Ok(MachineRpcOpOutcome::Ok(val))
}

async fn handle_rpc_preview_revoke(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<MachineRpcOpOutcome> {
    reject_wildcard_workspace(&workspace_id)?;
    let sid_str = parse_nonempty_str(params, "sessionId")?;
    assert_owner_session_matches(owner_session_id, &sid_str)?;
    let requested_by = parse_nonempty_str(params, "requestedByUserId")?;
    if requested_by != st.user_id_in(&workspace_id.0) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "requestedByUserId does not match local machine owner",
        ));
    }
    let stop_process = match params.get("stopProcess") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.stopProcess must be a boolean",
            ));
        }
    };

    let session_id = SessionId(sid_str.clone());
    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let res = tokio::task::spawn_blocking(move || {
        service.revoke_preview_candidate(&caller_owned, &workspace_id, &session_id, stop_process)
    })
    .await
    .map_err(|err| {
        PortError::from_source(PortErrorKind::Internal, "preview revoke join failed", err)
    })?;

    let resp = match res {
        Ok(_) => SessionPreviewRevokeResponse {
            kind: "session/preview-revoke_response".to_string(),
            session_id: sid_str,
            success: true,
            expires_at: None,
            connection: Some(SessionPreviewConnectionWire {
                status: "closed".to_string(),
                endpoint_id: None,
                public_url: None,
                closed_reason: Some("revoked".to_string()),
                target: None,
                approved_by_user_id: None,
            }),
            error: None,
            message: None,
        },
        Err(err) if err.kind == PortErrorKind::NotFound => SessionPreviewRevokeResponse {
            kind: "session/preview-revoke_response".to_string(),
            session_id: sid_str,
            success: false,
            expires_at: None,
            connection: None,
            error: Some("session_not_found".to_string()),
            message: Some(err.message),
        },
        Err(err) if err.kind == PortErrorKind::Unavailable => SessionPreviewRevokeResponse {
            kind: "session/preview-revoke_response".to_string(),
            session_id: sid_str,
            success: false,
            expires_at: None,
            connection: None,
            error: Some("stop_process_unsupported".to_string()),
            message: Some(err.message),
        },
        Err(err) => return Err(err),
    };
    Ok(MachineRpcOpOutcome::Ok(serialize_wire_value(resp)?))
}

pub(crate) async fn handle_rpc_local_project_git_state(
    st: &MachineRpcHost,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<MachineRpcOpOutcome> {
    reject_wildcard_workspace(&workspace_id)?;
    if owner_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ownerSessionId cannot invoke local-project/git-state",
        ));
    }
    let local_project_id = parse_nonempty_str(params, "localProjectId")?;
    let requested_by = parse_nonempty_str(params, "requestedByUserId")?;
    if workspace_is_encrypted(&st.service, caller, &workspace_id).await? {
        return Ok(MachineRpcOpOutcome::Err200(
            "e2ee_feature_unavailable".to_string(),
        ));
    }
    if requested_by != st.local_user_id {
        let resp = LocalProjectGitStateRpcResponse {
            kind: "local-project/git-state_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            state: None,
            observed_at_ms: None,
            error: Some("access_denied".to_string()),
            message: Some("requestedByUserId does not match local machine user".to_string()),
        };
        return Ok(MachineRpcOpOutcome::Ok(serialize_wire_value(resp)?));
    }

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let ws_for_query = workspace_id.clone();
    let project_id_for_query = LocalProjectId(local_project_id.clone());
    let res = tokio::task::spawn_blocking(move || {
        let summary = service.query(
            &caller_owned,
            AppQuery::InspectProjectGitSummary {
                workspace_id: ws_for_query.clone(),
                local_project_id: Some(project_id_for_query.clone()),
                root_path: None,
            },
        )?;
        let branches = match &summary {
            AppResponse::ProjectGitSummary(s) if s.git => {
                match service.query(
                    &caller_owned,
                    AppQuery::ListProjectBranches {
                        workspace_id: ws_for_query,
                        local_project_id: Some(project_id_for_query),
                        root_path: None,
                        branch_query: BranchListQuery {
                            query: None,
                            limit: 10_000,
                            cursor: None,
                        },
                    },
                ) {
                    Ok(AppResponse::ProjectBranchesListed(page)) if page.git => page.branches,
                    _ => Vec::new(),
                }
            }
            _ => Vec::new(),
        };
        Ok::<_, PortError>((summary, branches))
    })
    .await
    .map_err(|err| PortError::from_source(PortErrorKind::Internal, "git-state join failed", err))?;

    let observed_at_ms = st.service.clock().now_epoch_ms().as_u64();
    let resp = match res {
        Ok((AppResponse::ProjectGitSummary(summary), mut branches)) => {
            let state = if summary.git {
                if let Some(ref cur) = summary.current_branch
                    && !branches.contains(cur)
                {
                    branches.push(cur.clone());
                }
                if let Some(ref def) = summary.default_branch
                    && !branches.contains(def)
                {
                    branches.push(def.clone());
                }
                LocalProjectGitStatePayloadWire::Git {
                    git: true,
                    branches,
                    current_branch: summary.current_branch,
                    default_branch: summary.default_branch,
                    github_repo_full_name: summary.github_repo_full_name,
                    remote_repo: summary.remote_repo,
                    unmatched_remote_host: summary.unmatched_remote_host,
                }
            } else {
                LocalProjectGitStatePayloadWire::NonGit { git: false }
            };
            LocalProjectGitStateRpcResponse {
                kind: "local-project/git-state_response".to_string(),
                machine_id: st.machine_id.clone(),
                workspace_id: workspace_id.0,
                local_project_id,
                success: true,
                state: Some(state),
                observed_at_ms: Some(observed_at_ms),
                error: None,
                message: None,
            }
        }
        Ok(_) => {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected project git summary response",
            ));
        }
        Err(err) if err.kind == PortErrorKind::NotFound => LocalProjectGitStateRpcResponse {
            kind: "local-project/git-state_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            state: None,
            observed_at_ms: None,
            error: Some("local_project_not_found".to_string()),
            message: Some(err.message),
        },
        Err(err) => LocalProjectGitStateRpcResponse {
            kind: "local-project/git-state_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            state: None,
            observed_at_ms: None,
            error: Some("git_state_failed".to_string()),
            message: Some(err.message),
        },
    };
    Ok(MachineRpcOpOutcome::Ok(serialize_wire_value(resp)?))
}

pub(crate) async fn handle_rpc_local_project_list_branches(
    st: &MachineRpcHost,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<MachineRpcOpOutcome> {
    reject_wildcard_workspace(&workspace_id)?;
    if owner_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ownerSessionId cannot invoke local-project/list-branches",
        ));
    }
    let local_project_id = parse_nonempty_str(params, "localProjectId")?;
    let requested_by = parse_nonempty_str(params, "requestedByUserId")?;
    let query = match params.get("query") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            if raw.len() > 256 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "params.query exceeds maximum length",
                ));
            }
            Some(raw.clone())
        }
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.query must be a string",
            ));
        }
    };
    let limit = match params.get("limit") {
        None | Some(Value::Null) => 50usize,
        Some(Value::Number(n)) => {
            let Some(v) = n.as_u64() else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "params.limit must be a positive integer",
                ));
            };
            if !(1..=200).contains(&v) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "params.limit must be between 1 and 200",
                ));
            }
            v as usize
        }
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.limit must be an integer",
            ));
        }
    };
    let cursor = match params.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            let t = raw.trim();
            if t.is_empty() || t.len() > 512 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "params.cursor must be a non-empty string up to 512 chars",
                ));
            }
            Some(t.to_string())
        }
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.cursor must be a string",
            ));
        }
    };

    if workspace_is_encrypted(&st.service, caller, &workspace_id).await? {
        return Ok(MachineRpcOpOutcome::Err200(
            "e2ee_feature_unavailable".to_string(),
        ));
    }
    if requested_by != st.local_user_id {
        let resp = LocalProjectListBranchesRpcResponse {
            kind: "local-project/list-branches_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            result: None,
            observed_at_ms: None,
            error: Some("access_denied".to_string()),
            message: Some("requestedByUserId does not match local machine user".to_string()),
        };
        return Ok(MachineRpcOpOutcome::Ok(serialize_wire_value(resp)?));
    }

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let q = AppQuery::ListProjectBranches {
        workspace_id: workspace_id.clone(),
        local_project_id: Some(LocalProjectId(local_project_id.clone())),
        root_path: None,
        branch_query: BranchListQuery {
            query,
            limit,
            cursor,
        },
    };
    let res = tokio::task::spawn_blocking(move || service.query(&caller_owned, q))
        .await
        .map_err(|err| {
            PortError::from_source(PortErrorKind::Internal, "list-branches join failed", err)
        })?;

    let observed_at_ms = st.service.clock().now_epoch_ms().as_u64();
    let resp = match res {
        Ok(AppResponse::ProjectBranchesListed(page)) => {
            let payload = if page.git {
                LocalProjectBranchListPayloadWire {
                    git: true,
                    current_branch: page.current_branch,
                    default_branch: page.default_branch,
                    pinned_branches: Some(page.pinned_branches),
                    branches: Some(page.branches),
                    truncated: Some(page.truncated),
                    next_cursor: page.next_cursor,
                    total_count: Some(page.total_count),
                }
            } else {
                LocalProjectBranchListPayloadWire {
                    git: false,
                    current_branch: None,
                    default_branch: None,
                    pinned_branches: None,
                    branches: None,
                    truncated: None,
                    next_cursor: None,
                    total_count: None,
                }
            };
            LocalProjectListBranchesRpcResponse {
                kind: "local-project/list-branches_response".to_string(),
                machine_id: st.machine_id.clone(),
                workspace_id: workspace_id.0,
                local_project_id,
                success: true,
                result: Some(payload),
                observed_at_ms: Some(observed_at_ms),
                error: None,
                message: None,
            }
        }
        Ok(_) => {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected project branches response",
            ));
        }
        Err(err) if err.kind == PortErrorKind::NotFound => LocalProjectListBranchesRpcResponse {
            kind: "local-project/list-branches_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            result: None,
            observed_at_ms: None,
            error: Some("local_project_not_found".to_string()),
            message: Some(err.message),
        },
        Err(err) => LocalProjectListBranchesRpcResponse {
            kind: "local-project/list-branches_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            result: None,
            observed_at_ms: None,
            error: Some("list_branches_failed".to_string()),
            message: Some(err.message),
        },
    };
    Ok(MachineRpcOpOutcome::Ok(serialize_wire_value(resp)?))
}

pub(crate) async fn dispatch_machine_rpc_op(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    method: &str,
    owner_session_id: Option<&str>,
    params: &Value,
) -> Option<PortResult<MachineRpcOpOutcome>> {
    match method {
        "session/preview-status"
        | "session/preview-revoke"
        | "session/preview-create"
        | "session/preview-endpoint-acquire"
        | "session/preview-endpoint-release"
            if st.service.has_web_preview() =>
        {
            Some(
                async {
                    reject_wildcard_workspace(&workspace_id)?;
                    let sid = parse_nonempty_str(params, "sessionId")?;
                    assert_owner_session_matches(owner_session_id, &sid)?;
                    if params["requestedByUserId"]
                        .as_str()
                        .is_some_and(|u| u != st.user_id_in(&workspace_id.0))
                    {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "preview owner mismatch",
                        ));
                    }
                    let service = st.service.clone();
                    let caller = caller.clone();
                    let method = method.to_owned();
                    let args = params.clone();
                    tokio::task::spawn_blocking(move || {
                        service.web_preview(&caller, &workspace_id, &method, args)
                    })
                    .await
                    .map_err(|_| PortError::new(PortErrorKind::Internal, "preview join failed"))?
                    .map(MachineRpcOpOutcome::Ok)
                }
                .await,
            )
        }
        "ios-simulator/control"
        | "ios-simulator/agent-control"
        | "android-emulator/control"
        | "android-emulator/agent-control" => Some(
            async {
                reject_wildcard_workspace(&workspace_id)?;
                let sid = parse_nonempty_str(params, "sessionId")?;
                assert_owner_session_matches(owner_session_id, &sid)?;
                let is_android = method.starts_with("android-emulator/");
                let from_agent = method.ends_with("/agent-control");
                if !from_agent {
                    let req_user = parse_nonempty_str(params, "requestedByUserId")?;
                    if req_user != st.user_id_in(&workspace_id.0) {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "device-preview owner mismatch",
                        ));
                    }
                }
                let service = st.service.clone();
                let caller = caller.clone();
                let args = params.clone();
                tokio::task::spawn_blocking(move || {
                    let path = lody_app::DevicePreviewCallerPath::Local { from_agent };
                    if is_android {
                        service.android_emulator_control(&caller, &workspace_id, args, path)
                    } else {
                        service.ios_simulator_control(&caller, &workspace_id, args, path)
                    }
                })
                .await
                .map_err(|_| PortError::new(PortErrorKind::Internal, "device-preview join failed"))?
                .map(MachineRpcOpOutcome::Ok)
            }
            .await,
        ),
        "session/preview-status" => Some(
            handle_rpc_preview_status(st, caller, workspace_id, owner_session_id, params).await,
        ),
        "session/preview-revoke" => Some(
            handle_rpc_preview_revoke(st, caller, workspace_id, owner_session_id, params).await,
        ),
        "local-project/git-state" => Some(
            handle_rpc_local_project_git_state(
                &MachineRpcHost::for_workspace(st, &workspace_id),
                caller,
                workspace_id,
                owner_session_id,
                params,
            )
            .await,
        ),
        "local-project/list-branches" => Some(
            handle_rpc_local_project_list_branches(
                &MachineRpcHost::for_workspace(st, &workspace_id),
                caller,
                workspace_id,
                owner_session_id,
                params,
            )
            .await,
        ),
        "project/probe-local-member" => Some(
            handle_rpc_project_probe_local_member(
                &MachineRpcHost::for_workspace(st, &workspace_id),
                caller,
                workspace_id,
                owner_session_id,
                params,
            )
            .await,
        ),
        "machine/pi-extensions" => Some(
            handle_rpc_machine_pi_extensions(
                &MachineRpcHost::for_workspace(st, &workspace_id),
                caller,
                workspace_id,
                owner_session_id,
                params,
            )
            .await,
        ),
        other if is_sorbet_rpc_method(other) => {
            if owner_session_id.is_some() {
                Some(Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Sorbet credentials scope mismatch",
                )))
            } else {
                let service = Arc::clone(&st.service);
                let caller = caller.clone();
                let method = other.to_owned();
                let params = params.clone();
                Some(
                    tokio::task::spawn_blocking(move || {
                        reject_wildcard_workspace(&workspace_id)?;
                        service.control_sorbet(&caller, &workspace_id, &method, &params)
                    })
                    .await
                    .map_err(|_| PortError::new(PortErrorKind::Internal, "Sorbet join failed"))
                    .map(|outcome| match outcome {
                        Ok(value) => MachineRpcOpOutcome::Ok(value),
                        Err(err) => MachineRpcOpOutcome::Err200(err.message),
                    }),
                )
            }
        }
        _ => None,
    }
}

pub(crate) async fn handle_rpc_project_probe_local_member(
    st: &MachineRpcHost,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<MachineRpcOpOutcome> {
    reject_wildcard_workspace(&workspace_id)?;
    if owner_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Project group probe scope mismatch",
        ));
    }
    verify_optional_requested_by_user_id(params, &st.local_user_id)?;
    let local_project_id = parse_nonempty_str(params, "localProjectId")?;
    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let q = AppQuery::ProbeLocalProjectMember {
        workspace_id,
        local_project_id: LocalProjectId(local_project_id),
    };
    let res = tokio::task::spawn_blocking(move || service.query(&caller_owned, q))
        .await
        .map_err(|err| {
            PortError::from_source(
                PortErrorKind::Internal,
                "probe-local-member join failed",
                err,
            )
        })?;
    match res {
        Ok(AppResponse::ProjectLocalMemberProbe(probe)) => {
            let mut val = serde_json::to_value(probe).map_err(|err| {
                PortError::from_source(PortErrorKind::Internal, "serialize probe", err)
            })?;
            if let Some(obj) = val.as_object_mut() {
                obj.insert(
                    "type".to_string(),
                    serde_json::json!("project/probe-local-member"),
                );
            }
            Ok(MachineRpcOpOutcome::Ok(val))
        }
        Ok(_) => Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected probe-local-member response",
        )),
        Err(err) => Err(err),
    }
}

pub(crate) async fn handle_rpc_machine_pi_extensions(
    st: &MachineRpcHost,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<MachineRpcOpOutcome> {
    reject_wildcard_workspace(&workspace_id)?;
    if owner_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ownerSessionId cannot invoke machine/pi-extensions",
        ));
    }
    verify_optional_requested_by_user_id(params, &st.local_user_id)?;
    let config_id = match params.get("configId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.configId must be a non-empty string",
            ));
        }
    };
    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let res = tokio::task::spawn_blocking(move || {
        service.list_machine_pi_extensions(&caller_owned, &workspace_id, config_id.as_deref())
    })
    .await
    .map_err(|err| {
        PortError::from_source(PortErrorKind::Internal, "pi-extensions join failed", err)
    })??;
    Ok(MachineRpcOpOutcome::Ok(res))
}

pub(crate) fn is_plaintext_streams_machine_rpc(method: &str) -> bool {
    crate::plaintext_streams_parity::is_plaintext_streams_parity_method(method)
        || matches!(
            method,
            "local-project/control"
                | "local-project/git-state"
                | "local-project/list-branches"
                | "project/probe-local-member"
                | "machine/pi-extensions"
                | "session/live-status"
                | "machine/memory"
                | "machine/provider-rate-limits-refresh"
                | "machine/git-host-control"
                | "machine/bot-triggers"
                | "session/bot-triggers"
                | "file/list-dir"
                | "file/preview"
                | "file/download-chunk"
                | "code-collab/open-current-diff"
                | "code-collab/open-all-changes-diff"
                | "code-collab/open-turn-diff"
        )
        || is_sorbet_rpc_method(method)
}

fn verify_optional_requested_by_user_id(params: &Value, local_user_id: &str) -> PortResult<()> {
    if let Some(raw) = params.get("requestedByUserId")
        && !raw.is_null()
    {
        let uid = raw.as_str().map(str::trim).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "params.requestedByUserId must be a string",
            )
        })?;
        if !uid.is_empty() && uid != local_user_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "requestedByUserId does not match local machine user",
            ));
        }
    }
    Ok(())
}

pub(crate) fn dispatch_plaintext_streams_rpc(
    rt_handle: &tokio::runtime::Handle,
    project_host: crate::project_ipc::ProjectControlHost,
    rpc_host: MachineRpcHost,
    ws: &WorkspaceId,
    method: &str,
    params: &Value,
) -> PortResult<Value> {
    reject_wildcard_workspace(ws)?;
    if rpc_host.service.is_workspace_encrypted(&ws.0) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_feature_unavailable",
        ));
    }
    let caller = VerifiedPrincipal::ConnectedMember {
        profile_id: lody_app::ProfileId("cloud".into()),
        user_id: lody_app::UserId(rpc_host.local_user_id.clone()),
    };
    if crate::plaintext_streams_parity::is_plaintext_streams_parity_method(method) {
        return crate::plaintext_streams_parity::dispatch_plaintext_streams_parity_rpc(
            rt_handle,
            rpc_host.service,
            caller,
            &rpc_host.local_user_id,
            ws,
            method,
            params,
        );
    }
    match method {
        "local-project/control" => {
            rt_handle.block_on(crate::project_ipc::execute_remote_project_control(
                project_host,
                &rpc_host.local_user_id,
                ws,
                params,
            ))
        }
        "local-project/git-state" => match rt_handle.block_on(
            handle_rpc_local_project_git_state(&rpc_host, &caller, ws.clone(), None, params),
        )? {
            MachineRpcOpOutcome::Ok(val) => Ok(val),
            MachineRpcOpOutcome::Err200(code) => {
                Err(PortError::new(PortErrorKind::Forbidden, code))
            }
        },
        "local-project/list-branches" => {
            match rt_handle.block_on(handle_rpc_local_project_list_branches(
                &rpc_host,
                &caller,
                ws.clone(),
                None,
                params,
            ))? {
                MachineRpcOpOutcome::Ok(val) => Ok(val),
                MachineRpcOpOutcome::Err200(code) => {
                    Err(PortError::new(PortErrorKind::Forbidden, code))
                }
            }
        }
        "project/probe-local-member" => {
            match rt_handle.block_on(handle_rpc_project_probe_local_member(
                &rpc_host,
                &caller,
                ws.clone(),
                None,
                params,
            ))? {
                MachineRpcOpOutcome::Ok(val) => Ok(val),
                MachineRpcOpOutcome::Err200(code) => {
                    Err(PortError::new(PortErrorKind::Forbidden, code))
                }
            }
        }
        "machine/pi-extensions" => {
            match rt_handle.block_on(handle_rpc_machine_pi_extensions(
                &rpc_host,
                &caller,
                ws.clone(),
                None,
                params,
            ))? {
                MachineRpcOpOutcome::Ok(val) => Ok(val),
                MachineRpcOpOutcome::Err200(code) => {
                    Err(PortError::new(PortErrorKind::Forbidden, code))
                }
            }
        }
        "session/live-status" => {
            verify_optional_requested_by_user_id(params, &rpc_host.local_user_id)?;
            let sid_str = parse_nonempty_str(params, "sessionId")?;
            let include_activity = params
                .get("includeActivity")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let session_id = SessionId(sid_str.clone());
            match rpc_host
                .service
                .session_live_status(&caller, ws, &session_id, include_activity)
            {
                Ok(live) => serialize_wire_value(SessionLiveStatusOkResponse::new(
                    rpc_host.machine_id,
                    sid_str,
                    SessionLiveStateWire::from_status_str(&live.state),
                    live.observed_at_ms,
                    live.reason,
                    live.activity.map(SessionLiveActivityWire::from),
                )),
                Err(err) => serialize_wire_value(SessionLiveStatusErrResponse::new(
                    rpc_host.machine_id,
                    sid_str,
                    err.to_string(),
                )),
            }
        }
        "machine/memory" => rpc_host
            .service
            .memory_provider_rpc(&caller, ws, true, params),
        "machine/provider-rate-limits-refresh" => {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct ProviderRateLimitsRefreshResponse<'a> {
                #[serde(rename = "type")]
                kind: &'a str,
                machine_id: &'a str,
                config_id: &'a str,
                success: bool,
            }
            verify_optional_requested_by_user_id(params, &rpc_host.local_user_id)?;
            let config_id = params
                .get("configId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let success = rpc_host
                .service
                .refresh_provider_rate_limits(&caller, ws, config_id)
                .unwrap_or(false);
            serialize_wire_value(ProviderRateLimitsRefreshResponse {
                kind: "machine/provider-rate-limits-refresh_response",
                machine_id: &rpc_host.machine_id,
                config_id,
                success,
            })
        }
        "machine/git-host-control" => {
            rpc_host
                .service
                .control_machine_git_host(&caller, ws, params.clone())
        }
        "machine/bot-triggers" | "session/bot-triggers" => {
            verify_optional_requested_by_user_id(params, &rpc_host.local_user_id)?;
            rpc_host
                .service
                .control_machine_bot_triggers(&caller, ws, params.clone())
        }
        "file/list-dir"
        | "file/preview"
        | "file/download-chunk"
        | "code-collab/open-current-diff"
        | "code-collab/open-all-changes-diff"
        | "code-collab/open-turn-diff" => {
            let owner_session_id = params.get("ownerSessionId").and_then(Value::as_str);
            let inner = params.get("params").unwrap_or(params);
            verify_optional_requested_by_user_id(inner, &rpc_host.local_user_id)?;
            rpc_host
                .service
                .code_collab_extended_rpc(&caller, ws, owner_session_id, method, inner)
        }
        // Arrives only through the sealed `machine/sorbet-control` exchange.
        other if is_sorbet_rpc_method(other) => {
            rpc_host.service.control_sorbet(&caller, ws, method, params)
        }
        _ => Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            format!("unsupported streams RPC method: {method}"),
        )),
    }
}

pub type ProviderCheckFn = Arc<
    dyn Fn(&WorkspaceId, &str, &Value, &(dyn Fn(Value) + Send + Sync)) -> PortResult<Value>
        + Send
        + Sync,
>;

pub fn build_remote_provider_check(
    rt_handle: tokio::runtime::Handle,
    service: std::sync::Weak<dyn lody_app::ApplicationService>,
    data_dir: std::path::PathBuf,
    home_dir: String,
    machine_id: String,
    local_user_id: String,
    host: std::collections::BTreeMap<String, String>,
) -> ProviderCheckFn {
    Arc::new(move |ws, method, params, emit| {
        let Some(service) = service.upgrade() else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "daemon stopping",
            ));
        };
        if is_plaintext_streams_machine_rpc(method) {
            let project_host = crate::project_ipc::ProjectControlHost {
                service: Arc::clone(&service),
                data_dir: data_dir.clone(),
                home_dir: home_dir.clone(),
                machine_id: machine_id.clone(),
            };
            let rpc_host = MachineRpcHost {
                service,
                machine_id: machine_id.clone(),
                local_user_id: local_user_id.clone(),
            };
            return dispatch_plaintext_streams_rpc(
                &rt_handle,
                project_host,
                rpc_host,
                ws,
                method,
                params,
            );
        }
        service.cloud_provider_check(
            ws,
            method,
            params,
            &host,
            &|mut p| {
                p.error = None;
                emit(crate::acp_ipc::format_acp_binary_progress_response(
                    &machine_id,
                    &p,
                ))
            },
            &|mut p| {
                p.output = None;
                p.error = None;
                emit(crate::acp_ipc::format_acp_authentication_progress(
                    &machine_id,
                    &p,
                ))
            },
        )
    })
}

pub(crate) async fn handle_dsh_providers_response(
    service: Arc<dyn lody_app::ApplicationService>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
) -> Value {
    let ws_hint =
        (!workspace_id.0.trim().is_empty() && workspace_id.0.trim() != "*").then_some(workspace_id);
    let providers =
        tokio::task::spawn_blocking(move || service.list_dsh_providers(&caller, ws_hint.as_ref()))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default()
            .into_iter()
            .map(|(id, name)| lody_wire::DshProviderItemWire { id, name })
            .collect();
    serde_json::to_value(lody_wire::MachineDshProvidersResponse {
        kind: "machine/dsh-providers_response".to_string(),
        providers,
    })
    .unwrap_or(Value::Null)
}

pub(crate) fn dispatch_plaintext_remote_preview(
    svc: &dyn lody_app::ApplicationService,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
    method: &str,
    params: Value,
) -> PortResult<Value> {
    if method == "ios-simulator/control" {
        return svc.ios_simulator_control(
            caller,
            ws,
            params,
            lody_app::DevicePreviewCallerPath::PlaintextRemote,
        );
    }
    if method == "android-emulator/control" {
        return svc.android_emulator_control(
            caller,
            ws,
            params,
            lody_app::DevicePreviewCallerPath::PlaintextRemote,
        );
    }
    if !svc.has_web_preview() {
        return Err(PortError::capability_unavailable("previewControl"));
    }
    svc.web_preview(caller, ws, method, params)
}
