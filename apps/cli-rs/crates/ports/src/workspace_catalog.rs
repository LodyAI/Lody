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
        || ws.get("genesisHash").is_some_and(|v| match v {
            Value::Null => false,
            Value::String(s) => !s.trim().is_empty(),
            _ => true,
        })
        || [
            "e2eeBinding",
            "e2ee",
            "encryption",
            "cryptoOrgId",
            "activation",
        ]
        .iter()
        .any(|k| ws.get(*k).is_some_and(|v| !v.is_null()))
        || ws.get("encrypted").and_then(Value::as_bool) == Some(true)
}

/// Returns true when the top-level `workspace-catalog.json` `"e2ee"` map records a non-null
/// entry for `workspace_id`.
pub fn catalog_e2ee_map_marks_workspace(catalog: &Value, workspace_id: &str) -> bool {
    catalog
        .get("e2ee")
        .and_then(Value::as_object)
        .is_some_and(|map| map.get(workspace_id).is_some_and(|v| !v.is_null()))
}

/// Returns true when a `workspace-catalog.json` row is a cached plaintext workspace.
///
/// TS CLI (`apps/cli/src/lib/local-workspace-catalog.ts`) omits `contentMode` on plaintext
/// entries and persists encrypted rows in `workspace-catalog.json.e2ee`. Absent or `null`
/// `contentMode` is therefore accepted as plaintext only when no E2EE markers are present;
/// any non-`"plaintext"` string (including `"e2ee"`, `""`, or unknown modes) or non-string
/// `contentMode` value fails closed.
pub fn is_cached_plaintext_catalog_workspace(ws: &Value) -> bool {
    let plaintext_mode = match ws.get("contentMode") {
        None | Some(Value::Null) => true,
        Some(Value::String(mode)) => mode == "plaintext",
        Some(_) => false,
    };
    plaintext_mode && !has_e2ee_catalog_evidence(ws)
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
            && is_cached_plaintext_catalog_workspace(ws)
            && ws.get("accessSnapshot").is_none_or(Value::is_null)
            && ws.get("memberAccessSnapshots").is_none_or(Value::is_null)
    })
    .then(|| local_uid.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cached_plaintext_accepts_omitted_null_and_plaintext_without_e2ee_markers() {
        assert!(is_cached_plaintext_catalog_workspace(&json!({
            "workspaceId": "ws-1",
            "state": "active"
        })));
        assert!(is_cached_plaintext_catalog_workspace(&json!({
            "workspaceId": "ws-1",
            "contentMode": null
        })));
        assert!(is_cached_plaintext_catalog_workspace(&json!({
            "workspaceId": "ws-1",
            "contentMode": "plaintext"
        })));
        assert!(is_cached_plaintext_catalog_workspace(&json!({
            "workspaceId": "ws-1",
            "genesisHash": "   ",
            "e2eeBinding": null,
            "e2ee": null,
            "encryption": null
        })));
        assert!(is_cached_plaintext_catalog_workspace(&json!({
            "workspaceId": "ws-1",
            "genesisHash": null
        })));
        assert!(is_cached_plaintext_catalog_workspace(&json!({
            "workspaceId": "ws-1",
            "genesisHash": ""
        })));
    }

    #[test]
    fn cached_plaintext_rejects_non_plaintext_and_non_string_content_mode() {
        for mode in [
            json!("e2ee"),
            json!("future_v2"),
            json!(""),
            json!(123),
            json!(true),
            json!({}),
        ] {
            assert!(
                !is_cached_plaintext_catalog_workspace(&json!({
                    "workspaceId": "ws-1",
                    "contentMode": mode
                })),
                "expected mode {mode} to fail closed"
            );
        }
    }

    #[test]
    fn cached_plaintext_rejects_e2ee_markers_even_when_mode_omitted_or_plaintext() {
        let marker_entries = [
            ("genesisHash", json!("aa".repeat(32))),
            ("genesisHash", json!(123)),
            ("e2eeBinding", json!({"v": 1})),
            ("e2ee", json!(true)),
            ("encryption", json!({"mode": "e2ee"})),
            ("cryptoOrgId", json!("org-1")),
            ("activation", json!("control-only")),
            ("encrypted", json!(true)),
        ];
        for (key, value) in marker_entries {
            let mut omitted = json!({"workspaceId": "ws-1"});
            omitted[key] = value.clone();
            assert!(
                !is_cached_plaintext_catalog_workspace(&omitted),
                "omitted contentMode with {key}={value} must fail closed"
            );

            let mut explicit = json!({"workspaceId": "ws-1", "contentMode": "plaintext"});
            explicit[key] = value.clone();
            assert!(
                !is_cached_plaintext_catalog_workspace(&explicit),
                "plaintext contentMode with {key}={value} must fail closed"
            );
        }
    }

    #[test]
    fn catalog_e2ee_map_marks_non_null_entries_only() {
        let catalog = json!({
            "e2ee": {
                "ws-marked": {"genesisHash": "aa"},
                "ws-null": null
            }
        });
        assert!(catalog_e2ee_map_marks_workspace(&catalog, "ws-marked"));
        assert!(!catalog_e2ee_map_marks_workspace(&catalog, "ws-null"));
        assert!(!catalog_e2ee_map_marks_workspace(&catalog, "ws-absent"));
        assert!(!catalog_e2ee_map_marks_workspace(&json!({}), "ws-absent"));
    }
}
