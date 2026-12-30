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

type ProjectControlError = (StatusCode, Json<Value>);

fn invalid_request_error(kind: &str, message: &str) -> ProjectControlError {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({
            "ok": false,
            "type": kind,
            "error": "invalid_request",
            "message": message,
        })),
    )
}

fn internal_error(message: impl Into<String>) -> ProjectControlError {
    #[derive(serde::Serialize)]
    struct InternalErr<'a> {
        ok: bool,
        error: &'static str,
        message: &'a str,
    }
    let msg = message.into();
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(
            serde_json::to_value(InternalErr {
                ok: false,
                error: "execution_failed",
                message: &msg,
            })
            .unwrap_or(Value::Null),
        ),
    )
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

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceCandidate {
    id: String,
    slug: Option<String>,
    name: String,
    #[serde(skip_serializing)]
    is_local: bool,
}

fn parse_all_workspaces_flag(payload: &Value) -> PortResult<bool> {
    match payload.get("allWorkspaces") {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(v)) => Ok(*v),
        Some(_) => Err(PortError::new(
            PortErrorKind::InvalidInput,
            "allWorkspaces must be a boolean",
        )),
    }
}

fn active_workspace_candidates(
    service: &dyn ApplicationService,
    caller: &VerifiedPrincipal,
    data_dir: &Path,
) -> Vec<WorkspaceCandidate> {
    let mut active: BTreeMap<String, WorkspaceCandidate> = BTreeMap::new();
    if let Ok(AppResponse::AttachedWorkspacesListed { workspaces }) =
        service.query(caller, AppQuery::ListAttachedWorkspaces)
    {
        for view in workspaces {
            let id = view.workspace_id.0;
            let is_local = lody_ports::names_local_workspace(&id);
            active.insert(
                id.clone(),
                WorkspaceCandidate {
                    name: id.clone(),
                    id,
                    slug: None,
                    is_local,
                },
            );
        }
    }

    let catalog_path = data_dir.join("workspace-catalog.json");
    if let Ok(raw) = fs::read_to_string(&catalog_path)
        && let Ok(catalog) = serde_json::from_str::<Value>(&raw)
        && let Some(rows) = catalog["workspaces"].as_array()
    {
        for row in rows {
            let Some(id) = row["workspaceId"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            if row["state"].as_str().is_some_and(|s| s != "active") {
                active.remove(id);
                continue;
            }
            let slug = row["slug"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let is_local =
                lody_ports::names_local_workspace(id) || slug.as_deref() == Some("local");
            let disk_evidence = if lody_ports::names_local_workspace(id) {
                lody_ports::CatalogE2eeEvidence::None
            } else {
                crate::startup_workspaces::classify_disk_e2ee_catalog_or_binding(data_dir, id)
            };
            let cached_plaintext = lody_ports::allows_cached_plaintext_catalog_workspace(
                &catalog,
                row,
                id,
                disk_evidence,
            );
            if active.contains_key(id) || cached_plaintext {
                let name = row["name"].as_str().unwrap_or(id).to_string();
                active.insert(
                    id.to_string(),
                    WorkspaceCandidate {
                        id: id.to_string(),
                        slug,
                        name,
                        is_local,
                    },
                );
            }
        }
    }

    let cloud: Vec<WorkspaceCandidate> = active.values().filter(|c| !c.is_local).cloned().collect();
    if !cloud.is_empty() {
        return cloud;
    }
    active.into_values().collect()
}

#[derive(serde::Serialize)]
struct WorkspaceRequiredData {
    candidates: Vec<WorkspaceCandidate>,
}

#[derive(serde::Serialize)]
struct WorkspaceRequiredResponse<'a> {
    ok: bool,
    #[serde(rename = "type")]
    kind: &'a str,
    error: &'static str,
    message: &'static str,
    data: WorkspaceRequiredData,
}

#[derive(serde::Serialize)]
struct ProjectControlSimpleErr<'a> {
    ok: bool,
    #[serde(rename = "type")]
    kind: &'a str,
    error: &'static str,
    message: &'static str,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectMutationResult<'a> {
    local_project_id: &'a str,
    name: &'a str,
    root_path: &'a Path,
    workspace_ids: Vec<String>,
}

#[derive(serde::Serialize)]
struct ProjectControlOk<'a, T: serde::Serialize> {
    ok: bool,
    #[serde(rename = "type")]
    kind: &'a str,
    result: T,
}

#[derive(serde::Serialize)]
struct ListedWorkspacesResult {
    workspaces: Vec<ListedWorkspace>,
}

fn serialize_project_response<T: serde::Serialize>(value: T) -> Json<Value> {
    Json(serde_json::to_value(value).unwrap_or(Value::Null))
}

fn workspace_required_json(kind: &str, candidates: Vec<WorkspaceCandidate>) -> Json<Value> {
    serialize_project_response(WorkspaceRequiredResponse {
        ok: false,
        kind,
        error: "workspace_required",
        message: "Multiple cloud workspaces are active; specify --workspace <id> or --all-workspaces",
        data: WorkspaceRequiredData { candidates },
    })
}

fn has_workspace_selector(payload: &Value) -> bool {
    payload
        .get("workspaceId")
        .filter(|id| !id.is_null())
        .or_else(|| payload.get("workspace"))
        .is_some_and(|v| !v.is_null())
}

fn resolve_selector_to_workspace_id(
    service: &dyn ApplicationService,
    caller: &VerifiedPrincipal,
    data_dir: &Path,
    requested: Option<WorkspaceId>,
) -> Option<WorkspaceId> {
    let ws = requested?;
    let trimmed = ws.0.trim();
    if trimmed.is_empty() || trimmed == "local" {
        return Some(ws);
    }
    let candidates = active_workspace_candidates(service, caller, data_dir);
    if candidates.iter().any(|c| c.id == trimmed) {
        return Some(ws);
    }
    let matches: Vec<&WorkspaceCandidate> = candidates
        .iter()
        .filter(|c| c.slug.as_deref() == Some(trimmed) || c.name.eq_ignore_ascii_case(trimmed))
        .collect();
    if matches.len() == 1 {
        return Some(WorkspaceId(matches[0].id.clone()));
    }
    Some(ws)
}

async fn resolve_project_catalog(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    data_dir: PathBuf,
    payload: &Value,
) -> PortResult<(WorkspaceId, String)> {
    let workspace = project_workspace_selector(payload)?;
    tokio::task::spawn_blocking(move || {
        let resolved =
            resolve_selector_to_workspace_id(service.as_ref(), &caller, &data_dir, workspace);
        crate::resolve_project_workspace(service.as_ref(), &caller, resolved)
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

#[derive(Clone)]
pub struct ProjectControlHost {
    pub service: Arc<dyn ApplicationService>,
    pub data_dir: PathBuf,
    pub home_dir: String,
    pub machine_id: String,
}

impl From<&ServerState> for ProjectControlHost {
    fn from(st: &ServerState) -> Self {
        Self {
            service: Arc::clone(&st.service),
            data_dir: st.data_dir.clone(),
            home_dir: st.home_dir.clone(),
            machine_id: st.machine_id.clone(),
        }
    }
}

pub(crate) async fn handle_project_control(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let host = ProjectControlHost::from(st.as_ref());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: crate::project_history_ipc::local_owner(&st, &payload),
    };
    match handle_project_control_inner(host, caller, payload).await {
        Ok(resp) => resp.into_response(),
        Err(err) => err.into_response(),
    }
}

#[derive(serde::Serialize)]
struct RemoteProjectControlErr<'a> {
    ok: bool,
    #[serde(rename = "type")]
    kind: &'a str,
    error: &'a str,
    message: &'a str,
}

fn remote_project_err_value(kind: &str, error: &str, message: &str) -> PortResult<Value> {
    serde_json::to_value(RemoteProjectControlErr {
        ok: false,
        kind,
        error,
        message,
    })
    .map_err(|err| PortError::from_source(PortErrorKind::Internal, "serialize failed", err))
}

pub(crate) async fn execute_remote_project_control(
    host: ProjectControlHost,
    local_user_id: &str,
    workspace_id: &WorkspaceId,
    payload: &Value,
) -> PortResult<Value> {
    if host.service.is_workspace_encrypted(&workspace_id.0) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_feature_unavailable",
        ));
    }
    execute_scoped_project_control(host, local_user_id, workspace_id, payload).await
}

/// Executes `local-project/control` for an already owner-verified encrypted RPC caller.
pub async fn execute_encrypted_project_control(
    host: ProjectControlHost,
    caller: VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    payload: &Value,
) -> PortResult<Value> {
    let caller_account_id = match &caller {
        VerifiedPrincipal::EncryptedMember { account_id, .. } => account_id.0.as_str(),
        other => other
            .effective_user_id()
            .map(|u| u.0.as_str())
            .unwrap_or(""),
    };
    execute_scoped_project_control(host, caller_account_id, workspace_id, payload).await
}

async fn execute_scoped_project_control(
    host: ProjectControlHost,
    verified_account_id: &str,
    workspace_id: &WorkspaceId,
    payload: &Value,
) -> PortResult<Value> {
    let mut request = payload
        .get("request")
        .filter(|v| v.is_object())
        .unwrap_or(payload)
        .clone();
    let Some(obj) = request.as_object_mut() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "request body must be a JSON object",
        ));
    };
    let kind = obj
        .get("type")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local-project/control")
        .to_string();
    if let Some(req_user) = obj
        .get("requestedByUserId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && req_user != verified_account_id
    {
        return remote_project_err_value(
            &kind,
            "access_denied",
            "requestedByUserId does not match verified account",
        );
    }
    if obj.get("requestedByUserId").is_some()
        && !obj["requestedByUserId"].is_null()
        && obj["requestedByUserId"].as_str().is_none()
    {
        return remote_project_err_value(
            &kind,
            "invalid_request",
            "requestedByUserId must be a string",
        );
    }
    for key in ["workspaceId", "workspace"] {
        if let Some(val) = obj.get(key)
            && !val.is_null()
        {
            let Some(raw) = val.as_str().map(str::trim) else {
                return remote_project_err_value(
                    &kind,
                    "invalid_request",
                    &format!("{key} must be a string"),
                );
            };
            if raw == "*" || (!raw.is_empty() && raw != workspace_id.0) {
                return remote_project_err_value(
                    &kind,
                    "access_denied",
                    &format!("{key} '{raw}' does not match authorized workspace"),
                );
            }
        }
    }
    obj.insert(
        "workspaceId".to_string(),
        Value::String(workspace_id.0.clone()),
    );
    if obj.contains_key("workspace") {
        obj.insert(
            "workspace".to_string(),
            Value::String(workspace_id.0.clone()),
        );
    }
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: (!verified_account_id.is_empty())
            .then(|| lody_app::UserId(verified_account_id.to_string())),
    };
    match handle_project_control_inner(host, caller, request).await {
        Ok(Json(value)) => Ok(value),
        Err((_status, Json(value))) => Ok(value),
    }
}

const PROJECT_NAME_MAX_CHARS: usize = 100;

/// Same rule as `LocalProjectNameSchema`: one line, 1 to 100 UTF-16 units.
fn parse_project_name(kind: &'static str, raw: &Value) -> Result<String, ProjectControlError> {
    let raw = raw
        .as_str()
        .ok_or_else(|| invalid_request_error(kind, "name must be a string"))?;
    let name = raw
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if name.is_empty() || name.encode_utf16().count() > PROJECT_NAME_MAX_CHARS {
        return Err(invalid_request_error(
            kind,
            "name must be 1 to 100 characters",
        ));
    }
    Ok(name)
}

async fn handle_project_control_inner(
    st: ProjectControlHost,
    caller: VerifiedPrincipal,
    payload: Value,
) -> Result<Json<Value>, ProjectControlError> {
    if !payload.is_object() {
        return Err(invalid_request_error(
            "local-project/add",
            "request body must be a JSON object",
        ));
    }
    let Some(kind) = payload
        .get("type")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
    else {
        return Err(invalid_request_error(
            "local-project/add",
            "type is required",
        ));
    };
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
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| invalid_request_error("local-project/add", "rootPath is required"))?
                .to_string();
            let all_workspaces = match parse_all_workspaces_flag(&payload) {
                Ok(v) => v,
                Err(err) => return Ok(project_control_err_json("local-project/add", &err)),
            };
            let root_path = PathBuf::from(&root_str);
            let name = match payload.get("name") {
                None => None,
                Some(raw) => Some(parse_project_name("local-project/add", raw)?),
            };
            if all_workspaces {
                let svc = Arc::clone(&service);
                let caller_clone = caller.clone();
                let data_dir = st.data_dir.clone();
                let candidates = tokio::task::spawn_blocking(move || {
                    active_workspace_candidates(svc.as_ref(), &caller_clone, &data_dir)
                })
                .await
                .map_err(|e| internal_error(e.to_string()))?;
                if candidates.is_empty() {
                    return Ok(serialize_project_response(ProjectControlSimpleErr {
                        ok: false,
                        kind: "local-project/add",
                        error: "workspace_not_found",
                        message: "No active workspace runtime is available",
                    }));
                }
                let mut registered = None;
                let mut workspace_ids = Vec::with_capacity(candidates.len());
                for candidate in candidates {
                    let svc = Arc::clone(&service);
                    let caller_clone = caller.clone();
                    let cmd = AppCommand::RegisterWorkspaceProject {
                        workspace_id: WorkspaceId(candidate.id.clone()),
                        name: name.clone(),
                        root_path: root_path.clone(),
                    };
                    let resp = tokio::task::spawn_blocking(move || svc.execute(&caller_clone, cmd))
                        .await
                        .map_err(|e| internal_error(e.to_string()))?;
                    match resp {
                        Ok(AppResponse::ProjectRegistered(rec)) => {
                            workspace_ids.push(candidate.id);
                            if registered.is_none() {
                                registered = Some(rec);
                            }
                        }
                        Ok(_) => return Err(internal_error("unexpected response")),
                        Err(err) => return Ok(project_control_err_json("local-project/add", &err)),
                    }
                }
                let rec = registered.ok_or_else(|| internal_error("unexpected response"))?;
                return Ok(serialize_project_response(ProjectControlOk {
                    ok: true,
                    kind: "local-project/add",
                    result: ProjectMutationResult {
                        local_project_id: &rec.project_id.0,
                        name: &rec.name,
                        root_path: &rec.root_path,
                        workspace_ids,
                    },
                }));
            }
            let (workspace_id, _) = match resolve_project_catalog(
                Arc::clone(&service),
                caller.clone(),
                st.data_dir.clone(),
                &payload,
            )
            .await
            {
                Ok(scope) => scope,
                Err(err) => {
                    if err.kind == PortErrorKind::InvalidInput && !has_workspace_selector(&payload)
                    {
                        let svc = Arc::clone(&service);
                        let caller_clone = caller.clone();
                        let data_dir = st.data_dir.clone();
                        let candidates = tokio::task::spawn_blocking(move || {
                            active_workspace_candidates(svc.as_ref(), &caller_clone, &data_dir)
                        })
                        .await
                        .map_err(|e| internal_error(e.to_string()))?;
                        if candidates.len() > 1 {
                            return Ok(workspace_required_json("local-project/add", candidates));
                        }
                    }
                    return Ok(project_control_err_json("local-project/add", &err));
                }
            };
            let ws = workspace_id.0.clone();
            let cmd = AppCommand::RegisterWorkspaceProject {
                workspace_id,
                name,
                root_path,
            };
            let resp = tokio::task::spawn_blocking(move || service.execute(&caller, cmd))
                .await
                .map_err(|e| internal_error(e.to_string()))?;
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
                Err(internal_error("unexpected response"))
            }
        }
        "local-project/prepare-add" => {
            let Some(root_str) = payload
                .get("rootPath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return Err(invalid_request_error(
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
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectAddPrepared(prep)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/prepare-add",
                    "result": prep,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
                Err(err) => Ok(project_control_err_json("local-project/prepare-add", &err)),
            }
        }
        "local-project/delete" => {
            let Some(project_id_str) = payload
                .get("localProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
            else {
                return Err(invalid_request_error(
                    "local-project/delete",
                    "localProjectId is required",
                ));
            };
            let (workspace_id, _) = match resolve_project_catalog(
                Arc::clone(&service),
                caller.clone(),
                st.data_dir.clone(),
                &payload,
            )
            .await
            {
                Ok(scope) => scope,
                Err(err) => return Ok(project_control_err_json("local-project/delete", &err)),
            };
            let ws_out = workspace_id.0.clone();
            let pid_for_cleanup = project_id_str.clone();
            // The setup directory is machine-local and may still be used in
            // another workspace when this registration is deleted.
            let cleanup_local_setup = ws_out == "local"
                && resolve_project_catalog(
                    Arc::clone(&service),
                    caller.clone(),
                    st.data_dir.clone(),
                    &Value::Null,
                )
                .await
                .is_ok_and(|(workspace, _)| workspace.0 == "local");
            let cmd = AppCommand::DeleteProject {
                workspace_id,
                local_project_id: LocalProjectId(project_id_str),
            };
            let resp = tokio::task::spawn_blocking(move || service.execute(&caller, cmd))
                .await
                .map_err(|e| internal_error(e.to_string()))?;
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
                Ok(_) => Err(internal_error("unexpected response")),
                Err(err) => Ok(project_control_err_json("local-project/delete", &err)),
            }
        }
        "local-project/rename" => {
            let Some(local_project_id) = payload
                .get("localProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| LocalProjectId(s.to_owned()))
            else {
                return Err(invalid_request_error(
                    "local-project/rename",
                    "localProjectId is required",
                ));
            };
            let name = parse_project_name(
                "local-project/rename",
                payload.get("name").unwrap_or(&Value::Null),
            )?;
            let (workspace_id, _) = match resolve_project_catalog(
                Arc::clone(&service),
                caller.clone(),
                st.data_dir.clone(),
                &payload,
            )
            .await
            {
                Ok(scope) => scope,
                Err(err) => return Ok(project_control_err_json("local-project/rename", &err)),
            };
            let ws_out = workspace_id.0.clone();
            let cmd = AppCommand::RenameProject {
                workspace_id,
                local_project_id,
                name,
            };
            let resp = tokio::task::spawn_blocking(move || service.execute(&caller, cmd))
                .await
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectRenamed(rec)) => {
                    Ok(serialize_project_response(ProjectControlOk {
                        ok: true,
                        kind: "local-project/rename",
                        result: ProjectMutationResult {
                            local_project_id: &rec.project_id.0,
                            name: &rec.name,
                            root_path: &rec.root_path,
                            workspace_ids: vec![ws_out],
                        },
                    }))
                }
                Ok(_) => Err(internal_error("unexpected response")),
                Err(err) => Ok(project_control_err_json("local-project/rename", &err)),
            }
        }
        "local-project/removal-preflight" => {
            let Some(project_id_str) = payload
                .get("localProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
            else {
                return Err(invalid_request_error(
                    "local-project/removal-preflight",
                    "localProjectId is required",
                ));
            };
            let (workspace_id, _) = match resolve_project_catalog(
                Arc::clone(&service),
                caller.clone(),
                st.data_dir.clone(),
                &payload,
            )
            .await
            {
                Ok(scope) => scope,
                Err(err) => {
                    return Ok(project_control_err_json(
                        "local-project/removal-preflight",
                        &err,
                    ));
                }
            };
            let q = AppQuery::PreflightProjectRemoval {
                workspace_id,
                local_project_id: LocalProjectId(project_id_str),
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectRemovalPreflight(preflight)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/removal-preflight",
                    "result": preflight,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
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
                return Err(invalid_request_error(
                    &kind,
                    "valid localProjectId is required",
                ));
            };
            let data_dir = st.data_dir.clone();
            let res = tokio::task::spawn_blocking(move || {
                read_worktree_script_config(&data_dir, &project_id_str, phase)
            })
            .await
            .map_err(|e| internal_error(e.to_string()))?;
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
                return Err(invalid_request_error(
                    &kind,
                    "valid localProjectId is required",
                ));
            };
            let Some(config) = payload.get("config").cloned() else {
                return Err(invalid_request_error(&kind, "config is required"));
            };
            if !is_valid_worktree_script_config(&config) {
                return Err(invalid_request_error(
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
            .map_err(|e| internal_error(e.to_string()))?;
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
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::BrowseRootsListed(info)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-roots",
                    "result": info,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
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
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::LocalDirectoryBrowsed(page)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/browse-dir",
                    "result": page,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
                Err(err) => Ok(project_control_err_json("local-project/browse-dir", &err)),
            }
        }
        "local-project/create-directory" => {
            let Some(parent_str) = payload
                .get("parentPath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return Err(invalid_request_error(
                    "local-project/create-directory",
                    "parentPath is required",
                ));
            };
            let Some(name_str) = payload
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return Err(invalid_request_error(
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
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::LocalDirectoryCreated { path }) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/create-directory",
                    "result": { "path": path },
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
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
                .map_err(|e| internal_error(e.to_string()))?;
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
                Ok(_) => Err(internal_error("unexpected response")),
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
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesSearched(res)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/search-files",
                    "result": res,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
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
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesListed(res)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-files",
                    "result": res,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
                Err(err) => Ok(project_control_err_json("local-project/list-files", &err)),
            }
        }
        "local-project/scan" => {
            let root_path = payload
                .get("rootPath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
                .ok_or_else(|| {
                    invalid_request_error("local-project/scan", "rootPath is required")
                })?;
            let q = AppQuery::ScanProjectFiles { root_path };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesScanned { index }) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/scan",
                    "result": index,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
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
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectDirectoryListed(page)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-dir",
                    "result": page,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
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
                return Err(invalid_request_error(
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
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFileRead { file }) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/read-file",
                    "result": file,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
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
                return Err(invalid_request_error(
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
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectBranchCheckedOut(out)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/checkout-branch",
                    "result": out,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
                Err(err) => Ok(project_control_err_json(
                    "local-project/checkout-branch",
                    &err,
                )),
            }
        }
        "local-project/list-skills" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let Some(skill_dirs_arr) = payload.get("skillDirs").and_then(Value::as_array) else {
                return Err(invalid_request_error(
                    "local-project/list-skills",
                    "skillDirs is required",
                ));
            };
            let mut skill_dirs = Vec::with_capacity(skill_dirs_arr.len());
            for item in skill_dirs_arr {
                let Some(dir) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                    return Err(invalid_request_error(
                        "local-project/list-skills",
                        "skillDirs entries must be non-empty strings",
                    ));
                };
                skill_dirs.push(dir.to_string());
            }
            let known_fingerprint = payload
                .get("knownFingerprint")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned);
            let include_display_names = match payload.get("includeDisplayNames") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(v)) => *v,
                Some(_) => {
                    return Err(invalid_request_error(
                        "local-project/list-skills",
                        "includeDisplayNames must be a boolean",
                    ));
                }
            };
            let q = AppQuery::ListProjectSkills {
                workspace_id,
                local_project_id,
                root_path,
                skill_dirs,
                known_fingerprint,
                include_display_names,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectSkillsListed(listing)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-skills",
                    "result": listing,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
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
            let include_display_names = match payload.get("includeDisplayNames") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(v)) => *v,
                Some(_) => {
                    return Err(invalid_request_error(
                        "local-project/list-global-skills",
                        "includeDisplayNames must be a boolean",
                    ));
                }
            };
            let magpie_gateway_url = match payload.get("magpieGatewayUrl") {
                None | Some(Value::Null) => None,
                Some(Value::String(raw)) => Some(raw.clone()),
                Some(_) => {
                    return Err(invalid_request_error(
                        "local-project/list-global-skills",
                        "magpieGatewayUrl must be a string",
                    ));
                }
            };
            let q = AppQuery::ListGlobalSkills {
                home_dir,
                known_fingerprint,
                data_dir: Some(st.data_dir.clone()),
                magpie_gateway_url,
                include_display_names,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectSkillsListed(listing)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-global-skills",
                    "result": listing,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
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
                return Err(invalid_request_error(
                    "worktree/list-files",
                    "repoKey is required",
                ));
            };
            let Some(sid_str) = payload
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return Err(invalid_request_error(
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
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesListed(res)) => Ok(Json(json!({
                    "ok": true,
                    "type": "worktree/list-files",
                    "result": res,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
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
                return Err(invalid_request_error(
                    "worktree/read-file",
                    "repoKey is required",
                ));
            };
            let Some(sid_str) = payload
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return Err(invalid_request_error(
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
                return Err(invalid_request_error(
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
                .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFileRead { file }) => Ok(Json(json!({
                    "ok": true,
                    "type": "worktree/read-file",
                    "result": file,
                }))),
                Ok(_) => Err(internal_error("unexpected response")),
                Err(err) => Ok(project_control_err_json("worktree/read-file", &err)),
            }
        }
        "local-project/git-state" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let q = AppQuery::InspectProjectGitSummary {
                workspace_id: workspace_id.clone(),
                local_project_id: local_project_id.clone(),
                root_path: root_path.clone(),
            };
            let resp = tokio::task::spawn_blocking(move || {
                let summary = service.query(&caller, q)?;
                let branches = match &summary {
                    AppResponse::ProjectGitSummary(s) if s.git => {
                        match service.query(
                            &caller,
                            AppQuery::ListProjectBranches {
                                workspace_id,
                                local_project_id,
                                root_path,
                                branch_query: BranchListQuery {
                                    query: None,
                                    limit: 10_000,
                                    cursor: None,
                                },
                            },
                        ) {
                            Ok(AppResponse::ProjectBranchesListed(page)) if page.git => {
                                page.branches
                            }
                            _ => Vec::new(),
                        }
                    }
                    _ => Vec::new(),
                };
                Ok::<_, PortError>((summary, branches))
            })
            .await
            .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok((AppResponse::ProjectGitSummary(summary), mut branches)) => {
                    let result = if summary.git {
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
                        let mut obj = json!({
                            "git": true,
                            "branches": branches,
                            "currentBranch": summary.current_branch,
                            "defaultBranch": summary.default_branch,
                            "githubRepoFullName": summary.github_repo_full_name,
                        });
                        if let Some(map) = obj.as_object_mut() {
                            if let Some(remote) = summary.remote_repo {
                                map.insert("remoteRepo".to_owned(), json!(remote));
                            }
                            if let Some(host) = summary.unmatched_remote_host {
                                map.insert("unmatchedRemoteHost".to_owned(), json!(host));
                            }
                        }
                        obj
                    } else {
                        json!({ "git": false })
                    };
                    Ok(Json(json!({
                        "ok": true,
                        "type": "local-project/git-state",
                        "result": result,
                    })))
                }
                Ok(_) => Err(internal_error("unexpected response")),
                Err(err) => Ok(project_control_err_json("local-project/git-state", &err)),
            }
        }
        "local-project/list" | "project/list" => {
            let all_workspaces = match parse_all_workspaces_flag(&payload) {
                Ok(v) => v,
                Err(err) => return Ok(project_control_err_json("local-project/list", &err)),
            };
            if all_workspaces {
                let svc = Arc::clone(&service);
                let caller_clone = caller.clone();
                let data_dir = st.data_dir.clone();
                let resp = tokio::task::spawn_blocking(move || {
                    let candidates =
                        active_workspace_candidates(svc.as_ref(), &caller_clone, &data_dir);
                    let mut groups = Vec::new();
                    for candidate in candidates {
                        let q = AppQuery::ListProjectCatalog {
                            requested: Some(WorkspaceId(candidate.id)),
                        };
                        if let AppResponse::ProjectCatalogListed { workspaces } =
                            svc.query(&caller_clone, q)?
                        {
                            groups.extend(workspaces.into_iter().map(ListedWorkspace::from));
                        }
                    }
                    groups.sort_by(|a, b| a.workspace_name.cmp(&b.workspace_name));
                    Ok::<_, PortError>(groups)
                })
                .await
                .map_err(|e| internal_error(e.to_string()))?;
                return match resp {
                    Ok(groups) => Ok(serialize_project_response(ProjectControlOk {
                        ok: true,
                        kind: "local-project/list",
                        result: ListedWorkspacesResult { workspaces: groups },
                    })),
                    Err(err) => Ok(project_control_err_json("local-project/list", &err)),
                };
            }
            let requested = match project_workspace_selector(&payload) {
                Ok(scope) => scope,
                Err(err) => return Ok(project_control_err_json("local-project/list", &err)),
            };
            let svc = Arc::clone(&service);
            let caller_clone = caller.clone();
            let data_dir = st.data_dir.clone();
            let resp = tokio::task::spawn_blocking(move || {
                let resolved = resolve_selector_to_workspace_id(
                    svc.as_ref(),
                    &caller_clone,
                    &data_dir,
                    requested,
                );
                svc.query(
                    &caller_clone,
                    AppQuery::ListProjectCatalog {
                        requested: resolved,
                    },
                )
            })
            .await
            .map_err(|e| internal_error(e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectCatalogListed { workspaces }) => {
                    let groups: Vec<_> =
                        workspaces.into_iter().map(ListedWorkspace::from).collect();
                    Ok(serialize_project_response(ProjectControlOk {
                        ok: true,
                        kind: "local-project/list",
                        result: ListedWorkspacesResult { workspaces: groups },
                    }))
                }
                Ok(_) => Err(internal_error("unexpected response")),
                Err(err) => {
                    if err.kind == PortErrorKind::InvalidInput && !has_workspace_selector(&payload)
                    {
                        let svc = Arc::clone(&service);
                        let caller_clone = caller.clone();
                        let data_dir = st.data_dir.clone();
                        let candidates = tokio::task::spawn_blocking(move || {
                            active_workspace_candidates(svc.as_ref(), &caller_clone, &data_dir)
                        })
                        .await
                        .map_err(|e| internal_error(e.to_string()))?;
                        if candidates.len() > 1 {
                            return Ok(workspace_required_json("local-project/list", candidates));
                        }
                    }
                    Ok(project_control_err_json("local-project/list", &err))
                }
            }
        }
        "local-project/sync-history"
        | "local-project/import-history"
        | "local-project/resolve-history-conflict" => {
            match crate::project_history_ipc::run(service, caller, &payload).await {
                Ok(Ok(response)) => Ok(Json(response)),
                Ok(Err(err)) => Ok(project_control_err_json(&kind, &err)),
                Err(err) => Err(invalid_request_error(&kind, err.message())),
            }
        }
        other => Err(invalid_request_error(
            other,
            &format!("Unsupported project-control request type '{other}'"),
        )),
    }
}
