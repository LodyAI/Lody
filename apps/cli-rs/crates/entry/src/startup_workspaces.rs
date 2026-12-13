use lody_app::{ApplicationService, PortErrorKind, UserId, WorkspaceId};
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;

fn non_empty_str(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn optional_str_matches(val: Option<&Value>, expected: &str) -> bool {
    match val {
        None | Some(Value::Null) => true,
        Some(other) => non_empty_str(Some(other)) == Some(expected),
    }
}

fn is_trusted_local_workspace_entry(
    ws: &Value,
    machine_id: &str,
    expected_user_id: &str,
    e2ee_catalog_map: Option<&serde_json::Map<String, Value>>,
) -> Option<String> {
    let ws_id = non_empty_str(ws.get("workspaceId"))?.to_string();
    if ws_id != "local" && !ws_id.starts_with("lw_") {
        return None;
    }

    if ws.get("state").and_then(Value::as_str) != Some("active")
        || ws.get("disabled").and_then(Value::as_bool) == Some(true)
        || ws.get("enabled").and_then(Value::as_bool) == Some(false)
        || ws.get("archived").and_then(Value::as_bool) == Some(true)
        || ws.get("archivedAt").is_some_and(|v| !v.is_null())
        || ws.get("deleted").and_then(Value::as_bool) == Some(true)
        || ws.get("deletedAt").is_some_and(|v| !v.is_null())
    {
        return None;
    }

    if !ws
        .get("kind")
        .is_none_or(|v| v.is_null() || v.as_str() == Some("local"))
        || ws.get("remote").and_then(Value::as_bool) == Some(true)
        || ws.get("cloud").and_then(Value::as_bool) == Some(true)
        || ws.get("isLocal").and_then(Value::as_bool) == Some(false)
        || ws.get("remoteMissingAt").is_some_and(|v| !v.is_null())
        || ws
            .get("remoteReady")
            .is_some_and(|v| !v.is_null() && v.as_bool() != Some(true))
        || ws
            .get("syncReady")
            .is_some_and(|v| !v.is_null() && v.as_bool() != Some(true))
    {
        return None;
    }

    if ws.get("role").and_then(Value::as_str) != Some("owner")
        || !optional_str_matches(ws.pointer("/accessSnapshot/ownerUserId"), expected_user_id)
        || !optional_str_matches(ws.get("ownerUserId"), expected_user_id)
        || !optional_str_matches(ws.pointer("/machine/machineId"), machine_id)
        || !optional_str_matches(ws.get("machineId"), machine_id)
        || !optional_str_matches(ws.get("ownerMachineId"), machine_id)
    {
        return None;
    }

    let content_mode_ok = match ws.get("contentMode") {
        None | Some(Value::Null) => true,
        Some(val) => val.as_str() == Some("plaintext"),
    };
    if !content_mode_ok
        || crate::data_plane::has_e2ee_evidence(ws)
        || e2ee_catalog_map.is_some_and(|m| m.get(&ws_id).is_some_and(|v| !v.is_null()))
        || ws.get("encrypted").and_then(Value::as_bool) == Some(true)
        || ws.get("locked").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }

    if ws.get("imported").and_then(Value::as_bool) == Some(true)
        || ws.get("importFence").is_some_and(|v| !v.is_null())
        || ws.get("importReceipt").is_some_and(|v| !v.is_null())
        || ws.get("executionAuthority").and_then(Value::as_bool) == Some(false)
        || ws.get("canExecute").and_then(Value::as_bool) == Some(false)
    {
        return None;
    }

    Some(ws_id)
}

pub(crate) fn select_trusted_cold_start_supervisor_candidates(
    catalog_path: &Path,
    machine_id: &str,
    expected_user_id: &str,
) -> Vec<String> {
    if machine_id.trim().is_empty() || expected_user_id.trim().is_empty() {
        return Vec::new();
    }
    let Ok(raw) = fs::read_to_string(catalog_path) else {
        return Vec::new();
    };
    let Ok(catalog) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    if catalog
        .get("version")
        .is_some_and(|v| v.as_i64() != Some(1))
    {
        return Vec::new();
    }
    if non_empty_str(catalog.pointer("/identity/userId")) != Some(expected_user_id) {
        return Vec::new();
    }
    if non_empty_str(catalog.pointer("/machine/machineId")) != Some(machine_id) {
        return Vec::new();
    }
    let Some(workspaces) = catalog.get("workspaces").and_then(Value::as_array) else {
        return Vec::new();
    };
    let e2ee_map = catalog.get("e2ee").and_then(Value::as_object);
    let mut selected = BTreeSet::new();
    for ws in workspaces {
        if let Some(ws_id) =
            is_trusted_local_workspace_entry(ws, machine_id, expected_user_id, e2ee_map)
        {
            selected.insert(ws_id);
        }
    }
    selected.into_iter().collect()
}

pub(crate) async fn bootstrap_cold_start_supervisors(
    service: &Arc<dyn ApplicationService>,
    catalog_path: &Path,
    machine_id: &str,
    expected_user_id: &str,
) -> BTreeSet<String> {
    let rt_handle = tokio::runtime::Handle::current();
    let candidates =
        select_trusted_cold_start_supervisor_candidates(catalog_path, machine_id, expected_user_id);
    let mut started = BTreeSet::new();
    for ws in candidates {
        let svc = Arc::clone(service);
        let rt = rt_handle.clone();
        let ws_id = WorkspaceId(ws.clone());
        let owner = UserId(expected_user_id.to_string());
        match tokio::task::spawn_blocking(move || {
            let _guard = rt.enter();
            svc.bootstrap_trusted_local_workspace_supervisor(&ws_id, &owner)
        })
        .await
        {
            Ok(Ok(true)) => {
                started.insert(ws);
            }
            Ok(Ok(false)) => {}
            Ok(Err(err)) if err.kind == PortErrorKind::Unavailable => {}
            Ok(Err(err)) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws,
                    error = %err,
                    "cold-start workspace supervisor bootstrap failed"
                );
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws,
                    error = %err,
                    "cold-start workspace supervisor bootstrap join failed"
                );
            }
        }
    }
    started
}

#[cfg(test)]
mod tests {
    use super::select_trusted_cold_start_supervisor_candidates;
    use serde_json::json;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn filters_untrusted_disabled_encrypted_foreign_and_imported_workspaces() {
        let dir = tempdir().unwrap();
        let catalog_path = dir.path().join("workspace-catalog.json");
        let mid = "m_local_1";
        let uid = "local:abcd1234";

        let base_ws = |id: &str| {
            json!({
                "workspaceId": id,
                "name": "Local",
                "slug": "local",
                "role": "owner",
                "state": "active"
            })
        };

        let catalog = json!({
            "version": 1,
            "identity": { "userId": uid },
            "machine": { "machineId": mid, "machineName": "host" },
            "e2ee": { "lw_e2ee_map": { "genesisHash": "0xabc" } },
            "workspaces": [
                base_ws("lw_ts_omit_content_mode"),
                {
                    "workspaceId": "lw_explicit_plaintext",
                    "slug": "local",
                    "role": "owner",
                    "contentMode": "plaintext",
                    "state": "active",
                    "machine": { "machineId": mid },
                    "accessSnapshot": { "ownerUserId": uid }
                },
                {
                    "workspaceId": "lw_disabled",
                    "role": "owner",
                    "state": "disabled"
                },
                {
                    "workspaceId": "lw_archived",
                    "role": "owner",
                    "state": "active",
                    "archived": true
                },
                {
                    "workspaceId": "lw_archived_at",
                    "role": "owner",
                    "state": "active",
                    "archivedAt": 1700000000000i64
                },
                {
                    "workspaceId": "lw_e2ee_mode",
                    "role": "owner",
                    "state": "active",
                    "contentMode": "e2ee"
                },
                {
                    "workspaceId": "lw_locked",
                    "role": "owner",
                    "state": "active",
                    "locked": true
                },
                base_ws("lw_e2ee_map"),
                {
                    "workspaceId": "lw_foreign_machine",
                    "role": "owner",
                    "state": "active",
                    "machine": { "machineId": "m_other" }
                },
                {
                    "workspaceId": "lw_foreign_owner",
                    "role": "owner",
                    "state": "active",
                    "accessSnapshot": { "ownerUserId": "local:other" }
                },
                {
                    "workspaceId": "lw_member_role",
                    "role": "member",
                    "state": "active"
                },
                {
                    "workspaceId": "lw_imported",
                    "role": "owner",
                    "state": "active",
                    "imported": true
                },
                {
                    "workspaceId": "lw_no_exec",
                    "role": "owner",
                    "state": "active",
                    "executionAuthority": false
                },
                {
                    "workspaceId": "ws_remote_unready",
                    "role": "owner",
                    "state": "active",
                    "contentMode": "plaintext",
                    "remoteReady": false
                }
            ]
        });
        fs::write(&catalog_path, serde_json::to_vec(&catalog).unwrap()).unwrap();

        let got = select_trusted_cold_start_supervisor_candidates(&catalog_path, mid, uid);
        assert_eq!(
            got,
            vec![
                "lw_explicit_plaintext".to_string(),
                "lw_ts_omit_content_mode".to_string(),
            ]
        );

        assert!(
            select_trusted_cold_start_supervisor_candidates(&catalog_path, "m_other", uid)
                .is_empty()
        );
        assert!(
            select_trusted_cold_start_supervisor_candidates(&catalog_path, mid, "local:other")
                .is_empty()
        );
    }
}
