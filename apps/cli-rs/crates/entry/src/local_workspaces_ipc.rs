//! `/local-workspace-control`: list, create, open and close local workspaces.
//!
//! The engine keeps the folders. This side keeps `workspace-catalog.json`, which the rest of
//! the daemon reads to know its workspaces, in step with them.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use lody_app::{
    AppCommand, LocalWorkspace, LocalWorkspaceState, LocalWorkspacesPort, PortError, PortErrorKind,
    PortResult, UserId, VerifiedPrincipal, WorkspaceId, is_local_workspace_id,
};
use lody_wire::ControlOkResponse;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error_map;
use crate::ipc::{ServerState, check_token, write_private_file_atomic};
use crate::startup_workspaces::local_identity_user_id;
use crate::workspace_move::{self, MoveFileStatus, MoveView};

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Command {
    List,
    Create {
        directory: PathBuf,
        name: String,
    },
    Open {
        directory: PathBuf,
    },
    Close {
        workspace_id: String,
    },
    /// Continues in the background; `list` shows how far it is.
    Move {
        workspace_id: String,
        target_workspace_id: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Listing {
    owner_user_id: Option<String>,
    workspaces: Vec<Listed>,
}

/// `directory` is `None` for the workspace Lody keeps in its own data directory.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Listed {
    workspace_id: String,
    name: String,
    directory: Option<PathBuf>,
    state: LocalWorkspaceState,
    #[serde(rename = "move", skip_serializing_if = "Option::is_none")]
    moving: Option<MoveView>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CatalogMachine<'a> {
    machine_id: &'a str,
    machine_name: &'a str,
    cached_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CatalogRow<'a> {
    workspace_id: &'a str,
    name: &'a str,
    slug: &'a str,
    role: &'a str,
    content_mode: &'a str,
    state: &'a str,
    cached_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine: Option<CatalogMachine<'a>>,
}

pub(crate) async fn handle_local_workspace_control(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    match run(&st, payload).await {
        Ok(result) => Json(ControlOkResponse::new(result)).into_response(),
        Err(err) => error_map::ok_false_envelope(&err),
    }
}

async fn run(st: &Arc<ServerState>, payload: Value) -> PortResult<Value> {
    let command: Command = serde_json::from_value(payload)
        .map_err(|err| PortError::new(PortErrorKind::InvalidInput, err.to_string()))?;
    let port = st
        .service
        .local_workspaces()
        .ok_or_else(|| PortError::capability_unavailable("localWorkspaces"))?;
    let workspace = match command {
        Command::List => {
            return to_value(Listing {
                owner_user_id: local_identity_user_id(&st.data_dir),
                workspaces: list(st, port.as_ref()),
            });
        }
        Command::Create { directory, name } => {
            let id = WorkspaceId(format!(
                "lw_{}",
                st.service.ids().next_uuid().replace('-', "")
            ));
            blocking(move || port.create(&id, &directory, name.trim())).await?
        }
        Command::Open { directory } => blocking(move || port.open(&directory)).await?,
        Command::Close { workspace_id } => {
            let id = WorkspaceId(workspace_id);
            close(st, port, id).await?;
            return Ok(Value::Object(serde_json::Map::new()));
        }
        Command::Move {
            workspace_id,
            target_workspace_id,
        } => {
            let target = WorkspaceId(target_workspace_id);
            workspace_move::start(st, WorkspaceId(workspace_id), &target)?;
            return Ok(Value::Object(serde_json::Map::new()));
        }
    };
    announce(st, &workspace).await;
    to_value(workspace)
}

fn to_value(value: impl Serialize) -> PortResult<Value> {
    serde_json::to_value(value)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))
}

/// Folder workspaces, plus the one Lody keeps in its own data directory.
fn list(st: &ServerState, port: &dyn LocalWorkspacesPort) -> Vec<Listed> {
    list_workspaces(&st.data_dir, port)
}

/// Folder workspaces store `slug == workspaceId`; the data-dir default workspace uses `slug == "local"`.
fn is_default_local_catalog_row(row: &Value) -> bool {
    let Some(id) = row.get("workspaceId").and_then(Value::as_str) else {
        return false;
    };
    let active = match row.get("state") {
        None => true,
        Some(Value::String(state)) => state == "active",
        Some(_) => false,
    };
    is_local_workspace_id(id) && active && row.get("slug").and_then(Value::as_str) != Some(id)
}

/// Returns `Some(true)` if `workspace_id` is registered as an external folder workspace in
/// `<data_dir>/local-workspaces.json`, `Some(false)` if absent or not listed, and `None`
/// when the file exists but cannot be read or validated.
fn is_registered_folder_workspace(data_dir: &Path, workspace_id: &str) -> Option<bool> {
    let raw = match std::fs::read(data_dir.join("local-workspaces.json")) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Some(false),
        Err(_) => return None,
    };
    let registry: Value = serde_json::from_slice(&raw).ok()?;
    if let Some(version) = registry.get("version")
        && version.as_u64() != Some(1)
    {
        return None;
    }
    let rows = registry.get("workspaces")?.as_array()?;
    for row in rows {
        let id = row.get("workspaceId")?.as_str()?;
        if id == workspace_id {
            return Some(true);
        }
    }
    Some(false)
}

/// Resolve the data-directory workspace only. A cloud slug, a folder or an
/// ambiguous default must never expand the scope of a local session lookup.
pub fn default_session_scope(data_dir: &Path, machine_id: &str) -> Option<(WorkspaceId, UserId)> {
    if machine_id.trim().is_empty() {
        return None;
    }
    let catalog = read_catalog(&data_dir.join("workspace-catalog.json"))?;
    match catalog.pointer("/machine/machineId") {
        None | Some(Value::Null) => {}
        Some(Value::String(mid)) if mid.trim() == machine_id => {}
        Some(_) => return None,
    }
    let rows = catalog["workspaces"].as_array()?;
    let candidates: Vec<(&str, &Value)> = rows
        .iter()
        .filter_map(|row| {
            let id = row.get("workspaceId").and_then(Value::as_str)?;
            if row.get("slug").and_then(Value::as_str) != Some("local")
                || !is_local_workspace_id(id)
                || row.get("state").and_then(Value::as_str) != Some("active")
                || row.get("role").and_then(Value::as_str) != Some("owner")
                || !row["remoteMissingAt"].is_null()
                || row
                    .pointer("/machine/machineId")
                    .is_some_and(|mid| mid != machine_id)
                || !row["memberAccessSnapshots"].is_null()
                || !lody_ports::is_cached_plaintext_catalog_workspace(row)
                || lody_ports::classify_catalog_top_level_e2ee(&catalog, id)
                    == lody_ports::CatalogE2eeEvidence::WorkspaceSpecific
            {
                return None;
            }
            Some((id, row))
        })
        .collect();
    if candidates.is_empty() {
        return None;
    }
    let identity = read_catalog(&data_dir.join("local-identity.json"))?;
    let owner = lody_ports::local_identity_user_id(&identity)?;
    let mut selected: Option<&str> = None;
    for (id, row) in candidates {
        match workspace_move::status(data_dir, id) {
            MoveFileStatus::Moved => continue,
            MoveFileStatus::Invalid => return None,
            MoveFileStatus::None | MoveFileStatus::Copying => {}
        }
        let evidence =
            crate::startup_workspaces::classify_disk_e2ee_catalog_or_binding(data_dir, id);
        if !lody_ports::allows_cached_plaintext_catalog_workspace(&catalog, row, id, evidence) {
            continue;
        }
        // Node records an owner access check even for a purely local session.
        // Use it only as a consistency check. Scheduling has a separate authorization policy.
        let access = &row["accessSnapshot"];
        if !access.is_null()
            && (access["ownerUserId"].as_str() != Some(owner)
                || access["verifiedAt"].as_str().is_none_or(str::is_empty))
        {
            return None;
        }
        if selected.is_some() {
            return None;
        }
        selected = Some(id);
    }
    let selected_id = selected?;
    if is_registered_folder_workspace(data_dir, selected_id) != Some(false) {
        return None;
    }
    if rows
        .iter()
        .filter(|row| row.get("workspaceId").and_then(Value::as_str) == Some(selected_id))
        .count()
        != 1
    {
        return None;
    }
    let id = WorkspaceId(selected_id.to_owned());
    Some((id, UserId(owner.to_owned())))
}

/// Ensures an unauthenticated daemon always exposes a default data-dir local workspace in
/// `workspace-catalog.json`, including when an existing cloud catalog already sits on disk.
///
/// Requires [`crate::daemon_lifecycle::UnauthenticatedLocalCatalogProof`] so callers cannot
/// accidentally fabricate a default local workspace while deferred cloud auth is still pending
/// or transiently unavailable.
#[allow(clippy::too_many_arguments)]
pub(crate) fn ensure_local_catalog(
    data_dir: &Path,
    machine_id: &str,
    default_machine_name: &str,
    uid: &str,
    derived_workspace_id: &str,
    now_ms: u64,
    has_folder_workspaces: bool,
    _proof: crate::daemon_lifecycle::UnauthenticatedLocalCatalogProof,
) {
    let catalog_path = data_dir.join("workspace-catalog.json");
    let Ok(default_row) = to_value(CatalogRow {
        workspace_id: derived_workspace_id,
        name: "Lody",
        slug: "local",
        role: "owner",
        content_mode: "plaintext",
        state: "active",
        cached_at: now_ms,
        machine: Some(CatalogMachine {
            machine_id,
            machine_name: default_machine_name,
            cached_at: now_ms,
        }),
    }) else {
        return;
    };
    if !catalog_path.exists() {
        let initial_workspaces = if has_folder_workspaces {
            Vec::new()
        } else {
            vec![default_row]
        };
        write_catalog_file(
            &catalog_path,
            &json!({
                "version": 1,
                "identity": { "userId": uid },
                "machine": {
                    "machineId": machine_id,
                    "machineName": default_machine_name
                },
                "workspaces": initial_workspaces,
                "sessions": []
            }),
            "default local workspace catalog could not be written",
        );
        return;
    }
    if has_folder_workspaces {
        return;
    }
    let Some(mut catalog) = read_catalog(&catalog_path) else {
        return;
    };
    let Some(workspaces) = catalog.get_mut("workspaces").and_then(Value::as_array_mut) else {
        return;
    };
    let has_active_default = workspaces.iter().any(|row| {
        is_default_local_catalog_row(row)
            && row
                .get("workspaceId")
                .and_then(Value::as_str)
                .is_some_and(|id| !workspace_move::is_moved(data_dir, id))
    });
    if has_active_default {
        return;
    }
    workspaces.push(default_row);
    write_catalog_file(
        &catalog_path,
        &catalog,
        "default local workspace catalog could not be written",
    );
}

fn list_workspaces(data_dir: &Path, port: &dyn LocalWorkspacesPort) -> Vec<Listed> {
    let folders = port.list();
    let catalog = read_catalog(&data_dir.join("workspace-catalog.json")).unwrap_or_default();
    let listed = |workspace_id: String, name, directory, state| {
        let moving = workspace_move::view(data_dir, &workspace_id);
        if moving.as_ref().is_some_and(MoveView::is_moved) {
            return None;
        }
        Some(Listed {
            moving,
            workspace_id,
            name,
            directory,
            state,
        })
    };
    let mut rows: Vec<_> = catalog["workspaces"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| is_default_local_catalog_row(row))
        .filter_map(|row| Some((row["workspaceId"].as_str()?, row)))
        .filter(|(id, _)| !folders.iter().any(|ws| ws.workspace_id.0 == *id))
        .filter_map(|(id, row)| {
            let name = row["name"].as_str().unwrap_or_default().to_string();
            listed(id.to_string(), name, None, LocalWorkspaceState::Open)
        })
        .collect();
    rows.extend(
        folders
            .into_iter()
            .filter_map(|ws| listed(ws.workspace_id.0, ws.name, Some(ws.directory), ws.state)),
    );
    rows
}

/// Makes an opened workspace usable without a restart.
async fn announce(st: &Arc<ServerState>, workspace: &LocalWorkspace) {
    let id = &workspace.workspace_id;
    let owner = st.user_id_in(&id.0);
    sync_catalog(
        &catalog_path(st),
        std::slice::from_ref(workspace),
        st.service.clock().now_epoch_ms().as_u64(),
    );
    if let Some(data_plane) = &st.data_plane {
        data_plane.add_workspace(&id.0, owner.clone()).await;
    }
    let service = Arc::clone(&st.service);
    let supervised = id.clone();
    let started = blocking(move || {
        service.bootstrap_trusted_local_workspace_supervisor(&supervised, &UserId(owner))
    })
    .await;
    if let Err(err) = started {
        lody_telemetry::tracing::warn!(
            workspace_id = %id.0,
            error = %err,
            "local workspace supervisor bootstrap failed"
        );
    }
}

async fn close(
    st: &Arc<ServerState>,
    port: Arc<dyn LocalWorkspacesPort>,
    id: WorkspaceId,
) -> PortResult<()> {
    if port.directory(&id).is_none() {
        // Reports the unknown workspace before anything is torn down.
        return blocking(move || port.close(&id)).await;
    }
    stop_using(st, &id).await?;
    forget(st, &id);
    blocking(move || port.close(&id)).await
}

/// Ends all work in a workspace and disconnects its readers.
pub(crate) async fn stop_using(st: &Arc<ServerState>, id: &WorkspaceId) -> PortResult<()> {
    let service = Arc::clone(&st.service);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(st.user_id_in(&id.0))),
    };
    let detach = AppCommand::DetachWorkspace {
        workspace_id: id.clone(),
        erase_local_state: false,
    };
    blocking(move || service.execute(&caller, detach).map(drop)).await?;
    if let Some(data_plane) = &st.data_plane {
        data_plane.remove_workspace(&id.0);
    }
    Ok(())
}

pub(crate) fn forget(st: &ServerState, id: &WorkspaceId) {
    edit_catalog(&catalog_path(st), |rows| {
        rows.retain(|row| row["workspaceId"] != id.0.as_str());
    });
}

/// Lists open folder workspaces as active and takes the others out, so nothing starts work in
/// a workspace whose folder is away.
pub(crate) fn sync_catalog(catalog_path: &Path, workspaces: &[LocalWorkspace], now_ms: u64) {
    if workspaces.is_empty() {
        return;
    }
    edit_catalog(catalog_path, |rows| {
        for ws in workspaces {
            rows.retain(|row| row["workspaceId"] != ws.workspace_id.0.as_str());
            if ws.state == LocalWorkspaceState::Open {
                let row = to_value(CatalogRow {
                    workspace_id: &ws.workspace_id.0,
                    name: &ws.name,
                    slug: &ws.workspace_id.0,
                    role: "owner",
                    content_mode: "plaintext",
                    state: "active",
                    cached_at: now_ms,
                    machine: None,
                });
                rows.extend(row);
            }
        }
    });
}

fn catalog_path(st: &ServerState) -> PathBuf {
    st.data_dir.join("workspace-catalog.json")
}

fn read_catalog(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn write_catalog_file(path: &Path, catalog: &Value, context: &str) {
    let written = serde_json::to_vec_pretty(catalog)
        .map_err(std::io::Error::other)
        .and_then(|bytes| write_private_file_atomic(path, &bytes));
    if let Err(err) = written {
        lody_telemetry::tracing::warn!(error = %err, "{context}");
    }
}

fn edit_catalog(path: &Path, edit: impl FnOnce(&mut Vec<Value>)) {
    let Some(mut catalog) = read_catalog(path) else {
        return;
    };
    let Some(rows) = catalog["workspaces"].as_array_mut() else {
        return;
    };
    edit(rows);
    write_catalog_file(path, &catalog, "workspace catalog could not be updated");
}

pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> PortResult<T> + Send + 'static,
) -> PortResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app::{WorkspaceMove, WorkspaceMoveProgress};
    use lody_ports::WorkspaceMovePort;
    use serde_json::json;
    use std::fs;
    use tempfile::TempDir;

    struct StubWorkspaces(Vec<LocalWorkspace>);

    impl WorkspaceMovePort for StubWorkspaces {
        fn move_conversations(
            &self,
            _request: &WorkspaceMove,
            _progress: &mut dyn WorkspaceMoveProgress,
        ) -> PortResult<usize> {
            Ok(0)
        }

        fn check_target(&self, _target: &WorkspaceId) -> PortResult<()> {
            Ok(())
        }

        fn move_catalog(&self, _request: &WorkspaceMove) -> PortResult<()> {
            Ok(())
        }
    }

    impl LocalWorkspacesPort for StubWorkspaces {
        fn list(&self) -> Vec<LocalWorkspace> {
            self.0.clone()
        }

        fn create(
            &self,
            _workspace_id: &WorkspaceId,
            _directory: &Path,
            _name: &str,
        ) -> PortResult<LocalWorkspace> {
            unreachable!()
        }

        fn open(&self, _directory: &Path) -> PortResult<LocalWorkspace> {
            unreachable!()
        }

        fn close(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
            Ok(())
        }

        fn set_moved(&self, _workspace_id: &WorkspaceId, _target: &WorkspaceId) -> PortResult<()> {
            Ok(())
        }

        fn directory(&self, _workspace_id: &WorkspaceId) -> Option<PathBuf> {
            None
        }
    }

    fn write_move(data_dir: &Path, source: &str, state: &str) {
        let dir = data_dir.join("workspace-moves");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(format!("{source}.json")),
            serde_json::to_vec(&json!({
                "targetWorkspaceId": "cloud-1",
                "state": state,
            }))
            .unwrap(),
        )
        .unwrap();
    }

    fn write_catalog(path: &Path, rows: Value) {
        fs::write(
            path,
            serde_json::to_vec(&json!({ "workspaces": rows })).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn local_session_alias_uses_only_one_active_owned_data_dir_workspace() {
        let tmp = TempDir::new().unwrap();
        let catalog = tmp.path().join("workspace-catalog.json");
        fs::write(
            tmp.path().join("local-identity.json"),
            br#"{"userId":"local:owner"}"#,
        )
        .unwrap();
        let resolve = || default_session_scope(tmp.path(), "m");
        let row = |id: &str, slug: &str| json!({"workspaceId":id,"slug":slug,"state":"active","role":"owner"});
        let mut rows = vec![row("cloud", "local"), row("lw_folder", "lw_folder")];
        write_catalog(&catalog, json!(rows));
        assert_eq!(resolve(), None);

        rows.push(row("lw_old", "local"));
        rows.push(row("lw_current", "local"));
        write_catalog(&catalog, json!(rows));
        assert_eq!(resolve(), None);
        write_move(tmp.path(), "lw_old", "moved");
        assert_eq!(
            resolve(),
            Some((
                WorkspaceId("lw_current".into()),
                UserId("local:owner".into())
            ))
        );

        let mut cached = row("lw_current", "local");
        cached["accessSnapshot"] = json!({
            "ownerUserId":"local:owner", "verifiedAt":"2026-01-01T00:00:00.000Z"
        });
        write_catalog(&catalog, json!([cached]));
        assert_eq!(
            resolve(),
            Some((
                WorkspaceId("lw_current".into()),
                UserId("local:owner".into())
            ))
        );

        for (key, value) in [
            (
                "accessSnapshot",
                json!({"ownerUserId":"local:other","verifiedAt":"2026-01-01T00:00:00.000Z"}),
            ),
            ("accessSnapshot", json!({"ownerUserId":"local:owner"})),
            ("memberAccessSnapshots", json!([])),
            ("machine", json!({"machineId":"different"})),
            ("state", json!("disabled")),
            ("state", json!(123)),
            ("role", json!("member")),
            ("remoteMissingAt", json!(1)),
            ("contentMode", json!("e2ee")),
        ] {
            let mut candidate = row("lw_current", "local");
            candidate[key] = value;
            write_catalog(&catalog, json!([candidate]));
            assert_eq!(resolve(), None, "{key}");
        }

        write_catalog(
            &catalog,
            json!([row("lw_current", "local"), row("lw_current", "lw_current")]),
        );
        assert_eq!(resolve(), None);

        fs::write(
            &catalog,
            serde_json::to_vec(&json!({
                "machine": { "machineId": "other" },
                "workspaces": [row("lw_current", "local")]
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(resolve(), None);

        write_catalog(&catalog, json!([row("lw_current", "local")]));
        let move_file = tmp.path().join("workspace-moves/lw_current.json");
        fs::write(&move_file, b"{").unwrap();
        assert_eq!(resolve(), None);
        fs::remove_file(&move_file).unwrap();

        fs::write(
            tmp.path().join("workspace-catalog.json.e2ee-invalid"),
            b"{}",
        )
        .unwrap();
        assert_eq!(
            resolve(),
            Some((
                WorkspaceId("lw_current".into()),
                UserId("local:owner".into())
            ))
        );
        let binding_dir = tmp.path().join("e2ee/acc/lw_current");
        fs::create_dir_all(&binding_dir).unwrap();
        fs::write(binding_dir.join("binding.json"), b"{}").unwrap();
        assert_eq!(resolve(), None);
        fs::remove_file(binding_dir.join("binding.json")).unwrap();

        // Reject when the same workspace ID is registered in external folder registry
        // (open or closed), or when local-workspaces.json is unreadable/malformed.
        let folder_registry = tmp.path().join("local-workspaces.json");
        fs::write(
            &folder_registry,
            serde_json::to_vec(&json!({
                "version": 1,
                "workspaces": [{ "workspaceId": "lw_other", "name": "Other", "directory": "/tmp/other" }]
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            resolve(),
            Some((
                WorkspaceId("lw_current".into()),
                UserId("local:owner".into())
            ))
        );
        fs::write(
            &folder_registry,
            serde_json::to_vec(&json!({
                "version": 1,
                "workspaces": [{ "workspaceId": "lw_current", "name": "Folder", "directory": "/tmp/folder" }]
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(resolve(), None);
        fs::write(
            &folder_registry,
            serde_json::to_vec(&json!({
                "version": 1,
                "workspaces": [{ "workspaceId": "lw_current", "name": "Folder", "directory": "/tmp/folder", "closed": true }]
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(resolve(), None);
        fs::write(&folder_registry, b"{").unwrap();
        assert_eq!(resolve(), None);
        fs::write(&folder_registry, br#"{"version":2,"workspaces":[]}"#).unwrap();
        assert_eq!(resolve(), None);
        fs::remove_file(&folder_registry).unwrap();

        // Reject when local-identity.json is missing, corrupt, or not a valid local:* identity.
        let identity_path = tmp.path().join("local-identity.json");
        fs::write(&identity_path, br#"{"userId":"usr_cloud"}"#).unwrap();
        assert_eq!(resolve(), None);
        fs::write(&identity_path, br#"{"userId":"local:   "}"#).unwrap();
        assert_eq!(resolve(), None);
        fs::write(&identity_path, b"{").unwrap();
        assert_eq!(resolve(), None);
        fs::remove_file(&identity_path).unwrap();
        assert_eq!(resolve(), None);
    }

    #[test]
    fn detached_folder_row_is_never_listed_without_directory() {
        let tmp = TempDir::new().unwrap();
        let catalog = tmp.path().join("workspace-catalog.json");
        write_catalog(
            &catalog,
            json!([{
                "workspaceId": "lw_default",
                "name": "Lody",
                "slug": "local",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active",
                "cachedAt": 1,
            }]),
        );
        let folder_ws = LocalWorkspace {
            workspace_id: WorkspaceId("lw_notes".to_string()),
            name: "Notes".to_string(),
            directory: PathBuf::from("/tmp/notes"),
            state: LocalWorkspaceState::Open,
        };
        sync_catalog(&catalog, std::slice::from_ref(&folder_ws), 2);
        write_move(tmp.path(), "lw_notes", "copying");

        let rows = list_workspaces(tmp.path(), &StubWorkspaces(vec![]));
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].workspace_id, "lw_default");
        assert_eq!(rows[0].directory, None);
    }

    #[test]
    fn copying_folder_keeps_directory_and_moved_rows_are_hidden() {
        let tmp = TempDir::new().unwrap();
        let catalog = tmp.path().join("workspace-catalog.json");
        write_catalog(
            &catalog,
            json!([{
                "workspaceId": "lw_default",
                "name": "Lody",
                "slug": "local",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active",
                "cachedAt": 1,
            }]),
        );
        let folder_ws = LocalWorkspace {
            workspace_id: WorkspaceId("lw_notes".to_string()),
            name: "Notes".to_string(),
            directory: PathBuf::from("/tmp/notes"),
            state: LocalWorkspaceState::Open,
        };
        sync_catalog(&catalog, std::slice::from_ref(&folder_ws), 2);
        write_move(tmp.path(), "lw_notes", "copying");

        let rows = list_workspaces(tmp.path(), &StubWorkspaces(vec![folder_ws.clone()]));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].workspace_id, "lw_default");
        assert_eq!(rows[0].directory, None);
        assert_eq!(rows[1].workspace_id, "lw_notes");
        assert_eq!(rows[1].directory, Some(PathBuf::from("/tmp/notes")));

        write_move(tmp.path(), "lw_notes", "moved");
        write_move(tmp.path(), "lw_default", "moved");
        let rows = list_workspaces(tmp.path(), &StubWorkspaces(vec![folder_ws]));
        assert!(rows.is_empty());
    }

    #[test]
    fn ensure_local_catalog_adds_default_local_workspace_to_existing_cloud_catalog() {
        let tmp = TempDir::new().unwrap();
        let catalog = tmp.path().join("workspace-catalog.json");

        // Fresh directory with folder workspaces creates a skeleton catalog without an extra default row.
        ensure_local_catalog(
            tmp.path(),
            "m_1",
            "Mac",
            "local:abc",
            "lw_default_0",
            1,
            true,
            crate::daemon_lifecycle::UnauthenticatedLocalCatalogProof::for_test(),
        );
        assert!(list_workspaces(tmp.path(), &StubWorkspaces(vec![])).is_empty());

        write_catalog(
            &catalog,
            json!([{
                "workspaceId": "org_cloud_1",
                "name": "Acme Cloud",
                "slug": "acme",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active",
                "cachedAt": 1,
            }]),
        );

        // Skips adding a data-dir default when folder workspaces are already registered.
        ensure_local_catalog(
            tmp.path(),
            "m_1",
            "Mac",
            "local:abc",
            "lw_default_1",
            2,
            true,
            crate::daemon_lifecycle::UnauthenticatedLocalCatalogProof::for_test(),
        );
        assert!(list_workspaces(tmp.path(), &StubWorkspaces(vec![])).is_empty());

        ensure_local_catalog(
            tmp.path(),
            "m_1",
            "Mac",
            "local:abc",
            "lw_default_1",
            2,
            false,
            crate::daemon_lifecycle::UnauthenticatedLocalCatalogProof::for_test(),
        );

        let rows = list_workspaces(tmp.path(), &StubWorkspaces(vec![]));
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].workspace_id, "lw_default_1");
        assert_eq!(rows[0].directory, None);

        let saved = read_catalog(&catalog).unwrap();
        let saved_ids: Vec<&str> = saved["workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|row| row["workspaceId"].as_str())
            .collect();
        assert_eq!(saved_ids, vec!["org_cloud_1", "lw_default_1"]);

        // Idempotent when an active default local workspace is already present.
        ensure_local_catalog(
            tmp.path(),
            "m_1",
            "Mac",
            "local:abc",
            "lw_default_2",
            3,
            false,
            crate::daemon_lifecycle::UnauthenticatedLocalCatalogProof::for_test(),
        );
        let rows_after = list_workspaces(tmp.path(), &StubWorkspaces(vec![]));
        assert_eq!(rows_after.len(), 1);
        assert_eq!(rows_after[0].workspace_id, "lw_default_1");

        // Once the previous default was moved to the cloud, appends the next generation default.
        write_move(tmp.path(), "lw_default_1", "moved");
        ensure_local_catalog(
            tmp.path(),
            "m_1",
            "Mac",
            "local:abc",
            "lw_default_2",
            4,
            false,
            crate::daemon_lifecycle::UnauthenticatedLocalCatalogProof::for_test(),
        );
        let rows_after_move = list_workspaces(tmp.path(), &StubWorkspaces(vec![]));
        assert_eq!(rows_after_move.len(), 1);
        assert_eq!(rows_after_move[0].workspace_id, "lw_default_2");
    }
}
