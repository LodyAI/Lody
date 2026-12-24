//! Local workspaces stored in folders the user chose. See `specs/local-workspaces.zh.md`.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::{PortResult, WorkspaceId};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum LocalWorkspaceState {
    Open,
    /// The folder is not where it was: moved, deleted or on an unmounted disk.
    Missing,
    /// Another Lody has the folder open.
    InUse,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalWorkspace {
    pub workspace_id: WorkspaceId,
    pub name: String,
    pub directory: PathBuf,
    pub state: LocalWorkspaceState,
}

/// Errors start with a stable code: `LOCAL_WORKSPACE_EXISTS`, `LOCAL_WORKSPACE_MISSING`,
/// `LOCAL_WORKSPACE_IN_USE` or `LOCAL_WORKSPACE_ALREADY_OPEN`.
///
/// All methods block on file IO, and `open` and `close` need a Tokio runtime context.
pub trait LocalWorkspacesPort: Send + Sync {
    fn list(&self) -> Vec<LocalWorkspace>;
    /// Creates a workspace in `directory`, which may exist but must not hold one already.
    fn create(
        &self,
        workspace_id: &WorkspaceId,
        directory: &Path,
        name: &str,
    ) -> PortResult<LocalWorkspace>;
    /// Opens the workspace found in `directory`. Also tells Lody where a missing one went.
    fn open(&self, directory: &Path) -> PortResult<LocalWorkspace>;
    /// Releases the folder and takes it off the list. The files stay.
    fn close(&self, workspace_id: &WorkspaceId) -> PortResult<()>;
    /// The workspace's folder, or `None` for one kept in Lody's own data directory.
    fn directory(&self, workspace_id: &WorkspaceId) -> Option<PathBuf>;
}
