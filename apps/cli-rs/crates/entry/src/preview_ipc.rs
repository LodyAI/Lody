use crate::ipc::{ServerState, session_control_ok};
use axum::http::HeaderMap;
use axum::response::Response;
use lody_app::{
    AppCommand, AppQuery, AppResponse, PreviewCandidateRecord, SessionId, VerifiedPrincipal,
    WorkspaceId,
};
use lody_wire::{
    SessionPreviewCandidateReportResponse, SessionPreviewCandidateWire,
    SessionPreviewConnectionWire, SessionPreviewRevokeResponse, SessionPreviewSourceWire,
    SessionPreviewStatusResponse, SessionPreviewTargetWire,
};
use serde::Serialize;
use serde_json::Value;
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::sync::Arc;
use std::time::Duration;

fn wire_response<T: Serialize>(headers: &HeaderMap, item: &T) -> Response {
    let val = serde_json::to_value(item).unwrap_or(Value::Null);
    session_control_ok(headers, &[val])
}

fn is_loopback_host(host: &str) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    if lower == "localhost" {
        return true;
    }
    let stripped = lower
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&lower);
    stripped
        .parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

fn probe_loopback_tcp(host: &str, port: u16) -> bool {
    let ip: IpAddr = if host.eq_ignore_ascii_case("localhost") {
        IpAddr::from([127, 0, 0, 1])
    } else {
        let stripped = host
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(host);
        match stripped.parse::<IpAddr>() {
            Ok(parsed) => parsed,
            Err(_) => return false,
        }
    };
    let addr = SocketAddr::new(ip, port);
    TcpStream::connect_timeout(&addr, Duration::from_millis(500)).is_ok()
}

fn preview_report_err(headers: &HeaderMap, session_id: String, error: &str) -> Response {
    wire_response(
        headers,
        &SessionPreviewCandidateReportResponse {
            kind: "session/preview-candidate-report_response".to_string(),
            session_id,
            success: false,
            candidate: None,
            code: None,
            error: Some(error.to_string()),
            message: None,
        },
    )
}

pub(crate) async fn handle_preview_candidate_report(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    payload: &Value,
) -> Response {
    let session_id_str = session_id.0.clone();
    let Some(target) = payload.get("target").and_then(Value::as_object) else {
        return preview_report_err(headers, session_id_str, "missing target");
    };
    let protocol = target
        .get("protocol")
        .and_then(Value::as_str)
        .unwrap_or("http")
        .trim()
        .to_string();
    if protocol != "http" && protocol != "https" {
        return preview_report_err(headers, session_id_str, "invalid_protocol");
    }
    let host = target
        .get("host")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if host.is_empty() || !is_loopback_host(&host) {
        return preview_report_err(headers, session_id_str, "host_not_loopback");
    }
    let Some(port) = target
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p >= 1)
    else {
        return preview_report_err(headers, session_id_str, "invalid_port");
    };
    let path = target
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let source_obj = payload.get("source").and_then(Value::as_object);
    let dev_server_type = source_obj
        .and_then(|s| s.get("devServerType"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let command = source_obj
        .and_then(|s| s.get("command"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let cwd = source_obj
        .and_then(|s| s.get("cwd"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let pid = source_obj
        .and_then(|s| s.get("pid"))
        .and_then(Value::as_u64)
        .and_then(|p| u32::try_from(p).ok());

    let host_probe = host.clone();
    let reachable = tokio::task::spawn_blocking(move || probe_loopback_tcp(&host_probe, port))
        .await
        .unwrap_or(false);
    let status_str = if reachable { "ready" } else { "unreachable" };

    let now_ms = st.service.clock().now_epoch_ms().as_u64();
    let candidate_id = format!("cand-{now_ms}-{port}");
    let record = PreviewCandidateRecord {
        session_id: session_id.clone(),
        protocol: protocol.clone(),
        host: host.clone(),
        port,
        path: path.clone(),
        dev_server_type: dev_server_type.clone(),
        command: command.clone(),
        cwd: cwd.clone(),
        pid,
        reported_at_ms: now_ms as i64,
    };

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let cmd = AppCommand::ReportPreviewCandidate {
        workspace_id,
        candidate: record,
    };
    let exec_res = tokio::task::spawn_blocking(move || service.execute(&caller_owned, cmd)).await;
    if let Ok(Err(err)) = exec_res {
        return session_control_ok(
            headers,
            &[crate::error_map::session_control_err_envelope(
                "session/preview-candidate-report_response",
                &session_id_str,
                &err,
            )],
        );
    }

    let source_wire = source_obj.and_then(|src| {
        let tool_name = src
            .get("toolName")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let pid_opt = pid.filter(|&p| p > 0);
        if tool_name.is_none()
            && dev_server_type.is_none()
            && command.is_none()
            && cwd.is_none()
            && pid_opt.is_none()
        {
            None
        } else {
            Some(SessionPreviewSourceWire {
                tool_name,
                dev_server_type,
                command,
                cwd,
                pid: pid_opt,
            })
        }
    });

    wire_response(
        headers,
        &SessionPreviewCandidateReportResponse {
            kind: "session/preview-candidate-report_response".to_string(),
            session_id: session_id_str,
            success: true,
            candidate: Some(SessionPreviewCandidateWire {
                status: status_str.to_string(),
                candidate_id: Some(candidate_id),
                target: Some(SessionPreviewTargetWire {
                    protocol,
                    host,
                    port,
                    path,
                }),
                source: source_wire,
            }),
            code: None,
            error: None,
            message: None,
        },
    )
}

pub(crate) async fn handle_preview_status(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    session_id: SessionId,
) -> Response {
    let session_id_str = session_id.0.clone();
    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let q = AppQuery::ListPreviewCandidates { workspace_id };
    let res = tokio::task::spawn_blocking(move || service.query(&caller_owned, q)).await;
    let found = match res {
        Ok(Ok(AppResponse::PreviewCandidatesListed { candidates })) => {
            candidates.into_iter().find(|c| c.session_id == session_id)
        }
        _ => None,
    };
    let connection = found.map(|cand| {
        let proto = if cand.protocol.trim().is_empty() {
            "http".to_string()
        } else {
            cand.protocol
        };
        SessionPreviewConnectionWire {
            status: "closed".to_string(),
            endpoint_id: None,
            public_url: None,
            closed_reason: None,
            target: Some(SessionPreviewTargetWire {
                protocol: proto,
                host: cand.host,
                port: cand.port,
                path: cand.path,
            }),
            approved_by_user_id: None,
        }
    });
    wire_response(
        headers,
        &SessionPreviewStatusResponse {
            kind: "session/preview-status_response".to_string(),
            session_id: session_id_str,
            success: true,
            expires_at: None,
            connection,
            error: None,
            message: None,
        },
    )
}

pub(crate) async fn handle_preview_revoke(
    headers: &HeaderMap,
    session_id: SessionId,
) -> Response {
    wire_response(
        headers,
        &SessionPreviewRevokeResponse {
            kind: "session/preview-revoke_response".to_string(),
            session_id: session_id.0,
            success: true,
            expires_at: None,
            connection: Some(SessionPreviewConnectionWire {
                status: "closed".to_string(),
                endpoint_id: None,
                public_url: None,
                closed_reason: Some("revoked".to_string()),
                target: None,
                approved_by_user_id: None,
            }),
            error: None,
            message: None,
        },
    )
}
