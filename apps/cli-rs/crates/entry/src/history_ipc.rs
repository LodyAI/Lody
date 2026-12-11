use crate::ipc::{
    NdjsonChannelStream, ServerState, format_history_json, send_ndjson_response_frame,
    session_control_err, session_control_ok, wants_ndjson,
};
use axum::body::Body;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use lody_app::{
    AppQuery, AppResponse, ErrorCode, PortError, PortErrorKind, SessionId, VerifiedPrincipal,
    WorkspaceId,
};
use lody_wire::{
    SessionHistoryReadResponse, SessionHistorySubscriptionResponse, SessionHistoryWriteResponse,
};
use serde_json::{Value, json};
use std::io;
use std::sync::Arc;
use tokio::sync::mpsc;

fn wire_value<T: serde::Serialize>(dto: &T) -> Value {
    serde_json::to_value(dto).unwrap_or(Value::Null)
}

fn blocking_join_err(op: &str, err: tokio::task::JoinError) -> String {
    PortError::from_source(PortErrorKind::Internal, format!("{op}: {err}"), err).to_string()
}

pub(crate) async fn execute_history_read_value(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    query_obj: Value,
) -> Result<Value, String> {
    let session_id_str = session_id.0.clone();
    if let Some(rpc) = st.service.session_history_rpc() {
        let ws_rpc = workspace_id.clone();
        let sid_rpc = session_id.clone();
        let query_rpc = query_obj.clone();
        let res = match tokio::task::spawn_blocking(move || {
            rpc.read_history(&ws_rpc, &sid_rpc, &query_rpc)
        })
        .await
        {
            Ok(res) => res,
            Err(err) => return Err(blocking_join_err("history_read", err)),
        };
        match res {
            Ok(out) => {
                return Ok(wire_value(&SessionHistoryReadResponse {
                    kind: "session/history-read_response".to_string(),
                    session_id: session_id_str,
                    success: true,
                    result: Some(out.result),
                    history_revision: Some(out.history_revision),
                    history_count: Some(out.history_count as u64),
                    history_change: out.history_change,
                    page_turns: out.page_turns,
                    code: None,
                    error: None,
                }));
            }
            Err(err) => {
                if err.kind != lody_app::PortErrorKind::NotFound {
                    return Ok(crate::error_map::session_control_err_envelope(
                        "session/history-read_response",
                        &session_id_str,
                        &err,
                    ));
                }
            }
        }
    }

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let q = AppQuery::GetSessionHistory {
        workspace_id,
        session_id,
    };
    let res = match tokio::task::spawn_blocking(move || service.query(&caller_owned, q)).await {
        Ok(res) => res,
        Err(err) => return Err(blocking_join_err("history_query", err)),
    };
    match res {
        Ok(AppResponse::SessionHistory { turns }) => {
            if turns.is_empty() && st.service.session_history_rpc().is_some() {
                return Ok(wire_value(&SessionHistoryReadResponse {
                    kind: "session/history-read_response".to_string(),
                    session_id: session_id_str.clone(),
                    success: false,
                    result: None,
                    history_revision: None,
                    history_count: None,
                    history_change: None,
                    page_turns: None,
                    code: Some(ErrorCode::SessionNotFound),
                    error: Some(format!("session '{session_id_str}' not found")),
                }));
            }
            let hist = format_history_json(&session_id_str, &turns);
            let entries = hist
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let count = entries.len();
            let query_kind = query_obj
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("readAll");
            let result_val = match query_kind {
                "count" => {
                    if query_obj
                        .get("withCheckpoint")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                    {
                        json!({ "count": count, "checkpoint": format!("rev:{count}") })
                    } else {
                        Value::from(count)
                    }
                }
                "readAt" => {
                    let pos = query_obj
                        .get("position")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as usize;
                    entries.get(pos).cloned().unwrap_or(Value::Null)
                }
                "readRange" => {
                    let from = query_obj.get("from").and_then(Value::as_u64).unwrap_or(0) as usize;
                    let to = query_obj
                        .get("to")
                        .and_then(Value::as_u64)
                        .unwrap_or(count as u64) as usize;
                    Value::Array(
                        entries
                            .iter()
                            .skip(from)
                            .take(to.saturating_sub(from))
                            .cloned()
                            .collect(),
                    )
                }
                "readTurn" => {
                    let target_id = query_obj
                        .get("turnId")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    entries
                        .iter()
                        .find(|e| e.get("id").and_then(Value::as_str) == Some(target_id))
                        .cloned()
                        .unwrap_or(Value::Null)
                }
                "readTurnOutput" => {
                    let target_user = query_obj
                        .get("userTurnId")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let target_asst = format!("assistant:{target_user}");
                    entries
                        .iter()
                        .find(|e| {
                            e.get("userTurnId").and_then(Value::as_str) == Some(target_user)
                                || e.get("id").and_then(Value::as_str) == Some(target_asst.as_str())
                        })
                        .cloned()
                        .unwrap_or(Value::Null)
                }
                _ => Value::Array(entries),
            };
            Ok(wire_value(&SessionHistoryReadResponse {
                kind: "session/history-read_response".to_string(),
                session_id: session_id_str,
                success: true,
                result: Some(result_val),
                history_revision: Some(count as u64),
                history_count: Some(count as u64),
                history_change: None,
                page_turns: None,
                code: None,
                error: None,
            }))
        }
        Ok(_) => Ok(wire_value(&SessionHistoryReadResponse {
            kind: "session/history-read_response".to_string(),
            session_id: session_id_str,
            success: false,
            result: None,
            history_revision: None,
            history_count: None,
            history_change: None,
            page_turns: None,
            code: Some(ErrorCode::Internal),
            error: Some("unexpected query response".to_string()),
        })),
        Err(e) => {
            crate::error_map::log_if_server_error(&e);
            Ok(wire_value(&SessionHistoryReadResponse {
                kind: "session/history-read_response".to_string(),
                session_id: session_id_str,
                success: false,
                result: None,
                history_revision: None,
                history_count: None,
                history_change: None,
                page_turns: None,
                code: Some(e.code()),
                error: Some(e.message().to_string()),
            }))
        }
    }
}

pub(crate) async fn execute_history_write_value(
    st: &Arc<ServerState>,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    operation: String,
    payload: Value,
) -> Result<Value, String> {
    let session_id_str = session_id.0.clone();
    let Some(rpc) = st.service.session_history_rpc() else {
        return Ok(wire_value(&SessionHistoryWriteResponse {
            kind: "session/history-write_response".to_string(),
            session_id: session_id_str,
            operation,
            success: false,
            result: None,
            history_revision: None,
            history_count: None,
            history_change: None,
            code: Some(ErrorCode::CapabilityUnavailable),
            error: Some("session history write unavailable".to_string()),
        }));
    };
    let op_owned = operation.clone();
    let res = match tokio::task::spawn_blocking(move || {
        rpc.write_history(&workspace_id, &session_id, &op_owned, &payload)
    })
    .await
    {
        Ok(res) => res,
        Err(err) => return Err(blocking_join_err("history_write", err)),
    };
    match res {
        Ok(out) => Ok(wire_value(&SessionHistoryWriteResponse {
            kind: "session/history-write_response".to_string(),
            session_id: session_id_str,
            operation: out.operation,
            success: true,
            result: out.result,
            history_revision: Some(out.history_revision),
            history_count: Some(out.history_count as u64),
            history_change: Some(out.history_change),
            code: None,
            error: None,
        })),
        Err(err) => {
            crate::error_map::log_if_server_error(&err);
            Ok(wire_value(&SessionHistoryWriteResponse {
                kind: "session/history-write_response".to_string(),
                session_id: session_id_str,
                operation,
                success: false,
                result: None,
                history_revision: None,
                history_count: None,
                history_change: None,
                code: Some(err.code()),
                error: Some(err.message().to_string()),
            }))
        }
    }
}

pub(crate) async fn handle_session_history_read(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let query_obj = payload
        .get("query")
        .cloned()
        .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
    match execute_history_read_value(st, caller, workspace_id, session_id, query_obj).await {
        Ok(resp) => session_control_ok(headers, &[resp]),
        Err(e) => session_control_err(headers, &e),
    }
}

pub(crate) async fn handle_session_history_write(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let operation = payload
        .get("operation")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if operation.is_empty() {
        return session_control_err(headers, "missing operation");
    }
    let write_payload = payload
        .get("payload")
        .cloned()
        .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
    match execute_history_write_value(st, workspace_id, session_id, operation, write_payload).await
    {
        Ok(resp) => session_control_ok(headers, &[resp]),
        Err(e) => session_control_err(headers, &e),
    }
}

pub(crate) async fn handle_session_history_subscription(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let Some(sub_obj) = payload.get("subscription").and_then(Value::as_object) else {
        return session_control_err(headers, "missing subscription");
    };
    let action = sub_obj.get("action").and_then(Value::as_str).unwrap_or("");
    let sub_id = sub_obj
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if sub_id.is_empty() {
        return session_control_err(headers, "missing subscription.id");
    }
    let Some(rpc) = st.service.session_history_rpc() else {
        return session_control_err(headers, "session history subscription unavailable");
    };
    let session_id_str = session_id.0.clone();

    match action {
        "open" => {
            if wants_ndjson(headers) {
                let (tx, rx) = mpsc::unbounded_channel::<Result<String, io::Error>>();
                let tx_sink = Arc::new(std::sync::Mutex::new(Some(tx)));
                let tx_for_cb = Arc::clone(&tx_sink);
                let sink = Arc::new(move |frame: Value| {
                    let is_closed = frame.get("event").and_then(Value::as_str) == Some("closed");
                    let mut guard = tx_for_cb.lock().expect("sub tx lock");
                    if let Some(sender) = guard.as_ref() {
                        send_ndjson_response_frame(sender, &frame);
                        if is_closed {
                            lody_telemetry::ResultObserveExt::log_trace_if_err(
                                sender.send(Ok("{\"kind\":\"complete\"}\n".to_string())),
                                "history_ipc.send_complete",
                            );
                        }
                    }
                    if is_closed {
                        *guard = None;
                    }
                });

                let rpc_open = Arc::clone(&rpc);
                let ws_open = workspace_id.clone();
                let sid_open = session_id.clone();
                let sub_id_open = sub_id.clone();
                let open_res = tokio::task::spawn_blocking(move || {
                    rpc_open.open_subscription(&ws_open, &sid_open, &sub_id_open, sink)
                })
                .await;
                if let Err(err) = open_res {
                    return session_control_err(headers, &err.to_string());
                }
                if let Ok(Err(err)) = open_res {
                    return session_control_err(headers, &err.to_string());
                }

                let shutdown = st.shutdown.clone();
                let rpc_shutdown = Arc::clone(&rpc);
                let sid_shutdown = session_id.clone();
                let sub_id_shutdown = sub_id.clone();
                drop(st.task_tracker.spawn(async move {
                    shutdown.cancelled().await;
                    lody_telemetry::ResultObserveExt::log_debug_if_err(
                        rpc_shutdown.close_subscription(&sid_shutdown, &sub_id_shutdown),
                        "history_ipc.close_sub_on_shutdown",
                    );
                }));

                (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, "application/x-ndjson"),
                        (header::CACHE_CONTROL, "no-store"),
                    ],
                    Body::from_stream(NdjsonChannelStream { rx }),
                )
                    .into_response()
            } else {
                let frames = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
                let frames_cb = Arc::clone(&frames);
                let sink = Arc::new(move |frame: Value| {
                    frames_cb.lock().expect("sub frames lock").push(frame);
                });
                let rpc_open = Arc::clone(&rpc);
                let sid_close = session_id.clone();
                let sub_id_open = sub_id.clone();
                let sub_id_close = sub_id.clone();
                let res = tokio::task::spawn_blocking(move || {
                    rpc_open.open_subscription(&workspace_id, &session_id, &sub_id_open, sink)?;
                    lody_telemetry::ResultObserveExt::log_debug_if_err(
                        rpc_open.close_subscription(&sid_close, &sub_id_close),
                        "history_ipc.close_sub_after_open",
                    );
                    Ok::<(), lody_app::PortError>(())
                })
                .await;
                match res {
                    Ok(Ok(())) => {
                        let out = std::mem::take(&mut *frames.lock().expect("sub frames lock"));
                        session_control_ok(headers, &out)
                    }
                    Ok(Err(e)) => session_control_err(headers, &e.to_string()),
                    Err(e) => session_control_err(headers, &e.to_string()),
                }
            }
        }
        "close" => {
            let sid_close = session_id.clone();
            let sub_id_close = sub_id.clone();
            let res = tokio::task::spawn_blocking(move || {
                rpc.close_subscription(&sid_close, &sub_id_close)
            })
            .await;
            match res {
                Ok(Ok(_)) => session_control_ok(
                    headers,
                    &[wire_value(&SessionHistorySubscriptionResponse {
                        kind: "session/history-subscription_response".to_string(),
                        session_id: session_id_str,
                        subscription_id: sub_id,
                        event: "closed".to_string(),
                        publication: None,
                        error: None,
                    })],
                ),
                Ok(Err(e)) => session_control_err(headers, &e.to_string()),
                Err(e) => session_control_err(headers, &e.to_string()),
            }
        }
        other => session_control_err(
            headers,
            &format!("unsupported session/history-subscription action '{other}'"),
        ),
    }
}
