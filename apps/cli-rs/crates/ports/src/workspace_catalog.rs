//! Pure checks over the on-disk `workspace-catalog.json` / `local-identity.json` documents.

use crate::WorkspaceId;
use serde_json::Value;

/// Whether a workspace lives only on this machine: never synced, and owned by the machine's
/// `local:*` identity whether or not someone is logged in. (`"local"` is not one: requests use
/// it when they name no workspace.)
pub fn is_local_workspace_id(workspace_id: &str) -> bool {
    workspace_id.starts_with("lw_")
}

/// The `local:*` user in a `local-identity.json`, who owns the local workspaces of this machine.
pub fn local_identity_user_id(identity_doc: &Value) -> Option<&str> {
    identity_doc
        .get("userId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.starts_with("local:") && s.len() > "local:".len())
}

/// Also true for `"local"`.
pub fn names_local_workspace(workspace_id: &str) -> bool {
    workspace_id == "local" || is_local_workspace_id(workspace_id)
}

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
/// Only the workspace's own row counts: other workspaces and a logged-in account do not make
/// it less local. Fails closed when the catalog belongs to another machine or the row is not
/// an owned, plaintext, non-shared one.
pub fn pure_local_catalog_owner(
    identity_doc: &Value,
    catalog_doc: &Value,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> Option<String> {
    if !is_local_workspace_id(&workspace_id.0) {
        return None;
    }
    let local_uid = local_identity_user_id(identity_doc)?;
    if let Some(catalog_mid) = catalog_doc
        .pointer("/machine/machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        && catalog_mid != machine_id
    {
        return None;
    }

    let mut rows = catalog_doc
        .get("workspaces")
        .and_then(Value::as_array)?
        .iter()
        .filter(|ws| ws.get("workspaceId").and_then(Value::as_str) == Some(&workspace_id.0))
        .peekable();
    rows.peek()?;
    rows.all(|ws| {
        ws.get("state").and_then(Value::as_str) == Some("active")
            && ws.get("role").and_then(Value::as_str) == Some("owner")
            && !has_e2ee_catalog_evidence(ws)
            && ws.get("accessSnapshot").is_none_or(Value::is_null)
            && ws.get("memberAccessSnapshots").is_none_or(Value::is_null)
            && ws
                .get("contentMode")
                .is_none_or(|mode| mode.is_null() || mode == "plaintext")
    })
    .then(|| local_uid.to_string())
}
