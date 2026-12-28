use crate::queue::{OutboundEnqueueError, OutboundQueue};
use lody_app_protocol::{ClientRole, RequestId, authorize_ui_client_command, error_codes};
use lody_ports::PortResult;
use lody_telemetry::ErrorClass;
use serde_json::Value;
use std::sync::Arc;

pub(crate) fn authorize_app_server_ui_command(
    command: &lody_app_protocol::ClientCommandDto,
) -> PortResult<()> {
    authorize_ui_client_command(command)
}

pub(crate) fn is_priority_p0_command(cmd: &lody_client::ClientCommand) -> bool {
    let action = match cmd {
        lody_client::ClientCommand::Extended { action, .. } => action.as_str(),
        _ => return false,
    };
    let lower = action.trim().to_ascii_lowercase();
    lower.contains("cancel")
        || lower.contains("stop")
        || lower.contains("abort")
        || lower.contains("interrupt")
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
            params
                .get("command")
                .and_then(|c| c.get("workspace_id").or_else(|| c.get("workspaceId")))
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}
