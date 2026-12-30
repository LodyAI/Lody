//! Moves a local workspace into a cloud workspace in the background.
//!
//! `<data_dir>/workspace-moves/<source>.json` says where a workspace goes, and the `.uploaded`
//! file next to it lists what is on the server already. Moves continue after a restart.
//! Until something is there, the user may choose another target.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use lody_app::{
    ErrorCode, LocalWorkspacesPort, PortError, PortErrorKind, PortResult, WorkspaceId,
    WorkspaceMove, WorkspaceMoveProgress, is_local_workspace_id,
};
use serde::{Deserialize, Serialize};

use crate::ipc::{ServerState, derive_local_hex_id, write_private_file_atomic};

use crate::local_workspaces_ipc::{blocking, forget, stop_using};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum MoveState {
    Copying,
    Moved,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum MoveFileStatus {
    None,
    Copying,
    Moved,
    Invalid,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveFile {
    target_workspace_id: String,
    state: MoveState,
    /// Why the last attempt failed. The next one starts on its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MoveView {
    #[serde(flatten)]
    file: MoveFile,
    uploaded: usize,
}

impl MoveView {
    pub(crate) fn is_moved(&self) -> bool {
        self.file.state == MoveState::Moved
    }
}

struct Uploaded {
    path: PathBuf,
    target: String,
    items: BTreeMap<String, String>,
}

impl Uploaded {
    fn read(data_dir: &Path, source: &str, target: &str) -> Self {
        let path = move_path(data_dir, source).with_extension("uploaded");
        // A line cut off by a crash is an item that is uploaded once more.
        let items = fs::read_to_string(&path)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<(String, String, String)>(line).ok())
            .filter(|(to, ..)| to == target)
            .map(|(_, item, version)| (item, version))
            .collect();
        let target = target.to_string();
        Self {
            path,
            target,
            items,
        }
    }
}

impl WorkspaceMoveProgress for Uploaded {
    fn uploaded(&self, item: &str) -> Option<String> {
        self.items.get(item).cloned()
    }

    fn set_uploaded(&mut self, item: &str, version: String) -> PortResult<()> {
        let line =
            serde_json::to_string(&(&self.target, item, &version)).map_err(std::io::Error::other);
        line.and_then(|line| {
            let mut file = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)?;
            // The leading newline ends a line that a crash cut off.
            file.write_all(format!("\n{line}").as_bytes())
        })
        .map_err(|err| unavailable(&self.path, err))?;
        self.items.insert(item.to_string(), version);
        Ok(())
    }
}

/// Starts moving `source`, or does nothing if it is on its way to `target` already.
pub(crate) fn start(
    st: &Arc<ServerState>,
    source: WorkspaceId,
    target: &WorkspaceId,
) -> PortResult<()> {
    if !is_valid_local_source_id(&source.0) || is_local_workspace_id(&target.0) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "a local workspace can only move to a cloud workspace",
        ));
    }
    let known = read(&st.data_dir, &source.0);
    if let Some(known) = &known {
        if known.target_workspace_id == target.0 {
            return Ok(());
        }
        // An unpaid target takes nothing, and the user may have given it up.
        let uploaded = Uploaded::read(&st.data_dir, &source.0, &known.target_workspace_id);
        if known.state == MoveState::Moved || !uploaded.items.is_empty() {
            return Err(PortError::with_code(
                ErrorCode::Conflict,
                format!("LOCAL_WORKSPACE_MOVED: {}", known.target_workspace_id),
            ));
        }
    }
    save(&st.data_dir, &source.0, target, MoveState::Copying, None)?;
    if known.is_none() {
        run(st, source);
    }
    Ok(())
}

/// Continues the moves a stopped daemon left behind.
pub(crate) fn resume(st: &Arc<ServerState>) {
    let Ok(files) = fs::read_dir(st.data_dir.join("workspace-moves")) else {
        return;
    };
    for path in files.flatten().map(|entry| entry.path()) {
        if path.extension().is_some_and(|ext| ext == "json")
            && let Some(source) = path.file_stem().and_then(|name| name.to_str())
            && let Some(file) = read(&st.data_dir, source)
            && file.state == MoveState::Copying
        {
            run(st, WorkspaceId(source.to_string()));
        }
    }
}

pub(crate) fn view(data_dir: &Path, source: &str) -> Option<MoveView> {
    let file = read(data_dir, source)?;
    let uploaded = Uploaded::read(data_dir, source, &file.target_workspace_id);
    let uploaded = uploaded.items.len();
    Some(MoveView { file, uploaded })
}

/// Reading a session only needs the move decision, never the file upload inventory.
pub(crate) fn status(data_dir: &Path, source: &str) -> MoveFileStatus {
    if !is_valid_local_source_id(source) {
        return MoveFileStatus::Invalid;
    }
    match fs::read(move_path(data_dir, source)) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => MoveFileStatus::None,
        Err(_) => MoveFileStatus::Invalid,
        Ok(raw) => match serde_json::from_slice::<MoveFile>(&raw) {
            Ok(file) => match file.state {
                MoveState::Copying => MoveFileStatus::Copying,
                MoveState::Moved => MoveFileStatus::Moved,
            },
            Err(_) => MoveFileStatus::Invalid,
        },
    }
}

pub(crate) fn is_moved(data_dir: &Path, source: &str) -> bool {
    status(data_dir, source) == MoveFileStatus::Moved
}

/// The workspace a new install starts with. Its id is the same every time, until that
/// workspace has moved to the cloud: then the next one takes its place.
pub(crate) fn default_workspace_id(data_dir: &Path, machine_id: &str) -> String {
    let mut domain = "lody/local-workspace-id/v1".to_string();
    let mut generation = 1;
    loop {
        let id = format!("lw_{}", derive_local_hex_id(&domain, machine_id));
        if !is_moved(data_dir, &id) {
            return id;
        }
        generation += 1;
        domain = format!("lody/local-workspace-id/v1/{generation}");
    }
}

fn run(st: &Arc<ServerState>, source: WorkspaceId) {
    let Some(port) = st.service.local_workspaces() else {
        return;
    };
    let task_st = Arc::clone(st);
    drop(st.task_tracker.spawn(async move {
        let st = task_st;
        let mut failures = 0u32;
        while let Some(file) = read(&st.data_dir, &source.0) {
            let target = WorkspaceId(file.target_workspace_id);
            let pause = match step(&st, &port, &source, &target).await {
                Ok(true) => return,
                Ok(false) => {
                    failures = 0;
                    Duration::from_secs(1)
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %source.0,
                        error = %err,
                        "moving a local workspace failed; trying again"
                    );
                    if goes_to(&st, &source, &target) {
                        let error = Some(err.to_string());
                        let saved =
                            save(&st.data_dir, &source.0, &target, MoveState::Copying, error);
                        lody_telemetry::ResultObserveExt::log_warn_if_err(
                            saved,
                            "workspace_move.save",
                        );
                    }
                    failures = (failures + 1).min(6);
                    Duration::from_secs(1 << failures)
                }
            };
            tokio::select! {
                () = st.shutdown.cancelled() => return,
                () = tokio::time::sleep(pause) => {}
            }
        }
    }));
}

/// Uploads what is new. Once nothing is, takes the workspace out of use and completes the move.
async fn step(
    st: &Arc<ServerState>,
    port: &Arc<dyn LocalWorkspacesPort>,
    source: &WorkspaceId,
    target: &WorkspaceId,
) -> PortResult<bool> {
    let request = WorkspaceMove {
        source: source.clone(),
        target: target.clone(),
        source_owner: st.user_id_in(&source.0),
        target_owner: st.user_id_in(&target.0),
    };
    let conversations = |request: WorkspaceMove| {
        let (port, data_dir) = (Arc::clone(port), st.data_dir.clone());
        blocking(move || {
            let mut uploaded = Uploaded::read(&data_dir, &request.source.0, &request.target.0);
            port.move_conversations(&request, &mut uploaded)
        })
    };
    if conversations(request.clone()).await? > 0 {
        if goes_to(st, source, target) {
            save(&st.data_dir, &source.0, target, MoveState::Copying, None)?;
        }
        return Ok(false);
    }
    if st.service.is_workspace_busy(source) {
        return Ok(false);
    }
    // An empty workspace has not shown yet that the server takes anything.
    let (catalog, probe, data_dir) = (Arc::clone(port), request.clone(), st.data_dir.clone());
    blocking(move || {
        let mut uploaded = Uploaded::read(&data_dir, &probe.source.0, &probe.target.0);
        if uploaded.items.is_empty() {
            catalog.check_target(&probe.target)?;
            uploaded.set_uploaded("target", String::new())?;
        }
        Ok(())
    })
    .await?;
    if !goes_to(st, source, target) {
        return Ok(false);
    }
    stop_using(st, source).await?;
    conversations(request.clone()).await?;
    let (service, catalog_port, state) =
        (Arc::clone(&st.service), Arc::clone(port), Arc::clone(st));
    blocking(move || {
        service.copy_workspace_files(&request.source, &request.target)?;
        catalog_port.move_catalog(&request)?;
        forget(&state, &request.source);
        catalog_port.set_moved(&request.source, &request.target)
    })
    .await?;
    save(&st.data_dir, &source.0, target, MoveState::Moved, None)?;
    st.service.upload_workspace_files(target);
    Ok(true)
}

fn is_valid_local_source_id(source: &str) -> bool {
    is_local_workspace_id(source)
        && source.len() <= 128
        && source
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn move_path(data_dir: &Path, source: &str) -> PathBuf {
    data_dir
        .join("workspace-moves")
        .join(format!("{source}.json"))
}

/// Whether the user still wants `target`.
fn goes_to(st: &ServerState, source: &WorkspaceId, target: &WorkspaceId) -> bool {
    read(&st.data_dir, &source.0).is_some_and(|file| file.target_workspace_id == target.0)
}

fn read(data_dir: &Path, source: &str) -> Option<MoveFile> {
    if !is_valid_local_source_id(source) {
        return None;
    }
    serde_json::from_slice(&fs::read(move_path(data_dir, source)).ok()?).ok()
}

fn save(
    data_dir: &Path,
    source: &str,
    target: &WorkspaceId,
    state: MoveState,
    error: Option<String>,
) -> PortResult<()> {
    let path = move_path(data_dir, source);
    let file = MoveFile {
        target_workspace_id: target.0.clone(),
        state,
        error,
    };
    serde_json::to_vec_pretty(&file)
        .map_err(std::io::Error::other)
        .and_then(|raw| write_private_file_atomic(&path, &raw))
        .map_err(|err| unavailable(&path, err))
}

fn unavailable(path: &Path, err: std::io::Error) -> PortError {
    PortError::from_source(PortErrorKind::Unavailable, path.display().to_string(), err)
}
