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
/// `LOCAL_WORKSPACE_IN_USE`, `LOCAL_WORKSPACE_ALREADY_OPEN` or `LOCAL_WORKSPACE_MOVED`.
///
/// All methods block on file IO, and `open` and `close` need a Tokio runtime context.
pub trait LocalWorkspacesPort: WorkspaceMovePort {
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
    /// Closes a workspace whose contents now live in `target`, and marks its folder.
    /// Opening the folder fails with `LOCAL_WORKSPACE_MOVED` from then on.
    fn set_moved(&self, workspace_id: &WorkspaceId, target: &WorkspaceId) -> PortResult<()>;
    /// The workspace's folder, or `None` for one kept in Lody's own data directory.
    fn directory(&self, workspace_id: &WorkspaceId) -> Option<PathBuf>;
}

/// A local workspace on its way into a cloud workspace.
#[derive(Debug, Clone)]
pub struct WorkspaceMove {
    pub source: WorkspaceId,
    pub target: WorkspaceId,
    pub source_owner: String,
    pub target_owner: String,
}

/// Remembers what is already on the server, so that a move continues after a restart.
pub trait WorkspaceMoveProgress {
    /// The version of `item` that was uploaded last.
    fn uploaded(&self, item: &str) -> Option<String>;
    fn set_uploaded(&mut self, item: &str, version: String) -> PortResult<()>;
}

/// Both methods block until the server has everything they copied, and may be repeated.
pub trait WorkspaceMovePort: Send + Sync {
    /// Uploads conversations, comments, tasks and notes that changed since the last call and
    /// returns how many there were. The source stays in use, and nothing shows in the target.
    fn move_conversations(
        &self,
        request: &WorkspaceMove,
        progress: &mut dyn WorkspaceMoveProgress,
    ) -> PortResult<usize>;
    /// Fails while the server takes nothing for `target`, for example before it is paid.
    fn check_target(&self, target: &WorkspaceId) -> PortResult<()>;
    /// Copies everything else, then lists the conversations in the target.
    /// Nothing may write to the source any more.
    fn move_catalog(&self, request: &WorkspaceMove) -> PortResult<()>;
}
