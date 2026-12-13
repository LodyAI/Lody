use crate::loro_session_lifecycle::ArchiveTombstoneMap;
use crate::loro_session_runner::LoroSessionRunner;
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind, PortResult, SessionId,
    WorkspaceCatalogBaselineStatus, WorkspaceId, WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const RECEIPTS_FILE_NAME: &str = "local-project-delete-receipts.json";
const MAX_RESCAN_ITERATIONS: usize = 8;

/// Coordinates serialized, authorized, idempotent handling of `["cmd", "deleteLocalProject", id]`
/// rows in this machine's Flock room (`{workspaceId}:mf:{machineId}`).
#[derive(Default)]
pub(crate) struct LocalProjectDeleteCoordinator {
    workspace_locks: Mutex<BTreeMap<String, Arc<tokio::sync::Mutex<()>>>>,
    receipts: Mutex<Option<ReceiptCache>>,
}

struct ReceiptCache {
    loaded_path: Option<PathBuf>,
    watermarks: BTreeMap<(String, String), f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedReceiptFile {
    v: u32,
    machine_id: String,
    #[serde(default)]
    workspaces: BTreeMap<String, BTreeMap<String, f64>>,
}

#[derive(Debug, Clone)]
struct ParsedDeleteCommand {
    requested_at: f64,
    requested_by: Option<String>,
    cleanup_worktrees: bool,
}

impl LocalProjectDeleteCoordinator {
    fn lock_for(&self, workspace_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.workspace_locks.lock();
        Arc::clone(
            locks
                .entry(workspace_id.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    fn receipts_path(data_dir: Option<&Path>, machine_id: &str) -> Option<PathBuf> {
        let dir = data_dir?;
        let digest = hex::encode(Sha256::digest(machine_id.as_bytes()));
        let machine_key = &digest[..24];
        Some(
            dir.join("orchestration")
                .join(machine_key)
                .join(RECEIPTS_FILE_NAME),
        )
    }

    fn ensure_loaded_watermarks<'a>(
        guard: &'a mut Option<ReceiptCache>,
        path: Option<&Path>,
        machine_id: &str,
    ) -> PortResult<&'a mut ReceiptCache> {
        let needs_reload = match guard.as_ref() {
            Some(cache) => cache.loaded_path.as_deref() != path,
            None => true,
        };
        if needs_reload {
            let watermarks = match path {
                Some(file_path) => load_receipts_from_disk(file_path, machine_id)?,
                None => BTreeMap::new(),
            };
            *guard = Some(ReceiptCache {
                loaded_path: path.map(Path::to_path_buf),
                watermarks,
            });
        }
        guard.as_mut().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "receipt cache failed to initialize",
            )
        })
    }

    fn confirmed_requested_at(
        &self,
        data_dir: Option<&Path>,
        machine_id: &str,
        workspace_id: &str,
        local_project_id: &str,
    ) -> PortResult<Option<f64>> {
        let path = Self::receipts_path(data_dir, machine_id);
        let mut guard = self.receipts.lock();
        let cache = Self::ensure_loaded_watermarks(&mut guard, path.as_deref(), machine_id)?;
        Ok(cache
            .watermarks
            .get(&(workspace_id.to_string(), local_project_id.to_string()))
            .copied())
    }

    fn record_confirmation(
        &self,
        data_dir: Option<&Path>,
        machine_id: &str,
        workspace_id: &str,
        local_project_id: &str,
        requested_at: f64,
    ) -> PortResult<()> {
        let path = Self::receipts_path(data_dir, machine_id);
        let mut guard = self.receipts.lock();
        let cache = Self::ensure_loaded_watermarks(&mut guard, path.as_deref(), machine_id)?;
        let key = (workspace_id.to_string(), local_project_id.to_string());
        if cache
            .watermarks
            .get(&key)
            .is_some_and(|prev| requested_at <= *prev)
        {
            return Ok(());
        }
        let mut next = cache.watermarks.clone();
        next.insert(key, requested_at);
        if let Some(file_path) = path.as_deref() {
            write_receipts_to_disk(file_path, machine_id, &next)?;
        }
        cache.watermarks = next;
        Ok(())
    }
}

fn load_receipts_from_disk(
    path: &Path,
    machine_id: &str,
) -> PortResult<BTreeMap<(String, String), f64>> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(err) => {
            return Err(PortError::from_source(
                PortErrorKind::Unavailable,
                format!(
                    "failed to read delete-local-project receipts at {}",
                    path.display()
                ),
                err,
            ));
        }
    };
    let parsed: PersistedReceiptFile = serde_json::from_str(&raw).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Unavailable,
            format!(
                "corrupt delete-local-project receipts at {}",
                path.display()
            ),
            err,
        )
    })?;
    if parsed.v != 1 || parsed.machine_id != machine_id {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "delete-local-project receipt file machine mismatch or unsupported version",
        ));
    }
    let mut out = BTreeMap::new();
    for (ws, projects) in parsed.workspaces {
        for (pid, requested_at) in projects {
            if !requested_at.is_finite() {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "corrupt non-finite timestamp in delete-local-project receipts",
                ));
            }
            out.insert((ws.clone(), pid), requested_at);
        }
    }
    Ok(out)
}

fn write_receipts_to_disk(
    path: &Path,
    machine_id: &str,
    watermarks: &BTreeMap<(String, String), f64>,
) -> PortResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            PortError::from_source(
                PortErrorKind::Unavailable,
                format!("failed to create receipt dir {}", parent.display()),
                err,
            )
        })?;
    }
    let mut workspaces: BTreeMap<String, BTreeMap<String, f64>> = BTreeMap::new();
    for ((ws, pid), requested_at) in watermarks {
        workspaces
            .entry(ws.clone())
            .or_default()
            .insert(pid.clone(), *requested_at);
    }
    let doc = PersistedReceiptFile {
        v: 1,
        machine_id: machine_id.to_string(),
        workspaces,
    };
    let encoded = serde_json::to_vec_pretty(&doc).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            "encode delete-local-project receipts",
            err,
        )
    })?;
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, encoded).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Unavailable,
            format!("write temp receipts {}", tmp_path.display()),
            err,
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
            .log_debug_if_err("local_project_delete.chmod_receipts_tmp");
    }
    fs::rename(&tmp_path, path).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Unavailable,
            format!("rename receipts {}", path.display()),
            err,
        )
    })?;
    Ok(())
}

fn non_empty_trimmed_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn parse_cleanup_item(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    obj.get("sessionId").is_some_and(Value::is_string)
        && obj.get("title").is_some_and(Value::is_string)
        && obj.get("path").is_some_and(Value::is_string)
}

fn is_valid_cleanup_result(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if !obj
        .get("completedAt")
        .and_then(Value::as_f64)
        .is_some_and(f64::is_finite)
    {
        return false;
    }
    let Some(deleted) = obj.get("deleted").and_then(Value::as_array) else {
        return false;
    };
    let Some(skipped_dirty) = obj.get("skippedDirty").and_then(Value::as_array) else {
        return false;
    };
    let Some(failed) = obj.get("failed").and_then(Value::as_array) else {
        return false;
    };
    deleted.iter().all(parse_cleanup_item)
        && skipped_dirty.iter().all(parse_cleanup_item)
        && failed.iter().all(|item| {
            parse_cleanup_item(item)
                && item
                    .as_object()
                    .and_then(|m| m.get("message"))
                    .is_some_and(Value::is_string)
        })
}

fn parse_delete_local_project_command(value: &Value) -> Option<ParsedDeleteCommand> {
    let obj = value.as_object()?;
    let version_ok = obj
        .get("v")
        .and_then(Value::as_f64)
        .is_some_and(|v| v == 1.0);
    if !version_ok {
        return None;
    }
    let requested_at = obj
        .get("requestedAt")
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())?;

    let mut requested_by = None;
    if let Some(val) = obj.get("requestedBy").filter(|v| !v.is_null()) {
        let s = val.as_str()?;
        requested_by = Some(s.to_string());
    }
    if let Some(val) = obj.get("projectName").filter(|v| !v.is_null())
        && !val.is_string()
    {
        return None;
    }
    if let Some(val) = obj.get("originalRootPath").filter(|v| !v.is_null())
        && !val.is_string()
    {
        return None;
    }
    let mut cleanup_worktrees = false;
    if let Some(val) = obj.get("cleanupWorktrees").filter(|v| !v.is_null()) {
        if val.as_bool() != Some(true) {
            return None;
        }
        cleanup_worktrees = true;
    }
    if let Some(val) = obj.get("status").filter(|v| !v.is_null()) {
        if val.as_str() != Some("completed") {
            return None;
        }
        // Already completed; leave for client acknowledgement or cleanup.
        return None;
    }
    if let Some(val) = obj.get("cleanupResult").filter(|v| !v.is_null())
        && !is_valid_cleanup_result(val)
    {
        return None;
    }

    Some(ParsedDeleteCommand {
        requested_at,
        requested_by,
        cleanup_worktrees,
    })
}

fn has_e2ee_evidence(workspace: &Value) -> bool {
    workspace.get("contentMode").and_then(Value::as_str) == Some("e2ee")
        || workspace
            .get("genesisHash")
            .and_then(Value::as_str)
            .is_some_and(|hash| !hash.trim().is_empty())
        || ["e2eeBinding", "e2ee", "encryption"]
            .iter()
            .any(|key| workspace.get(*key).is_some_and(|value| !value.is_null()))
}

#[derive(Debug, Clone)]
enum CatalogWorkspaceEvidence {
    ConfirmedLocalStandalone {
        owner_user_id: Option<String>,
    },
    ConfirmedRemote {
        owner_user_id: Option<String>,
    },
    AbsentOrUnlisted {
        local_only_identity: bool,
        identity_user_id: Option<String>,
    },
}

struct VerifiedWorkspaceOwner {
    owner_user_id: String,
    catalog_evidence: CatalogWorkspaceEvidence,
}

fn is_local_workspace_id(workspace_id: &WorkspaceId) -> bool {
    workspace_id.0 == "local" || workspace_id.0.starts_with("lw_")
}

fn is_local_catalog_entry(workspace_id: &str, entry: &Value) -> bool {
    workspace_id == "local"
        || workspace_id.starts_with("lw_")
        || entry.get("slug").and_then(Value::as_str) == Some("local")
}

fn inspect_workspace_catalog_evidence(
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> PortResult<CatalogWorkspaceEvidence> {
    let Some(dir) = data_dir else {
        return Ok(CatalogWorkspaceEvidence::AbsentOrUnlisted {
            local_only_identity: false,
            identity_user_id: None,
        });
    };
    let catalog_path = dir.join("workspace-catalog.json");
    let raw = match fs::read_to_string(&catalog_path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Ok(CatalogWorkspaceEvidence::AbsentOrUnlisted {
                local_only_identity: false,
                identity_user_id: None,
            });
        }
        Err(err) => {
            return Err(PortError::from_source(
                PortErrorKind::Unavailable,
                "cannot read workspace-catalog.json",
                err,
            ));
        }
    };
    let parsed: Value = serde_json::from_str(&raw).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Unavailable,
            "invalid workspace-catalog.json",
            err,
        )
    })?;
    if !parsed.is_object() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "workspace-catalog.json root must be an object",
        ));
    }
    if let Some(cat_mid) = non_empty_trimmed_str(parsed.pointer("/machine/machineId"))
        && cat_mid != machine_id
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "workspace-catalog.json machineId does not match local machine",
        ));
    }

    let identity_uid = non_empty_trimmed_str(parsed.pointer("/identity/userId"));
    if let Some(workspaces) = parsed.get("workspaces").and_then(Value::as_array) {
        if let Some(entry) = workspaces.iter().find(|row| {
            row.get("workspaceId").and_then(Value::as_str) == Some(workspace_id.0.as_str())
        }) {
            if has_e2ee_evidence(entry) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "refusing local project delete in encrypted catalog workspace",
                ));
            }
            if entry
                .get("state")
                .and_then(Value::as_str)
                .is_some_and(|state| state != "active")
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "workspace is not active in workspace-catalog.json",
                ));
            }
            let is_local_ws = is_local_catalog_entry(&workspace_id.0, entry);
            if !is_local_ws && entry.get("contentMode").and_then(Value::as_str) != Some("plaintext")
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "workspace contentMode is not plaintext",
                ));
            }
            if is_local_ws
                && entry
                    .get("role")
                    .and_then(Value::as_str)
                    .is_some_and(|role| role != "owner")
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "local workspace catalog entry must have owner role",
                ));
            }
            let expected_owner =
                non_empty_trimmed_str(entry.pointer("/accessSnapshot/ownerUserId"))
                    .or(identity_uid);
            return Ok(if is_local_ws {
                CatalogWorkspaceEvidence::ConfirmedLocalStandalone {
                    owner_user_id: expected_owner,
                }
            } else {
                CatalogWorkspaceEvidence::ConfirmedRemote {
                    owner_user_id: expected_owner,
                }
            });
        }

        let all_entries_local = workspaces.iter().all(|row| {
            row.get("workspaceId")
                .and_then(Value::as_str)
                .is_some_and(|id| is_local_catalog_entry(id, row))
        });
        let local_only_identity = identity_uid
            .as_deref()
            .is_some_and(|uid| uid.starts_with("local:"))
            && all_entries_local;
        return Ok(CatalogWorkspaceEvidence::AbsentOrUnlisted {
            local_only_identity,
            identity_user_id: identity_uid,
        });
    }

    Ok(CatalogWorkspaceEvidence::AbsentOrUnlisted {
        local_only_identity: identity_uid
            .as_deref()
            .is_some_and(|uid| uid.starts_with("local:")),
        identity_user_id: identity_uid,
    })
}

fn is_confirmed_local_standalone(
    evidence: &CatalogWorkspaceEvidence,
    workspace_id: &WorkspaceId,
) -> bool {
    match evidence {
        CatalogWorkspaceEvidence::ConfirmedLocalStandalone { .. } => true,
        CatalogWorkspaceEvidence::ConfirmedRemote { .. } => false,
        CatalogWorkspaceEvidence::AbsentOrUnlisted {
            local_only_identity,
            ..
        } => *local_only_identity && is_local_workspace_id(workspace_id),
    }
}

fn resolve_verified_machine_owner(
    runner: &LoroSessionRunner,
    workspace_id: &WorkspaceId,
) -> PortResult<Option<VerifiedWorkspaceOwner>> {
    let mode = runner
        .deps()
        .engine
        .read_workspace_security_mode(workspace_id)?;
    if mode != WorkspaceSecurityMode::Plaintext {
        return Ok(None);
    }

    let mid = &runner.deps().machine_id.0;
    let catalog_evidence =
        match inspect_workspace_catalog_evidence(runner.data_dir(), workspace_id, mid) {
            Ok(evidence) => evidence,
            Err(err) => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    machine_id = %mid,
                    error = %err,
                    "local_project_delete.catalog_unconfirmed"
                );
                return Ok(None);
            }
        };
    let expected_catalog_owner = match &catalog_evidence {
        CatalogWorkspaceEvidence::ConfirmedLocalStandalone { owner_user_id }
        | CatalogWorkspaceEvidence::ConfirmedRemote { owner_user_id } => owner_user_id.clone(),
        CatalogWorkspaceEvidence::AbsentOrUnlisted {
            identity_user_id, ..
        } if is_local_workspace_id(workspace_id) => identity_user_id.clone(),
        CatalogWorkspaceEvidence::AbsentOrUnlisted { .. } => None,
    };

    let dp = runner.data_plane();
    let machine_room_id = format!("machine-{mid}");
    let exists = dp
        .flock_get_value(workspace_id, &DataPlaneRoom::Meta, &["e", &machine_room_id])?
        .and_then(|v| v.as_bool())
        == Some(true);
    if !exists {
        return Ok(None);
    }

    let map_doc =
        dp.flock_get_value(workspace_id, &DataPlaneRoom::Meta, &["m", &machine_room_id])?;
    let map_obj = map_doc.as_ref().and_then(Value::as_object);

    let deleted_field = dp
        .flock_get_value(
            workspace_id,
            &DataPlaneRoom::Meta,
            &["m", &machine_room_id, "deleted"],
        )?
        .or_else(|| map_obj.and_then(|m| m.get("deleted")).cloned())
        .and_then(|v| v.as_bool())
        == Some(true);
    let is_deleted_field = dp
        .flock_get_value(
            workspace_id,
            &DataPlaneRoom::Meta,
            &["m", &machine_room_id, "isDeleted"],
        )?
        .or_else(|| map_obj.and_then(|m| m.get("isDeleted")).cloned())
        .and_then(|v| v.as_bool())
        == Some(true);
    if deleted_field || is_deleted_field {
        return Ok(None);
    }

    let meta_mid = dp
        .flock_get_value(
            workspace_id,
            &DataPlaneRoom::Meta,
            &["m", &machine_room_id, "id"],
        )?
        .or_else(|| map_obj.and_then(|m| m.get("id")).cloned());
    if let Some(id_val) = meta_mid.filter(|v| !v.is_null())
        && id_val.as_str() != Some(mid.as_str())
    {
        return Ok(None);
    }

    let meta_owner = dp
        .flock_get_value(
            workspace_id,
            &DataPlaneRoom::Meta,
            &["m", &machine_room_id, "ownerUserId"],
        )?
        .or_else(|| map_obj.and_then(|m| m.get("ownerUserId")).cloned());
    let Some(owner_user_id) = non_empty_trimmed_str(meta_owner.as_ref()) else {
        return Ok(None);
    };

    if let Some(catalog_owner) = expected_catalog_owner
        && catalog_owner != owner_user_id
    {
        return Ok(None);
    }

    Ok(Some(VerifiedWorkspaceOwner {
        owner_user_id,
        catalog_evidence,
    }))
}

fn is_command_authorized_for_owner(cmd: &ParsedDeleteCommand, owner_user_id: &str) -> bool {
    let Some(req_by) = cmd.requested_by.as_deref().map(str::trim) else {
        return false;
    };
    !req_by.is_empty() && req_by == owner_user_id
}

fn should_apply_delete_command(project: &Value, requested_at: f64) -> PortResult<bool> {
    let Some(obj) = project.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "localProject row must be an object",
        ));
    };
    match obj.get("createdAtMs").filter(|v| !v.is_null()) {
        None => Ok(0.0 <= requested_at),
        Some(val) => {
            let Some(created_at_ms) = val.as_f64().filter(|n| n.is_finite()) else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "localProject createdAtMs must be a finite number",
                ));
            };
            Ok(created_at_ms <= requested_at)
        }
    }
}

fn member_source_matches_local_project(
    source: &Value,
    machine_id: &str,
    local_project_id: &str,
    github_repo_full_name: Option<&str>,
) -> bool {
    let Some(obj) = source.as_object() else {
        return false;
    };
    match obj.get("kind").and_then(Value::as_str) {
        Some("local") => {
            obj.get("machineId").and_then(Value::as_str) == Some(machine_id)
                && obj.get("localProjectId").and_then(Value::as_str) == Some(local_project_id)
        }
        Some("github") => {
            obj.get("preferLocal").and_then(Value::as_bool) == Some(true)
                && github_repo_full_name.is_some_and(|gh| {
                    obj.get("repoFullName")
                        .and_then(Value::as_str)
                        .is_some_and(|repo| repo.eq_ignore_ascii_case(gh))
                })
        }
        _ => false,
    }
}

fn project_github_repo_full_name(project: &Value) -> Option<String> {
    if let Some(direct) = non_empty_trimmed_str(project.get("githubRepoFullName")) {
        return Some(direct);
    }
    let remote = project.get("remoteRepo")?.as_object()?;
    if remote.get("provider").and_then(Value::as_str) != Some("github") {
        return None;
    }
    let base_url = non_empty_trimmed_str(remote.get("baseUrl"))?;
    if !base_url.eq_ignore_ascii_case("https://github.com") {
        return None;
    }
    non_empty_trimmed_str(remote.get("repoPath"))
}

fn is_local_project_referenced(
    project: &Value,
    machine_id: &str,
    local_project_id: &str,
    workspace_projects: &[(Vec<String>, Value)],
    alive_sessions: &[(String, serde_json::Map<String, Value>)],
) -> bool {
    let github_repo = project_github_repo_full_name(project);
    let gh_ref = github_repo.as_deref();

    for (key, group_val) in workspace_projects {
        if key.first().map(String::as_str) != Some("project") {
            continue;
        }
        let Some(members) = group_val.get("members").and_then(Value::as_array) else {
            continue;
        };
        for member in members {
            if let Some(source) = member.get("source")
                && member_source_matches_local_project(source, machine_id, local_project_id, gh_ref)
            {
                return true;
            }
        }
    }

    for (_sid, fields) in alive_sessions {
        if fields
            .get("deleted")
            .or_else(|| fields.get("isDeleted"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            continue;
        }
        if fields.get("machineId").and_then(Value::as_str) != Some(machine_id) {
            continue;
        }
        let Some(members) = fields
            .get("projectRun")
            .and_then(|pr| pr.get("members"))
            .and_then(Value::as_object)
        else {
            continue;
        };
        for member in members.values() {
            if let Some(checkout) = member.get("repositoryCheckout").filter(|v| !v.is_null()) {
                let matched = checkout.get("kind").and_then(Value::as_str) == Some("local")
                    && checkout.get("machineId").and_then(Value::as_str) == Some(machine_id)
                    && checkout.get("localProjectId").and_then(Value::as_str)
                        == Some(local_project_id);
                if matched {
                    return true;
                }
            } else if let Some(src) = member.get("src")
                && member_source_matches_local_project(src, machine_id, local_project_id, gh_ref)
            {
                return true;
            }
        }
    }

    false
}

fn is_session_in_local_project_scope(
    fields: &serde_json::Map<String, Value>,
    machine_id: &str,
    local_project_id: &str,
) -> bool {
    if fields
        .get("deleted")
        .or_else(|| fields.get("isDeleted"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return false;
    }
    if fields.get("machineId").and_then(Value::as_str) != Some(machine_id) {
        return false;
    }
    let Some(project_obj) = fields.get("project").and_then(Value::as_object) else {
        return false;
    };
    let is_local = project_obj
        .get("kind")
        .or_else(|| project_obj.get("type"))
        .and_then(Value::as_str)
        == Some("local");
    if !is_local {
        return false;
    }
    non_empty_trimmed_str(
        project_obj
            .get("localProjectId")
            .or_else(|| project_obj.get("id")),
    )
    .as_deref()
        == Some(local_project_id)
}

async fn dp_read_delete_commands(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    mf_room: DataPlaneRoom,
) -> PortResult<Vec<(String, String, ParsedDeleteCommand)>> {
    let rows = tokio::task::spawn_blocking(move || {
        dp.flock_scan_prefix(&ws, &mf_room, &["cmd", "deleteLocalProject"])
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    let mut out = Vec::new();
    for (key, value) in rows {
        if key.len() != 3 || key[0] != "cmd" || key[1] != "deleteLocalProject" {
            continue;
        }
        let raw_key_id = &key[2];
        let trimmed_id = raw_key_id.trim();
        if trimmed_id.is_empty() {
            continue;
        }
        if let Some(cmd) = parse_delete_local_project_command(&value) {
            out.push((raw_key_id.clone(), trimmed_id.to_string(), cmd));
        }
    }
    out.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    Ok(out)
}

async fn dp_get_flock_value(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    room: DataPlaneRoom,
    k0: String,
    k1: String,
) -> PortResult<Option<Value>> {
    tokio::task::spawn_blocking(move || dp.flock_get_value(&ws, &room, &[&k0, &k1]))
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

async fn dp_get_delete_command_row(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    room: DataPlaneRoom,
    raw_key_id: String,
) -> PortResult<Option<ParsedDeleteCommand>> {
    let val = tokio::task::spawn_blocking(move || {
        dp.flock_get_value(&ws, &room, &["cmd", "deleteLocalProject", &raw_key_id])
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    Ok(val.as_ref().and_then(parse_delete_local_project_command))
}

async fn dp_put_flock_row(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    room: DataPlaneRoom,
    key: Vec<String>,
    value: Value,
) -> PortResult<()> {
    tokio::task::spawn_blocking(move || {
        let key_refs: Vec<&str> = key.iter().map(String::as_str).collect();
        dp.flock_put_batch(&ws, &room, &[(&key_refs, &value)])
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

async fn dp_delete_flock_row(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    room: DataPlaneRoom,
    key: Vec<String>,
) -> PortResult<()> {
    tokio::task::spawn_blocking(move || {
        let key_refs: Vec<&str> = key.iter().map(String::as_str).collect();
        dp.flock_delete_key(&ws, &room, &key_refs)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

async fn dp_inspect_catalog_baseline(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
) -> PortResult<WorkspaceCatalogBaselineStatus> {
    tokio::task::spawn_blocking(move || dp.inspect_workspace_catalog_baseline(&ws))
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

async fn ensure_catalog_baseline_ready(
    dp: Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    catalog_evidence: &CatalogWorkspaceEvidence,
) -> PortResult<bool> {
    let status = dp_inspect_catalog_baseline(dp, workspace_id.clone()).await?;
    let ready = match status {
        WorkspaceCatalogBaselineStatus::RemoteBootstrapped => true,
        WorkspaceCatalogBaselineStatus::RemoteSyncPending => false,
        WorkspaceCatalogBaselineStatus::LocalRoomPresent
        | WorkspaceCatalogBaselineStatus::Missing => {
            is_confirmed_local_standalone(catalog_evidence, workspace_id)
        }
    };
    if !ready {
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            ?status,
            "local_project_delete.catalog_baseline_not_ready"
        );
    }
    Ok(ready)
}

async fn dp_read_reference_inputs(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
) -> PortResult<(
    Vec<(Vec<String>, Value)>,
    Vec<(String, serde_json::Map<String, Value>)>,
)> {
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws.0),
    };
    tokio::task::spawn_blocking(move || {
        let projects = dp.flock_scan_prefix(&ws, &wf_room, &["project"])?;
        let sessions = dp.list_workspace_session_meta_fields(&ws)?;
        Ok((projects, sessions))
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

async fn dp_list_sessions_for_removal(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
    tokio::task::spawn_blocking(move || dp.list_workspace_session_meta_fields(&ws))
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

async fn dp_archive_session_meta(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    sid: String,
) -> PortResult<()> {
    tokio::task::spawn_blocking(move || {
        let mut fields = BTreeMap::new();
        fields.insert("isArchived".to_string(), Value::Bool(true));
        fields.insert("status".to_string(), json!({ "type": "idle" }));
        dp.update_loro_session_meta_fields(&ws, &sid, &fields)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

fn record_archive_tombstone(
    tombstones: Option<&ArchiveTombstoneMap>,
    workspace_id: &WorkspaceId,
    session_id: &str,
) {
    if let Some(map) = tombstones {
        map.write().insert(
            (workspace_id.clone(), SessionId(session_id.to_string())),
            true,
        );
    }
}

async fn archive_local_project_sessions(
    runner: &LoroSessionRunner,
    workspace_id: &WorkspaceId,
    local_project_id: &str,
) -> PortResult<bool> {
    let mid = &runner.deps().machine_id.0;
    let sessions = dp_list_sessions_for_removal(runner.data_plane(), workspace_id.clone()).await?;

    let mut roots: Vec<String> = Vec::new();
    let mut others: Vec<(String, bool)> = Vec::new();
    for (sid, fields) in sessions {
        if !is_session_in_local_project_scope(&fields, mid, local_project_id) {
            continue;
        }
        let is_archived = fields
            .get("isArchived")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let has_parent = non_empty_trimmed_str(fields.get("parentSessionId")).is_some();
        if !is_archived && !has_parent {
            roots.push(sid);
        } else {
            others.push((sid, is_archived));
        }
    }
    roots.sort();
    others.sort_by(|a, b| a.0.cmp(&b.0));

    let tombstones = runner.archived_sessions_handle();
    let mut meta_mutated = false;

    for sid in roots {
        runner
            .deps()
            .pty
            .close_session_terminals(&SessionId(sid.clone()));
        runner.archive_session(workspace_id, &sid).await;
        dp_archive_session_meta(runner.data_plane(), workspace_id.clone(), sid.clone()).await?;
        record_archive_tombstone(tombstones.as_ref(), workspace_id, &sid);
        meta_mutated = true;
    }

    for (sid, is_archived) in others {
        runner
            .deps()
            .pty
            .close_session_terminals(&SessionId(sid.clone()));
        if runner.has_session_slot(workspace_id, &sid) {
            runner.archive_session(workspace_id, &sid).await;
        }
        if !is_archived {
            dp_archive_session_meta(runner.data_plane(), workspace_id.clone(), sid.clone()).await?;
            record_archive_tombstone(tombstones.as_ref(), workspace_id, &sid);
            meta_mutated = true;
        }
    }

    Ok(meta_mutated)
}

async fn finish_command_confirmation(
    runner: &LoroSessionRunner,
    workspace_id: &WorkspaceId,
    mf_room: &DataPlaneRoom,
    raw_key_id: &str,
    local_project_id: &str,
    cmd: &ParsedDeleteCommand,
) -> PortResult<bool> {
    let mid = &runner.deps().machine_id.0;
    runner
        .local_project_delete_coordinator()
        .record_confirmation(
            runner.data_dir(),
            mid,
            &workspace_id.0,
            local_project_id,
            cmd.requested_at,
        )?;

    let latest = dp_get_delete_command_row(
        runner.data_plane(),
        workspace_id.clone(),
        mf_room.clone(),
        raw_key_id.to_string(),
    )
    .await?;
    if let Some(newer) = latest
        && newer.requested_at > cmd.requested_at
    {
        return Ok(true);
    }

    let key = vec![
        "cmd".to_string(),
        "deleteLocalProject".to_string(),
        raw_key_id.to_string(),
    ];
    dp_delete_flock_row(
        runner.data_plane(),
        workspace_id.clone(),
        mf_room.clone(),
        key,
    )
    .await?;
    Ok(false)
}

async fn process_single_delete_command(
    runner: &LoroSessionRunner,
    workspace_id: &WorkspaceId,
    mf_room: &DataPlaneRoom,
    verified: &VerifiedWorkspaceOwner,
    raw_key_id: &str,
    local_project_id: &str,
    cmd: &ParsedDeleteCommand,
) -> PortResult<bool> {
    if !is_command_authorized_for_owner(cmd, &verified.owner_user_id) {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            local_project_id,
            "local_project_delete.unauthorized_command_skipped"
        );
        return Ok(false);
    }
    if cmd.cleanup_worktrees {
        // Disk/worktree deletion is forbidden in the Rust runtime; never falsify completion.
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            local_project_id,
            "local_project_delete.worktree_cleanup_unsupported"
        );
        return Ok(false);
    }

    let mid = &runner.deps().machine_id.0;
    let coordinator = runner.local_project_delete_coordinator();
    if let Some(prev_at) = coordinator.confirmed_requested_at(
        runner.data_dir(),
        mid,
        &workspace_id.0,
        local_project_id,
    )? && cmd.requested_at <= prev_at
    {
        let superseded = finish_command_confirmation(
            runner,
            workspace_id,
            mf_room,
            raw_key_id,
            local_project_id,
            cmd,
        )
        .await?;
        runner.notify_room_public(&workspace_id.0, mf_room.clone());
        return Ok(superseded);
    }

    let existing_project = dp_get_flock_value(
        runner.data_plane(),
        workspace_id.clone(),
        mf_room.clone(),
        "localProject".to_string(),
        local_project_id.to_string(),
    )
    .await?;

    let Some(project_val) = existing_project else {
        let superseded = finish_command_confirmation(
            runner,
            workspace_id,
            mf_room,
            raw_key_id,
            local_project_id,
            cmd,
        )
        .await?;
        runner.notify_room_public(&workspace_id.0, mf_room.clone());
        return Ok(superseded);
    };

    if !should_apply_delete_command(&project_val, cmd.requested_at)? {
        let superseded = finish_command_confirmation(
            runner,
            workspace_id,
            mf_room,
            raw_key_id,
            local_project_id,
            cmd,
        )
        .await?;
        runner.notify_room_public(&workspace_id.0, mf_room.clone());
        return Ok(superseded);
    }

    if !ensure_catalog_baseline_ready(
        runner.data_plane(),
        workspace_id,
        &verified.catalog_evidence,
    )
    .await?
    {
        return Ok(false);
    }

    let (wf_projects, alive_sessions) =
        dp_read_reference_inputs(runner.data_plane(), workspace_id.clone()).await?;
    if is_local_project_referenced(
        &project_val,
        mid,
        local_project_id,
        &wf_projects,
        &alive_sessions,
    ) {
        let latest_project = dp_get_flock_value(
            runner.data_plane(),
            workspace_id.clone(),
            mf_room.clone(),
            "localProject".to_string(),
            local_project_id.to_string(),
        )
        .await?;
        if let Some(mut latest_val) = latest_project {
            if !should_apply_delete_command(&latest_val, cmd.requested_at)? {
                let superseded = finish_command_confirmation(
                    runner,
                    workspace_id,
                    mf_room,
                    raw_key_id,
                    local_project_id,
                    cmd,
                )
                .await?;
                runner.notify_room_public(&workspace_id.0, mf_room.clone());
                return Ok(superseded);
            }
            let already_hidden =
                latest_val.get("standaloneVisible").and_then(Value::as_bool) == Some(false);
            if !already_hidden && let Some(obj) = latest_val.as_object_mut() {
                obj.insert("standaloneVisible".to_string(), Value::Bool(false));
                dp_put_flock_row(
                    runner.data_plane(),
                    workspace_id.clone(),
                    mf_room.clone(),
                    vec!["localProject".to_string(), local_project_id.to_string()],
                    latest_val,
                )
                .await?;
            }
        }
        let superseded = finish_command_confirmation(
            runner,
            workspace_id,
            mf_room,
            raw_key_id,
            local_project_id,
            cmd,
        )
        .await?;
        runner.notify_room_public(&workspace_id.0, mf_room.clone());
        return Ok(superseded);
    }

    let meta_mutated =
        archive_local_project_sessions(runner, workspace_id, local_project_id).await?;
    if meta_mutated {
        runner.notify_room_public(&workspace_id.0, DataPlaneRoom::Meta);
    }

    let latest_project = dp_get_flock_value(
        runner.data_plane(),
        workspace_id.clone(),
        mf_room.clone(),
        "localProject".to_string(),
        local_project_id.to_string(),
    )
    .await?;
    if let Some(latest_val) = latest_project {
        if !should_apply_delete_command(&latest_val, cmd.requested_at)? {
            let superseded = finish_command_confirmation(
                runner,
                workspace_id,
                mf_room,
                raw_key_id,
                local_project_id,
                cmd,
            )
            .await?;
            runner.notify_room_public(&workspace_id.0, mf_room.clone());
            return Ok(superseded);
        }
        dp_delete_flock_row(
            runner.data_plane(),
            workspace_id.clone(),
            mf_room.clone(),
            vec!["localProject".to_string(), local_project_id.to_string()],
        )
        .await?;
    }

    let superseded = finish_command_confirmation(
        runner,
        workspace_id,
        mf_room,
        raw_key_id,
        local_project_id,
        cmd,
    )
    .await?;
    runner.notify_room_public(&workspace_id.0, mf_room.clone());
    Ok(superseded)
}

/// Drains authorized `["cmd", "deleteLocalProject", id]` requests in `{workspaceId}:mf:{machineId}`.
pub(crate) async fn process_delete_local_project_commands(
    runner: &LoroSessionRunner,
    workspace_id: &WorkspaceId,
) {
    let lock = runner
        .local_project_delete_coordinator()
        .lock_for(&workspace_id.0);
    let _guard = lock.lock().await;

    let mid = runner.deps().machine_id.0.clone();
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", workspace_id.0),
    };

    for _ in 0..MAX_RESCAN_ITERATIONS {
        let commands = match dp_read_delete_commands(
            runner.data_plane(),
            workspace_id.clone(),
            mf_room.clone(),
        )
        .await
        {
            Ok(cmds) => cmds,
            Err(err) => {
                Err::<(), _>(err).log_warn_if_err("local_project_delete.scan_commands");
                return;
            }
        };
        if commands.is_empty() {
            return;
        }

        let runner_clone = runner.clone();
        let ws_clone = workspace_id.clone();
        let owner_res = tokio::task::spawn_blocking(move || {
            resolve_verified_machine_owner(&runner_clone, &ws_clone)
        })
        .await;
        let verified = match owner_res {
            Ok(Ok(Some(v))) => v,
            Ok(Ok(None)) => return,
            Ok(Err(err)) => {
                Err::<(), _>(err).log_warn_if_err("local_project_delete.verify_owner");
                return;
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    error = %err,
                    "local_project_delete.verify_owner_join"
                );
                return;
            }
        };

        let mut needs_rescan = false;
        for (raw_key_id, local_project_id, cmd) in commands {
            match process_single_delete_command(
                runner,
                workspace_id,
                &mf_room,
                &verified,
                &raw_key_id,
                &local_project_id,
                &cmd,
            )
            .await
            {
                Ok(superseded) => {
                    needs_rescan |= superseded;
                }
                Err(err) => {
                    Err::<(), _>(err).log_warn_if_err("local_project_delete.process_command");
                }
            }
        }
        if !needs_rescan {
            return;
        }
    }
}
