use crate::ipc::{ServerState, check_token};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ScheduleEditPatch, SessionId, UserId, VerifiedPrincipal,
    WorkspaceId,
};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;

fn local_host_caller(st: &ServerState) -> VerifiedPrincipal {
    VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(st.local_user_id.clone())),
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
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "ok": false,
                "error": "SCHEDULE_MACHINE_MISMATCH",
            })),
        )
            .into_response();
    }
    let Some(ws_str) = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "workspaceId is required",
            })),
        )
            .into_response();
    };
    let Some(cmd_obj) = payload.get("command").and_then(Value::as_object) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "command is required",
            })),
        )
            .into_response();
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
    let caller = local_host_caller(&st);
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
                Ok(Ok(AppResponse::SchedulesListed { schedules })) => (
                    StatusCode::OK,
                    Json(json!({
                        "ok": true,
                        "result": {
                            "schedules": schedules,
                        },
                    })),
                )
                    .into_response(),
                Ok(Ok(_)) => (
                    StatusCode::OK,
                    Json(json!({
                        "ok": false,
                        "error": "unexpected schedule response",
                    })),
                )
                    .into_response(),
                Ok(Err(err)) => (
                    StatusCode::OK,
                    Json(json!({
                        "ok": false,
                        "error": err.message,
                    })),
                )
                    .into_response(),
                Err(err) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({
                        "ok": false,
                        "error": err.to_string(),
                    })),
                )
                    .into_response(),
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
                Ok(Ok(AppResponse::ScheduleRead { schedule })) => (
                    StatusCode::OK,
                    Json(json!({
                        "ok": true,
                        "result": { "schedule": schedule },
                    })),
                )
                    .into_response(),
                Ok(Ok(_)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "error": "unexpected schedule response" })),
                )
                    .into_response(),
                Ok(Err(err)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "error": err.message })),
                )
                    .into_response(),
                Err(err) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": err.to_string() })),
                )
                    .into_response(),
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
                })) => (
                    StatusCode::OK,
                    Json(json!({
                        "ok": true,
                        "result": { "scheduleId": schedule_id, "paused": true, "changed": changed },
                    })),
                )
                    .into_response(),
                Ok(Ok(_)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "error": "unexpected schedule response" })),
                )
                    .into_response(),
                Ok(Err(err)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "error": err.message })),
                )
                    .into_response(),
                Err(err) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": err.to_string() })),
                )
                    .into_response(),
            }
        }
        "propose" => {
            let Some(sid) = invoking_session_id else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "ok": false, "error": "requesterSessionId is required" })),
                )
                    .into_response();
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
                Ok(Ok(AppResponse::ScheduleProposed(outcome))) => (
                    StatusCode::OK,
                    Json(json!({ "ok": true, "result": outcome })),
                )
                    .into_response(),
                Ok(Ok(_)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "error": "unexpected schedule response" })),
                )
                    .into_response(),
                Ok(Err(err)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "error": err.message })),
                )
                    .into_response(),
                Err(err) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": err.to_string() })),
                )
                    .into_response(),
            }
        }
        "propose_edit" => {
            let Some(sid) = invoking_session_id else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "ok": false, "error": "requesterSessionId is required" })),
                )
                    .into_response();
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
                Ok(Ok(AppResponse::ScheduleProposed(outcome))) => (
                    StatusCode::OK,
                    Json(json!({ "ok": true, "result": outcome })),
                )
                    .into_response(),
                Ok(Ok(_)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "error": "unexpected schedule response" })),
                )
                    .into_response(),
                Ok(Err(err)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "error": err.message })),
                )
                    .into_response(),
                Err(err) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": err.to_string() })),
                )
                    .into_response(),
            }
        }
        other => (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": format!("unsupported schedule action '{other}'"),
            })),
        )
            .into_response(),
    }
}

pub(crate) async fn handle_automation_control(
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
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "ok": false,
                "error": "AUTOMATION_MACHINE_MISMATCH",
            })),
        )
            .into_response();
    }
    let Some(ws_str) = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "workspaceId is required",
            })),
        )
            .into_response();
    };
    let requester_sid = payload
        .get("requesterSessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|s| SessionId(s.to_string()));
    let Some(command_val) = payload.get("command") else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "command is required",
            })),
        )
            .into_response();
    };
    let caller = local_host_caller(&st);
    let workspace_id = WorkspaceId(ws_str.to_string());
    match crate::mcp_http::dispatch_automation_command(
        Arc::clone(&st.service),
        caller,
        &workspace_id,
        requester_sid.as_ref(),
        command_val,
    )
    .await
    {
        Ok(result) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "result": result,
            })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::OK,
            Json(json!({
                "ok": false,
                "error": err.message,
            })),
        )
            .into_response(),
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
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "ok": false,
                "error": "WORKSPACE_BUNDLE_MACHINE_MISMATCH",
            })),
        )
            .into_response();
    }
    let Some(ws_str) = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "workspaceId is required",
            })),
        )
            .into_response();
    };
    let operation = payload
        .get("operation")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let Some(bundle_port) = st.service.workspace_bundle() else {
        return (
            StatusCode::OK,
            Json(json!({
                "ok": false,
                "error": "workspace bundle service unavailable",
            })),
        )
            .into_response();
    };
    let workspace_id = WorkspaceId(ws_str.to_string());

    match operation {
        "export" => {
            let Some(out_str) = payload
                .get("out")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "ok": false, "error": "out path is required" })),
                )
                    .into_response();
            };
            let out_path = PathBuf::from(out_str);
            let res = tokio::task::spawn_blocking(move || {
                bundle_port.export_bundle(&workspace_id, &out_path)
            })
            .await;
            match res {
                Ok(Ok(summary)) => (
                    StatusCode::OK,
                    Json(json!({
                        "ok": true,
                        "result": summary,
                    })),
                )
                    .into_response(),
                Ok(Err(err)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "error": err.message })),
                )
                    .into_response(),
                Err(err) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": err.to_string() })),
                )
                    .into_response(),
            }
        }
        "import" => {
            let Some(file_str) = payload
                .get("file")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "ok": false, "error": "file path is required" })),
                )
                    .into_response();
            };
            let dry_run = payload
                .get("dryRun")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let file_path = PathBuf::from(file_str);
            let res = tokio::task::spawn_blocking(move || {
                bundle_port.import_bundle(&workspace_id, &file_path, dry_run)
            })
            .await;
            match res {
                Ok(Ok(outcome)) => (
                    StatusCode::OK,
                    Json(json!({
                        "ok": true,
                        "result": outcome,
                    })),
                )
                    .into_response(),
                Ok(Err(err)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "error": err.message })),
                )
                    .into_response(),
                Err(err) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": err.to_string() })),
                )
                    .into_response(),
            }
        }
        other => (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": format!("unsupported workspace-bundle operation '{other}'"),
            })),
        )
            .into_response(),
    }
}
