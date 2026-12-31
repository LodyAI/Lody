use crate::ipc::{ServerState, check_token};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use lody_app::{
    AppQuery, AppResponse, ApplicationService, RemoteRegistrationState, VerifiedPrincipal,
};
use serde_json::{Value, json};
use std::sync::Arc;

pub(crate) async fn handle_probe_state(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_token(&headers, &st.token)?;
    let service = Arc::clone(&st.service);
    let mounts = tokio::task::spawn_blocking(move || {
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: Some(std::process::id()),
            account_id: None,
        };
        service.query(&caller, AppQuery::ListAttachedWorkspaces)
    })
    .await;
    let updated_at_ms = st.service.clock().now_epoch_ms().as_u64();
    let (mounted_workspaces, mut issues) = match mounts {
        Ok(Ok(AppResponse::AttachedWorkspacesListed { workspaces })) => (
            Some(workspaces.into_iter().map(|ws| ws.workspace_id.0).collect()),
            Vec::new(),
        ),
        _ => (
            None,
            vec![json!({
                "id": "workspace_mount_count_unavailable",
                "code": "workspace_mount_count_unavailable",
                "severity": "warning",
                "recoverable": true,
                "message": "The daemon could not read its workspace mounts.",
                "firstSeenAtMs": updated_at_ms,
                "lastSeenAtMs": updated_at_ms,
                "count": 1,
            })],
        ),
    };
    let cloud_diag =
        append_cloud_state_diagnostics(st.service.as_ref(), updated_at_ms, &mut issues);
    if let Some(failure) = st.service.storage_write_failure() {
        let mut issue = serde_json::Map::new();
        issue.insert(
            "id".to_string(),
            Value::String("storage_write_failed".to_string()),
        );
        issue.insert(
            "code".to_string(),
            Value::String("storage_write_failed".to_string()),
        );
        issue.insert("severity".to_string(), Value::String("warning".to_string()));
        issue.insert("recoverable".to_string(), Value::Bool(true));
        issue.insert(
            "message".to_string(),
            Value::String("A write to local repository storage failed.".to_string()),
        );
        issue.insert(
            "firstSeenAtMs".to_string(),
            Value::from(failure.first_seen_at_ms),
        );
        issue.insert(
            "lastSeenAtMs".to_string(),
            Value::from(failure.last_seen_at_ms),
        );
        issue.insert("count".to_string(), Value::from(failure.count));
        issues.push(Value::Object(issue));
    }
    let e2ee = st.service.e2ee_doctor_summary();
    append_e2ee_access_issues(&e2ee, updated_at_ms, &mut issues);
    let wire = lody_wire::DaemonStateResponse {
        schema_version: 1,
        phase: "running".to_string(),
        startup_stage: "ready".to_string(),
        machine_id: st.machine_id.clone(),
        user_id: st.current_local_user_id(),
        pid: std::process::id(),
        updated_at_ms,
        mounted_workspaces,
        issues,
        protocol_capabilities: lody_wire::ProtocolCapabilitiesWire::default(),
    };
    let mut value = serde_json::to_value(wire).map_err(|err| {
        let mut obj = serde_json::Map::new();
        obj.insert(
            "error".to_string(),
            Value::String(format!("encode daemon state: {err}")),
        );
        (StatusCode::INTERNAL_SERVER_ERROR, Json(Value::Object(obj)))
    })?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert("e2ee".to_string(), e2ee);
        if let Some(cloud_val) = cloud_diag {
            obj.insert("cloud".to_string(), cloud_val);
        }
        obj.insert(
            "webPreview".to_string(),
            json!(st.service.has_web_preview()),
        );
        if let Some(ref sup) = st.supervisor {
            obj.insert(
                "supervisor".to_string(),
                json!({
                    "instanceId": sup.instance_id,
                    "pid": sup.pid,
                    "launchMode": sup.launch_mode,
                }),
            );
        }
    }
    Ok(Json(value))
}

/// Reports encrypted workspaces that run on an unconfirmed ledger
/// (`specs/e2ee/execution-freshness-outage.md`).
fn append_e2ee_access_issues(e2ee: &Value, updated_at_ms: u64, issues: &mut Vec<Value>) {
    let workspaces = e2ee["workspaces"].as_array().into_iter().flatten();
    for workspace in workspaces.filter(|ws| ws["accessUnconfirmed"] == true) {
        let Some(workspace_id) = workspace["workspaceId"].as_str() else {
            continue;
        };
        let code = format!("e2ee_access_unconfirmed:{workspace_id}");
        issues.push(json!({
            "id": code,
            "code": code,
            "workspaceId": workspace_id,
            "severity": "warning",
            "recoverable": true,
            "message": "Encrypted workspace access could not be confirmed. Lody is working from the verified ledger on this machine.",
            "firstSeenAtMs": updated_at_ms,
            "lastSeenAtMs": updated_at_ms,
            "count": 1,
        }));
    }
}

/// Same code and meaning as the TypeScript daemon's `DUPLICATE_MACHINE_ID_ISSUE_CODE`.
fn duplicate_machine_issue(workspace_id: &str, updated_at_ms: u64) -> Value {
    let code = format!("duplicate_machine_id:{workspace_id}");
    let message = format!(
        "Another computer is running Lody with this machine's ID in workspace '{workspace_id}'. Both may run the same tasks; quit Lody on one of them."
    );
    Value::Object(serde_json::Map::from_iter([
        ("id".to_string(), Value::from(code.as_str())),
        ("code".to_string(), Value::from(code)),
        ("workspaceId".to_string(), Value::from(workspace_id)),
        ("severity".to_string(), Value::from("warning")),
        ("recoverable".to_string(), Value::from(true)),
        ("message".to_string(), Value::from(message)),
        ("firstSeenAtMs".to_string(), Value::from(updated_at_ms)),
        ("lastSeenAtMs".to_string(), Value::from(updated_at_ms)),
        ("count".to_string(), Value::from(1)),
    ]))
}

pub(crate) fn append_cloud_state_diagnostics(
    service: &dyn ApplicationService,
    updated_at_ms: u64,
    issues: &mut Vec<Value>,
) -> Option<Value> {
    let diag = service.cloud_diagnostics()?;
    if let (Some(code), Some(err_msg)) = (&diag.catalog_error_code, &diag.catalog_error) {
        let is_network = !diag.backend_reachable;
        let severity = if is_network { "warning" } else { "error" };
        let message = if is_network {
            format!("Cannot reach the Lody backend to refresh workspaces: {err_msg}")
        } else {
            format!("Cloud catalog authorization failed: {err_msg}")
        };
        issues.push(json!({
            "id": format!("cloud_catalog:{code}"),
            "code": code,
            "severity": severity,
            "recoverable": is_network,
            "message": message,
            "firstSeenAtMs": updated_at_ms,
            "lastSeenAtMs": updated_at_ms,
            "count": 1,
        }));
    }
    for ws in &diag.workspaces {
        if ws.duplicate_machine {
            issues.push(duplicate_machine_issue(&ws.workspace_id, updated_at_ms));
        }
        let (code, severity, default_msg) = match ws.state {
            RemoteRegistrationState::NotRegistered => (
                ws.error_code.as_deref().unwrap_or("machine_not_registered"),
                "warning",
                format!(
                    "Machine is not registered with the cloud backend for workspace '{}'.",
                    ws.workspace_id
                ),
            ),
            RemoteRegistrationState::NetworkUnreachable => (
                "backend_network_unreachable",
                "warning",
                format!(
                    "Network/backend unreachable for workspace '{}'.",
                    ws.workspace_id
                ),
            ),
            RemoteRegistrationState::AuthRejected => (
                ws.error_code.as_deref().unwrap_or("cloud_auth_rejected"),
                "error",
                format!(
                    "Backend credentials were rejected or revoked for workspace '{}'.",
                    ws.workspace_id
                ),
            ),
            RemoteRegistrationState::Registered => {
                if ws.online || (ws.attempt == 0 && ws.error_code.is_none()) {
                    continue;
                }
                (
                    ws.error_code
                        .as_deref()
                        .unwrap_or("presence_publish_failed"),
                    "warning",
                    format!(
                        "Machine is registered for workspace '{}', but cloud presence heartbeat failed (not online).",
                        ws.workspace_id
                    ),
                )
            }
            RemoteRegistrationState::Pending => continue,
        };
        let msg = match (&ws.last_error, &ws.hint) {
            (Some(err), Some(hint)) => format!("{default_msg} ({err}) {hint}"),
            (Some(err), None) => format!("{default_msg} ({err})"),
            (None, Some(hint)) => format!("{default_msg} {hint}"),
            (None, None) => default_msg,
        };
        let ts = ws.updated_at_ms.unwrap_or(updated_at_ms);
        issues.push(json!({
            "id": format!("{code}:{}", ws.workspace_id),
            "code": code,
            "workspaceId": ws.workspace_id,
            "severity": severity,
            "recoverable": ws.recoverable,
            "attempt": ws.attempt,
            "message": msg,
            "hint": ws.hint,
            "firstSeenAtMs": ts,
            "lastSeenAtMs": ts,
            "count": ws.attempt.max(1),
        }));
    }
    serde_json::to_value(diag).ok()
}

/// Takes the unused body for the same reason as `/daemon-shutdown`.
pub(crate) async fn handle_cloud_recheck(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    _body: axum::body::Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_token(&headers, &st.token)?;
    let triggered = st.service.trigger_cloud_recheck();
    Ok(Json(json!({ "ok": true, "triggered": triggered })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_names_each_workspace_whose_access_is_unconfirmed() {
        let summary = json!({ "workspaces": [
            { "workspaceId": "ws-window", "accessUnconfirmed": true },
            { "workspaceId": "ws-fresh", "accessUnconfirmed": false },
            { "workspaceId": "ws-incompatible" },
        ]});
        let mut issues = Vec::new();
        append_e2ee_access_issues(&summary, 7, &mut issues);
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0]["code"], "e2ee_access_unconfirmed:ws-window");
        assert_eq!(issues[0]["severity"], "warning");
        assert_eq!(issues[0]["recoverable"], true);
    }
}
