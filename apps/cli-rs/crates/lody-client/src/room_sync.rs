//! Room-level sync for callers that share this process's engine, so the workspace keeps one
//! remote. The engine uploads local commits by itself; callers only pull, confirm and watch.

use crate::error::map_client_err;
use crate::rooms::{
    DEFAULT_REMOTE_ID, SESSION_DOC_PREFIX, json_from_wire_value, session_doc, session_roost_id,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync_recovery::parse_roost_obs_cursor_value;
use lody_ports::{
    DataPlaneRoom, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    FlockScanQuery, RemoteHealthState, RoomKey, RoomKind, RoostQuery, UpdateOrigin, WireValue,
};
use loro_repo_client::{DocHandle, Namespace, Observation, Observed, ReadMode, RoostHandle};
use serde_json::Value;
use std::sync::{Arc, Weak};
use tokio::sync::broadcast;

const ROOST_EVENTS_PAGE: usize = 256;

/// How the daemon classifies a workspace. No window has to open a workspace before its Agent can
/// sync it, so the client may not know the mode yet.
type WorkspaceModes = Box<dyn Fn(&WorkspaceId) -> WorkspaceSecurityMode + Send + Sync>;

pub struct EngineRooms {
    runtime: Weak<LodyClientRuntime>,
    modes: WorkspaceModes,
}

impl EngineRooms {
    pub fn new(
        runtime: &Arc<LodyClientRuntime>,
        modes: impl Fn(&WorkspaceId) -> WorkspaceSecurityMode + Send + Sync + 'static,
    ) -> Self {
        Self {
            runtime: Arc::downgrade(runtime),
            modes: Box::new(modes),
        }
    }

    fn runtime(&self) -> PortResult<Arc<LodyClientRuntime>> {
        self.runtime
            .upgrade()
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "workspace client stopped"))
    }

    async fn namespace(&self, workspace_id: &WorkspaceId) -> PortResult<Namespace> {
        let runtime = self.runtime()?;
        if !runtime.workspace_remote_attached(workspace_id) {
            let mode = (self.modes)(workspace_id);
            runtime
                .ensure_workspace_connected(workspace_id, Some(mode))
                .await?;
            if !runtime.workspace_remote_attached(workspace_id) {
                return Err(PortError::retryable(
                    "workspace remote is not reachable",
                    None,
                ));
            }
        }
        runtime.open_namespace(workspace_id).await
    }

    /// Returns once everything the remote had for `room` is applied locally.
    pub async fn pull(&self, workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()> {
        let ns = self.namespace(workspace_id).await?;
        // `sync_rooms` skips rooms this device has never seen.
        ensure_room(&ns, workspace_id, room).await?;
        sync(&ns, room_key(workspace_id, room), true).await
    }

    /// Returns once local edits of `room` are accepted by the remote.
    pub async fn push(&self, workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()> {
        let ns = self.namespace(workspace_id).await?;
        sync(&ns, room_key(workspace_id, room), false).await
    }

    /// Keeps `room` live and calls `on_change` for edits the daemon did not make: remote ones and
    /// those from a window. A baseline also counts, because edits may have arrived while nothing
    /// was watching. Returns when the remote connection drops.
    pub async fn watch(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        on_change: &(dyn Fn() + Send + Sync),
    ) -> PortResult<()> {
        let ns = self.namespace(workspace_id).await?;
        let edits = self.runtime()?.local_edits();
        tokio::select! {
            lost = connection_lost(&ns) => lost,
            ended = follow(&ns, workspace_id, room, on_change) => ended,
            () = window_edits(edits, workspace_id, room, on_change) => Ok(()),
        }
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
    let report = ns
        .sync_rooms(vec![room], Some(DEFAULT_REMOTE_ID), pull_only)
        .await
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
        let page = &reply["data"];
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
