//! Desktop renderer surface over the shared engine.
//!
//! Implements the `nativeWorkspaceMeta.*` contract from
//! `packages/shared/src/native-workspace-meta-ipc.ts` for one desktop window. The window reaches
//! it through its own app-server connection, so Electron Main never carries workspace data.
//!
//! Requests arrive as `Extended { namespace: "desktopWorkspace", action, payload }`, where
//! `action` is the method name without the `nativeWorkspaceMeta.` prefix. Payloads, replies and
//! events keep the TypeScript shapes; bytes travel as `{ "$bytes": "<base64>" }`.

mod access;
mod docs;
mod ephemeral;
mod flock;
mod meta;
#[cfg(test)]
#[path = "meta_flock_tests.rs"]
mod meta_flock_tests;
mod roost;
mod rpc;
mod search;
#[cfg(test)]
#[path = "test_support.rs"]
mod test_support;
pub(crate) mod visibility;

pub use visibility::is_session_scoped_doc_id;

use crate::runtime::LodyClientRuntime;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use lody_ports::{
    DataPlaneRoom, PortError, PortErrorKind, PortResult, WorkspaceId, is_local_workspace_id,
    local_identity_user_id,
};
use parking_lot::Mutex;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// `ClientCommand::Extended` namespace served by [`DesktopWindow`].
pub const DESKTOP_WORKSPACE_NAMESPACE: &str = "desktopWorkspace";

const BYTES_KEY: &str = "$bytes";

/// Push channels, named after the renderer channels without their `nativeWorkspaceMeta.` prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopChannel {
    Update,
    Flock,
    Doc,
    DocPaths,
    FileIndex,
    Roost,
    Ephemeral,
    Rpc,
    E2ee,
}

impl DesktopChannel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Update => "update",
            Self::Flock => "flock",
            Self::Doc => "doc",
            Self::DocPaths => "docPaths",
            Self::FileIndex => "fileIndex",
            Self::Roost => "roost",
            Self::Ephemeral => "ephemeral",
            Self::Rpc => "rpc",
            Self::E2ee => "e2ee",
        }
    }

    /// The event that makes the page drop what it shows and open the observation again.
    fn access_lost(self) -> Map<String, Value> {
        let (field, value) = match self {
            Self::Roost => ("invalidated", json!(true)),
            Self::DocPaths => ("event", json!({ "kind": "reset" })),
            _ => ("event", json!({ "kind": "invalidated" })),
        };
        Map::from_iter([(field.to_owned(), value)])
    }
}

/// One push to the window that opened the observation.
#[derive(Debug, Clone, PartialEq)]
pub struct DesktopEvent {
    pub channel: DesktopChannel,
    /// The renderer event body, including its `observationId`.
    pub payload: Value,
}

/// Delivers a window's events to its connection, in call order.
pub type DesktopEventSink = Arc<dyn Fn(DesktopEvent) + Send + Sync>;

/// The state one desktop window holds in the app-server. Closing it, or dropping its
/// connection, ends every observation it opened; the shared engine stays open.
pub struct DesktopWindow {
    runtime: Arc<LodyClientRuntime>,
    sink: DesktopEventSink,
    closed: CancellationToken,
    observations: Mutex<HashMap<String, CancellationToken>>,
    access: Arc<access::DesktopAccessState>,
    #[cfg(test)]
    test_access: Option<Arc<test_support::TestAccess>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReleaseParams {
    observation_id: String,
}

impl DesktopWindow {
    pub fn new(runtime: Arc<LodyClientRuntime>, sink: DesktopEventSink) -> Self {
        let closed = CancellationToken::new();
        let access = Arc::new(access::DesktopAccessState::new());
        access::spawn_access_event_watcher(
            &runtime,
            Arc::clone(&access),
            closed.clone(),
            sink.clone(),
        );
        Self {
            runtime,
            sink,
            closed,
            observations: Mutex::new(HashMap::new()),
            access,
            #[cfg(test)]
            test_access: None,
        }
    }

    #[cfg(test)]
    fn with_test_access(
        runtime: Arc<LodyClientRuntime>,
        sink: DesktopEventSink,
        test_access: Arc<test_support::TestAccess>,
    ) -> Self {
        let mut window = Self::new(runtime, sink);
        window.test_access = Some(test_access);
        window
    }

    /// Records a workspace touched by `client/execute` so `Lagged` event resync covers it
    /// even before `desktopWorkspace.available` attaches the workspace.
    pub fn track_e2ee_workspace(&self, workspace_id: &WorkspaceId) {
        self.access.track_e2ee_workspace(workspace_id);
    }

    /// Runs one contract method for this window.
    pub async fn execute(self: &Arc<Self>, action: &str, payload: Value) -> PortResult<Value> {
        match action {
            "release" => {
                let input: ReleaseParams = params(payload)?;
                self.release(&input.observation_id);
                Ok(Value::Null)
            }
            "available" | "ownsTodayPages" | "roostSupported" | "open" | "commit" => {
                meta::execute(self, action, payload).await
            }
            "openFlockDoc"
            | "commitFlockDoc"
            | "observeFileIndex"
            | "syncShortcutRoom"
            | "waitForContentRemote" => flock::execute(self, action, payload).await,
            "openDoc" | "commitDoc" | "readDocPath" | "readDocListFields" | "observeDocPaths"
            | "applyDocPatch" | "sessionVersion" => docs::execute(self, action, payload).await,
            "observeEphemeral" | "setEphemeral" => ephemeral::execute(self, action, payload).await,
            "warmEncryptedRpc"
            | "sendEncryptedDispatch"
            | "sendEncryptedFeatureRpc"
            | "ensurePlaintextRpcStream"
            | "appendPlaintextRpcRequest"
            | "observePlaintextRpcResponse" => rpc::execute(self, action, payload).await,
            "searchConversations"
            | "cancelConversationSearch"
            | "conversationSearchStatus"
            | "getConversationSearchEnabled"
            | "setConversationSearchEnabled" => search::execute(self, action, payload).await,
            _ if action.starts_with("roost") => roost::execute(self, action, payload).await,
            _ => Err(unsupported(action)),
        }
    }

    /// Every method that commits an edit reports it here, so the local Agent reacts to it.
    fn edited(&self, workspace_id: &WorkspaceId, room: DataPlaneRoom) {
        self.runtime.note_local_edit(workspace_id, room);
    }

    /// Ends every observation of this window. Later observations are refused.
    pub fn close(&self) {
        self.closed.cancel();
        self.observations.lock().clear();
    }

    /// Runs `task` until its observation is released or the window closes. A reused id
    /// replaces the earlier observation.
    fn observe<F>(self: &Arc<Self>, observation_id: &str, task: F) -> PortResult<()>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        if self.closed.is_cancelled() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "desktop window closed",
            ));
        }
        let token = self.closed.child_token();
        if let Some(previous) = self
            .observations
            .lock()
            .insert(observation_id.to_owned(), token.clone())
        {
            previous.cancel();
        }
        drop(tokio::spawn(async move {
            token.run_until_cancelled(task).await;
        }));
        Ok(())
    }

    /// Like [`Self::observe`], but checks `allowed` again whenever workspace access changes.
    /// Once access is refused, the page is told to reopen and the observation ends.
    fn observe_while_allowed<F, A, Allowed>(
        self: &Arc<Self>,
        channel: DesktopChannel,
        observation_id: &str,
        allowed: A,
        task: F,
    ) -> PortResult<()>
    where
        F: Future<Output = ()> + Send + 'static,
        A: Fn(Arc<Self>) -> Allowed + Send + 'static,
        Allowed: Future<Output = PortResult<()>> + Send,
    {
        let window = Arc::clone(self);
        let id = observation_id.to_owned();
        let mut changes = self.subscribe_access_changes();
        self.observe(observation_id, async move {
            tokio::pin!(task);
            loop {
                tokio::select! {
                    () = &mut task => return,
                    changed = changes.changed() => {
                        if changed.is_err() {
                            return;
                        }
                        let refused = allowed(Arc::clone(&window))
                            .await
                            .is_err_and(|err| err.kind == PortErrorKind::Forbidden);
                        if refused {
                            window.push(channel, &id, channel.access_lost());
                            return;
                        }
                    }
                }
            }
        })
    }

    fn release(&self, observation_id: &str) {
        if let Some(token) = self.observations.lock().remove(observation_id) {
            token.cancel();
        }
    }

    /// Pushes one contract event. `event` holds the fields next to `observationId`.
    fn push(&self, channel: DesktopChannel, observation_id: &str, mut event: Map<String, Value>) {
        event.insert("observationId".to_owned(), json!(observation_id));
        (self.sink)(DesktopEvent {
            channel,
            payload: Value::Object(event),
        });
    }

    fn runtime(&self) -> &Arc<LodyClientRuntime> {
        &self.runtime
    }

    fn is_closed(&self) -> bool {
        self.closed.is_cancelled()
    }

    fn closed_token(&self) -> CancellationToken {
        self.closed.clone()
    }

    /// Fails unless `available` opened this workspace. The payload's id is routing input only;
    /// this check and [`access`] decide what the signed-in account may use.
    fn require_attached(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        if self.runtime.is_workspace_connected(workspace_id) {
            return Ok(());
        }
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "app_server_workspace_not_attached",
        ))
    }

    /// Who acts in this workspace. Local workspaces belong to this machine's identity, signed in
    /// or not.
    async fn acting_user_id(&self, workspace_id: &WorkspaceId) -> Option<String> {
        #[cfg(test)]
        if let Some(hook) = &self.test_access {
            return hook.user_id();
        }
        if is_local_workspace_id(&workspace_id.0) {
            let path = self.runtime.base_data_dir()?.join("local-identity.json");
            let identity = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
            return local_identity_user_id(&identity).map(ToOwned::to_owned);
        }
        self.runtime.resolved_user_id().await
    }
}

impl Drop for DesktopWindow {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}

fn params<T: DeserializeOwned>(payload: Value) -> PortResult<T> {
    serde_json::from_value(payload).map_err(|err| {
        PortError::from_source(
            PortErrorKind::InvalidInput,
            format!("invalid desktopWorkspace payload: {err}"),
            err,
        )
    })
}

fn unsupported(action: &str) -> PortError {
    PortError::capability_unavailable(&format!("desktopWorkspace.{action}"))
}

fn validate_id(id: &str, field: &str) -> PortResult<()> {
    if id.is_empty() || id.len() > 512 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid {field}: expected 1..=512 bytes"),
        ));
    }
    Ok(())
}

/// `observationId` is always a UUID the window made.
fn validate_uuid(id: &str) -> PortResult<()> {
    let bytes = id.as_bytes();
    let valid = bytes.len() == 36
        && bytes[8] == b'-'
        && bytes[13] == b'-'
        && bytes[18] == b'-'
        && bytes[23] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| matches!(i, 8 | 13 | 18 | 23) || b.is_ascii_hexdigit());
    if !valid {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid observationId: expected UUID",
        ));
    }
    Ok(())
}

/// Encodes bytes for a reply or event.
fn encode_bytes(bytes: &[u8]) -> Value {
    json!({ BYTES_KEY: BASE64.encode(bytes) })
}

/// Bytes in a request payload. Use as a field type.
struct WireBytes(Vec<u8>);

impl<'de> Deserialize<'de> for WireBytes {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Wire {
            #[serde(rename = "$bytes")]
            bytes: String,
        }
        let wire = Wire::deserialize(deserializer)?;
        BASE64
            .decode(wire.bytes)
            .map(Self)
            .map_err(serde::de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bytes_survive_the_json_wire() {
        #[derive(Deserialize)]
        struct Input {
            payloads: Vec<WireBytes>,
        }
        let bytes = [0_u8, 127, 255];
        let input: Input =
            params(json!({ "payloads": [encode_bytes(&bytes)] })).expect("decode payload");
        assert_eq!(input.payloads[0].0, bytes);
    }
}
