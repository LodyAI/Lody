use crate::queue::{OutboundEnqueueError, OutboundQueue};
use lody_app_protocol::next::DesktopNextAction;
use lody_app_protocol::{
    ClientCommandDto, ClientRole, RequestId, authorize_ui_client_command, error_codes,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use lody_telemetry::ErrorClass;
use serde_json::Value;
use std::sync::Arc;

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
