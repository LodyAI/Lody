use crate::ipc::{
    NdjsonChannelStream, ServerState, format_history_json, send_ndjson_response_frame,
    session_control_err, session_control_ok, wants_ndjson,
};
use axum::body::Body;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use lody_app::{AppQuery, AppResponse, SessionId, VerifiedPrincipal, WorkspaceId};
use serde_json::{Value, json};
use std::io;
use std::sync::Arc;
use tokio::sync::mpsc;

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
        let res = tokio::task::spawn_blocking(move || rpc.read_history(&ws_rpc, &sid_rpc, &query_rpc))
            .await
            .map_err(|e| e.to_string())?;
        if let Ok(out) = res {
            let mut resp = serde_json::Map::new();
            resp.insert("type".to_string(), json!("session/history-read_response"));
            resp.insert("sessionId".to_string(), json!(session_id_str));
            resp.insert("success".to_string(), json!(true));
            resp.insert("result".to_string(), out.result);
            resp.insert("historyRevision".to_string(), json!(out.history_revision));
            resp.insert("historyCount".to_string(), json!(out.history_count));
            if let Some(ch) = out.history_change {
                resp.insert("historyChange".to_string(), ch);
            }
            if let Some(pt) = out.page_turns {
                resp.insert("pageTurns".to_string(), Value::Array(pt));
            }
            return Ok(Value::Object(resp));
        }
        let err = res.unwrap_err();
        if err.kind != lody_app::PortErrorKind::NotFound {
            return Ok(crate::error_map::session_control_err_envelope(
                "session/history-read_response",
                &session_id_str,
                &err,
            ));
        }
    }

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let q = AppQuery::GetSessionHistory {
        workspace_id,
        session_id,
    };
    let res = tokio::task::spawn_blocking(move || service.query(&caller_owned, q))
        .await
        .map_err(|e| e.to_string())?;
    match res {
        Ok(AppResponse::SessionHistory { turns }) => {
            if turns.is_empty() && st.service.session_history_rpc().is_some() {
                return Ok(json!({
                    "type": "session/history-read_response",
                    "sessionId": session_id_str,
                    "success": false,
                    "error": format!("session '{session_id_str}' not found"),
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
                        json!(count)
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
            Ok(json!({
                "type": "session/history-read_response",
                "sessionId": session_id_str,
                "success": true,
                "result": result_val,
                "historyRevision": count,
                "historyCount": count,
            }))
        }
        Ok(_) => Ok(json!({
            "type": "session/history-read_response",
            "sessionId": session_id_str,
            "success": false,
            "error": "unexpected query response",
        })),
        Err(e) => Ok(json!({
            "type": "session/history-read_response",
            "sessionId": session_id_str,
            "success": false,
            "error": e.to_string(),
        })),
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
        return Ok(json!({
            "type": "session/history-write_response",
            "sessionId": session_id_str,
            "operation": operation,
            "success": false,
            "error": "session history write unavailable",
        }));
    };
    let op_owned = operation.clone();
    let res = tokio::task::spawn_blocking(move || {
        rpc.write_history(&workspace_id, &session_id, &op_owned, &payload)
    })
    .await
    .map_err(|e| e.to_string())?;
    match res {
        Ok(out) => {
            let mut resp = serde_json::Map::new();
            resp.insert("type".to_string(), json!("session/history-write_response"));
            resp.insert("sessionId".to_string(), json!(session_id_str));
            resp.insert("operation".to_string(), json!(out.operation));
            resp.insert("success".to_string(), json!(true));
            if let Some(r) = out.result {
                resp.insert("result".to_string(), r);
            }
            resp.insert("historyRevision".to_string(), json!(out.history_revision));
            resp.insert("historyCount".to_string(), json!(out.history_count));
            resp.insert("historyChange".to_string(), out.history_change);
            Ok(Value::Object(resp))
        }
        Err(err) => {
            crate::error_map::log_if_server_error(&err);
            Ok(json!({
                "type": "session/history-write_response",
                "sessionId": session_id_str,
                "operation": operation,
                "success": false,
                "code": err.code,
                "error": err.message,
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
    let query_obj = payload.get("query").cloned().unwrap_or_else(|| json!({}));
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
    let write_payload = payload.get("payload").cloned().unwrap_or_else(|| json!({}));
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

                let shutdown = Arc::clone(&st.shutdown);
                let rpc_shutdown = Arc::clone(&rpc);
                let sid_shutdown = session_id.clone();
                let sub_id_shutdown = sub_id.clone();
                tokio::spawn(async move {
                    shutdown.notified().await;
                    lody_telemetry::ResultObserveExt::log_debug_if_err(
                        rpc_shutdown.close_subscription(&sid_shutdown, &sub_id_shutdown),
                        "history_ipc.close_sub_on_shutdown",
                    );
                });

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
                    &[json!({
                        "type": "session/history-subscription_response",
                        "sessionId": session_id_str,
                        "subscriptionId": sub_id,
                        "event": "closed",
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
