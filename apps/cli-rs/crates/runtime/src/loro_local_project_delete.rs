use crate::loro_session_lifecycle::ArchiveTombstoneMap;
use crate::loro_session_runner::LoroSessionRunner;
use crate::text::non_empty_str;
use lody_ports::names_local_workspace;
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind, PortResult, SessionId,
    WorkspaceCatalogBaselineStatus, WorkspaceId, WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::Arc;

const MAX_RESCAN_ITERATIONS: usize = 8;

/// Serializes `["cmd", "deleteLocalProject", id]` handling per workspace for rows in this
/// machine's Flock room (`{workspaceId}:mf:{machineId}`).
#[derive(Default)]
pub(crate) struct LocalProjectDeleteCoordinator {
    workspace_locks: Mutex<BTreeMap<String, Arc<tokio::sync::Mutex<()>>>>,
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

fn is_local_catalog_entry(workspace_id: &str, entry: &Value) -> bool {
    lody_ports::names_local_workspace(workspace_id)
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
    if let Some(cat_mid) = non_empty_str(parsed.pointer("/machine/machineId"))
        && cat_mid != machine_id
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "workspace-catalog.json machineId does not match local machine",
        ));
    }

    let identity_uid = non_empty_str(parsed.pointer("/identity/userId")).map(ToOwned::to_owned);
    if let Some(workspaces) = parsed.get("workspaces").and_then(Value::as_array) {
        if let Some(entry) = workspaces.iter().find(|row| {
            row.get("workspaceId").and_then(Value::as_str) == Some(workspace_id.0.as_str())
        }) {
            let id_is_local = lody_ports::names_local_workspace(&workspace_id.0);
            let is_local_ws = is_local_catalog_entry(&workspace_id.0, entry);
            let disk_evidence = if id_is_local {
                lody_ports::CatalogE2eeEvidence::None
            } else {
                crate::cloud_mounts::classify_disk_e2ee_catalog_or_binding(dir, &workspace_id.0)
            };
            let combined_evidence =
                lody_ports::classify_catalog_top_level_e2ee(&parsed, &workspace_id.0)
                    .merge(disk_evidence);
            if lody_ports::has_e2ee_catalog_evidence(entry)
                || combined_evidence == lody_ports::CatalogE2eeEvidence::WorkspaceSpecific
            {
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
            if !lody_ports::allows_cached_plaintext_catalog_workspace(
                &parsed,
                entry,
                &workspace_id.0,
                disk_evidence,
            ) {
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
            let expected_owner = non_empty_str(entry.pointer("/accessSnapshot/ownerUserId"))
                .map(ToOwned::to_owned)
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
        } => *local_only_identity && names_local_workspace(&workspace_id.0),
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
        } if names_local_workspace(&workspace_id.0) => identity_user_id.clone(),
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
    let Some(owner_user_id) = non_empty_str(meta_owner.as_ref()).map(ToOwned::to_owned) else {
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
    if let Some(direct) = non_empty_str(project.get("githubRepoFullName")) {
        return Some(direct.to_owned());
    }
    let remote = project.get("remoteRepo")?.as_object()?;
    if remote.get("provider").and_then(Value::as_str) != Some("github") {
        return None;
    }
    let base_url = non_empty_str(remote.get("baseUrl"))?;
    if !base_url.eq_ignore_ascii_case("https://github.com") {
        return None;
    }
    non_empty_str(remote.get("repoPath")).map(ToOwned::to_owned)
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
    non_empty_str(
        project_obj
            .get("localProjectId")
            .or_else(|| project_obj.get("id")),
    ) == Some(local_project_id)
}

/// Runs one blocking data-plane call off the async runtime.
async fn run_dp<T, F>(dp: Arc<dyn DataPlaneSyncPort>, op: F) -> PortResult<T>
where
    T: Send + 'static,
    F: FnOnce(&dyn DataPlaneSyncPort) -> PortResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(move || op(dp.as_ref()))
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

fn delete_command_key(raw_key_id: &str) -> [&str; 3] {
    ["cmd", "deleteLocalProject", raw_key_id]
}

async fn read_delete_commands(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    mf_room: DataPlaneRoom,
) -> PortResult<Vec<(String, String, ParsedDeleteCommand)>> {
    let rows = run_dp(dp, move |dp| {
        dp.flock_scan_prefix(&ws, &mf_room, &["cmd", "deleteLocalProject"])
    })
    .await?;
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

async fn read_local_project(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    room: DataPlaneRoom,
    local_project_id: String,
) -> PortResult<Option<Value>> {
    run_dp(dp, move |dp| {
        dp.flock_get_value(&ws, &room, &["localProject", &local_project_id])
    })
    .await
}

async fn ensure_catalog_baseline_ready(
    dp: Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    catalog_evidence: &CatalogWorkspaceEvidence,
) -> PortResult<bool> {
    let ws = workspace_id.clone();
    let status = run_dp(dp, move |dp| dp.inspect_workspace_catalog_baseline(&ws)).await?;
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

fn archive_session_meta(dp: &dyn DataPlaneSyncPort, ws: &WorkspaceId, sid: &str) -> PortResult<()> {
    let mut fields = BTreeMap::new();
    fields.insert("isArchived".to_string(), Value::Bool(true));
    fields.insert("status".to_string(), json!({ "type": "idle" }));
    dp.update_loro_session_meta_fields(ws, sid, &fields)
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
    let ws = workspace_id.clone();
    let sessions = run_dp(runner.data_plane(), move |dp| {
        dp.list_workspace_session_meta_fields(&ws)
    })
    .await?;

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
        let has_parent = non_empty_str(fields.get("parentSessionId")).is_some();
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
        let (ws, archive_sid) = (workspace_id.clone(), sid.clone());
        run_dp(runner.data_plane(), move |dp| {
            archive_session_meta(dp, &ws, &archive_sid)
        })
        .await?;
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
            let (ws, archive_sid) = (workspace_id.clone(), sid.clone());
            run_dp(runner.data_plane(), move |dp| {
                archive_session_meta(dp, &ws, &archive_sid)
            })
            .await?;
            record_archive_tombstone(tombstones.as_ref(), workspace_id, &sid);
            meta_mutated = true;
        }
    }

    Ok(meta_mutated)
}

/// Removes the confirmed command row unless a newer request replaced it, then notifies the
/// machine room. Returns `true` when a newer request is pending and needs a rescan.
async fn finish_command(
    runner: &LoroSessionRunner,
    workspace_id: &WorkspaceId,
    mf_room: &DataPlaneRoom,
    raw_key_id: &str,
    cmd: &ParsedDeleteCommand,
) -> PortResult<bool> {
    let (ws, room, key_id) = (
        workspace_id.clone(),
        mf_room.clone(),
        raw_key_id.to_string(),
    );
    let requested_at = cmd.requested_at;
    let superseded = run_dp(runner.data_plane(), move |dp| {
        let key = delete_command_key(&key_id);
        let latest = dp.flock_get_value(&ws, &room, &key)?;
        if latest
            .as_ref()
            .and_then(parse_delete_local_project_command)
            .is_some_and(|newer| newer.requested_at > requested_at)
        {
            return Ok(true);
        }
        dp.flock_delete_key(&ws, &room, &key)?;
        Ok(false)
    })
    .await?;
    runner.notify_room_public(&workspace_id.0, mf_room.clone());
    Ok(superseded)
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
    let read_project = || {
        read_local_project(
            runner.data_plane(),
            workspace_id.clone(),
            mf_room.clone(),
            local_project_id.to_string(),
        )
    };

    let Some(project_val) = read_project().await? else {
        return finish_command(runner, workspace_id, mf_room, raw_key_id, cmd).await;
    };
    if !should_apply_delete_command(&project_val, cmd.requested_at)? {
        return finish_command(runner, workspace_id, mf_room, raw_key_id, cmd).await;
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

    let ws = workspace_id.clone();
    let (wf_projects, alive_sessions) = run_dp(runner.data_plane(), move |dp| {
        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", ws.0),
        };
        let projects = dp.flock_scan_prefix(&ws, &wf_room, &["project"])?;
        let sessions = dp.list_workspace_session_meta_fields(&ws)?;
        Ok((projects, sessions))
    })
    .await?;
    if is_local_project_referenced(
        &project_val,
        mid,
        local_project_id,
        &wf_projects,
        &alive_sessions,
    ) {
        if let Some(mut latest_val) = read_project().await? {
            if !should_apply_delete_command(&latest_val, cmd.requested_at)? {
                return finish_command(runner, workspace_id, mf_room, raw_key_id, cmd).await;
            }
            let already_hidden =
                latest_val.get("standaloneVisible").and_then(Value::as_bool) == Some(false);
            if !already_hidden && let Some(obj) = latest_val.as_object_mut() {
                obj.insert("standaloneVisible".to_string(), Value::Bool(false));
                let (ws, room, pid) = (
                    workspace_id.clone(),
                    mf_room.clone(),
                    local_project_id.to_string(),
                );
                run_dp(runner.data_plane(), move |dp| {
                    dp.flock_put_batch(&ws, &room, &[(&["localProject", &pid], &latest_val)])
                })
                .await?;
            }
        }
        return finish_command(runner, workspace_id, mf_room, raw_key_id, cmd).await;
    }

    let meta_mutated =
        archive_local_project_sessions(runner, workspace_id, local_project_id).await?;
    if meta_mutated {
        runner.notify_room_public(&workspace_id.0, DataPlaneRoom::Meta);
    }

    if let Some(latest_val) = read_project().await? {
        if !should_apply_delete_command(&latest_val, cmd.requested_at)? {
            return finish_command(runner, workspace_id, mf_room, raw_key_id, cmd).await;
        }
        let (ws, room, pid) = (
            workspace_id.clone(),
            mf_room.clone(),
            local_project_id.to_string(),
        );
        run_dp(runner.data_plane(), move |dp| {
            dp.flock_delete_key(&ws, &room, &["localProject", &pid])
        })
        .await?;
    }
    finish_command(runner, workspace_id, mf_room, raw_key_id, cmd).await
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
        let commands =
            match read_delete_commands(runner.data_plane(), workspace_id.clone(), mf_room.clone())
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn inspect_workspace_catalog_evidence_separates_machine_wide_from_workspace_e2ee() {
        let dir = tempfile::tempdir().expect("tempdir");
        let bound_spoof = dir.path().join("e2ee/acc/ws-spoof-local");
        fs::create_dir_all(&bound_spoof).expect("mkdir spoof");
        fs::write(bound_spoof.join("binding.json"), "{}").expect("write spoof binding");
        let bound_explicit = dir.path().join("e2ee/acc/ws-explicit-bound");
        fs::create_dir_all(&bound_explicit).expect("mkdir explicit");
        fs::write(bound_explicit.join("binding.json"), "{}").expect("write explicit binding");

        let write_catalog = |e2ee_field: Value| {
            let mut doc = json!({
                "version": 1,
                "identity": { "userId": "user-1" },
                "machine": { "machineId": "m-1" },
                "workspaces": [
                    { "workspaceId": "ws-omitted", "role": "owner", "state": "active" },
                    { "workspaceId": "ws-explicit", "role": "owner", "contentMode": "plaintext", "state": "active" },
                    { "workspaceId": "ws-explicit-bound", "role": "owner", "contentMode": "plaintext", "state": "active" },
                    { "workspaceId": "ws-explicit-sidecar", "role": "owner", "contentMode": "plaintext", "state": "active" },
                    { "workspaceId": "ws-spoof-local", "slug": "local", "role": "owner", "state": "active" },
                    { "workspaceId": "ws-legacy-local", "slug": "local", "role": "owner", "state": "active" },
                    { "workspaceId": "ws-encrypted-str", "role": "owner", "encrypted": "true", "state": "active" }
                ]
            });
            if !e2ee_field.is_null() {
                doc["e2ee"] = e2ee_field;
            }
            fs::write(
                dir.path().join("workspace-catalog.json"),
                serde_json::to_vec(&doc).expect("serialize"),
            )
            .expect("write catalog");
        };

        // Clean baseline accepts omitted cloud row.
        write_catalog(Value::Null);
        assert!(matches!(
            inspect_workspace_catalog_evidence(
                Some(dir.path()),
                &WorkspaceId("ws-omitted".into()),
                "m-1"
            )
            .expect("omitted baseline"),
            CatalogWorkspaceEvidence::ConfirmedRemote { .. }
        ));

        // .e2ee-invalid keeps explicit plaintext & legacy slug=local, blocks omitted cloud.
        fs::write(dir.path().join("workspace-catalog.json.e2ee-invalid"), "{}").expect("invalid");
        assert!(matches!(
            inspect_workspace_catalog_evidence(
                Some(dir.path()),
                &WorkspaceId("ws-explicit".into()),
                "m-1"
            )
            .expect("explicit under invalid"),
            CatalogWorkspaceEvidence::ConfirmedRemote { .. }
        ));
        assert!(matches!(
            inspect_workspace_catalog_evidence(
                Some(dir.path()),
                &WorkspaceId("ws-legacy-local".into()),
                "m-1"
            )
            .expect("legacy local under invalid"),
            CatalogWorkspaceEvidence::ConfirmedLocalStandalone { .. }
        ));
        let omitted_err = inspect_workspace_catalog_evidence(
            Some(dir.path()),
            &WorkspaceId("ws-omitted".into()),
            "m-1",
        )
        .expect_err("omitted under invalid");
        assert_eq!(omitted_err.kind, PortErrorKind::Forbidden);
        assert_eq!(
            omitted_err.message,
            "workspace contentMode is not plaintext"
        );

        // Workspace-specific .e2ee entry still blocks explicit plaintext even with .e2ee-invalid.
        fs::write(
            dir.path().join("workspace-catalog.json.e2ee"),
            json!({"workspaces": [{"workspaceId": "ws-explicit-sidecar"}]}).to_string(),
        )
        .expect("write sidecar");
        for ws in [
            "ws-explicit-bound",
            "ws-explicit-sidecar",
            "ws-spoof-local",
            "ws-encrypted-str",
        ] {
            let err = inspect_workspace_catalog_evidence(
                Some(dir.path()),
                &WorkspaceId(ws.into()),
                "m-1",
            )
            .expect_err(&format!("{ws} must be refused"));
            assert_eq!(err.kind, PortErrorKind::Forbidden, "{ws}");
            assert_eq!(
                err.message, "refusing local project delete in encrypted catalog workspace",
                "{ws}"
            );
        }

        // Malformed .e2ee (no .e2ee-invalid) and non-object top-level e2ee keep explicit plaintext.
        fs::remove_file(dir.path().join("workspace-catalog.json.e2ee-invalid"))
            .expect("rm invalid");
        fs::write(dir.path().join("workspace-catalog.json.e2ee"), "{bad").expect("bad sidecar");
        write_catalog(json!([]));
        assert!(matches!(
            inspect_workspace_catalog_evidence(
                Some(dir.path()),
                &WorkspaceId("ws-explicit".into()),
                "m-1"
            )
            .expect("explicit under bad sidecar + array e2ee"),
            CatalogWorkspaceEvidence::ConfirmedRemote { .. }
        ));
        assert_eq!(
            inspect_workspace_catalog_evidence(
                Some(dir.path()),
                &WorkspaceId("ws-omitted".into()),
                "m-1",
            )
            .expect_err("omitted under bad sidecar + array e2ee")
            .message,
            "workspace contentMode is not plaintext"
        );
    }
}
