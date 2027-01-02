#[cfg(feature = "desktop-next")]
use crate::queue::OutboundMessageSpec;
use crate::queue::{OutboundEnqueueError, OutboundQueue};
use lody_app_protocol::next::DesktopNextAction;
#[cfg(feature = "desktop-next")]
use lody_app_protocol::next::{Error as NextError, Notice};
use lody_app_protocol::{
    ClientCommandDto, ClientRole, RequestId, authorize_ui_client_command, error_codes,
};
#[cfg(feature = "desktop-next")]
use lody_app_protocol::{
    JSONRPC_VERSION, JsonRpcNotification, METHOD_SCOPE_INVALIDATED, METHOD_VIEW_CHANGED,
    WireFrameKind, WirePriority,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
#[cfg(feature = "desktop-next")]
use lody_ports::{UserId, WorkspaceId};
use lody_telemetry::ErrorClass;
use serde_json::Value;
#[cfg(feature = "desktop-next")]
use serde_json::json;
use std::sync::Arc;

#[cfg(feature = "desktop-next")]
#[path = "router_helpers_next.rs"]
pub(crate) mod next_commands;

#[cfg(feature = "desktop-next")]
#[path = "router_helpers_workspace/mod.rs"]
pub(crate) mod workspace_commands;

#[cfg(feature = "desktop-next")]
#[path = "router_helpers_cloud.rs"]
pub(crate) mod cloud_commands;

#[cfg(feature = "desktop-next")]
#[path = "router_helpers_cloud_attach.rs"]
pub(crate) mod cloud_attach;

#[cfg(feature = "desktop-next")]
#[path = "router_helpers_session.rs"]
pub(crate) mod session_commands;

#[cfg(feature = "desktop-next")]
#[path = "router_helpers_ext.rs"]
pub(crate) mod ext_commands;

#[cfg(feature = "desktop-next")]
pub(crate) type CanonicalNextSink = Arc<dyn Fn(Notice) + Send + Sync>;

#[cfg(feature = "desktop-next")]
pub(crate) fn canonical_next_sink(outbound: Arc<OutboundQueue>) -> CanonicalNextSink {
    Arc::new(move |notice: Notice| {
        let (method, params, emergency) = match notice {
            Notice::Changed(changed) => (
                METHOD_VIEW_CHANGED,
                serde_json::to_value(changed).ok(),
                false,
            ),
            Notice::Invalidated(inv) => (
                METHOD_SCOPE_INVALIDATED,
                serde_json::to_value(inv).ok(),
                true,
            ),
            Notice::Ack(_) => return,
        };
        let note = JsonRpcNotification::new(method, params);
        if emergency {
            outbound.enqueue_p0_notification(&note);
            return;
        }
        if let Ok(bytes) = serde_json::to_vec(&json!({
            "jsonrpc": JSONRPC_VERSION,
            "method": note.method,
            "params": note.params,
        })) {
            drop(outbound.try_enqueue_message(OutboundMessageSpec {
                priority: WirePriority::P1,
                kind: WireFrameKind::RpcJson,
                base_flags: 0,
                stream_id: None,
                header: None,
                payload: &bytes,
                record_in_replay: true,
                cas_lease: None,
            }));
        }
    })
}

#[cfg(feature = "desktop-next")]
pub(crate) fn resolve_workspace_user_id(
    dir: &std::path::Path,
    machine: &str,
    ws: &WorkspaceId,
) -> Result<UserId, NextError> {
    if let Some((default_ws, user)) = lody_entry::default_session_scope(dir, machine)
        && &default_ws == ws
    {
        return Ok(user);
    }
    let catalog_bytes =
        std::fs::read(dir.join("workspace-catalog.json")).map_err(|_| NextError::Unauthorized)?;
    let catalog: Value =
        serde_json::from_slice(&catalog_bytes).map_err(|_| NextError::Unauthorized)?;
    let entry = catalog
        .get("workspaces")
        .and_then(Value::as_array)
        .and_then(|rows| {
            rows.iter()
                .find(|r| r.get("workspaceId").and_then(Value::as_str) == Some(ws.0.as_str()))
        })
        .ok_or(NextError::Unauthorized)?;
    if entry
        .get("state")
        .and_then(Value::as_str)
        .is_some_and(|s| s != "active")
    {
        return Err(NextError::Unauthorized);
    }
    let bytes =
        std::fs::read(dir.join("local-identity.json")).map_err(|_| NextError::Unauthorized)?;
    let doc: Value = serde_json::from_slice(&bytes).map_err(|_| NextError::Unauthorized)?;
    let id = lody_ports::local_identity_user_id(&doc).ok_or(NextError::Unauthorized)?;
    if let Some(owner_id) = entry
        .pointer("/accessSnapshot/ownerUserId")
        .and_then(Value::as_str)
        && owner_id != id
    {
        return Err(NextError::Unauthorized);
    }
    Ok(UserId(id.to_owned()))
}

#[cfg(feature = "desktop-next")]
pub(crate) fn next_error_data(err: NextError, key: Option<Value>) -> Value {
    let mut data = serde_json::Map::new();
    data.insert("code".to_owned(), Value::String(err.wire_code().to_owned()));
    data.insert("retryable".to_owned(), Value::Bool(err.is_retryable()));
    if let Some(k) = key {
        data.insert("key".to_owned(), k);
    }
    Value::Object(data)
}

#[cfg(feature = "desktop-next")]
pub(crate) fn validate_workspace_id(ws: &WorkspaceId) -> Result<(), NextError> {
    if ws.0.trim().is_empty() || ws.0.len() > 256 || ws.0.chars().any(char::is_control) {
        return Err(NextError::InvalidRequest);
    }
    Ok(())
}

#[cfg(feature = "desktop-next")]
pub(crate) fn normalize_attachment_stage_params(
    mut params: Value,
) -> Result<(WorkspaceId, Value), NextError> {
    lody_app_protocol::next::check_size(&params, lody_app_protocol::next::MESSAGE_BYTES + 1024)?;
    let object = params.as_object_mut().ok_or(NextError::InvalidRequest)?;
    if object.contains_key("action") {
        return Err(NextError::InvalidRequest);
    }
    let ws: WorkspaceId = serde_json::from_value(
        object
            .remove("workspaceId")
            .ok_or(NextError::InvalidRequest)?,
    )
    .map_err(|_| NextError::InvalidRequest)?;
    validate_workspace_id(&ws)?;
    let op = object
        .remove("op")
        .and_then(|v| v.as_str().map(str::to_owned))
        .ok_or(NextError::InvalidRequest)?;
    if !matches!(
        op.as_str(),
        "begin" | "chunk" | "status" | "list" | "original"
    ) {
        return Err(NextError::InvalidRequest);
    }
    object.insert("action".to_owned(), Value::String(op));
    Ok((ws, params))
}

#[cfg(feature = "desktop-next")]
pub(crate) fn merge_around_roost_pages(
    older: lody_client::desktop_workspace::NextRoostPage,
    newer: Option<lody_client::desktop_workspace::NextRoostPage>,
) -> Result<
    (
        lody_client::desktop_workspace::NextRoostPage,
        Option<String>,
    ),
    NextError,
> {
    let (mut entries, rev, more_older, mut partial) =
        (older.entries, older.revision, older.more, older.partial);
    let mut after_cont = None;
    if let Some(newer) = newer {
        if newer.revision != rev {
            return Err(NextError::Stale);
        }
        partial |= newer.partial;
        if newer.more {
            after_cont = newer.continuation;
        }
        entries.splice(0..0, newer.entries.into_iter().rev());
    }
    Ok((
        lody_client::desktop_workspace::NextRoostPage {
            scanned: entries.len(),
            entries,
            more: more_older,
            continuation: older.continuation,
            partial,
            revision: rev,
        },
        after_cont,
    ))
}

#[cfg(feature = "desktop-next")]
pub(crate) fn optional_anchor_key(
    res: PortResult<String>,
    map_err: fn(PortError) -> NextError,
) -> Result<Option<String>, NextError> {
    match res {
        Ok(k) => Ok(Some(k)),
        Err(e) if e.kind == PortErrorKind::NotFound => Ok(None),
        Err(e) => Err(map_err(e)),
    }
}

#[cfg(feature = "desktop-next")]
pub(crate) fn loro_facts_request(
    limit: usize,
) -> lody_client::desktop_workspace::NextLoroHistoryRequest {
    lody_client::desktop_workspace::NextLoroHistoryRequest {
        start: None,
        end: None,
        limit: limit as u64,
        expected_room_tx_id: None,
    }
}

#[cfg(feature = "desktop-next")]
pub(crate) fn next_key_json<T: serde::Serialize>(value: &T) -> Option<Value> {
    serde_json::to_value(value).ok()
}

#[cfg(feature = "desktop-next")]
pub(crate) mod next_wire {
    use lody_app_protocol::next::{Error, MESSAGE_BYTES, check_size};
    pub(crate) use lody_app_protocol::next_error_map::{
        DomainConflictPolicy, OpAccess, format_cause_chain, map_port_error_code,
    };
    use lody_ports::PortError;
    use serde::{Serialize, de::DeserializeOwned};
    use serde_json::Value;

    #[derive(Clone, Debug)]
    pub(crate) struct NextRequestLogContext {
        pub(crate) method: String,
        pub(crate) req_id: String,
    }

    tokio::task_local! {
        static NEXT_LOG_CTX: NextRequestLogContext;
    }

    pub(crate) async fn scope_next_request_log_context<F: std::future::Future>(
        method: &str,
        req_id: &str,
        fut: F,
    ) -> F::Output {
        NEXT_LOG_CTX
            .scope(
                NextRequestLogContext {
                    method: method.to_owned(),
                    req_id: req_id.to_owned(),
                },
                fut,
            )
            .await
    }

    pub(crate) fn port_op(
        op: &'static str,
        access: OpAccess,
        policy: DomainConflictPolicy,
        e: PortError,
    ) -> Error {
        let (code, disp, retry_after_ms) = (e.code(), e.disposition(), e.retry_after_ms());
        let mapped = map_port_error_code(code, disp, access, policy);
        let (method, req_id) = NEXT_LOG_CTX
            .try_with(|c| (c.method.clone(), c.req_id.clone()))
            .unwrap_or_default();
        let cause = format_cause_chain(&e);
        if matches!(mapped, Error::Busy | Error::CatchingUp) {
            lody_telemetry::tracing::debug!(
                op, %method, %req_id, ?access, port_code = code.as_str(),
                disposition = ?disp, retry_after_ms, next_code = mapped.wire_code(),
                cause_chain = %cause, "Next port operation deferred"
            );
        } else {
            lody_telemetry::tracing::warn!(
                op, %method, %req_id, ?access, port_code = code.as_str(),
                disposition = ?disp, retry_after_ms, next_code = mapped.wire_code(),
                cause_chain = %cause, "Next port operation failed"
            );
        }
        mapped
    }

    pub(crate) fn parse<T: DeserializeOwned>(v: Value) -> Result<T, Error> {
        serde_json::from_value(v).map_err(|_| Error::InvalidRequest)
    }
    pub(crate) fn wire(v: impl Serialize) -> Result<Value, Error> {
        check_size(&v, MESSAGE_BYTES)?;
        serde_json::to_value(v).map_err(|_| Error::InvalidRequest)
    }
    pub(crate) fn port_read(e: PortError) -> Error {
        port_op(
            "next.read",
            OpAccess::Read,
            DomainConflictPolicy::Default,
            e,
        )
    }
    pub(crate) fn port_write(e: PortError) -> Error {
        port_op(
            "next.write",
            OpAccess::Write,
            DomainConflictPolicy::Default,
            e,
        )
    }
    pub(crate) fn port(e: PortError) -> Error {
        port_write(e)
    }
}

pub(crate) fn authorize_app_server_ui_command(
    command: &ClientCommandDto,
) -> PortResult<Option<DesktopNextAction>> {
    authorize_ui_client_command(command)?;
    let ClientCommandDto::Extended {
        action,
        schema_version,
        ..
    } = command
    else {
        return Ok(None);
    };
    DesktopNextAction::classify(action, *schema_version).map_err(|_| {
        PortError::new(
            PortErrorKind::Forbidden,
            "unsupported Desktop Next action or version",
        )
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_forward_enqueue_err(
    outbound: &Arc<OutboundQueue>,
    clock: &dyn lody_ports::ClockPort,
    diagnostics: &crate::diagnostics::DiagnosticTracker,
    conn_id: &str,
    method: Option<&str>,
    workspace_id: Option<&str>,
    label: &str,
    res: Result<(), OutboundEnqueueError>,
) {
    match res {
        Ok(()) => {}
        Err(OutboundEnqueueError::Busy(busy)) => {
            lody_telemetry::tracing::warn!(
                conn_id = %conn_id,
                role = ClientRole::UiClient.as_str(),
                method = method.unwrap_or(""),
                workspace_id = workspace_id.unwrap_or(""),
                error_class = ErrorClass::Retryable.as_str(),
                error_code = error_codes::BUSY,
                queued_bytes = busy.queued_bytes,
                max_bytes = busy.max_bytes,
                "{label} outbound queue busy"
            );
            diagnostics.record_event(
                clock.now_epoch_ms().as_i64(),
                "outbound_queue",
                "backpressure_busy",
                workspace_id,
                Some(conn_id),
                Some(ErrorClass::Retryable),
                Some(error_codes::BUSY),
                &busy.to_message(),
            );
            outbound.notify_stream_overload(&busy);
        }
        Err(OutboundEnqueueError::PayloadTooLarge(too_large)) => {
            lody_telemetry::tracing::warn!(
                conn_id = %conn_id,
                role = ClientRole::UiClient.as_str(),
                method = method.unwrap_or(""),
                workspace_id = workspace_id.unwrap_or(""),
                error_class = ErrorClass::Actionable.as_str(),
                error_code = error_codes::PAYLOAD_TOO_LARGE,
                payload_bytes = too_large.payload_bytes,
                max_bytes = too_large.max_bytes,
                "{label} exceeded 16 MiB cap"
            );
            diagnostics.record_event(
                clock.now_epoch_ms().as_i64(),
                "outbound_queue",
                "payload_too_large",
                workspace_id,
                Some(conn_id),
                Some(ErrorClass::Actionable),
                Some(error_codes::PAYLOAD_TOO_LARGE),
                &too_large.to_message(),
            );
            outbound.notify_payload_too_large(&too_large);
        }
    }
}

pub(crate) fn format_request_id(id: &RequestId) -> String {
    match id {
        RequestId::Number(n) => n.to_string(),
        RequestId::String(s) => s.clone(),
    }
}

pub(crate) fn elapsed_ms(start_ms: i64, end_ms: i64) -> u64 {
    u64::try_from(end_ms.saturating_sub(start_ms).max(0)).unwrap_or(0)
}

pub(crate) fn extract_workspace_id(params: &Value) -> Option<String> {
    params
        .get("workspaceId")
        .or_else(|| params.get("workspace_id"))
        .or_else(|| {
            params.get("command").and_then(|c| {
                c.get("workspace_id")
                    .or_else(|| c.get("workspaceId"))
                    .or_else(|| {
                        c.get("payload")
                            .and_then(|p| p.get("workspaceId").or_else(|| p.get("workspace_id")))
                    })
            })
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn is_safe_trace_id(raw: &str) -> bool {
    (1..=128).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b':' | b'.'))
}

fn extract_payload_id(payload: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|k| payload.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| is_safe_trace_id(s))
        .map(ToOwned::to_owned)
}

/// Extracts non-secret structural tracing metadata `(op, workspace_id, session_id)` for a
/// `ClientCommand` executed over `client/execute`.
pub(crate) fn extract_client_command_trace_meta(
    cmd: &lody_client::ClientCommand,
) -> (String, Option<String>, Option<String>) {
    match cmd {
        lody_client::ClientCommand::Auth { action, .. } => (format!("auth.{action}"), None, None),
        lody_client::ClientCommand::Workspace {
            action,
            workspace_id,
            ..
        } => (
            format!("workspace.{action}"),
            workspace_id.as_ref().map(|ws| ws.0.clone()),
            None,
        ),
        lody_client::ClientCommand::Session {
            action,
            workspace_id,
            session_id,
            ..
        } => (
            format!("session.{action}"),
            Some(workspace_id.0.clone()),
            session_id.as_ref().map(|sid| sid.0.clone()),
        ),
        lody_client::ClientCommand::History {
            action,
            workspace_id,
            session_id,
            ..
        } => (
            format!("history.{action}"),
            Some(workspace_id.0.clone()),
            Some(session_id.0.clone()),
        ),
        lody_client::ClientCommand::Project {
            action,
            workspace_id,
            ..
        } => (
            format!("project.{action}"),
            Some(workspace_id.0.clone()),
            None,
        ),
        lody_client::ClientCommand::Schedule {
            action,
            workspace_id,
            ..
        } => (
            format!("schedule.{action}"),
            Some(workspace_id.0.clone()),
            None,
        ),
        lody_client::ClientCommand::Automation {
            action,
            workspace_id,
            ..
        } => (
            format!("automation.{action}"),
            Some(workspace_id.0.clone()),
            None,
        ),
        lody_client::ClientCommand::Machine {
            action,
            workspace_id,
            ..
        } => (
            format!("machine.{action}"),
            workspace_id.as_ref().map(|ws| ws.0.clone()),
            None,
        ),
        lody_client::ClientCommand::E2ee {
            workspace_id,
            action,
            payload,
        } => {
            let op = format!("e2ee.{action}");
            let session_id = extract_payload_id(payload, &["sessionId", "session_id"]);
            (op, Some(workspace_id.0.clone()), session_id)
        }
        lody_client::ClientCommand::Extended {
            namespace,
            action,
            payload,
            ..
        } => {
            let op = format!("{namespace}.{action}");
            let ws = extract_payload_id(payload, &["workspaceId", "workspace_id"]);
            let session_id = extract_payload_id(payload, &["sessionId", "session_id", "docId"]);
            (op, ws, session_id)
        }
    }
}
