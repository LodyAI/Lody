use crate::error_map;
use crate::ipc::{ServerState, check_token};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ErrorCode, PortError, PortErrorKind, ScheduleEditPatch,
    SessionId, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_wire::{
    ControlErrResponse, ControlOkResponse, ScheduleMutationResult, SchedulePauseResult,
    ScheduleShowResult,
};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;

fn local_host_caller(st: &ServerState, workspace_id: &WorkspaceId) -> VerifiedPrincipal {
    VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(st.user_id_in(&workspace_id.0))),
    }
}

fn control_ok<T: Serialize>(result: T) -> axum::response::Response {
    (StatusCode::OK, Json(ControlOkResponse::new(result))).into_response()
}

fn control_err(status: StatusCode, error: impl Into<String>) -> axum::response::Response {
    (status, Json(ControlErrResponse::new(error, None))).into_response()
}

fn required_cmd_str(
    cmd_obj: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<String, String> {
    cmd_obj
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| format!("{field} is required"))
}

async fn run_schedule_mutation(
    service: Arc<dyn lody_app::ApplicationService>,
    caller: VerifiedPrincipal,
    cmd: AppCommand,
) -> axum::response::Response {
    let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
    match res {
        Ok(Ok(AppResponse::ScheduleMutated { schedule_id })) => {
            control_ok(ScheduleMutationResult {
                ok: true,
                schedule_id,
            })
        }
        Ok(Ok(_)) => control_err(StatusCode::OK, "unexpected schedule response"),
        Ok(Err(err)) => error_map::ok_false_envelope(&err),
        Err(err) => {
            error_map::http_json_error(&PortError::new(PortErrorKind::Internal, err.to_string()))
        }
    }
}

pub(crate) async fn handle_schedule_control(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let req_machine = payload
        .get("machineId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !req_machine.is_empty() && req_machine != st.machine_id {
        return error_map::http_json_error(&PortError::with_code(
            ErrorCode::MachineIdMismatch,
            "SCHEDULE_MACHINE_MISMATCH",
        ));
    }
    let Some(ws_str) = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return control_err(StatusCode::BAD_REQUEST, "workspaceId is required");
    };
    let Some(cmd_obj) = payload.get("command").and_then(Value::as_object) else {
        return control_err(StatusCode::BAD_REQUEST, "command is required");
    };
    let action = cmd_obj
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let invoking_session_id = payload
        .get("requesterSessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|s| SessionId(s.to_string()));
    let workspace_id = WorkspaceId(ws_str.to_string());
    let caller = local_host_caller(&st, &workspace_id);
    let service = Arc::clone(&st.service);

    match action {
        "list" => {
            let filter_query = cmd_obj
                .get("query")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let limit = cmd_obj
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n.clamp(1, 100) as usize)
                .unwrap_or(30);
            let offset = cmd_obj
                .get("offset")
                .and_then(Value::as_u64)
                .map(|n| n.min(100_000) as usize)
                .unwrap_or(0);
            let q = AppQuery::ListSchedules {
                workspace_id,
                invoking_session_id,
                filter_query,
                limit,
                offset,
            };
            let res = tokio::task::spawn_blocking(move || service.query(&caller, q)).await;
            match res {
                Ok(Ok(AppResponse::SchedulesListed { result })) => control_ok(result),
                Ok(Ok(_)) => control_err(StatusCode::OK, "unexpected schedule response"),
                Ok(Err(err)) => error_map::ok_false_envelope(&err),
                Err(err) => error_map::http_json_error(&PortError::new(
                    PortErrorKind::Internal,
                    err.to_string(),
                )),
            }
        }
        "show" => {
            let schedule_id = cmd_obj
                .get("scheduleId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let q = AppQuery::GetSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
            };
            let res = tokio::task::spawn_blocking(move || service.query(&caller, q)).await;
            match res {
                Ok(Ok(AppResponse::ScheduleRead { schedule })) => {
                    control_ok(ScheduleShowResult { schedule })
                }
                Ok(Ok(_)) => control_err(StatusCode::OK, "unexpected schedule response"),
                Ok(Err(err)) => error_map::ok_false_envelope(&err),
                Err(err) => error_map::http_json_error(&PortError::new(
                    PortErrorKind::Internal,
                    err.to_string(),
                )),
            }
        }
        "pause" => {
            let schedule_id = cmd_obj
                .get("scheduleId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let request_id = cmd_obj
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("req")
                .trim()
                .to_string();
            let cmd = AppCommand::PauseSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
                request_id,
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(AppResponse::SchedulePaused {
                    schedule_id,
                    changed,
                })) => control_ok(SchedulePauseResult {
                    schedule_id,
                    paused: true,
                    changed,
                }),
                Ok(Ok(_)) => control_err(StatusCode::OK, "unexpected schedule response"),
                Ok(Err(err)) => error_map::ok_false_envelope(&err),
                Err(err) => error_map::http_json_error(&PortError::new(
                    PortErrorKind::Internal,
                    err.to_string(),
                )),
            }
        }
        "create" | "edit" => {
            let schedule_id = match required_cmd_str(cmd_obj, "scheduleId") {
                Ok(v) => v,
                Err(msg) => return control_err(StatusCode::BAD_REQUEST, msg),
            };
            let request_id = match required_cmd_str(cmd_obj, "requestId") {
                Ok(v) => v,
                Err(msg) => return control_err(StatusCode::BAD_REQUEST, msg),
            };
            let Some(draft) = cmd_obj.get("draft").cloned() else {
                return control_err(StatusCode::BAD_REQUEST, "draft is required");
            };
            let cmd = if action == "create" {
                AppCommand::CreateSchedule {
                    workspace_id,
                    invoking_session_id,
                    schedule_id,
                    request_id,
                    draft,
                }
            } else {
                AppCommand::EditSchedule {
                    workspace_id,
                    invoking_session_id,
                    schedule_id,
                    request_id,
                    draft,
                }
            };
            run_schedule_mutation(service, caller, cmd).await
        }
        "resume" => {
            let schedule_id = match required_cmd_str(cmd_obj, "scheduleId") {
                Ok(v) => v,
                Err(msg) => return control_err(StatusCode::BAD_REQUEST, msg),
            };
            let request_id = match required_cmd_str(cmd_obj, "requestId") {
                Ok(v) => v,
                Err(msg) => return control_err(StatusCode::BAD_REQUEST, msg),
            };
            run_schedule_mutation(
                service,
                caller,
                AppCommand::ResumeSchedule {
                    workspace_id,
                    invoking_session_id,
                    schedule_id,
                    request_id,
                },
            )
            .await
        }
        "delete" => {
            let schedule_id = match required_cmd_str(cmd_obj, "scheduleId") {
                Ok(v) => v,
                Err(msg) => return control_err(StatusCode::BAD_REQUEST, msg),
            };
            run_schedule_mutation(
                service,
                caller,
                AppCommand::DeleteSchedule {
                    workspace_id,
                    invoking_session_id,
                    schedule_id,
                },
            )
            .await
        }
        "run" => {
            let schedule_id = match required_cmd_str(cmd_obj, "scheduleId") {
                Ok(v) => v,
                Err(msg) => return control_err(StatusCode::BAD_REQUEST, msg),
            };
            let request_id = match required_cmd_str(cmd_obj, "requestId") {
                Ok(v) => v,
                Err(msg) => return control_err(StatusCode::BAD_REQUEST, msg),
            };
            run_schedule_mutation(
                service,
                caller,
                AppCommand::RunSchedule {
                    workspace_id,
                    invoking_session_id,
                    schedule_id,
                    request_id,
                },
            )
            .await
        }
        "propose" => {
            let Some(sid) = invoking_session_id else {
                return control_err(StatusCode::BAD_REQUEST, "requesterSessionId is required");
            };
            let cmd = AppCommand::ProposeSchedule {
                workspace_id,
                invoking_session_id: sid,
                request_id: cmd_obj
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                title: cmd_obj
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                prompt_text: cmd_obj
                    .get("prompt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                rule: cmd_obj.get("rule").cloned().unwrap_or(Value::Null),
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(AppResponse::ScheduleProposed(outcome))) => control_ok(outcome),
                Ok(Ok(_)) => control_err(StatusCode::OK, "unexpected schedule response"),
                Ok(Err(err)) => error_map::ok_false_envelope(&err),
                Err(err) => error_map::http_json_error(&PortError::new(
                    PortErrorKind::Internal,
                    err.to_string(),
                )),
            }
        }
        "propose_edit" => {
            let Some(sid) = invoking_session_id else {
                return control_err(StatusCode::BAD_REQUEST, "requesterSessionId is required");
            };
            let patch_obj = cmd_obj.get("patch").and_then(Value::as_object);
            let patch = ScheduleEditPatch {
                title: patch_obj
                    .and_then(|p| p.get("title"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                prompt_text: patch_obj
                    .and_then(|p| p.get("prompt"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                rule: patch_obj.and_then(|p| p.get("rule")).cloned(),
            };
            let cmd = AppCommand::ProposeScheduleEdit {
                workspace_id,
                invoking_session_id: sid,
                schedule_id: cmd_obj
                    .get("scheduleId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                request_id: cmd_obj
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                patch,
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(AppResponse::ScheduleProposed(outcome))) => control_ok(outcome),
                Ok(Ok(_)) => control_err(StatusCode::OK, "unexpected schedule response"),
                Ok(Err(err)) => error_map::ok_false_envelope(&err),
                Err(err) => error_map::http_json_error(&PortError::new(
                    PortErrorKind::Internal,
                    err.to_string(),
                )),
            }
        }
        other => control_err(
            StatusCode::BAD_REQUEST,
            format!("unsupported schedule action '{other}'"),
        ),
    }
}

pub(crate) async fn handle_automation_control(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        return control_err(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let req_machine = payload
        .get("machineId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !req_machine.is_empty() && req_machine != st.machine_id {
        return control_err(StatusCode::FORBIDDEN, "AUTOMATION_MACHINE_MISMATCH");
    }
    let Some(ws_str) = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return control_err(StatusCode::BAD_REQUEST, "workspaceId is required");
    };
    let requester_sid = payload
        .get("requesterSessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|s| SessionId(s.to_string()));
    let Some(command_val) = payload.get("command") else {
        return control_err(StatusCode::BAD_REQUEST, "command is required");
    };
    let workspace_id = WorkspaceId(ws_str.to_string());
    let caller = local_host_caller(&st, &workspace_id);
    match crate::mcp_http::dispatch_automation_command(
        Arc::clone(&st.service),
        caller,
        &workspace_id,
        requester_sid.as_ref(),
        command_val,
    )
    .await
    {
        Ok(result) => control_ok(result),
        Err(err) => error_map::ok_false_envelope(&err),
    }
}

pub(crate) async fn handle_workspace_bundle(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let req_machine = payload
        .get("machineId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !req_machine.is_empty() && req_machine != st.machine_id {
        return error_map::http_json_error(&PortError::with_code(
            ErrorCode::MachineIdMismatch,
            "WORKSPACE_BUNDLE_MACHINE_MISMATCH",
        ));
    }
    let Some(ws_str) = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return control_err(StatusCode::BAD_REQUEST, "workspaceId is required");
    };
    let operation = payload
        .get("operation")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let Some(bundle_port) = st.service.workspace_bundle() else {
        return control_err(StatusCode::OK, "workspace bundle service unavailable");
    };
    let workspace_id = WorkspaceId(ws_str.to_string());

    let actor_user_id = st.user_id_in(&workspace_id.0);
    if matches!(operation, "export" | "import") {
        match bundle_port.verify_bundle_role(&workspace_id, &actor_user_id, operation) {
            Ok(true) => {}
            Ok(false) => {
                if let Err(err) = crate::workspace_bundle_cli::authorize_bundle_workspace_role(
                    &st.data_dir,
                    ws_str,
                    operation,
                ) {
                    return error_map::ok_false_envelope(&err);
                }
            }
            Err(err) => return error_map::ok_false_envelope(&err),
        }
    }

    match operation {
        "export" => {
            let Some(out_str) = payload
                .get("out")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return control_err(StatusCode::BAD_REQUEST, "out path is required");
            };
            let offline = payload
                .get("offline")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let out_path = PathBuf::from(out_str);
            let res = tokio::task::spawn_blocking(move || {
                bundle_port.export_bundle_with_options(
                    &workspace_id,
                    &out_path,
                    &actor_user_id,
                    offline,
                )
            })
            .await;
            match res {
                Ok(Ok(summary)) => control_ok(summary),
                Ok(Err(err)) => error_map::ok_false_envelope(&err),
                Err(err) => error_map::http_json_error(&PortError::new(
                    PortErrorKind::Internal,
                    err.to_string(),
                )),
            }
        }
        "import" => {
            let Some(file_str) = payload
                .get("file")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return control_err(StatusCode::BAD_REQUEST, "file path is required");
            };
            let dry_run = payload
                .get("dryRun")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let file_path = PathBuf::from(file_str);
            let res = tokio::task::spawn_blocking(move || {
                bundle_port.import_bundle_with_actor(
                    &workspace_id,
                    &file_path,
                    dry_run,
                    &actor_user_id,
                )
            })
            .await;
            match res {
                Ok(Ok(outcome)) => control_ok(outcome),
                Ok(Err(err)) => error_map::ok_false_envelope(&err),
                Err(err) => error_map::http_json_error(&PortError::new(
                    PortErrorKind::Internal,
                    err.to_string(),
                )),
            }
        }
        other => control_err(
            StatusCode::BAD_REQUEST,
            format!("unsupported workspace-bundle operation '{other}'"),
        ),
    }
}
