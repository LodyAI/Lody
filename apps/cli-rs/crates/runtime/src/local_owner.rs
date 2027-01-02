//! Shared machine-owner resolution for legacy `"local"`, pure-local `lw_*`, and
//! cloud workspaces across plugin MCP mounts, plugin workflow providers, plugin
//! session events, and GitHub credential isolation.
//!
//! Aligns with stable TypeScript (`apps/cli/src/commands/start.ts:493-501`,
//! `apps/cli/src/lib/cli-platform.ts:70-96,127-140`,
//! `apps/cli/src/session/session-manager.ts:783-784,1216,1664-1676`,
//! `apps/cli/src/plugins/session-turn-events.ts:51,108`) and
//! `machine_agent_config.rs` (`read_workspace_catalog` / `read_expected_machine_owner`).

use crate::text::non_empty_str;
use lody_ports::WorkspaceId;
use serde_json::Value;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

const LOCAL_WORKSPACE_ID: &str = "local";
const LOCAL_USER_ID_PREFIX: &str = "local:";
const LOCAL_HOST_USER_ID: &str = "local-host";

/// Returns `true` when `user_id` is a local-only identity (`local:*` or `local-host`)
/// that must never be accepted as a cloud workspace owner.
pub(crate) fn is_local_identity(user_id: &str) -> bool {
    let trimmed = user_id.trim();
    trimmed == LOCAL_HOST_USER_ID || trimmed.starts_with(LOCAL_USER_ID_PREFIX)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum WorkspaceMachineOwner {
    /// Legacy `"local"` workspace (kept compatible with `"local-host"` and optional
    /// daemon account without requiring `local-identity.json`).
    LegacyLocal {
        worker_user_id: String,
        daemon_account_id: Option<String>,
    },
    /// Verified pure-local `lw_*` workspace owned by `local:<id>` from `local-identity.json`.
    VerifiedLocal { local_owner_id: String },
    /// Cloud or remote workspace owned by the daemon's verified non-local account ID.
    CloudAccount { account_id: String },
    /// Owner could not be verified (fail closed: never treated as machine owner).
    Unverified,
}

impl WorkspaceMachineOwner {
    /// Determines whether `requester_user_id` is the verified machine owner for plugin
    /// MCP / workflow provider authorization.
    pub(crate) fn is_machine_owner(&self, requester_user_id: &str) -> bool {
        let requester = requester_user_id.trim();
        if requester.is_empty() {
            return false;
        }
        match self {
            Self::LegacyLocal {
                daemon_account_id, ..
            } => {
                requester == LOCAL_HOST_USER_ID
                    || daemon_account_id
                        .as_deref()
                        .is_some_and(|id| requester == id)
            }
            Self::VerifiedLocal { local_owner_id } => requester == local_owner_id,
            Self::CloudAccount { account_id } => {
                !is_local_identity(requester) && requester == account_id
            }
            Self::Unverified => false,
        }
    }

    /// Returns the `userId` passed to the plugin worker for this workspace.
    pub(crate) fn worker_user_id(&self, fallback_account_id: Option<&str>) -> String {
        match self {
            Self::LegacyLocal { worker_user_id, .. } => worker_user_id.clone(),
            Self::VerifiedLocal { local_owner_id } => local_owner_id.clone(),
            Self::CloudAccount { account_id } => account_id.clone(),
            Self::Unverified => fallback_account_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(LOCAL_HOST_USER_ID)
                .to_owned(),
        }
    }

    /// Verifies that a session belongs to the machine owner before emitting plugin
    /// session events (`session.interaction.resolved`, `session.turn.completed`),
    /// returning the worker `userId` when admitted.
    pub(crate) fn session_event_owner(&self, meta_owner_user_id: Option<&str>) -> Option<String> {
        let meta_owner = meta_owner_user_id.map(str::trim).filter(|s| !s.is_empty());
        match self {
            Self::LegacyLocal { worker_user_id, .. } => meta_owner
                .is_none_or(|owner| owner == LOCAL_HOST_USER_ID || owner == worker_user_id)
                .then(|| worker_user_id.clone()),
            Self::VerifiedLocal { local_owner_id } => {
                (meta_owner == Some(local_owner_id.as_str())).then(|| local_owner_id.clone())
            }
            Self::CloudAccount { account_id } => meta_owner
                .filter(|owner| !is_local_identity(owner) && *owner == account_id.as_str())
                .map(|_| account_id.clone()),
            Self::Unverified => None,
        }
    }

    /// Determines whether `session_owner` is the machine owner for GitHub credential
    /// isolation (`non_owner_isolation = !is_owner`).
    pub(crate) fn is_github_cred_owner(&self, session_owner: Option<&str>) -> bool {
        let owner = session_owner.map(str::trim).filter(|s| !s.is_empty());
        match self {
            Self::LegacyLocal { .. } => true,
            Self::VerifiedLocal { local_owner_id } => owner == Some(local_owner_id.as_str()),
            Self::CloudAccount { account_id } => {
                owner.is_some_and(|req| !is_local_identity(req) && req == account_id.as_str())
            }
            Self::Unverified => false,
        }
    }

    /// Owner account ID used to scope the Git credential broker for this workspace.
    pub(crate) fn github_broker_owner(&self) -> Option<String> {
        match self {
            Self::LegacyLocal {
                daemon_account_id, ..
            } => daemon_account_id.clone(),
            Self::VerifiedLocal { local_owner_id } => Some(local_owner_id.clone()),
            Self::CloudAccount { account_id } => Some(account_id.clone()),
            Self::Unverified => None,
        }
    }
}

/// Resolves the verified machine owner for `workspace_id`.
///
/// - Legacy `"local"` preserves existing compatibility with `"local-host"` and any
///   authenticated daemon account.
/// - Pure-local `lw_*` workspaces verify `local-identity.json` (`local:<id>`) and
///   fail-closed validate `workspace-catalog.json` when present (allowing a missing
///   catalog file consistent with `machine_agent_config.rs`, while rejecting corrupt,
///   unreadable, shared, encrypted, or foreign-machine catalogs).
/// - Cloud workspaces accept only a non-local `daemon_account_id` and reject any
///   `local:*` or `"local-host"` identity.
pub(crate) fn resolve_workspace_machine_owner(
    workspace_id: &WorkspaceId,
    machine_id: &str,
    daemon_account_id: Option<&str>,
    data_dir: Option<&Path>,
) -> WorkspaceMachineOwner {
    let known_account = daemon_account_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    if workspace_id.0 == LOCAL_WORKSPACE_ID {
        let worker_user_id = known_account
            .clone()
            .unwrap_or_else(|| LOCAL_HOST_USER_ID.to_owned());
        return WorkspaceMachineOwner::LegacyLocal {
            worker_user_id,
            daemon_account_id: known_account,
        };
    }

    if lody_ports::is_local_workspace_id(&workspace_id.0) {
        return match resolve_verified_local_workspace_owner(data_dir, workspace_id, machine_id) {
            Some(local_owner_id) => WorkspaceMachineOwner::VerifiedLocal { local_owner_id },
            None => WorkspaceMachineOwner::Unverified,
        };
    }

    match known_account.filter(|id| !is_local_identity(id)) {
        Some(account_id) => WorkspaceMachineOwner::CloudAccount { account_id },
        None => WorkspaceMachineOwner::Unverified,
    }
}

fn resolve_verified_local_workspace_owner(
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> Option<String> {
    let dir = data_dir?;
    let local_owner_id = read_verified_local_identity(dir)?;
    if !validate_local_workspace_catalog(dir, workspace_id, machine_id, &local_owner_id) {
        return None;
    }
    Some(local_owner_id)
}

fn read_verified_local_identity(data_dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(data_dir.join("local-identity.json")).ok()?;
    let parsed = serde_json::from_str::<Value>(&raw).ok()?;
    let raw_uid = parsed.get("userId").and_then(Value::as_str)?;
    if raw_uid.trim() != raw_uid || raw_uid.chars().any(char::is_control) {
        return None;
    }
    let suffix = raw_uid.strip_prefix(LOCAL_USER_ID_PREFIX)?;
    if suffix.is_empty() {
        return None;
    }
    Some(raw_uid.to_owned())
}

fn validate_local_workspace_catalog(
    data_dir: &Path,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    local_owner_id: &str,
) -> bool {
    let catalog_path = data_dir.join("workspace-catalog.json");
    let raw = match fs::read_to_string(&catalog_path) {
        Ok(raw) => raw,
        // Missing catalog matches `machine_agent_config.rs` (falls back to `local-identity.json`).
        Err(err) if err.kind() == ErrorKind::NotFound => return true,
        // Unreadable or non-file catalog always fails closed.
        Err(_) => return false,
    };
    let Ok(catalog) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let Some(rows) = catalog.get("workspaces").and_then(Value::as_array) else {
        return false;
    };
    if catalog
        .get("e2ee")
        .and_then(Value::as_object)
        .is_some_and(|map| map.contains_key(&workspace_id.0))
    {
        return false;
    }
    if let Some(catalog_uid) = non_empty_str(catalog.pointer("/identity/userId"))
        && catalog_uid.starts_with(LOCAL_USER_ID_PREFIX)
        && catalog_uid != local_owner_id
    {
        return false;
    }
    if let Some(catalog_mid) = non_empty_str(catalog.pointer("/machine/machineId"))
        && !machine_id.is_empty()
        && catalog_mid != machine_id
    {
        return false;
    }

    let Some(row) = rows
        .iter()
        .find(|r| r.get("workspaceId").and_then(Value::as_str) == Some(workspace_id.0.as_str()))
    else {
        return true;
    };

    if row.get("state").and_then(Value::as_str).unwrap_or("active") != "active" {
        return false;
    }
    if row.get("remoteMissingAt").is_some_and(|v| !v.is_null()) {
        return false;
    }
    if row
        .get("role")
        .and_then(Value::as_str)
        .is_some_and(|role| role != "owner")
    {
        return false;
    }
    if row
        .get("contentMode")
        .and_then(Value::as_str)
        .is_some_and(|mode| mode != "plaintext")
    {
        return false;
    }
    if row
        .get("genesisHash")
        .is_some_and(|v| !v.is_null() && v.as_str() != Some(""))
    {
        return false;
    }
    if let Some(row_mid) = non_empty_str(row.pointer("/machine/machineId"))
        && !machine_id.is_empty()
        && row_mid != machine_id
    {
        return false;
    }
    if let Some(ws_owner) = non_empty_str(row.pointer("/accessSnapshot/ownerUserId"))
        && ws_owner != local_owner_id
    {
        return false;
    }
    if row
        .get("memberAccessSnapshots")
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty())
    {
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn resolves_local_owner_and_fails_closed_on_invalid_identity_or_catalog_edge_cases() {
        let dir = tempfile::tempdir().expect("tempdir");
        let ws = WorkspaceId("lw_unit_1".to_owned());

        // Missing data_dir fails closed for lw_*.
        assert_eq!(
            resolve_workspace_machine_owner(&ws, "m-1", None, None),
            WorkspaceMachineOwner::Unverified
        );

        // Invalid local-identity.json shapes fail closed.
        for bad in [
            r#"{"userId":"local:"}"#,
            r#"{"userId":"cloud-user"}"#,
            r#"{"userId":"local-host"}"#,
            r#"{"userId":"local:me\n"}"#,
            "{not json",
        ] {
            fs::write(dir.path().join("local-identity.json"), bad).expect("write");
            assert_eq!(
                resolve_workspace_machine_owner(&ws, "m-1", None, Some(dir.path())),
                WorkspaceMachineOwner::Unverified,
                "bad identity {bad} must fail closed"
            );
        }

        // Valid local-identity.json + missing catalog succeeds (signed-out & signed-in).
        fs::write(
            dir.path().join("local-identity.json"),
            r#"{"userId":"local:abc123"}"#,
        )
        .expect("write");
        for daemon_acct in [None, Some("cloud-user-1")] {
            let resolved =
                resolve_workspace_machine_owner(&ws, "m-1", daemon_acct, Some(dir.path()));
            assert_eq!(
                resolved,
                WorkspaceMachineOwner::VerifiedLocal {
                    local_owner_id: "local:abc123".to_owned(),
                }
            );
            assert!(resolved.is_machine_owner("local:abc123"));
            assert!(!resolved.is_machine_owner("local:other"));
            assert!(!resolved.is_machine_owner("local-host"));
            assert!(!resolved.is_machine_owner("cloud-user-1"));
        }

        // Catalog edge cases that must fail closed.
        for (label, doc) in [
            (
                "missing workspaces array",
                json!({ "version": 1, "identity": { "userId": "local:abc123" } }),
            ),
            (
                "top-level e2ee entry",
                json!({
                    "version": 1,
                    "e2ee": { "lw_unit_1": { "genesisHash": "aa" } },
                    "workspaces": [{ "workspaceId": "lw_unit_1", "role": "owner", "state": "active" }]
                }),
            ),
            (
                "remote_missing state",
                json!({
                    "version": 1,
                    "workspaces": [{ "workspaceId": "lw_unit_1", "role": "owner", "state": "remote_missing" }]
                }),
            ),
            (
                "remoteMissingAt present",
                json!({
                    "version": 1,
                    "workspaces": [{ "workspaceId": "lw_unit_1", "role": "owner", "state": "active", "remoteMissingAt": 123 }]
                }),
            ),
            (
                "genesisHash present",
                json!({
                    "version": 1,
                    "workspaces": [{ "workspaceId": "lw_unit_1", "role": "owner", "state": "active", "genesisHash": "deadbeef" }]
                }),
            ),
            (
                "top-level machine mismatch",
                json!({
                    "version": 1,
                    "machine": { "machineId": "m-other" },
                    "workspaces": []
                }),
            ),
        ] {
            fs::write(
                dir.path().join("workspace-catalog.json"),
                serde_json::to_vec(&doc).unwrap(),
            )
            .expect("write");
            assert_eq!(
                resolve_workspace_machine_owner(&ws, "m-1", None, Some(dir.path())),
                WorkspaceMachineOwner::Unverified,
                "{label} must fail closed"
            );
        }

        // Signed-in cloud catalog without an lw_* row still allows verified local-identity.json
        // when machine matches.
        fs::write(
            dir.path().join("workspace-catalog.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "identity": { "userId": "cloud-user-1" },
                "machine": { "machineId": "m-1" },
                "workspaces": [{ "workspaceId": "ws-cloud-1", "role": "owner", "state": "active" }]
            }))
            .unwrap(),
        )
        .expect("write");
        assert_eq!(
            resolve_workspace_machine_owner(&ws, "m-1", Some("cloud-user-1"), Some(dir.path())),
            WorkspaceMachineOwner::VerifiedLocal {
                local_owner_id: "local:abc123".to_owned(),
            }
        );

        // Cloud workspace rejects local:* and local-host regardless of daemon_account_id.
        let cloud_ws = WorkspaceId("ws-cloud-1".to_owned());
        for acct in [None, Some("local:abc123"), Some("local-host")] {
            let resolved =
                resolve_workspace_machine_owner(&cloud_ws, "m-1", acct, Some(dir.path()));
            assert_eq!(resolved, WorkspaceMachineOwner::Unverified);
            assert!(!resolved.is_machine_owner("local:abc123"));
            assert!(!resolved.is_machine_owner("local-host"));
        }
        let cloud_resolved = resolve_workspace_machine_owner(
            &cloud_ws,
            "m-1",
            Some("cloud-user-1"),
            Some(dir.path()),
        );
        assert!(cloud_resolved.is_machine_owner("cloud-user-1"));
        assert!(!cloud_resolved.is_machine_owner("local:abc123"));
        assert!(!cloud_resolved.is_machine_owner("local-host"));
    }
}
