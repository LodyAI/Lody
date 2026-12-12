use crate::ipc::{ServerState, check_token};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, BranchListQuery, BrowseDirectoryQuery,
    LocalProjectId, PortError, PortErrorKind, PortResult, SessionId, VerifiedPrincipal,
    WorkspaceId,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn map_project_control_error(err: &PortError) -> (&'static str, String) {
    crate::error_map::project_control_error_code(err)
}

fn project_control_err_json(kind: &str, err: &PortError) -> Json<Value> {
    let (code, message) = map_project_control_error(err);
    Json(json!({
        "ok": false,
        "type": kind,
        "error": code,
        "message": message,
    }))
}

fn invalid_request_json(kind: &str, message: &str) -> Json<Value> {
    Json(json!({
        "ok": false,
        "type": kind,
        "error": "invalid_request",
        "message": message,
    }))
}

fn project_workspace_selector(payload: &Value) -> PortResult<Option<WorkspaceId>> {
    match payload
        .get("workspaceId")
        .filter(|id| !id.is_null())
        .or_else(|| payload.get("workspace"))
    {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id)) => Ok(Some(WorkspaceId(id.clone()))),
        _ => Err(PortError::new(
            PortErrorKind::InvalidInput,
            "workspaceId must be a string",
        )),
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ListedProject {
    local_project_id: LocalProjectId,
    name: String,
    root_path: PathBuf,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ListedWorkspace {
    workspace_id: WorkspaceId,
    workspace_name: String,
    projects: Vec<ListedProject>,
}

impl From<lody_app::WorkspaceProjects> for ListedWorkspace {
    fn from(group: lody_app::WorkspaceProjects) -> Self {
        Self {
            workspace_id: group.workspace_id,
            workspace_name: group.workspace_name,
            projects: group
                .projects
                .into_iter()
                .map(|project| ListedProject {
                    local_project_id: project.project_id,
                    name: project.name,
                    root_path: project.root_path,
                })
                .collect(),
        }
    }
}

async fn resolve_project_catalog(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    payload: &Value,
) -> PortResult<(WorkspaceId, String)> {
    let workspace = project_workspace_selector(payload)?;
    tokio::task::spawn_blocking(move || {
        crate::resolve_project_workspace(service.as_ref(), &caller, workspace)
    })
    .await
    .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
}

fn extract_project_scope(
    payload: &Value,
) -> (WorkspaceId, Option<LocalProjectId>, Option<PathBuf>) {
    let workspace_id = WorkspaceId(
        payload
            .get("workspaceId")
            .and_then(Value::as_str)
            .unwrap_or("local")
            .to_string(),
    );
    let local_project_id = payload
        .get("localProjectId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|s| LocalProjectId(s.to_string()));
    let root_path = payload
        .get("rootPath")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    (workspace_id, local_project_id, root_path)
}

fn is_safe_project_id_segment(project_id: &str) -> bool {
    !project_id.is_empty()
        && project_id != "."
        && project_id != ".."
        && !project_id.contains('/')
        && !project_id.contains('\\')
        && !project_id.contains('\0')
}

fn worktree_script_path(data_dir: &Path, local_project_id: &str, phase: &str) -> PathBuf {
    data_dir
        .join("local-project-setup")
        .join(local_project_id)
        .join(format!("{phase}.json"))
}

fn is_valid_worktree_script_config(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    let Some(scripts) = obj.get("scripts").and_then(Value::as_object) else {
        return false;
    };
    if let Some(bash) = scripts.get("bash")
        && !bash.is_string()
    {
        return false;
    }
    if let Some(ps) = scripts.get("powershell")
        && !ps.is_string()
    {
        return false;
    }
    if let Some(timeout) = obj.get("timeoutMs") {
        let valid_timeout = timeout.as_u64().is_some_and(|v| v > 0);
        if !valid_timeout {
            return false;
        }
    }
    true
}

fn read_worktree_script_config(
    data_dir: &Path,
    local_project_id: &str,
    phase: &str,
) -> Result<Option<Value>, PortError> {
    let path = worktree_script_path(data_dir, local_project_id, phase);
    match fs::read_to_string(&path) {
        Ok(raw) => {
            let parsed: Value = serde_json::from_str(&raw)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            Ok(Some(parsed))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(PortError::new(PortErrorKind::Internal, err.to_string())),
    }
}

fn write_worktree_script_config(
    data_dir: &Path,
    local_project_id: &str,
    phase: &str,
    config: &Value,
) -> Result<(), PortError> {
    let path = worktree_script_path(data_dir, local_project_id, phase);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    }
    let mut rendered = serde_json::to_string_pretty(config)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    rendered.push('\n');
    fs::write(&path, rendered).map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

fn delete_worktree_script_dir(data_dir: &Path, local_project_id: &str) {
    if !is_safe_project_id_segment(local_project_id) {
        return;
    }
    let dir = data_dir.join("local-project-setup").join(local_project_id);
    lody_telemetry::ResultObserveExt::log_debug_if_err(
        fs::remove_dir_all(dir),
        "project_ipc.remove_setup_dir",
    );
}

pub(crate) async fn handle_project_control(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    match handle_project_control_inner(st, payload).await {
        Ok(resp) => resp.into_response(),
        Err(err) => err.into_response(),
    }
}

pub(crate) async fn handle_project_control_inner(
    st: Arc<ServerState>,
    payload: Value,
) -> Result<Json<Value>, (StatusCode, String)> {
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    let kind = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if let Some(req_machine_id) = payload
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && req_machine_id != st.machine_id
    {
        return Ok(Json(json!({
            "ok": false,
            "type": kind,
            "error": "machine_mismatch",
            "message": format!("Requested machineId '{req_machine_id}' does not match local daemon '{}'.", st.machine_id),
        })));
    }
    let service = Arc::clone(&st.service);

    match kind.as_str() {
        "local-project/add" | "project/add" => {
            let root_str = payload
                .get("rootPath")
                .and_then(Value::as_str)
                .ok_or_else(|| (StatusCode::BAD_REQUEST, "missing rootPath".to_string()))?
                .to_string();
            let root_path = PathBuf::from(&root_str);
            let name = root_path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "project".to_string());
            let (workspace_id, _) =
                match resolve_project_catalog(Arc::clone(&service), caller.clone(), &payload).await
                {
                    Ok(scope) => scope,
                    Err(err) => return Ok(project_control_err_json("local-project/add", &err)),
                };
            let ws = workspace_id.0.clone();
            let cmd = AppCommand::RegisterWorkspaceProject {
                workspace_id,
                name,
                root_path,
            };
            let resp = tokio::task::spawn_blocking(move || service.execute(&caller, cmd))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            let resp = match resp {
                Ok(resp) => resp,
                Err(err) => return Ok(project_control_err_json("local-project/add", &err)),
            };
            if let AppResponse::ProjectRegistered(rec) = resp {
                Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/add",
                    "result": {
                        "localProjectId": rec.project_id.0,
                        "name": rec.name,
                        "rootPath": rec.root_path,
                        "workspaceIds": [ws],
                    }
                })))
            } else {
                Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                ))
            }
        }
        "local-project/prepare-add" => {
            let Some(root_str) = payload
                .get("rootPath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return Ok(invalid_request_json(
                    "local-project/prepare-add",
                    "rootPath is required",
                ));
            };
            let inspect = payload
                .get("inspect")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let q = AppQuery::PrepareProjectAdd {
                root_path: PathBuf::from(root_str),
                inspect,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectAddPrepared(prep)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/prepare-add",
                    "result": prep,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/prepare-add", &err)),
            }
        }
        "local-project/delete" => {
            let (workspace_id, _) =
                match resolve_project_catalog(Arc::clone(&service), caller.clone(), &payload).await
                {
                    Ok(scope) => scope,
                    Err(err) => return Ok(project_control_err_json("local-project/delete", &err)),
                };
            let Some(project_id_str) = payload
                .get("localProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(invalid_request_json(
                    "local-project/delete",
                    "localProjectId is required",
                ));
            };
            let ws_out = workspace_id.0.clone();
            let pid_for_cleanup = project_id_str.clone();
            // The setup directory is machine-local and may still be used in
            // another workspace when this registration is deleted.
            let cleanup_local_setup = ws_out == "local"
                && resolve_project_catalog(Arc::clone(&service), caller.clone(), &Value::Null)
                    .await
                    .is_ok_and(|(workspace, _)| workspace.0 == "local");
            let cmd = AppCommand::DeleteProject {
                workspace_id,
                local_project_id: LocalProjectId(project_id_str),
            };
            let resp = tokio::task::spawn_blocking(move || service.execute(&caller, cmd))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectDeleted(rec)) => {
                    if cleanup_local_setup {
                        delete_worktree_script_dir(&st.data_dir, &pid_for_cleanup);
                    }
                    Ok(Json(json!({
                        "ok": true,
                        "type": "local-project/delete",
                        "result": {
                            "localProjectId": rec.project_id.0,
                            "name": rec.name,
                            "rootPath": rec.root_path,
                            "workspaceIds": [ws_out],
                        }
                    })))
                }
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/delete", &err)),
            }
        }
        "local-project/removal-preflight" => {
            let (workspace_id, _) =
                match resolve_project_catalog(Arc::clone(&service), caller.clone(), &payload).await
                {
                    Ok(scope) => scope,
                    Err(err) => {
                        return Ok(project_control_err_json(
                            "local-project/removal-preflight",
                            &err,
                        ));
                    }
                };
            let Some(project_id_str) = payload
                .get("localProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(invalid_request_json(
                    "local-project/removal-preflight",
                    "localProjectId is required",
                ));
            };
            let q = AppQuery::PreflightProjectRemoval {
                workspace_id,
                local_project_id: LocalProjectId(project_id_str),
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectRemovalPreflight(preflight)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/removal-preflight",
                    "result": preflight,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json(
                    "local-project/removal-preflight",
                    &err,
                )),
            }
        }
        "local-project/get-worktree-setup" | "local-project/get-worktree-cleanup" => {
            let phase = if kind == "local-project/get-worktree-setup" {
                "setup"
            } else {
                "cleanup"
            };
            let Some(project_id_str) = payload
                .get("localProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| is_safe_project_id_segment(s))
                .map(ToOwned::to_owned)
            else {
                return Ok(invalid_request_json(
                    &kind,
                    "valid localProjectId is required",
                ));
            };
            let data_dir = st.data_dir.clone();
            let res = tokio::task::spawn_blocking(move || {
                read_worktree_script_config(&data_dir, &project_id_str, phase)
            })
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match res {
                Ok(cfg) => Ok(Json(json!({
                    "ok": true,
                    "type": kind,
                    "result": cfg,
                }))),
                Err(err) => Ok(project_control_err_json(&kind, &err)),
            }
        }
        "local-project/set-worktree-setup" | "local-project/set-worktree-cleanup" => {
            let phase = if kind == "local-project/set-worktree-setup" {
                "setup"
            } else {
                "cleanup"
            };
            let Some(project_id_str) = payload
                .get("localProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| is_safe_project_id_segment(s))
                .map(ToOwned::to_owned)
            else {
                return Ok(invalid_request_json(
                    &kind,
                    "valid localProjectId is required",
                ));
            };
            let Some(config) = payload.get("config").cloned() else {
                return Ok(invalid_request_json(&kind, "config is required"));
            };
            if !is_valid_worktree_script_config(&config) {
                return Ok(invalid_request_json(
                    &kind,
                    "config does not match worktree script schema",
                ));
            }
            let data_dir = st.data_dir.clone();
            let config_to_write = config.clone();
            let res = tokio::task::spawn_blocking(move || {
                write_worktree_script_config(&data_dir, &project_id_str, phase, &config_to_write)
            })
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match res {
                Ok(()) => Ok(Json(json!({
                    "ok": true,
                    "type": kind,
                    "result": config,
                }))),
                Err(err) => Ok(project_control_err_json(&kind, &err)),
            }
        }
        "local-project/list-roots" => {
            let home_dir = PathBuf::from(&st.home_dir);
            let q = AppQuery::ListBrowseRoots { home_dir };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::BrowseRootsListed(info)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-roots",
                    "result": info,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/list-roots", &err)),
            }
        }
        "local-project/browse-dir" => {
            let home_dir = PathBuf::from(&st.home_dir);
            let absolute_path = payload
                .get("absolutePath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from);
            let show_hidden = payload
                .get("showHidden")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let cursor = payload
                .get("cursor")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let mut registered_projects = BTreeMap::new();
            if let Some(reg_map) = payload.get("registeredProjects").and_then(Value::as_object) {
                for (pid, pval) in reg_map {
                    if let Some(pstr) = pval.as_str().filter(|s| !s.trim().is_empty()) {
                        registered_projects.insert(pid.clone(), PathBuf::from(pstr));
                    }
                }
            }
            let q = AppQuery::BrowseLocalDirectory {
                home_dir,
                browse_query: BrowseDirectoryQuery {
                    absolute_path,
                    show_hidden,
                    limit,
                    cursor,
                    registered_projects,
                },
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::LocalDirectoryBrowsed(page)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/browse-dir",
                    "result": page,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/browse-dir", &err)),
            }
        }
        "local-project/create-directory" => {
            let Some(parent_str) = payload.get("parentPath").and_then(Value::as_str) else {
                return Ok(invalid_request_json(
                    "local-project/create-directory",
                    "parentPath is required",
                ));
            };
            let Some(name_str) = payload.get("name").and_then(Value::as_str) else {
                return Ok(invalid_request_json(
                    "local-project/create-directory",
                    "name is required",
                ));
            };
            let cmd = AppCommand::CreateLocalDirectory {
                parent_path: PathBuf::from(parent_str),
                name: name_str.to_string(),
            };
            let resp = tokio::task::spawn_blocking(move || service.execute(&caller, cmd))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::LocalDirectoryCreated { path }) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/create-directory",
                    "result": { "path": path },
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json(
                    "local-project/create-directory",
                    &err,
                )),
            }
        }
        "local-project/list-branches" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(50);
            let branch_query = BranchListQuery {
                query: payload
                    .get("query")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                limit,
                cursor: payload
                    .get("cursor")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            };
            let q = AppQuery::ListProjectBranches {
                workspace_id,
                local_project_id,
                root_path,
                branch_query,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectBranchesListed(page)) => {
                    let result = if page.git {
                        json!(page)
                    } else {
                        json!({ "git": false })
                    };
                    Ok(Json(json!({
                        "ok": true,
                        "type": "local-project/list-branches",
                        "result": result,
                    })))
                }
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json(
                    "local-project/list-branches",
                    &err,
                )),
            }
        }
        "local-project/search-files" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let search_query = payload
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(50);
            let q = AppQuery::SearchProjectFiles {
                workspace_id,
                local_project_id,
                root_path,
                search_query,
                limit,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesSearched(res)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/search-files",
                    "result": res,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/search-files", &err)),
            }
        }
        "local-project/list-files" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let max_files = payload
                .get("maxFiles")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let q = AppQuery::ListProjectFiles {
                workspace_id,
                local_project_id,
                root_path,
                max_files,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesListed(res)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-files",
                    "result": res,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/list-files", &err)),
            }
        }
        "local-project/scan" => {
            let root_path = payload
                .get("rootPath")
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .ok_or_else(|| (StatusCode::BAD_REQUEST, "rootPath is required".to_string()))?;
            let q = AppQuery::ScanProjectFiles { root_path };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesScanned { index }) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/scan",
                    "result": index,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/scan", &err)),
            }
        }
        "local-project/list-dir" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let relative_path = payload
                .get("relativePath")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let q = AppQuery::ListProjectDirectory {
                workspace_id,
                local_project_id,
                root_path,
                relative_path,
                limit,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectDirectoryListed(page)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-dir",
                    "result": page,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/list-dir", &err)),
            }
        }
        "local-project/read-file" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let Some(relative_path) = payload
                .get("relativePath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(invalid_request_json(
                    "local-project/read-file",
                    "relativePath is required",
                ));
            };
            let max_bytes = payload
                .get("maxBytes")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let q = AppQuery::ReadProjectFile {
                workspace_id,
                local_project_id,
                root_path,
                relative_path,
                max_bytes,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFileRead { file }) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/read-file",
                    "result": file,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/read-file", &err)),
            }
        }
        "local-project/checkout-branch" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let Some(branch_name) = payload
                .get("branchName")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(invalid_request_json(
                    "local-project/checkout-branch",
                    "branchName is required",
                ));
            };
            let cmd = AppCommand::CheckoutProjectBranch {
                workspace_id,
                local_project_id,
                root_path,
                branch_name,
            };
            let resp = tokio::task::spawn_blocking(move || service.execute(&caller, cmd))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectBranchCheckedOut(out)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/checkout-branch",
                    "result": out,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json(
                    "local-project/checkout-branch",
                    &err,
                )),
            }
        }
        "local-project/list-skills" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let Some(skill_dirs_arr) = payload.get("skillDirs").and_then(Value::as_array) else {
                return Ok(invalid_request_json(
                    "local-project/list-skills",
                    "skillDirs is required",
                ));
            };
            let skill_dirs: Vec<String> = skill_dirs_arr
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect();
            let known_fingerprint = payload
                .get("knownFingerprint")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned);
            let q = AppQuery::ListProjectSkills {
                workspace_id,
                local_project_id,
                root_path,
                skill_dirs,
                known_fingerprint,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectSkillsListed(listing)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-skills",
                    "result": listing,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/list-skills", &err)),
            }
        }
        "local-project/list-global-skills" => {
            let home_dir = PathBuf::from(&st.home_dir);
            let known_fingerprint = payload
                .get("knownFingerprint")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned);
            let q = AppQuery::ListGlobalSkills {
                home_dir,
                known_fingerprint,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectSkillsListed(listing)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-global-skills",
                    "result": listing,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json(
                    "local-project/list-global-skills",
                    &err,
                )),
            }
        }
        "worktree/list-files" => {
            let workspace_id = WorkspaceId(
                payload
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("local")
                    .to_string(),
            );
            let Some(repo_key) = payload
                .get("repoKey")
                .or_else(|| payload.get("repoFullName"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(invalid_request_json(
                    "worktree/list-files",
                    "repoKey is required",
                ));
            };
            let Some(sid_str) = payload
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return Ok(invalid_request_json(
                    "worktree/list-files",
                    "sessionId is required",
                ));
            };
            let max_files = payload
                .get("maxFiles")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let q = AppQuery::ListWorktreeFiles {
                workspace_id,
                repo_key,
                session_id: SessionId(sid_str.to_string()),
                max_files,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesListed(res)) => Ok(Json(json!({
                    "ok": true,
                    "type": "worktree/list-files",
                    "result": res,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("worktree/list-files", &err)),
            }
        }
        "worktree/read-file" => {
            let workspace_id = WorkspaceId(
                payload
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("local")
                    .to_string(),
            );
            let Some(repo_key) = payload
                .get("repoKey")
                .or_else(|| payload.get("repoFullName"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(invalid_request_json(
                    "worktree/read-file",
                    "repoKey is required",
                ));
            };
            let Some(sid_str) = payload
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return Ok(invalid_request_json(
                    "worktree/read-file",
                    "sessionId is required",
                ));
            };
            let Some(relative_path) = payload
                .get("relativePath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(invalid_request_json(
                    "worktree/read-file",
                    "relativePath is required",
                ));
            };
            let max_bytes = payload
                .get("maxBytes")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let q = AppQuery::ReadWorktreeFile {
                workspace_id,
                repo_key,
                session_id: SessionId(sid_str.to_string()),
                relative_path,
                max_bytes,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFileRead { file }) => Ok(Json(json!({
                    "ok": true,
                    "type": "worktree/read-file",
                    "result": file,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("worktree/read-file", &err)),
            }
        }
        "local-project/git-state" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let q = AppQuery::InspectProjectGitSummary {
                workspace_id,
                local_project_id,
                root_path,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectGitSummary(summary)) => {
                    let result = if summary.git {
                        let mut branches = Vec::new();
                        if let Some(ref cur) = summary.current_branch {
                            branches.push(cur.clone());
                        }
                        if let Some(ref def) = summary.default_branch
                            && !branches.contains(def)
                        {
                            branches.push(def.clone());
                        }
                        json!({
                            "git": true,
                            "branches": branches,
                            "currentBranch": summary.current_branch,
                            "defaultBranch": summary.default_branch,
                            "githubRepoFullName": summary.github_repo_full_name,
                        })
                    } else {
                        json!({ "git": false })
                    };
                    Ok(Json(json!({
                        "ok": true,
                        "type": "local-project/git-state",
                        "result": result,
                    })))
                }
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/git-state", &err)),
            }
        }
        "local-project/list" | "project/list" | "" => {
            let requested = match project_workspace_selector(&payload) {
                Ok(scope) => scope,
                Err(err) => return Ok(project_control_err_json("local-project/list", &err)),
            };
            let q = AppQuery::ListProjectCatalog { requested };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectCatalogListed { workspaces }) => {
                    let groups: Vec<_> =
                        workspaces.into_iter().map(ListedWorkspace::from).collect();
                    Ok(Json(json!({
                        "ok": true,
                        "type": "local-project/list",
                        "result": { "workspaces": groups }
                    })))
                }
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/list", &err)),
            }
        }
        other => Ok(invalid_request_json(
            other,
            &format!("Unsupported project-control request type '{other}'"),
        )),
    }
}
