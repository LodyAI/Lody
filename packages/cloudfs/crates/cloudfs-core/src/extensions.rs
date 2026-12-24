//! Reserved optional extension seams for real-time change events and copy-on-write layers.
//!
//! These traits are intentionally not required by v1 implementations; defining them
//! in `cloudfs-core` allows future SSE invalidation (`/v1/events`) and LayerFS
//! parallel workspace isolation (`/v1/layers`) to land without breaking core contracts.

use crate::error::CloudFsResult;
use crate::path::VolumePath;
use crate::store::FsStore;
use async_trait::async_trait;
use futures_core::Stream;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::pin::Pin;
use std::sync::Arc;

/// Stream of real-time filesystem change notifications.
pub type EventStream = Pin<Box<dyn Stream<Item = CloudFsResult<FsChangeEvent>> + Send>>;

/// Filesystem operation reported in a [`FsChangeEvent`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FsOp {
    Write,
    UploadComplete,
    Create,
    Symlink,
    Hardlink,
    Rename,
    Delete,
    Mkdir,
    Copy,
    Other(String),
}

/// Cause of a full cache-invalidation reset event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResetReason {
    InitialSync,
    SeqTooOld,
    ServerRestart,
    StructuralChange,
    Other(String),
}

/// Single event emitted by a remote change stream (e.g. Drive9 `/v1/events` SSE).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum FsChangeEvent {
    FileChanged {
        seq: u64,
        path: VolumePath,
        op: FsOp,
        actor: Option<String>,
        ts_ms: i64,
    },
    Reset {
        seq: u64,
        reason: ResetReason,
        path: Option<VolumePath>,
        op: Option<FsOp>,
        actor: Option<String>,
    },
    Heartbeat {
        seq: u64,
    },
}

/// Options for subscribing to remote change notifications.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WatchOptions {
    /// Monotonic resume cursor (`0` requests initial sync).
    pub since_seq: u64,
    /// Unique client actor identifier used to filter self-originated writes.
    pub actor_id: Option<String>,
}

/// Optional real-time change notification subscription trait.
#[async_trait]
pub trait EventWatcher: Send + Sync {
    /// Opens a continuous event stream starting after `opts.since_seq`.
    async fn subscribe(&self, opts: WatchOptions) -> CloudFsResult<EventStream>;
}

/// Identifier of a server-side copy-on-write isolation layer.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct LayerId(pub String);

/// Request to create an isolated writable overlay rooted at a base directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateLayerRequest {
    pub base_root: VolumePath,
    pub name: Option<String>,
    pub tags: BTreeMap<String, String>,
}

/// Metadata describing an active or finalized copy-on-write layer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayerInfo {
    pub id: LayerId,
    pub base_root: VolumePath,
    pub name: Option<String>,
    pub status: String,
}

/// Result of attempting to merge an isolated layer back into its base directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum MergeOutcome {
    Merged,
    Conflict { conflicting_paths: Vec<VolumePath> },
}

/// Optional copy-on-write layer isolation trait (maps to Drive9 `/v1/layers`).
#[async_trait]
pub trait LayerStore: Send + Sync {
    async fn create_layer(&self, req: CreateLayerRequest) -> CloudFsResult<LayerInfo>;
    async fn open_layer_store(&self, layer_id: &LayerId) -> CloudFsResult<Arc<dyn FsStore>>;
    async fn merge_layer(&self, layer_id: &LayerId) -> CloudFsResult<MergeOutcome>;
    async fn delete_layer(&self, layer_id: &LayerId) -> CloudFsResult<()>;
}
