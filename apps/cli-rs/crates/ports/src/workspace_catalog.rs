//! Pure checks over the on-disk `workspace-catalog.json` / `local-identity.json` documents.

use crate::WorkspaceId;
use serde_json::Value;

/// Files whose presence in the data dir proves the machine is not pure-local plaintext.
pub const PURE_LOCAL_FORBIDDEN_FILES: &[&str] = &[
    "credentials.json",
    "workspace-catalog.json.e2ee",
    "workspace-catalog.json.e2ee-invalid",
];

/// Returns true when a `workspace-catalog.json` row carries any E2EE evidence.
pub fn has_e2ee_catalog_evidence(ws: &Value) -> bool {
    ws.get("contentMode").and_then(Value::as_str) == Some("e2ee")
        || ws
            .get("genesisHash")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        || ["e2eeBinding", "e2ee", "encryption"]
            .iter()
            .any(|k| ws.get(*k).is_some_and(|v| !v.is_null()))
}

/// Proves from the parsed identity and catalog documents that `workspace_id` is a
/// pure-local plaintext workspace on `machine_id`, returning the local `local:*` owner.
///
/// Callers must first reject any [`PURE_LOCAL_FORBIDDEN_FILES`]. Fails closed when the
/// identity and catalog disagree, the catalog belongs to another machine, any active
/// non-local workspace is present, or the target row is not an owned, plaintext,
/// non-shared `local` row.
pub fn pure_local_catalog_owner(
    identity_doc: &Value,
    catalog_doc: &Value,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> Option<String> {
    if !workspace_id.0.starts_with("lw_") {
        return None;
    }
    let local_uid = identity_doc
        .get("userId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.starts_with("local:") && s.len() > "local:".len())?;
    let catalog_uid = catalog_doc
        .pointer("/identity/userId")
        .and_then(Value::as_str)
        .map(str::trim)?;
    if catalog_uid != local_uid {
        return None;
    }
    if let Some(catalog_mid) = catalog_doc
        .pointer("/machine/machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        && catalog_mid != machine_id
    {
        return None;
    }

    let workspaces = catalog_doc.get("workspaces").and_then(Value::as_array)?;
    let mut matched_local = false;
    for ws in workspaces {
        let Some(id) = ws.get("workspaceId").and_then(Value::as_str) else {
            continue;
        };
        let state = ws.get("state").and_then(Value::as_str).unwrap_or("");
        let slug = ws.get("slug").and_then(Value::as_str);
        if state == "active" && (!id.starts_with("lw_") || slug != Some("local")) {
            return None;
        }
        if id != workspace_id.0 {
            continue;
        }
        if slug != Some("local")
            || state != "active"
            || ws.get("role").and_then(Value::as_str) != Some("owner")
            || has_e2ee_catalog_evidence(ws)
            || ws.get("accessSnapshot").is_some_and(|v| !v.is_null())
            || ws
                .get("memberAccessSnapshots")
                .is_some_and(|v| !v.is_null())
        {
            return None;
        }
        match ws.get("contentMode") {
            None | Some(Value::Null) => {}
            Some(Value::String(mode)) if mode == "plaintext" => {}
            _ => return None,
        }
        matched_local = true;
    }
    matched_local.then(|| local_uid.to_string())
}
