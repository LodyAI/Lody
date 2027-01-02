//! Room-level sync for callers that share this process's engine, so the workspace keeps one
//! remote. `lody_core::workspace_rooms` has the rules both implementations keep.

use crate::error::{map_client_err, push_rooms};
use crate::rooms::{
    DEFAULT_REMOTE_ID, SESSION_DOC_PREFIX, json_from_wire_value, session_doc, session_roost_id,
    workspace_remote_config,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync_recovery::parse_roost_obs_cursor_value;
use async_trait::async_trait;
use lody_core::{EngineRooms, WorkspaceRooms, WorkspaceTokens};
use lody_ports::{
    DataPlaneRoom, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    EncryptionPolicy, FlockScanQuery, RemoteConfig, RemoteHealthState, RoomKey, RoomKind,
    RoostQuery, UpdateOrigin, WireValue,
};
use loro_repo_client::{
    AuthTokenGrant, AuthTokenProvider, ClientError, DocHandle, Namespace, NamespaceConfig,
    Observation, Observed, ReadMode, RepoClient, RoostHandle,
};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::{Arc, Weak};
use tokio::sync::{Mutex as AsyncMutex, broadcast};

const ROOST_EVENTS_PAGE: usize = 256;

/// The remote older daemons registered in the same database. Its queue would never drain again.
const RETIRED_DAEMON_REMOTE_ID: &str = "lody-cloud";

/// How the daemon classifies a workspace. No window has to open a workspace before its Agent can
/// sync it, so the client may not know the mode yet.
type WorkspaceModes = Arc<dyn Fn(&WorkspaceId) -> WorkspaceSecurityMode + Send + Sync>;

/// Rooms of an engine shared with windows. The workspace client owns the remote and its tokens,
/// so closing a workspace here leaves the windows connected.
pub struct SharedEngineRooms {
    runtime: Weak<LodyClientRuntime>,
    modes: WorkspaceModes,
}

impl SharedEngineRooms {
    pub fn new(
        runtime: &Arc<LodyClientRuntime>,
        modes: impl Fn(&WorkspaceId) -> WorkspaceSecurityMode + Send + Sync + 'static,
    ) -> Self {
        Self {
            runtime: Arc::downgrade(runtime),
            modes: Arc::new(modes),
        }
    }
}

impl EngineRooms for SharedEngineRooms {
    fn open(
        &self,
        workspace_id: &WorkspaceId,
        _tokens: Arc<dyn WorkspaceTokens>,
    ) -> Arc<dyn WorkspaceRooms> {
        Arc::new(SharedRooms {
            workspace_id: workspace_id.clone(),
            runtime: Weak::clone(&self.runtime),
            modes: Arc::clone(&self.modes),
        })
    }
}

struct SharedRooms {
    workspace_id: WorkspaceId,
    runtime: Weak<LodyClientRuntime>,
    modes: WorkspaceModes,
}

impl SharedRooms {
    async fn connect(&self) -> PortResult<(Arc<LodyClientRuntime>, Namespace)> {
        let runtime = self.runtime.upgrade().ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "workspace client stopped")
        })?;
        let ws = &self.workspace_id;
        if !runtime.workspace_remote_attached(ws) {
            runtime
                .ensure_workspace_connected(ws, Some((self.modes)(ws)))
                .await?;
            if !runtime.workspace_remote_attached(ws) {
                return Err(PortError::retryable(
                    "workspace remote is not reachable",
                    None,
                ));
            }
        }
        let ns = runtime.open_namespace(ws).await?;
        Ok((runtime, ns))
    }
}

#[async_trait]
impl WorkspaceRooms for SharedRooms {
    async fn pull(&self, room: &DataPlaneRoom) -> PortResult<()> {
        pull(&self.connect().await?.1, &self.workspace_id, room).await
    }

    async fn push(&self, room: &DataPlaneRoom) -> PortResult<()> {
        push(&self.connect().await?.1, &self.workspace_id, room).await
    }

    /// Also reports edits from windows. They come through the same engine, so to it they are local.
    async fn watch(
        &self,
        room: &DataPlaneRoom,
        on_change: &(dyn Fn() + Send + Sync),
    ) -> PortResult<()> {
        let (runtime, ns) = self.connect().await?;
        let edits = runtime.local_edits();
        drop(runtime);
        tokio::select! {
            ended = watch(&ns, &self.workspace_id, room, on_change) => ended,
            () = window_edits(edits, &self.workspace_id, room, on_change) => Ok(()),
        }
    }

    fn close(&self) {}
}

/// Rooms of an engine only the daemon uses, so the daemon's tokens are the workspace's tokens.
pub struct OwnedEngineRooms {
    client: Arc<RepoClient>,
    modes: WorkspaceModes,
    remotes: Mutex<BTreeMap<WorkspaceId, Arc<OwnedRemote>>>,
}

impl OwnedEngineRooms {
    /// `client` must be connected to the engine that stores the daemon's workspaces.
    pub fn new(
        client: Arc<RepoClient>,
        modes: impl Fn(&WorkspaceId) -> WorkspaceSecurityMode + Send + Sync + 'static,
    ) -> Self {
        Self {
            client,
            modes: Arc::new(modes),
            remotes: Mutex::default(),
        }
    }
}

impl EngineRooms for OwnedEngineRooms {
    fn open(
        &self,
        workspace_id: &WorkspaceId,
        tokens: Arc<dyn WorkspaceTokens>,
    ) -> Arc<dyn WorkspaceRooms> {
        let mut remotes = self.remotes.lock();
        let remote = remotes.entry(workspace_id.clone()).or_insert_with(|| {
            Arc::new(OwnedRemote {
                workspace_id: workspace_id.clone(),
                client: Arc::clone(&self.client),
                modes: Arc::clone(&self.modes),
                tokens: Mutex::new(None),
                state: AsyncMutex::default(),
            })
        });
        *remote.tokens.lock() = Some(Arc::clone(&tokens));
        Arc::new(OwnedRooms {
            remote: Arc::clone(remote),
            tokens,
        })
    }
}

/// The engine remote of one workspace. It outlives the handles because the engine keeps the
/// provider registration and the queue of unsent edits.
struct OwnedRemote {
    workspace_id: WorkspaceId,
    client: Arc<RepoClient>,
    modes: WorkspaceModes,
    /// The tokens in force. `None` while closed: the engine then gets no token and sends nothing.
    tokens: Mutex<Option<Arc<dyn WorkspaceTokens>>>,
    /// Held while the engine remote changes, so a close always runs after a connect it overtook.
    state: AsyncMutex<OwnedRemoteState>,
}

#[derive(Default)]
struct OwnedRemoteState {
    registered: bool,
    live: Option<LiveRemote>,
}

/// The engine remote while it may sync.
struct LiveRemote {
    tokens: Arc<dyn WorkspaceTokens>,
    ns: Namespace,
    paused: RemoteConfig,
}

impl OwnedRemote {
    fn tokens(&self) -> PortResult<Arc<dyn WorkspaceTokens>> {
        self.tokens
            .lock()
            .clone()
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "workspace sync is closed"))
    }

    async fn connect(self: &Arc<Self>) -> PortResult<Namespace> {
        let mut state = self.state.lock().await;
        let tokens = self.tokens()?;
        if let Some(live) = &state.live
            && Arc::ptr_eq(&live.tokens, &tokens)
        {
            return Ok(live.ns.clone());
        }
        let mode = (self.modes)(&self.workspace_id);
        let gateway = tokens.token(None).await?.gateway_base_url;
        // The engine asks for the token itself, so it also learns when to replace it.
        let mut config = workspace_remote_config(&self.workspace_id, &mode, gateway, None, None)?;
        // The daemon's writes name their writer; this connection only reads and syncs.
        let ns = self.client.namespace(
            self.workspace_id.0.clone(),
            NamespaceConfig {
                encryption: if config.encrypted {
                    EncryptionPolicy::Encrypted
                } else {
                    EncryptionPolicy::Plaintext
                },
                ..NamespaceConfig::default()
            },
        );
        if !state.registered {
            let provider: Arc<dyn AuthTokenProvider> = Arc::clone(self) as _;
            ns.register_auth_provider(vec![DEFAULT_REMOTE_ID.to_string()], 10, provider)
                .await
                .map_err(map_client_err)?;
            state.registered = true;
        }
        ns.configure_remote(config.clone())
            .await
            .map_err(map_client_err)?;
        ns.remove_remote(RETIRED_DAEMON_REMOTE_ID)
            .await
            .map_err(map_client_err)?;
        config.paused = true;
        state.live = Some(LiveRemote {
            tokens,
            ns: ns.clone(),
            paused: config,
        });
        Ok(ns)
    }

    /// Pausing alone does not stop plaintext uploads; configuring without a token drops the one
    /// the engine holds. Removing the remote instead would lose the queue of unsent edits.
    async fn pause_if_closed(&self) {
        let mut state = self.state.lock().await;
        if self.tokens.lock().is_some() {
            return;
        }
        if let Some(live) = state.live.take()
            && let Err(err) = live.ns.configure_remote(live.paused).await
        {
            lody_telemetry::tracing::warn!(
                workspace_id = %self.workspace_id.0,
                error = %err,
                "failed to pause workspace sync"
            );
        }
    }
}

#[async_trait]
impl AuthTokenProvider for OwnedRemote {
    async fn fetch_token(
        &self,
        _namespace: &str,
        _remote_id: &str,
        rejected_token: Option<&str>,
    ) -> Result<AuthTokenGrant, ClientError> {
        let refused = |err: PortError| ClientError::Rejected(err.message);
        let tokens = self.tokens().map_err(refused)?;
        let fresh = tokens.token(rejected_token).await.map_err(refused)?;
        Ok(AuthTokenGrant {
            token: fresh.token,
            expires_in_ms: Some(fresh.expires_in_ms),
        })
    }
}

struct OwnedRooms {
    remote: Arc<OwnedRemote>,
    tokens: Arc<dyn WorkspaceTokens>,
}

impl OwnedRooms {
    fn is_current(&self) -> bool {
        let current = self.remote.tokens.lock();
        current
            .as_ref()
            .is_some_and(|cur| Arc::ptr_eq(cur, &self.tokens))
    }

    async fn connect(&self) -> PortResult<Namespace> {
        if !self.is_current() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "workspace sync is closed",
            ));
        }
        self.remote.connect().await
    }
}

#[async_trait]
impl WorkspaceRooms for OwnedRooms {
    async fn pull(&self, room: &DataPlaneRoom) -> PortResult<()> {
        pull(&self.connect().await?, &self.remote.workspace_id, room).await
    }

    async fn push(&self, room: &DataPlaneRoom) -> PortResult<()> {
        push(&self.connect().await?, &self.remote.workspace_id, room).await
    }

    async fn watch(
        &self,
        room: &DataPlaneRoom,
        on_change: &(dyn Fn() + Send + Sync),
    ) -> PortResult<()> {
        let ns = self.connect().await?;
        watch(&ns, &self.remote.workspace_id, room, on_change).await
    }

    fn close(&self) {
        if self.is_current() {
            *self.remote.tokens.lock() = None;
            let remote = Arc::clone(&self.remote);
            lody_task_scope::spawn_named("room_sync.pause_if_closed", async move {
                remote.pause_if_closed().await
            });
        }
    }
}

async fn pull(ns: &Namespace, workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()> {
    // `sync_rooms` skips rooms this device has never seen.
    ensure_room(ns, workspace_id, room).await?;
    sync(ns, room_key(workspace_id, room), true).await
}

async fn push(ns: &Namespace, workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()> {
    sync(ns, room_key(workspace_id, room), false).await
}

/// A baseline also counts as a change, because edits may have arrived while nothing was watching.
async fn watch(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    room: &DataPlaneRoom,
    on_change: &(dyn Fn() + Send + Sync),
) -> PortResult<()> {
    tokio::select! {
        lost = connection_lost(ns) => lost,
        ended = follow(ns, workspace_id, room, on_change) => ended,
    }
}

async fn window_edits(
    mut edits: broadcast::Receiver<(WorkspaceId, DataPlaneRoom)>,
    workspace_id: &WorkspaceId,
    room: &DataPlaneRoom,
    on_change: &(dyn Fn() + Send + Sync),
) {
    loop {
        match edits.recv().await {
            Ok((edited_ws, edited)) if edited_ws == *workspace_id && edited == *room => on_change(),
            Ok(_) => {}
            Err(broadcast::error::RecvError::Lagged(_)) => on_change(),
            Err(broadcast::error::RecvError::Closed) => return,
        }
    }
}

async fn connection_lost(ns: &Namespace) -> PortResult<()> {
    let mut statuses = ns
        .subscribe_remote_status(Some(DEFAULT_REMOTE_ID))
        .await
        .map_err(map_client_err)?;
    let mut was_healthy = false;
    while let Some(status) = statuses.next().await {
        let healthy = !status.iter().any(|remote| {
            matches!(
                remote.health,
                RemoteHealthState::Retrying | RemoteHealthState::AuthRequired
            )
        });
        if was_healthy && !healthy {
            break;
        }
        was_healthy = healthy;
    }
    Ok(())
}

async fn follow(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    room: &DataPlaneRoom,
    on_change: &(dyn Fn() + Send + Sync),
) -> PortResult<()> {
    match room {
        DataPlaneRoom::Meta => {
            let obs = ns.meta().observe();
            forward(obs, |d| d.origin, on_change).await;
        }
        DataPlaneRoom::FlockDoc { flock_doc_id } => {
            let obs = ns.flock(flock_doc_id.clone()).observe_state(Vec::new());
            forward(obs, |d| d.origin, on_change).await;
        }
        DataPlaneRoom::Doc { doc_id } => {
            let obs = doc_handle(ns, doc_id).observe_updates(None);
            forward(obs, |d| d.origin, on_change).await;
        }
        DataPlaneRoom::RoostStream { session_id } => {
            let roost = roost_handle(ns, workspace_id, session_id);
            watch_roost(&roost, on_change).await?;
        }
    }
    Ok(())
}

fn room_key(workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> RoomKey {
    match room {
        DataPlaneRoom::Meta => RoomKey::meta(),
        DataPlaneRoom::Doc { doc_id } => RoomKey::doc(doc_id.clone()),
        DataPlaneRoom::FlockDoc { flock_doc_id } => RoomKey::flock(flock_doc_id.clone()),
        DataPlaneRoom::RoostStream { session_id } => RoomKey::new(
            RoomKind::RoostStream,
            session_roost_id(workspace_id, &SessionId(session_id.clone())),
        ),
    }
}

fn doc_handle(ns: &Namespace, doc_id: &str) -> DocHandle {
    match doc_id.strip_prefix(SESSION_DOC_PREFIX) {
        Some(session_id) => session_doc(ns, &SessionId(session_id.to_string())),
        None => ns.doc(doc_id, None),
    }
}

fn roost_handle(ns: &Namespace, workspace_id: &WorkspaceId, session_id: &str) -> RoostHandle {
    ns.roost(session_roost_id(
        workspace_id,
        &SessionId(session_id.to_string()),
    ))
}

async fn ensure_room(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    room: &DataPlaneRoom,
) -> PortResult<()> {
    let local = ReadMode::LocalOnly;
    let read = match room {
        DataPlaneRoom::Meta => ns.meta().read(local).await.map(drop),
        DataPlaneRoom::FlockDoc { flock_doc_id } => {
            let one = FlockScanQuery {
                limit: Some(1),
                ..Default::default()
            };
            let flock = ns.flock(flock_doc_id.clone());
            flock.scan(one, local).await.map(drop)
        }
        DataPlaneRoom::Doc { doc_id } => {
            let doc = doc_handle(ns, doc_id);
            doc.read(Vec::new(), local).await.map(drop)
        }
        DataPlaneRoom::RoostStream { session_id } => {
            let headers = RoostQuery::Headers {
                before: None,
                after: None,
                limit: 1,
            };
            let roost = roost_handle(ns, workspace_id, session_id);
            roost.read(headers, local).await.map(drop)
        }
    };
    match read.map_err(map_client_err) {
        Err(err) if err.kind != PortErrorKind::NotFound => Err(err),
        _ => Ok(()),
    }
}

async fn sync(ns: &Namespace, room: RoomKey, pull_only: bool) -> PortResult<()> {
    let report = if pull_only {
        ns.sync_rooms(vec![room], Some(DEFAULT_REMOTE_ID), true)
            .await
    } else {
        push_rooms(ns, &[room], Some(DEFAULT_REMOTE_ID)).await
    }
    .map_err(map_client_err)?;
    if report.blocked_rooms > 0 {
        return Err(PortError::retryable("room sync is blocked", None));
    }
    Ok(())
}

async fn forward<S, D>(
    mut obs: Observation<Observed<S, D>>,
    origin: impl Fn(&D) -> Option<UpdateOrigin>,
    on_change: &(dyn Fn() + Send + Sync),
) {
    while let Some(event) = obs.next().await {
        match event {
            Observed::Snapshot(_) => on_change(),
            Observed::Delta(delta) if origin(&delta) != Some(UpdateOrigin::Local) => {
                on_change();
            }
            Observed::Delta(_) | Observed::Invalidated => {}
        }
    }
}

/// Roost change events carry only a cursor; the origin is in the event log behind it.
async fn watch_roost(roost: &RoostHandle, on_change: &(dyn Fn() + Send + Sync)) -> PortResult<()> {
    let mut obs = roost.observe(RoostQuery::Changes, true);
    let mut seen = None;
    while let Some(event) = obs.next().await {
        let (value, baseline) = match event {
            Observed::Snapshot(value) => (value, true),
            Observed::Delta(value) => (value, false),
            Observed::Invalidated => continue,
        };
        let cursor = parse_roost_obs_cursor_value(&json_from_wire_value(WireValue(value))?);
        let remote = match (baseline, seen) {
            (false, Some(after)) => remote_events_after(roost, after).await?,
            _ => true,
        };
        seen = cursor.or(seen);
        if remote {
            on_change();
        }
    }
    Ok(())
}

async fn remote_events_after(roost: &RoostHandle, after: u64) -> PortResult<bool> {
    let mut after = after.to_string();
    loop {
        let query = RoostQuery::Events {
            after: after.clone(),
            limit: ROOST_EVENTS_PAGE,
        };
        let page = roost
            .read(query, ReadMode::LocalOnly)
            .await
            .map_err(map_client_err)?;
        let reply = json_from_wire_value(WireValue(page))?;
        let page = reply.get("data").unwrap_or(&serde_json::Value::Null);
        let events = page.get("events").and_then(Value::as_array);
        let is_remote = |event: &Value| {
            event.pointer("/change/kind").and_then(Value::as_str) == Some("changed")
                && event.pointer("/change/origin").and_then(Value::as_str) == Some("remote")
        };
        if events.is_some_and(|events| events.iter().any(is_remote)) {
            return Ok(true);
        }
        let more = page.get("has_more").and_then(Value::as_bool) == Some(true);
        match page.get("next_cursor").and_then(Value::as_str) {
            Some(next) if more && next != after => after = next.to_string(),
            _ => return Ok(false),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Domain assumption: the daemon wakes for an edit of the room it watches, not for others.
    #[tokio::test]
    async fn only_edits_of_the_watched_room_wake_the_daemon() {
        let (edits, watching) = broadcast::channel(8);
        let ws = WorkspaceId("ws".to_owned());
        let chat = |id: &str| DataPlaneRoom::RoostStream {
            session_id: id.to_owned(),
        };
        for (edited_ws, room) in [
            (ws.clone(), chat("watched")),
            (ws.clone(), chat("other")),
            (WorkspaceId("other".to_owned()), chat("watched")),
        ] {
            edits.send((edited_ws, room)).expect("send");
        }
        drop(edits);
        let woken = AtomicUsize::new(0);
        window_edits(watching, &ws, &chat("watched"), &|| {
            woken.fetch_add(1, Ordering::SeqCst);
        })
        .await;
        assert_eq!(woken.load(Ordering::SeqCst), 1);
    }
}
