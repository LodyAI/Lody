//! Folders of local workspaces: `lody-workspace.json` says which workspace a folder holds,
//! `<data_dir>/local-workspaces.json` lists the folders this Lody opens at startup.

use std::fs;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use lody_ports::{
    ErrorCode, LocalWorkspace, LocalWorkspaceState, LocalWorkspacesPort, PortError, PortErrorKind,
    PortResult, WorkspaceId,
};
use loro_repo_engine::{AttachNamespaceError, RepoEngine};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::hub::{LoroEngineHub, map_v2_err};

const MANIFEST_FILE: &str = "lody-workspace.json";
const REGISTRY_FILE: &str = "local-workspaces.json";
const FORMAT_VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u32,
    workspace_id: String,
    name: String,
    /// The cloud workspace that continues this one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    moved_to: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Registry {
    version: u32,
    workspaces: Vec<Entry>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    workspace_id: String,
    name: String,
    directory: PathBuf,
    /// Closed by the user. Kept so that a client still using the id after a restart gets an
    /// error, where an unknown id would create an empty workspace in the data directory.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    closed: bool,
    /// Why the folder could not be opened, or `None` while it is attached.
    #[serde(skip)]
    failure: Option<LocalWorkspaceState>,
}

impl Entry {
    fn view(&self) -> LocalWorkspace {
        let state = self.failure.unwrap_or_else(|| {
            if self.directory.join(MANIFEST_FILE).is_file() {
                LocalWorkspaceState::Open
            } else {
                LocalWorkspaceState::Missing
            }
        });
        LocalWorkspace {
            workspace_id: WorkspaceId(self.workspace_id.clone()),
            name: self.name.clone(),
            directory: self.directory.clone(),
            state,
        }
    }
}

/// Attaches every registered folder. Runs as part of opening the hub, so that a folder that
/// is gone is reported instead of being replaced by an empty workspace.
pub(crate) fn attach_registered(engine: &RepoEngine, data_dir: &Path) -> PortResult<Vec<Entry>> {
    let mut entries = read_json::<Registry>(&data_dir.join(REGISTRY_FILE))?
        .map(|registry| registry.workspaces)
        .unwrap_or_default();
    for entry in &mut entries {
        if entry.closed {
            // The engine refuses an id once attaching it has failed.
            let nowhere = data_dir.join("loro").join("closed");
            drop(engine.attach_namespace_dir(&entry.workspace_id, &nowhere, false));
            entry.failure = Some(LocalWorkspaceState::Missing);
        } else if let Err(err) = attach(engine, entry, false) {
            lody_telemetry::tracing::warn!(
                workspace_id = %entry.workspace_id,
                error = %err,
                "local workspace folder could not be opened"
            );
        }
    }
    Ok(entries)
}

impl LoroEngineHub {
    fn save_local_workspaces(&self, entries: &[Entry]) -> PortResult<()> {
        let data_dir = self.data_dir().and_then(Path::parent).ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "workspace folders need a data directory",
            )
        })?;
        let registry = Registry {
            version: FORMAT_VERSION,
            workspaces: entries.to_vec(),
        };
        write_json(&data_dir.join(REGISTRY_FILE), &registry)
    }

    fn close_folder(
        &self,
        workspace_id: &WorkspaceId,
        moved_to: Option<&WorkspaceId>,
    ) -> PortResult<()> {
        let _permit = self.local_write_permit()?;
        let (directory, should_detach) = {
            let entries = self.local_workspaces.lock();
            let Some(entry) = entries
                .iter()
                .find(|entry| entry.workspace_id == workspace_id.0 && !entry.closed)
            else {
                if moved_to.is_some() {
                    return Ok(());
                }
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("{} is not a workspace in a folder", workspace_id.0),
                ));
            };
            (entry.directory.clone(), entry.failure.is_none())
        };
        if let Some(target) = moved_to {
            let path = directory.join(MANIFEST_FILE);
            if let Some(mut manifest) = read_json::<Manifest>(&path)? {
                manifest.moved_to = Some(target.0.clone());
                write_json(&path, &manifest)?;
            }
        }
        // Release `local_workspaces` before blocking on async engine teardown.
        if should_detach {
            self.detach_folder(&workspace_id.0)?;
        }
        let mut entries = self.local_workspaces.lock();
        if let Some(entry) = entries
            .iter_mut()
            .find(|entry| entry.workspace_id == workspace_id.0 && !entry.closed)
        {
            entry.closed = true;
            entry.failure = Some(LocalWorkspaceState::Missing);
        }
        self.save_local_workspaces(&entries)
    }

    fn detach_folder(&self, workspace_id: &str) -> PortResult<()> {
        let engine = std::sync::Arc::clone(self.engine());
        let ws = workspace_id.to_owned();
        let fut = async move { engine.detach_namespace_dir(&ws).await.map_err(map_v2_err) };
        match tokio::runtime::Handle::try_current() {
            Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
                tokio::task::block_in_place(|| handle.block_on(fut))?;
            }
            Ok(_) | Err(_) => std::thread::scope(|scope| {
                scope
                    .spawn(|| {
                        let rt = tokio::runtime::Builder::new_current_thread()
                            .enable_all()
                            .build()
                            .map_err(|e| {
                                PortError::new(
                                    PortErrorKind::Internal,
                                    format!("failed to build current-thread runtime: {e}"),
                                )
                            })?;
                        rt.block_on(fut)
                    })
                    .join()
                    .map_err(|_| {
                        PortError::new(
                            PortErrorKind::Internal,
                            "local workspace detach worker thread panicked",
                        )
                    })?
            })?,
        }
        self.clear_workspace_memory_for_drop(&WorkspaceId(workspace_id.to_string()));
        self.flock_sync_cache.forget_namespace(workspace_id);
        Ok(())
    }
}

impl LocalWorkspacesPort for LoroEngineHub {
    fn list(&self) -> Vec<LocalWorkspace> {
        self.local_workspaces
            .lock()
            .iter()
            .filter(|entry| !entry.closed)
            .map(Entry::view)
            .collect()
    }

    fn create(
        &self,
        workspace_id: &WorkspaceId,
        directory: &Path,
        name: &str,
    ) -> PortResult<LocalWorkspace> {
        let _permit = self.local_write_permit()?;
        let mut entries = self.local_workspaces.lock();
        let directory = absolute(directory)?;
        let manifest_path = directory.join(MANIFEST_FILE);
        if manifest_path.exists() {
            return Err(coded(
                ErrorCode::Conflict,
                "LOCAL_WORKSPACE_EXISTS",
                &directory,
            ));
        }
        let mut entry = Entry {
            workspace_id: workspace_id.0.clone(),
            name: name.to_string(),
            directory,
            closed: false,
            failure: None,
        };
        attach(self.engine(), &mut entry, true)?;
        write_json(
            &manifest_path,
            &Manifest {
                version: FORMAT_VERSION,
                workspace_id: entry.workspace_id.clone(),
                name: entry.name.clone(),
                moved_to: None,
            },
        )?;
        entries.push(entry.clone());
        self.save_local_workspaces(&entries)?;
        Ok(entry.view())
    }

    fn open(&self, directory: &Path) -> PortResult<LocalWorkspace> {
        let _permit = self.local_write_permit()?;
        let directory = absolute(directory)?;
        let Some(manifest) = read_json::<Manifest>(&directory.join(MANIFEST_FILE))? else {
            return Err(coded(
                ErrorCode::NotFound,
                "LOCAL_WORKSPACE_MISSING",
                &directory,
            ));
        };
        if manifest.version != FORMAT_VERSION {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!("{} needs a newer Lody", directory.display()),
            ));
        }
        if manifest.moved_to.is_some() {
            return Err(coded(
                ErrorCode::Conflict,
                "LOCAL_WORKSPACE_MOVED",
                &directory,
            ));
        }
        let needs_detach = {
            let entries = self.local_workspaces.lock();
            let known = entries
                .iter()
                .find(|entry| entry.workspace_id == manifest.workspace_id);
            if let Some(entry) = known
                && entry.failure.is_none()
            {
                if entry.directory == directory {
                    return Ok(entry.view());
                }
                if entry.view().state == LocalWorkspaceState::Open {
                    // The same workspace in two folders: one of them is a copy.
                    return Err(coded(
                        ErrorCode::Conflict,
                        "LOCAL_WORKSPACE_ALREADY_OPEN",
                        &entry.directory,
                    ));
                }
                true
            } else {
                false
            }
        };
        if needs_detach {
            self.detach_folder(&manifest.workspace_id)?;
        }
        let mut entries = self.local_workspaces.lock();
        let known = entries
            .iter()
            .position(|entry| entry.workspace_id == manifest.workspace_id);
        let mut entry = Entry {
            workspace_id: manifest.workspace_id,
            name: manifest.name,
            directory,
            closed: false,
            failure: None,
        };
        attach(self.engine(), &mut entry, false)?;
        match known {
            Some(index) => {
                if let Some(slot) = entries.get_mut(index) {
                    *slot = entry.clone();
                }
            }
            None => entries.push(entry.clone()),
        }
        self.save_local_workspaces(&entries)?;
        Ok(entry.view())
    }

    fn close(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.close_folder(workspace_id, None)
    }

    fn set_moved(&self, workspace_id: &WorkspaceId, target: &WorkspaceId) -> PortResult<()> {
        self.close_folder(workspace_id, Some(target))
    }

    fn directory(&self, workspace_id: &WorkspaceId) -> Option<PathBuf> {
        self.local_workspaces
            .lock()
            .iter()
            .find(|entry| entry.workspace_id == workspace_id.0 && !entry.closed)
            .map(|entry| entry.directory.clone())
    }
}

fn attach(engine: &RepoEngine, entry: &mut Entry, create: bool) -> PortResult<()> {
    let result =
        engine.attach_namespace_dir(&entry.workspace_id, entry.directory.join("loro"), create);
    let (state, err) = match result {
        Ok(()) => {
            entry.failure = None;
            return Ok(());
        }
        Err(AttachNamespaceError::Missing(_)) => (
            LocalWorkspaceState::Missing,
            coded(
                ErrorCode::NotFound,
                "LOCAL_WORKSPACE_MISSING",
                &entry.directory,
            ),
        ),
        Err(AttachNamespaceError::InUse(_)) => (
            LocalWorkspaceState::InUse,
            coded(
                ErrorCode::Conflict,
                "LOCAL_WORKSPACE_IN_USE",
                &entry.directory,
            ),
        ),
        Err(AttachNamespaceError::AlreadyStored(dir)) => (
            LocalWorkspaceState::Error,
            coded(ErrorCode::Conflict, "LOCAL_WORKSPACE_ALREADY_OPEN", &dir),
        ),
        Err(AttachNamespaceError::Repo(err)) => (LocalWorkspaceState::Error, map_v2_err(err)),
    };
    entry.failure = Some(state);
    Err(err)
}

fn coded(code: ErrorCode, name: &str, directory: &Path) -> PortError {
    PortError::with_code(code, format!("{name}: {}", directory.display()))
}

fn io_err(path: &Path, err: &io::Error) -> PortError {
    PortError::new(
        PortErrorKind::Unavailable,
        format!("{}: {err}", path.display()),
    )
}

/// Resolves symlinks of the part that exists, so one folder has one spelling.
fn absolute(directory: &Path) -> PortResult<PathBuf> {
    if !directory.is_absolute() {
        return Err(PortError::with_code(
            ErrorCode::PathInvalid,
            "the workspace folder must be an absolute path",
        ));
    }
    match fs::canonicalize(directory) {
        Ok(path) => Ok(path),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            match (directory.parent(), directory.file_name()) {
                (Some(parent), Some(name)) => Ok(absolute(parent)?.join(name)),
                _ => Err(io_err(directory, &err)),
            }
        }
        Err(err) => Err(io_err(directory, &err)),
    }
}

fn read_json<T: DeserializeOwned>(path: &Path) -> PortResult<Option<T>> {
    match fs::read(path) {
        Ok(raw) => serde_json::from_slice(&raw).map(Some).map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("{}: {err}", path.display()),
            )
        }),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(io_err(path, &err)),
    }
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> PortResult<()> {
    let write = || -> io::Result<()> {
        let tmp = path.with_extension("json.tmp");
        let mut file = fs::File::create(&tmp)?;
        file.write_all(&serde_json::to_vec_pretty(value)?)?;
        file.sync_all()?;
        fs::rename(&tmp, path)
    };
    write().map_err(|err| io_err(path, &err))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::MachineId;
    use tempfile::TempDir;

    #[tokio::test(flavor = "current_thread")]
    async fn close_local_workspace_does_not_panic_on_current_thread_runtime() -> PortResult<()> {
        let dir =
            TempDir::new().map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let ws_dir = dir.path().join("ws");
        let hub = crate::LoroEngineHub::open_dir(dir.path(), MachineId("m-lw".into()))?;
        let ws = WorkspaceId("lw_async_close".into());
        hub.create(&ws, &ws_dir, "Test")?;
        hub.close(&ws)?;
        assert!(hub.list().is_empty());
        Ok(())
    }
}
