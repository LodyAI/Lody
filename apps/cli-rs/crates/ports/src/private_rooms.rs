//! Inner encryption of private conversations (`ps1_…` session ids). Every workspace member holds
//! the workspace key, so these rooms carry a second layer that only their readers can open.

use crate::error::PortResult;
use crate::identity::WorkspaceId;
use std::future::Future;
use std::pin::Pin;

/// One frame of a private conversation inside the workspace's own encryption.
pub struct PrivateFrame<'a> {
    pub workspace_id: &'a WorkspaceId,
    pub session_id: &'a str,
    /// The room name the workspace layer binds, `doc:…` or `roost:…`.
    pub resource: &'a str,
    pub snapshot: bool,
    pub genesis: &'a [u8; 32],
    pub epoch: u32,
    pub epoch_key: &'a [u8; 32],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrivateFrameError {
    /// This owner lacks a key that [`PrivateRoomKeys::load`] may obtain.
    MissingKey,
    Rejected,
}

/// Private keys of one device. `seal` and `open` run on the sync path and use loaded keys only.
pub trait PrivateRoomKeys: Send + Sync {
    fn seal(
        &self,
        frame: &PrivateFrame<'_>,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, PrivateFrameError>;

    /// `author` is the device whose signature on the frame was verified.
    fn open(
        &self,
        frame: &PrivateFrame<'_>,
        author: &[u8; 32],
        sealed: &[u8],
    ) -> Result<Vec<u8>, PrivateFrameError>;

    fn load<'a>(
        &'a self,
        workspace_id: &'a WorkspaceId,
        session_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = PortResult<()>> + Send + 'a>>;
}
