use async_trait::async_trait;
use lody_ports::PortResult;
use tokio::sync::broadcast;

/// Raw-byte external CRDT document bridge.
///
/// All payloads cross the boundary strictly as opaque `Vec<u8>` snapshots/updates
/// so `lody-client` and `lody-mobile-uniffi` remain free of `loro*` dependencies.
#[async_trait]
pub trait ExternalDocBridgePort: Send + Sync {
    /// Opens `doc_id` and returns its initial opaque snapshot bytes.
    async fn open_doc(&self, doc_id: &str) -> PortResult<Vec<u8>>;

    /// Applies an opaque local update frame to `doc_id`.
    async fn apply_local_update(&self, doc_id: &str, update: Vec<u8>) -> PortResult<()>;

    /// Subscribes to opaque remote/merged update frames for `doc_id`.
    async fn subscribe_updates(&self, doc_id: &str) -> PortResult<broadcast::Receiver<Vec<u8>>>;

    /// Closes an active document subscription/handle for `doc_id`.
    async fn close_doc(&self, doc_id: &str) -> PortResult<()>;
}
