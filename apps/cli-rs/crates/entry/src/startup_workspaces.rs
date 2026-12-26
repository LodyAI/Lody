use lody_app::{ApplicationService, PortErrorKind, UserId, WorkspaceId};
use lody_telemetry::ResultObserveExt as _;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalIdentity<'a> {
    user_id: &'a str,
    created_at: String,
}

/// The `local:*` user who owns the local workspaces of this machine.
pub(crate) fn local_identity_user_id(data_dir: &Path) -> Option<String> {
    let raw = fs::read(data_dir.join("local-identity.json")).ok()?;
    let identity: Value = serde_json::from_slice(&raw).ok()?;
    lody_ports::local_identity_user_id(&identity).map(ToOwned::to_owned)
}

pub(crate) fn ensure_local_identity(data_dir: &Path, derived_user_id: &str, now_ms: u64) -> String {
    if let Some(uid) = local_identity_user_id(data_dir) {
        return uid;
    }
    let identity = LocalIdentity {
        user_id: derived_user_id,
        created_at: lody_telemetry::format_iso_utc_timestamp(now_ms as i64),
    };
    serde_json::to_vec_pretty(&identity)
        .map_err(std::io::Error::other)
        .and_then(|raw| {
            crate::ipc::write_private_file_atomic(&data_dir.join("local-identity.json"), &raw)
        })
        .log_warn_if_err("startup.write_local_identity");
    derived_user_id.to_string()
}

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
    if !lody_ports::names_local_workspace(&ws_id) {
        return None;
    }

    // Fields follow TS `CatalogWorkspaceSchema` (apps/cli/src/lib/local-workspace-catalog.ts).
    if ws.get("state").and_then(Value::as_str) != Some("active")
        || ws.get("remoteMissingAt").is_some_and(|v| !v.is_null())
        || ws.get("role").and_then(Value::as_str) != Some("owner")
        || !optional_str_matches(ws.pointer("/accessSnapshot/ownerUserId"), expected_user_id)
        || !optional_str_matches(ws.pointer("/machine/machineId"), machine_id)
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
    {
        return None;
    }

    Some(ws_id)
}

/// Classifies on-disk E2EE sidecar and `e2ee/<account>/<ws>/binding.json` evidence.
///
/// Workspace-specific evidence (unsafe `workspace_id`, `binding.json`, unreadable `e2ee/`
/// dir/metadata, or `workspace_id` listed in a readable `.e2ee` file even when `.e2ee-invalid`
/// also exists) takes precedence over machine-wide unavailability (`.e2ee-invalid` present or
/// `.e2ee` unreadable/malformed).
pub(crate) fn classify_disk_e2ee_catalog_or_binding(
    data_dir: &Path,
    workspace_id: &str,
) -> lody_ports::CatalogE2eeEvidence {
    use lody_ports::CatalogE2eeEvidence;
    use std::io::ErrorKind;

    if !(1..=128).contains(&workspace_id.len())
        || !workspace_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return CatalogE2eeEvidence::WorkspaceSpecific;
    }
    match fs::read_dir(data_dir.join("e2ee")) {
        Ok(accounts) => {
            for acc in accounts {
                let Ok(acc) = acc else {
                    return CatalogE2eeEvidence::WorkspaceSpecific;
                };
                // Skip sibling files (e.g. controller-index.json) so ENOTDIR is not read as a binding.
                if acc.file_type().is_ok_and(|kind| kind.is_file()) {
                    continue;
                }
                match fs::symlink_metadata(acc.path().join(workspace_id).join("binding.json")) {
                    Ok(_) => return CatalogE2eeEvidence::WorkspaceSpecific,
                    Err(err) if err.kind() == ErrorKind::NotFound => {}
                    Err(_) => return CatalogE2eeEvidence::WorkspaceSpecific,
                }
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(_) => return CatalogE2eeEvidence::WorkspaceSpecific,
    }
    let sidecar_evidence = match fs::read_to_string(data_dir.join("workspace-catalog.json.e2ee")) {
        Ok(raw) => lody_ports::classify_e2ee_sidecar_doc(&raw, workspace_id),
        Err(err) if err.kind() == ErrorKind::NotFound => CatalogE2eeEvidence::None,
        Err(_) => CatalogE2eeEvidence::MachineWideUnavailable,
    };
    let invalid_evidence = if data_dir
        .join("workspace-catalog.json.e2ee-invalid")
        .try_exists()
        .unwrap_or(true)
    {
        CatalogE2eeEvidence::MachineWideUnavailable
    } else {
        CatalogE2eeEvidence::None
    };
    sidecar_evidence.merge(invalid_evidence)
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
    fn filters_remote_missing_encrypted_foreign_and_non_owner_workspaces() {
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
                    "workspaceId": "lw_remote_missing",
                    "role": "owner",
                    "state": "remote_missing",
                    "remoteMissingAt": 1700000000000i64
                },
                {
                    "workspaceId": "lw_e2ee_mode",
                    "role": "owner",
                    "state": "active",
                    "contentMode": "e2ee"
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
    }
}
