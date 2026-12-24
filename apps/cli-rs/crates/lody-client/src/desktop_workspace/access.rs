//! What the signed-in account may read and write in one workspace.
//!
//! Every other module asks here. Facts come from the control plane (plaintext workspaces) or the
//! verified ledger (encrypted workspaces), never from the renderer. Missing facts deny.

use super::DesktopWindow;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use std::collections::HashSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SessionAccess {
    Read,
    Write,
}

impl DesktopWindow {
    /// Fails unless the account may use this `session-*` or `preview-comment-*` document.
    pub(super) async fn authorize_session(
        &self,
        workspace_id: &WorkspaceId,
        _doc_id: &str,
        access: SessionAccess,
    ) -> PortResult<()> {
        self.require_attached(workspace_id)?;
        Err(PortError::new(
            PortErrorKind::Forbidden,
            match access {
                SessionAccess::Read => "native_doc_read_denied",
                SessionAccess::Write => "native_doc_write_denied",
            },
        ))
    }

    /// Ids of the Sessions the account may read, for results that span Sessions.
    pub(super) async fn readable_session_ids(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<HashSet<String>> {
        self.require_attached(workspace_id)?;
        Ok(HashSet::new())
    }

    /// Fails unless the account's workspace role may write shared content.
    pub(super) async fn authorize_workspace_write(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        self.require_attached(workspace_id)?;
        Err(PortError::new(
            PortErrorKind::Forbidden,
            "native_doc_write_denied",
        ))
    }
}
