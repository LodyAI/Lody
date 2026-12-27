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

/// Classification of catalog/sidecar/disk E2EE evidence for a workspace row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CatalogE2eeEvidence {
    /// No E2EE evidence or metadata unavailability was observed.
    None,
    /// Machine-wide E2EE metadata is unavailable or malformed (`.e2ee-invalid`,
    /// unreadable/malformed `.e2ee`, or non-object top-level `catalog["e2ee"]`).
    /// Blocks non-local rows with omitted/null `contentMode`; explicit `"plaintext"`
    /// and local/slug-local rows remain usable.
    MachineWideUnavailable,
    /// Concrete E2EE evidence targets this workspace (or per-workspace binding state
    /// could not be safely verified). Always rejects the row regardless of `contentMode`
    /// or `slug: "local"`.
    WorkspaceSpecific,
}

impl CatalogE2eeEvidence {
    /// Combines two evidence levels, keeping the stricter one
    /// (`WorkspaceSpecific` > `MachineWideUnavailable` > `None`).
    #[must_use]
    pub const fn merge(self, other: Self) -> Self {
        match (self, other) {
            (Self::WorkspaceSpecific, _) | (_, Self::WorkspaceSpecific) => Self::WorkspaceSpecific,
            (Self::MachineWideUnavailable, _) | (_, Self::MachineWideUnavailable) => {
                Self::MachineWideUnavailable
            }
            (Self::None, Self::None) => Self::None,
        }
    }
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
        || ws
            .get("encrypted")
            .is_some_and(|v| !matches!(v, Value::Null | Value::Bool(false)))
}

/// Classifies the top-level `workspace-catalog.json` `"e2ee"` field for `workspace_id`.
///
/// A non-null entry for `workspace_id` in an `"e2ee"` object is [`CatalogE2eeEvidence::WorkspaceSpecific`];
/// any non-null, non-object top-level `"e2ee"` value is [`CatalogE2eeEvidence::MachineWideUnavailable`].
pub fn classify_catalog_top_level_e2ee(catalog: &Value, workspace_id: &str) -> CatalogE2eeEvidence {
    match catalog.get("e2ee") {
        None | Some(Value::Null) => CatalogE2eeEvidence::None,
        Some(Value::Object(map)) => {
            if map.get(workspace_id).is_some_and(|v| !v.is_null()) {
                CatalogE2eeEvidence::WorkspaceSpecific
            } else {
                CatalogE2eeEvidence::None
            }
        }
        Some(_) => CatalogE2eeEvidence::MachineWideUnavailable,
    }
}

/// Classifies a `workspace-catalog.json.e2ee` document string for `workspace_id`.
///
/// A matching row reports [`CatalogE2eeEvidence::WorkspaceSpecific`] even if another row in the
/// same file is malformed; invalid JSON, a missing `workspaces` array, or any row with a missing,
/// empty/whitespace, or non-string `workspaceId` reports [`CatalogE2eeEvidence::MachineWideUnavailable`].
pub fn classify_e2ee_sidecar_doc(raw_json: &str, workspace_id: &str) -> CatalogE2eeEvidence {
    let Ok(doc) = serde_json::from_str::<Value>(raw_json) else {
        return CatalogE2eeEvidence::MachineWideUnavailable;
    };
    let Some(rows) = doc.get("workspaces").and_then(Value::as_array) else {
        return CatalogE2eeEvidence::MachineWideUnavailable;
    };
    let mut malformed = false;
    for row in rows {
        match row.get("workspaceId").and_then(Value::as_str) {
            Some(id) if !id.trim().is_empty() => {
                if id == workspace_id {
                    return CatalogE2eeEvidence::WorkspaceSpecific;
                }
            }
            _ => {
                malformed = true;
            }
        }
    }
    if malformed {
        CatalogE2eeEvidence::MachineWideUnavailable
    } else {
        CatalogE2eeEvidence::None
    }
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

/// Decides whether `ws` in `catalog` may be used as a cached plaintext workspace given the
/// caller's on-disk `disk_evidence`.
///
/// Workspace-specific evidence always rejects the row regardless of `contentMode` or
/// `slug: "local"`. Machine-wide unavailability blocks only non-local rows whose `contentMode`
/// is omitted or `null`; explicit `"plaintext"` and local/`slug: "local"` rows stay usable.
pub fn allows_cached_plaintext_catalog_workspace(
    catalog: &Value,
    ws: &Value,
    workspace_id: &str,
    disk_evidence: CatalogE2eeEvidence,
) -> bool {
    if !is_cached_plaintext_catalog_workspace(ws) {
        return false;
    }
    let combined = classify_catalog_top_level_e2ee(catalog, workspace_id).merge(disk_evidence);
    let explicit_plaintext = ws.get("contentMode").and_then(Value::as_str) == Some("plaintext");
    let local_scope = names_local_workspace(workspace_id)
        || ws.get("slug").and_then(Value::as_str) == Some("local");
    match combined {
        CatalogE2eeEvidence::None => true,
        CatalogE2eeEvidence::WorkspaceSpecific => false,
        CatalogE2eeEvidence::MachineWideUnavailable => explicit_plaintext || local_scope,
    }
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
            "encryption": null,
            "encrypted": false
        })));
        assert!(is_cached_plaintext_catalog_workspace(&json!({
            "workspaceId": "ws-1",
            "encrypted": null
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
            ("encrypted", json!("true")),
            ("encrypted", json!("false")),
            ("encrypted", json!(1)),
            ("encrypted", json!(0)),
            ("encrypted", json!({})),
            ("encrypted", json!([])),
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
    fn classify_top_level_e2ee_and_sidecar_distinguish_workspace_vs_machine_wide() {
        let catalog = json!({
            "e2ee": {
                "ws-marked": {"genesisHash": "aa"},
                "ws-null": null
            }
        });
        assert_eq!(
            classify_catalog_top_level_e2ee(&catalog, "ws-marked"),
            CatalogE2eeEvidence::WorkspaceSpecific
        );
        assert_eq!(
            classify_catalog_top_level_e2ee(&catalog, "ws-null"),
            CatalogE2eeEvidence::None
        );
        assert_eq!(
            classify_catalog_top_level_e2ee(&catalog, "ws-absent"),
            CatalogE2eeEvidence::None
        );
        assert_eq!(
            classify_catalog_top_level_e2ee(&json!({}), "ws-absent"),
            CatalogE2eeEvidence::None
        );
        assert_eq!(
            classify_catalog_top_level_e2ee(&json!({"e2ee": null}), "ws-absent"),
            CatalogE2eeEvidence::None
        );
        for corrupt in [json!(true), json!([]), json!("yes"), json!(42)] {
            assert_eq!(
                classify_catalog_top_level_e2ee(&json!({"e2ee": corrupt}), "ws-1"),
                CatalogE2eeEvidence::MachineWideUnavailable,
                "expected corrupt top-level e2ee {corrupt} to be MachineWideUnavailable"
            );
        }

        let clean_sidecar = json!({"workspaces": [{"workspaceId": "ws-e2ee"}]}).to_string();
        assert_eq!(
            classify_e2ee_sidecar_doc(&clean_sidecar, "ws-e2ee"),
            CatalogE2eeEvidence::WorkspaceSpecific
        );
        assert_eq!(
            classify_e2ee_sidecar_doc(&clean_sidecar, "ws-other"),
            CatalogE2eeEvidence::None
        );
        assert_eq!(
            classify_e2ee_sidecar_doc("{not json", "ws-other"),
            CatalogE2eeEvidence::MachineWideUnavailable
        );
        assert_eq!(
            classify_e2ee_sidecar_doc("{}", "ws-other"),
            CatalogE2eeEvidence::MachineWideUnavailable
        );
        let mixed_sidecar = json!({
            "workspaces": [
                {"workspaceId": 123},
                {"workspaceId": "ws-e2ee"}
            ]
        })
        .to_string();
        assert_eq!(
            classify_e2ee_sidecar_doc(&mixed_sidecar, "ws-e2ee"),
            CatalogE2eeEvidence::WorkspaceSpecific
        );
        assert_eq!(
            classify_e2ee_sidecar_doc(&mixed_sidecar, "ws-other"),
            CatalogE2eeEvidence::MachineWideUnavailable
        );
        for bad_row in [
            json!({}),
            json!({"workspaceId": null}),
            json!({"workspaceId": ""}),
            json!({"workspaceId": "   "}),
            json!({"workspaceId": 99}),
        ] {
            let doc = json!({"workspaces": [bad_row]}).to_string();
            assert_eq!(
                classify_e2ee_sidecar_doc(&doc, "ws-other"),
                CatalogE2eeEvidence::MachineWideUnavailable
            );
        }
    }

    #[test]
    fn allows_cached_plaintext_separates_machine_wide_from_workspace_specific() {
        let omitted_cloud = json!({"workspaceId": "ws-cloud", "state": "active"});
        let explicit_cloud =
            json!({"workspaceId": "ws-cloud", "state": "active", "contentMode": "plaintext"});
        let slug_local_cloud =
            json!({"workspaceId": "ws-cloud", "state": "active", "slug": "local"});
        let empty = json!({});

        assert!(!allows_cached_plaintext_catalog_workspace(
            &empty,
            &omitted_cloud,
            "ws-cloud",
            CatalogE2eeEvidence::MachineWideUnavailable
        ));
        assert!(allows_cached_plaintext_catalog_workspace(
            &empty,
            &explicit_cloud,
            "ws-cloud",
            CatalogE2eeEvidence::MachineWideUnavailable
        ));
        assert!(allows_cached_plaintext_catalog_workspace(
            &empty,
            &slug_local_cloud,
            "ws-cloud",
            CatalogE2eeEvidence::MachineWideUnavailable
        ));
        assert!(!allows_cached_plaintext_catalog_workspace(
            &empty,
            &explicit_cloud,
            "ws-cloud",
            CatalogE2eeEvidence::WorkspaceSpecific
        ));
        assert!(!allows_cached_plaintext_catalog_workspace(
            &empty,
            &slug_local_cloud,
            "ws-cloud",
            CatalogE2eeEvidence::WorkspaceSpecific
        ));
    }
}
