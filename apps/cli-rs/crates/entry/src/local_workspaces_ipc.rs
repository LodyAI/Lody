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
    PortResult, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_wire::ControlOkResponse;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error_map;
use crate::ipc::{ServerState, check_token, write_private_file_atomic};
use crate::startup_workspaces::local_identity_user_id;

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Command {
    List,
    Create { directory: PathBuf, name: String },
    Open { directory: PathBuf },
    Close { workspace_id: String },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Listing {
    owner_user_id: Option<String>,
    workspaces: Vec<Value>,
}

/// The workspace Lody keeps in its own data directory, listed like a [`LocalWorkspace`].
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DefaultWorkspace<'a> {
    workspace_id: &'a str,
    name: &'a str,
    directory: Option<PathBuf>,
    state: LocalWorkspaceState,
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
                workspaces: list(st, port.as_ref())?,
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
    };
    announce(st, &workspace).await;
    to_value(workspace)
}

fn to_value(value: impl Serialize) -> PortResult<Value> {
    serde_json::to_value(value)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))
}

/// Folder workspaces, plus the one Lody keeps in its own data directory.
fn list(st: &ServerState, port: &dyn LocalWorkspacesPort) -> PortResult<Vec<Value>> {
    let folders = port.list();
    let catalog = read_catalog(&catalog_path(st)).unwrap_or_default();
    let mut rows: Vec<Value> = catalog["workspaces"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| Some((row["workspaceId"].as_str()?, row)))
        .filter(|(id, _)| *id == "local" || id.starts_with("lw_"))
        .filter(|(id, _)| !folders.iter().any(|ws| ws.workspace_id.0 == *id))
        .map(|(id, row)| {
            to_value(DefaultWorkspace {
                workspace_id: id,
                name: row["name"].as_str().unwrap_or_default(),
                directory: None,
                state: LocalWorkspaceState::Open,
            })
        })
        .collect::<PortResult<_>>()?;
    for ws in &folders {
        rows.push(to_value(ws)?);
    }
    Ok(rows)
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
    edit_catalog(&catalog_path(st), |rows| {
        rows.retain(|row| row["workspaceId"] != id.0.as_str());
    });
    blocking(move || port.close(&id)).await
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

fn edit_catalog(path: &Path, edit: impl FnOnce(&mut Vec<Value>)) {
    let Some(mut catalog) = read_catalog(path) else {
        return;
    };
    let Some(rows) = catalog["workspaces"].as_array_mut() else {
        return;
    };
    edit(rows);
    let written = serde_json::to_vec_pretty(&catalog)
        .map_err(std::io::Error::other)
        .and_then(|bytes| write_private_file_atomic(path, &bytes));
    if let Err(err) = written {
        lody_telemetry::tracing::warn!(error = %err, "workspace catalog could not be updated");
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> PortResult<T> + Send + 'static,
) -> PortResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
}
