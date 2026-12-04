use crate::ipc::{ServerState, session_control_ok};
use axum::http::HeaderMap;
use axum::response::Response;
use lody_app::{
    AppCommand, AppQuery, AppResponse, PreviewCandidateRecord, SessionId, VerifiedPrincipal,
    WorkspaceId,
};
use serde_json::{Value, json};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn current_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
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
        return session_control_ok(
            headers,
            &[json!({
                "type": "session/preview-candidate-report_response",
                "sessionId": session_id_str,
                "success": false,
                "error": "missing target",
            })],
        );
    };
    let protocol = target
        .get("protocol")
        .and_then(Value::as_str)
        .unwrap_or("http")
        .trim()
        .to_string();
    if protocol != "http" && protocol != "https" {
        return session_control_ok(
            headers,
            &[json!({
                "type": "session/preview-candidate-report_response",
                "sessionId": session_id_str,
                "success": false,
                "error": "invalid_protocol",
            })],
        );
    }
    let host = target
        .get("host")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if host.is_empty() || !is_loopback_host(&host) {
        return session_control_ok(
            headers,
            &[json!({
                "type": "session/preview-candidate-report_response",
                "sessionId": session_id_str,
                "success": false,
                "error": "host_not_loopback",
            })],
        );
    }
    let Some(port) = target
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p >= 1)
    else {
        return session_control_ok(
            headers,
            &[json!({
                "type": "session/preview-candidate-report_response",
                "sessionId": session_id_str,
                "success": false,
                "error": "invalid_port",
            })],
        );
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
        .and_then(|n| u32::try_from(n).ok());

    let host_for_probe = host.clone();
    let reachable = tokio::task::spawn_blocking(move || probe_loopback_tcp(&host_for_probe, port))
        .await
        .unwrap_or(false);
    let status_str = if reachable { "available" } else { "reported" };
    let now_ms = current_epoch_ms();
    let candidate_id = format!("cand-{}-{port}", session_id_str);

    let record = PreviewCandidateRecord {
        session_id: session_id.clone(),
        host: host.clone(),
        port,
        protocol: protocol.clone(),
        path: path.clone(),
        dev_server_type: dev_server_type.clone(),
        command: command.clone(),
        cwd: cwd.clone(),
        pid,
        reported_at_ms: now_ms,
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
            &[json!({
                "type": "session/preview-candidate-report_response",
                "sessionId": session_id_str,
                "success": false,
                "error": err.to_string(),
            })],
        );
    }

    let mut target_map = serde_json::Map::new();
    target_map.insert("protocol".to_string(), json!(protocol));
    target_map.insert("host".to_string(), json!(host));
    target_map.insert("port".to_string(), json!(port));
    if let Some(p) = path {
        target_map.insert("path".to_string(), json!(p));
    }

    let mut candidate_map = serde_json::Map::new();
    candidate_map.insert("status".to_string(), json!(status_str));
    candidate_map.insert("candidateId".to_string(), json!(candidate_id));
    candidate_map.insert("target".to_string(), Value::Object(target_map));
    if let Some(src) = source_obj {
        let mut clean_src = serde_json::Map::new();
        for key in ["toolName", "devServerType", "command", "cwd"] {
            if let Some(val) = src.get(key).and_then(Value::as_str) {
                clean_src.insert(key.to_string(), json!(val));
            }
        }
        if let Some(p) = pid
            && p > 0
        {
            clean_src.insert("pid".to_string(), json!(p));
        }
        if !clean_src.is_empty() {
            candidate_map.insert("source".to_string(), Value::Object(clean_src));
        }
    }

    session_control_ok(
        headers,
        &[json!({
            "type": "session/preview-candidate-report_response",
            "sessionId": session_id_str,
            "success": true,
            "candidate": Value::Object(candidate_map),
        })],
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
    let mut resp = serde_json::Map::new();
    resp.insert("type".to_string(), json!("session/preview-status_response"));
    resp.insert("sessionId".to_string(), json!(session_id_str));
    resp.insert("success".to_string(), json!(true));
    if let Some(cand) = found {
        let mut target_map = serde_json::Map::new();
        let proto = if cand.protocol.trim().is_empty() {
            "http".to_string()
        } else {
            cand.protocol
        };
        target_map.insert("protocol".to_string(), json!(proto));
        target_map.insert("host".to_string(), json!(cand.host));
        target_map.insert("port".to_string(), json!(cand.port));
        if let Some(p) = cand.path {
            target_map.insert("path".to_string(), json!(p));
        }
        resp.insert(
            "connection".to_string(),
            json!({
                "status": "closed",
                "target": Value::Object(target_map),
            }),
        );
    }
    session_control_ok(headers, &[Value::Object(resp)])
}

pub(crate) async fn handle_preview_revoke(
    headers: &HeaderMap,
    session_id: SessionId,
) -> Response {
    session_control_ok(
        headers,
        &[json!({
            "type": "session/preview-revoke_response",
            "sessionId": session_id.0,
            "success": true,
            "connection": {
                "status": "closed",
                "closedReason": "revoked",
            },
        })],
    )
}
