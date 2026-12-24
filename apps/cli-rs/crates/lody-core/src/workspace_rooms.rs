//! Room sync of cloud workspaces, as the daemon sees it.
//!
//! The engine that stores a workspace also syncs it, and it alone decides what to upload. The
//! daemon opens a workspace with the tokens it may use, then pulls, confirms and watches rooms.
//! Invariants an implementation keeps:
//! - One engine remote per workspace. A second one would upload every room twice.
//! - Callers never export or import room data to move it. A write to the engine is enough.
//! - After [`WorkspaceRooms::close`] nothing is uploaded or fetched with the tokens it was opened
//!   with, and unsent edits stay queued for the next [`EngineRooms::open`].

use async_trait::async_trait;
use lody_ports::{DataPlaneRoom, PortResult, WorkspaceId};
use std::sync::Arc;
use zeroize::Zeroizing;

/// A token for one workspace and the gateway that accepts it.
pub struct WorkspaceToken {
    pub token: Zeroizing<String>,
    pub gateway_base_url: String,
    pub expires_in_ms: u64,
}

/// Where the engine gets tokens for one workspace while it is open.
#[async_trait]
pub trait WorkspaceTokens: Send + Sync {
    /// `replaces` is the token the engine holds: the gateway refused it, or it is about to expire.
    async fn token(&self, replaces: Option<&str>) -> PortResult<WorkspaceToken>;
}

pub trait EngineRooms: Send + Sync {
    /// Connects on first use, so opening never waits or fails. Opening a workspace again replaces
    /// the tokens; closing the earlier handle afterwards has no effect.
    fn open(
        &self,
        workspace_id: &WorkspaceId,
        tokens: Arc<dyn WorkspaceTokens>,
    ) -> Arc<dyn WorkspaceRooms>;
}

/// The rooms of one open workspace.
#[async_trait]
pub trait WorkspaceRooms: Send + Sync {
    /// Returns once everything the remote had for `room` is applied locally.
    async fn pull(&self, room: &DataPlaneRoom) -> PortResult<()>;

    /// Returns once local edits of `room` are accepted. Uploads happen without this call.
    async fn push(&self, room: &DataPlaneRoom) -> PortResult<()>;

    /// Keeps `room` live and calls `on_change` for edits the daemon did not make. Returns when the
    /// connection is lost.
    async fn watch(
        &self,
        room: &DataPlaneRoom,
        on_change: &(dyn Fn() + Send + Sync),
    ) -> PortResult<()>;

    fn close(&self);
}
