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
mod cloud_attachment_blocks;
mod cloud_canonical;
mod cloud_canonical_create;
mod cloud_canonical_interactions;
mod cloud_next;
mod docs;
mod ephemeral;
mod flock;
mod meta;
#[cfg(test)]
#[path = "meta_flock_tests.rs"]
mod meta_flock_tests;
pub mod next_doc;
mod roost;
mod roost_search_index;
mod rpc;
mod search;
#[cfg(test)]
#[path = "test_support.rs"]
mod test_support;
pub(crate) mod visibility;

pub use cloud_attachment_blocks::{
    cloud_file_block, cloud_image_block, cloud_turn_input, upload_file_name,
};
pub use cloud_canonical::{
    PlaintextCloudReceipt, PlaintextCloudSubmitMode, user_facing_cloud_input_error,
};
pub use cloud_canonical_create::{PlaintextCloudCreateSource, PlaintextCloudCreateSubmitInput};
pub use cloud_canonical_interactions::{
    PlaintextCloudInteractionDisposition, PlaintextCloudInteractionHold,
    PlaintextCloudInteractionHoldDisposition, PlaintextCloudInteractionReply,
    PlaintextCloudInteractionsPage,
};
pub use cloud_next::{NextCloudHistory, NextCloudPage, NextCloudReader};
pub use docs::{MAX_NEXT_LORO_WINDOW_ROWS, NextLoroHistoryRequest, NextLoroHistoryWindow};
pub use meta::NextMeta;
pub use roost::{NextPrimary, NextRoostPage, NextRoostUpsertTurnResult};
pub(crate) use roost_search_index::{
    persist_pending_roost_drop, stop_and_drop_roost_search_workspace,
    stop_workspace_worker as stop_roost_search_worker,
};
pub(crate) use search::{clear_pending_text_index_drop, persist_pending_text_index_drop};

pub(crate) fn evict_workspace_search_and_drop_ns(
    base_dir: Option<&std::path::Path>,
    repo_client: Arc<loro_repo_client::RepoClient>,
    workspace_id: WorkspaceId,
    owed_sessions: Vec<lody_ports::SessionId>,
    revoked: bool,
    max_attempts: usize,
) {
    let ws_name = workspace_id.0.clone();
    let search_dir = base_dir.map(|b| b.join("native-repo").join("v1"));
    if let Some(ref dir) = search_dir {
        if revoked {
            persist_pending_text_index_drop(dir, &ws_name);
            persist_pending_roost_drop(dir, &ws_name);
        } else {
            stop_roost_search_worker(dir, &ws_name);
        }
    }
    if (revoked || !owed_sessions.is_empty()) && tokio::runtime::Handle::try_current().is_ok() {
        lody_task_scope::spawn_named("desktop_workspace.evict", async move {
            // Clear owed `disp:`/`qst:`/`crt:` SQLite records FIRST, strictly before dropping a
            // revoked namespace so we never race with or re-open a dropped namespace DB.
            if !owed_sessions.is_empty() {
                crate::owed_dispatch_owner::clear_sessions_in_sqlite(
                    &repo_client,
                    &workspace_id,
                    &owed_sessions,
                )
                .await;
            }
            if !revoked {
                return;
            }
            if let Some(ref dir) = search_dir {
                stop_and_drop_roost_search_workspace(dir, &ws_name).await;
            }
            let mut backoff_ms = 25u64;
            for attempt in 0..max_attempts {
                match repo_client.drop_namespace(&ws_name).await {
                    Ok(())
                    | Err(loro_repo_client::ClientError::Rpc(
                        loro_repo_client::loro_repo_types::RepoError::RoomNotFound(_),
                    )) => {
                        if let Some(ref dir) = search_dir {
                            clear_pending_text_index_drop(dir, &ws_name);
                        }
                        return;
                    }
                    Err(loro_repo_client::ClientError::Rpc(
                        loro_repo_client::loro_repo_types::RepoError::Storage(ref msg),
                    )) if msg.contains("NAMESPACE_DROP_BUSY") && attempt + 1 < max_attempts => {
                        tokio::time::sleep(std::time::Duration::from_millis(backoff_ms)).await;
                        backoff_ms = (backoff_ms * 2).min(400);
                    }
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %ws_name,
                            attempt,
                            error = %err,
                            "evict_workspace drop_namespace stopped"
                        );
                        return;
                    }
                }
            }
        });
    }
}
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
use std::collections::{HashMap, HashSet};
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
    Next,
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
            Self::Next => "next",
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

/// Validated non-empty observation identifier from a desktop window.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct ObservationId(String);

impl ObservationId {
    pub(super) fn parse(raw: &str) -> PortResult<Self> {
        if raw.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "missing observationId",
            ));
        }
        Ok(Self(raw.to_owned()))
    }

    pub(super) fn parse_uuid(raw: &str) -> PortResult<Self> {
        validate_uuid(raw)?;
        Ok(Self(raw.to_owned()))
    }

    pub(super) fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for ObservationId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

struct ActiveObservation {
    instance_id: u64,
    cancel: CancellationToken,
}

enum WindowLifecycle {
    Open {
        closed: CancellationToken,
        next_instance_id: u64,
        observations: HashMap<ObservationId, ActiveObservation>,
        e2ee_readers: HashSet<(WorkspaceId, String)>,
    },
    Closed,
}

/// RAII handle for one registered observation; removes its entry from [`WindowLifecycle::Open`]
/// on drop only if the map still holds this registration's `instance_id`.
pub(super) struct ObservationGuard {
    lifecycle: Arc<Mutex<WindowLifecycle>>,
    id: ObservationId,
    instance_id: u64,
    cancel: CancellationToken,
}

impl ObservationGuard {
    pub(super) fn id(&self) -> &ObservationId {
        &self.id
    }

    pub(super) fn token(&self) -> &CancellationToken {
        &self.cancel
    }
}

impl Drop for ObservationGuard {
    fn drop(&mut self) {
        self.cancel.cancel();
        let mut lifecycle = self.lifecycle.lock();
        if let WindowLifecycle::Open { observations, .. } = &mut *lifecycle
            && observations
                .get(&self.id)
                .is_some_and(|entry| entry.instance_id == self.instance_id)
        {
            observations.remove(&self.id);
        }
    }
}

/// The state one desktop window holds in the app-server. Closing it, or dropping its
/// connection, ends every observation it opened; the shared engine stays open.
pub struct DesktopWindow {
    runtime: Arc<LodyClientRuntime>,
    sink: DesktopEventSink,
    lifecycle: Arc<Mutex<WindowLifecycle>>,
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
        let access = Arc::new(access::DesktopAccessState::new(&runtime));
        access::spawn_access_event_watcher(
            &runtime,
            Arc::clone(&access),
            closed.clone(),
            sink.clone(),
        );
        Self {
            runtime,
            sink,
            lifecycle: Arc::new(Mutex::new(WindowLifecycle::Open {
                closed,
                next_instance_id: 0,
                observations: HashMap::new(),
                e2ee_readers: HashSet::new(),
            })),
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
                let obs_id = ObservationId::parse(&input.observation_id)?;
                self.release(&obs_id);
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
            | "searchSessionMessages"
            | "cancelConversationSearch"
            | "conversationSearchStatus"
            | "getConversationSearchEnabled"
            | "setConversationSearchEnabled"
            | "dropConversationSearch"
            | "dropAllConversationSearch" => search::execute(self, action, payload).await,
            _ if action.starts_with("roost") || action == "resolveLocalAttachment" => {
                roost::execute(self, action, payload).await
            }
            _ => Err(unsupported(action)),
        }
    }

    /// Every method that commits an edit reports it here, so the local Agent reacts to it.
    fn edited(&self, workspace_id: &WorkspaceId, room: DataPlaneRoom) {
        self.runtime.note_local_edit(workspace_id, room);
    }

    /// Records an E2EE `readerOwner` lease opened by this window. If the window
    /// closed concurrently while `desktop_open` was in flight, releases it immediately.
    pub fn record_e2ee_reader(&self, workspace_id: WorkspaceId, reader_owner: String) {
        let mut lifecycle = self.lifecycle.lock();
        if let WindowLifecycle::Open { e2ee_readers, .. } = &mut *lifecycle {
            e2ee_readers.insert((workspace_id, reader_owner));
            return;
        }
        drop(lifecycle);
        self.runtime
            .e2ee_engine()
            .release_desktop_reader(&workspace_id, &reader_owner);
    }

    /// Removes E2EE `readerOwner` lease(s) closed explicitly by this window.
    pub fn remove_e2ee_reader(&self, workspace_id: &WorkspaceId, reader_owner: Option<&str>) {
        let mut lifecycle = self.lifecycle.lock();
        if let WindowLifecycle::Open { e2ee_readers, .. } = &mut *lifecycle {
            if let Some(owner) = reader_owner {
                e2ee_readers.remove(&(workspace_id.clone(), owner.to_owned()));
            } else {
                e2ee_readers.retain(|(ws, _)| ws != workspace_id);
            }
        }
    }

    /// Ends every observation of this window and releases its E2EE reader leases.
    /// Later observations are refused.
    pub fn close(&self) {
        let prev = std::mem::replace(&mut *self.lifecycle.lock(), WindowLifecycle::Closed);
        if let WindowLifecycle::Open {
            closed,
            observations,
            e2ee_readers,
            ..
        } = prev
        {
            closed.cancel();
            for (_, obs) in observations {
                obs.cancel.cancel();
            }
            let engine = self.runtime.e2ee_engine();
            for (workspace_id, reader_owner) in e2ee_readers {
                engine.release_desktop_reader(&workspace_id, &reader_owner);
            }
        }
    }

    /// Atomically registers an observation while the window is open, cancelling any earlier
    /// observation under the same id.
    fn register_observation(&self, id: ObservationId) -> PortResult<ObservationGuard> {
        let mut lifecycle = self.lifecycle.lock();
        let WindowLifecycle::Open {
            closed,
            next_instance_id,
            observations,
            ..
        } = &mut *lifecycle
        else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "desktop window closed",
            ));
        };
        *next_instance_id = next_instance_id.wrapping_add(1);
        let instance_id = *next_instance_id;
        let cancel = closed.child_token();
        let previous = observations.insert(
            id.clone(),
            ActiveObservation {
                instance_id,
                cancel: cancel.clone(),
            },
        );
        drop(lifecycle);
        if let Some(prev) = previous {
            prev.cancel.cancel();
        }
        Ok(ObservationGuard {
            lifecycle: Arc::clone(&self.lifecycle),
            id,
            instance_id,
            cancel,
        })
    }

    /// Runs `task` under `guard` until its observation is released or the window closes.
    fn spawn_observation<F>(&self, guard: ObservationGuard, task: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let cancel = guard.token().clone();
        lody_task_scope::spawn_named("desktop_workspace.observation", async move {
            let _guard = guard;
            cancel.run_until_cancelled(task).await;
        });
    }

    /// Like [`Self::spawn_observation`], but checks `allowed` again whenever workspace access
    /// changes. Once access is refused, the page is told to reopen and the observation ends.
    fn spawn_observation_while_allowed<F, A, Allowed>(
        self: &Arc<Self>,
        guard: ObservationGuard,
        channel: DesktopChannel,
        allowed: A,
        task: F,
    ) where
        F: Future<Output = ()> + Send + 'static,
        A: Fn(Arc<Self>) -> Allowed + Send + 'static,
        Allowed: Future<Output = PortResult<()>> + Send,
    {
        let window = Arc::clone(self);
        let id = guard.id().clone();
        let mut changes = self.subscribe_access_changes();
        self.spawn_observation(guard, async move {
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
                            window.push(channel, id.as_str(), channel.access_lost());
                            return;
                        }
                    }
                }
            }
        });
    }

    /// Registers and runs `task` while `allowed` holds.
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
        let id = ObservationId::parse(observation_id)?;
        let guard = self.register_observation(id)?;
        self.spawn_observation_while_allowed(guard, channel, allowed, task);
        Ok(())
    }

    fn release(&self, id: &ObservationId) {
        let removed = {
            let mut lifecycle = self.lifecycle.lock();
            if let WindowLifecycle::Open { observations, .. } = &mut *lifecycle {
                observations.remove(id)
            } else {
                None
            }
        };
        if let Some(obs) = removed {
            obs.cancel.cancel();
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
        matches!(*self.lifecycle.lock(), WindowLifecycle::Closed)
    }

    #[cfg(test)]
    fn active_observation_count(&self) -> usize {
        match &*self.lifecycle.lock() {
            WindowLifecycle::Open { observations, .. } => observations.len(),
            WindowLifecycle::Closed => 0,
        }
    }

    fn closed_token(&self) -> CancellationToken {
        match &*self.lifecycle.lock() {
            WindowLifecycle::Open { closed, .. } => closed.clone(),
            WindowLifecycle::Closed => {
                let token = CancellationToken::new();
                token.cancel();
                token
            }
        }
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
    pub async fn acting_user_id(&self, workspace_id: &WorkspaceId) -> Option<String> {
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
        self.close();
    }
}

fn elapsed_ms(start_ms: i64, end_ms: i64) -> u64 {
    u64::try_from(end_ms.saturating_sub(start_ms).max(0)).unwrap_or(0)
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
    let bytes: [u8; 36] = match id.as_bytes().try_into() {
        Ok(b) => b,
        Err(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid observationId: expected UUID",
            ));
        }
    };
    let valid = matches!(
        bytes,
        [
            _,
            _,
            _,
            _,
            _,
            _,
            _,
            _,
            b'-',
            _,
            _,
            _,
            _,
            b'-',
            _,
            _,
            _,
            _,
            b'-',
            _,
            _,
            _,
            _,
            b'-',
            ..
        ]
    ) && bytes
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
    use crate::desktop_workspace::test_support::{TestAccess, TestHarness};
    use std::collections::HashSet;
    use tokio::sync::oneshot;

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

    #[test]
    fn observation_id_parse_rejects_empty_and_whitespace() {
        for raw in ["", " ", "\t\n\r "] {
            let err = ObservationId::parse(raw).expect_err("blank observationId must fail");
            assert_eq!(err.kind, PortErrorKind::InvalidInput);
        }
        let id = ObservationId::parse("obs-1").expect("valid observationId");
        assert_eq!(id.as_str(), "obs-1");
        assert_eq!(id.to_string(), "obs-1");
        assert_eq!(id.clone(), id);
    }

    #[tokio::test]
    async fn close_is_idempotent_and_subsequent_registration_fails_closed() {
        let harness = TestHarness::new().await;
        let window = harness.window_with_access(Arc::new(TestAccess::allowing(
            "user-1",
            HashSet::new(),
            true,
        )));

        let obs_1 = ObservationId::parse("obs-1").expect("obs-1");
        let guard_1 = window
            .register_observation(obs_1)
            .expect("register while open");
        let token_1 = guard_1.token().clone();
        assert_eq!(window.active_observation_count(), 1);
        assert!(!token_1.is_cancelled());

        let window_closed = window.closed_token();
        assert!(!window_closed.is_cancelled());

        // Closing is idempotent, cancels active observations and the window token, and drains the map.
        window.close();
        window.close();
        assert!(window.is_closed());
        assert!(window_closed.is_cancelled());
        assert!(window.closed_token().is_cancelled());
        assert!(token_1.is_cancelled());
        assert_eq!(window.active_observation_count(), 0);

        // Registering after close fails closed immediately with no entry retained.
        let obs_2 = ObservationId::parse("obs-2").expect("obs-2");
        let err = match window.register_observation(obs_2) {
            Ok(_) => panic!("registration after close must fail closed"),
            Err(err) => err,
        };
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert_eq!(window.active_observation_count(), 0);

        // Dropping the stale guard after close stays harmless.
        drop(guard_1);
        assert!(window.is_closed());
        assert_eq!(window.active_observation_count(), 0);
    }

    #[tokio::test]
    async fn duplicate_observation_id_cancels_previous_and_dropping_old_guard_preserves_new() {
        let harness = TestHarness::new().await;
        let window = harness.window_with_access(Arc::new(TestAccess::allowing(
            "user-1",
            HashSet::new(),
            true,
        )));

        let obs_id = ObservationId::parse("obs-shared").expect("obs-shared");
        let guard_1 = window
            .register_observation(obs_id.clone())
            .expect("first register");
        let token_1 = guard_1.token().clone();
        assert_eq!(window.active_observation_count(), 1);

        let guard_2 = window
            .register_observation(obs_id.clone())
            .expect("duplicate register");
        let token_2 = guard_2.token().clone();
        assert!(token_1.is_cancelled(), "previous observation must cancel");
        assert!(
            !token_2.is_cancelled(),
            "new observation must remain active"
        );
        assert_eq!(window.active_observation_count(), 1);

        // Dropping the replaced guard must NOT remove or cancel the newer registration.
        drop(guard_1);
        assert!(!token_2.is_cancelled());
        assert_eq!(window.active_observation_count(), 1);

        // Releasing by id still targets the active (second) instance.
        window.release(&obs_id);
        assert!(token_2.is_cancelled());
        assert_eq!(window.active_observation_count(), 0);

        drop(guard_2);
        assert_eq!(window.active_observation_count(), 0);
    }

    #[tokio::test]
    async fn spawned_observation_guard_unregisters_on_exit_and_ignores_stale_instance() {
        let harness = TestHarness::new().await;
        let window = harness.window_with_access(Arc::new(TestAccess::allowing(
            "user-1",
            HashSet::new(),
            true,
        )));

        let obs_id = ObservationId::parse("obs-task").expect("obs-task");
        let guard_1 = window
            .register_observation(obs_id.clone())
            .expect("first register");
        let (done_1_tx, done_1_rx) = oneshot::channel::<()>();
        window.spawn_observation(guard_1, async move {
            let _on_drop = done_1_tx;
            std::future::pending::<()>().await;
        });

        let guard_2 = window
            .register_observation(obs_id)
            .expect("second register");
        let token_2 = guard_2.token().clone();
        // Wait deterministically for the first spawned task to be cancelled and drop its guard.
        assert!(done_1_rx.await.is_err());
        tokio::task::yield_now().await;
        assert!(!token_2.is_cancelled());
        assert_eq!(window.active_observation_count(), 1);

        let (finish_2_tx, finish_2_rx) = oneshot::channel::<()>();
        let (done_2_tx, done_2_rx) = oneshot::channel::<()>();
        window.spawn_observation(guard_2, async move {
            let _on_drop = done_2_tx;
            finish_2_rx.await.expect("finish signal");
        });
        finish_2_tx.send(()).expect("send finish");
        assert!(done_2_rx.await.is_err());
        tokio::task::yield_now().await;
        assert_eq!(window.active_observation_count(), 0);
    }
}
