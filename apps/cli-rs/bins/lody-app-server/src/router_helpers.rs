use crate::queue::{OutboundEnqueueError, OutboundMessageSpec, OutboundQueue};
use lody_app_protocol::{
    ClientRole, HybridFrameHeader, RequestId, WIRE_FLAG_CAS_REF, WireFrameKind, WirePriority,
    authorize_ui_client_command, error_codes,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use lody_telemetry::ErrorClass;
use serde_json::Value;
use std::sync::Arc;

pub(crate) fn authorize_app_server_ui_command(
    command: &lody_app_protocol::ClientCommandDto,
) -> PortResult<()> {
    match command {
        lody_app_protocol::ClientCommandDto::E2ee { action, .. }
            if action.trim().eq_ignore_ascii_case("rewrap_kek") =>
        {
            Ok(())
        }
        lody_app_protocol::ClientCommandDto::Extended { namespace, .. }
            if namespace
                .trim()
                .to_ascii_lowercase()
                .starts_with("agentsubsystem") =>
        {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "UiClient is forbidden from invoking agentSubsystem via extended lane",
            ))
        }
        _ => authorize_ui_client_command(command),
    }
}

pub(crate) fn is_priority_p0_command(cmd: &lody_client::ClientCommand) -> bool {
    let action = match cmd {
        lody_client::ClientCommand::Session { action, .. }
        | lody_client::ClientCommand::Automation { action, .. }
        | lody_client::ClientCommand::Extended { action, .. } => action.as_str(),
        _ => return false,
    };
    let lower = action.trim().to_ascii_lowercase();
    lower.contains("cancel")
        || lower.contains("stop")
        || lower.contains("abort")
        || lower.contains("interrupt")
}

pub(crate) fn client_event_matches_filters(
    dto: &lody_app_protocol::ClientEventDto,
    filters: &[String],
) -> bool {
    if filters.is_empty() {
        return true;
    }
    let cat = match &dto.kind {
        lody_app_protocol::ClientEventKindDto::Catalog(_) => Some("catalog"),
        lody_app_protocol::ClientEventKindDto::Session(_) => Some("session"),
        lody_app_protocol::ClientEventKindDto::E2ee(_) => Some("e2ee"),
        lody_app_protocol::ClientEventKindDto::Status(_) => Some("status"),
        lody_app_protocol::ClientEventKindDto::NeedsResync { .. } => None,
    };
    cat.is_none_or(|c| filters.iter().any(|f| f == c))
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn enqueue_doc_frame_parts(
    outbound: &Arc<OutboundQueue>,
    cas: &Arc<crate::cas::CasStore>,
    cas_enabled: bool,
    cas_threshold: usize,
    priority: WirePriority,
    kind: WireFrameKind,
    correlation_id: Option<String>,
    ws_id: &WorkspaceId,
    doc_id: &str,
    bytes: Vec<u8>,
) -> PortResult<Result<(), OutboundEnqueueError>> {
    let byte_len = bytes.len();
    if cas_enabled && byte_len >= cas_threshold {
        let (cas_ref, lease) = cas.write_blob_leased_async(bytes).await?;
        let hdr = HybridFrameHeader {
            correlation_id,
            workspace_id: Some(ws_id.0.clone()),
            stream_key: Some(doc_id.to_string()),
            total_bytes: Some(byte_len as u64),
            priority: Some(priority),
            cas_ref: Some(cas_ref),
            ..HybridFrameHeader::default()
        };
        Ok(outbound.try_enqueue_message(OutboundMessageSpec {
            priority,
            kind,
            base_flags: WIRE_FLAG_CAS_REF,
            stream_id: None,
            header: Some(hdr),
            payload: &[],
            record_in_replay: true,
            cas_lease: Some(lease),
        }))
    } else {
        let hdr = HybridFrameHeader {
            correlation_id,
            workspace_id: Some(ws_id.0.clone()),
            stream_key: Some(doc_id.to_string()),
            total_bytes: Some(byte_len as u64),
            priority: Some(priority),
            ..HybridFrameHeader::default()
        };
        Ok(outbound.try_enqueue_message(OutboundMessageSpec {
            priority,
            kind,
            base_flags: 0,
            stream_id: None,
            header: Some(hdr),
            payload: &bytes,
            record_in_replay: true,
            cas_lease: None,
        }))
    }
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

pub(crate) fn format_scoped_doc_key(
    workspace_id: &str,
    doc_id: &str,
) -> PortResult<(WorkspaceId, String, String)> {
    let ws = workspace_id.trim();
    let doc = doc_id.trim();
    if ws.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "workspaceId must not be empty",
        ));
    }
    if doc.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "docId must not be empty",
        ));
    }
    Ok((
        WorkspaceId(ws.to_string()),
        doc.to_string(),
        format!("ws::{ws}::{doc}"),
    ))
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
