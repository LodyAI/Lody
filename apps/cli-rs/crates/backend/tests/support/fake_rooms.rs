//! Room sync without an engine: pulls succeed unless forbidden, and `change` stands in for a remote edit.

use lody_core::{EngineRooms, WorkspaceRooms, WorkspaceTokens};
use lody_ports::{DataPlaneRoom, PortError, PortErrorKind, PortResult, WorkspaceId};
use parking_lot::Mutex;
use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;
use tokio::sync::{broadcast, watch};

#[derive(Clone)]
pub struct FakeRooms(Arc<Shared>);

type ScriptedPullMap = BTreeMap<(String, DataPlaneRoom), VecDeque<PortResult<()>>>;

struct Shared {
    log: watch::Sender<Log>,
    changes: broadcast::Sender<(String, DataPlaneRoom)>,
    tokens: Mutex<Vec<(String, Arc<dyn WorkspaceTokens>)>>,
    forbidden: Mutex<Vec<(String, DataPlaneRoom)>>,
    scripted_pulls: Mutex<ScriptedPullMap>,
}

/// What the daemon asked for so far, as `(workspace, room)`.
#[derive(Clone, Default)]
pub struct Log {
    pub pulled: Vec<(String, DataPlaneRoom)>,
    pub pushed: Vec<(String, DataPlaneRoom)>,
    pub watched: Vec<(String, DataPlaneRoom)>,
    pub closed: Vec<String>,
}

impl Default for FakeRooms {
    fn default() -> Self {
        Self(Arc::new(Shared {
            log: watch::Sender::default(),
            changes: broadcast::Sender::new(64),
            tokens: Mutex::default(),
            forbidden: Mutex::default(),
            scripted_pulls: Mutex::default(),
        }))
    }
}

#[allow(dead_code)]
impl FakeRooms {
    /// Queues deterministic per-attempt `pull` outcomes for `(workspace_id, room)`.
    pub fn script_pulls(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        outcomes: impl IntoIterator<Item = PortResult<()>>,
    ) {
        self.0
            .scripted_pulls
            .lock()
            .entry((workspace_id.to_string(), room))
            .or_default()
            .extend(outcomes);
    }
    pub fn log(&self) -> Log {
        self.0.log.borrow().clone()
    }

    pub async fn wait_for(&self, done: impl FnMut(&Log) -> bool) -> Log {
        let mut log = self.0.log.subscribe();
        let seen = tokio::time::timeout(std::time::Duration::from_secs(20), log.wait_for(done));
        seen.await.expect("room sync request").expect("log").clone()
    }

    pub fn change(&self, workspace_id: &str, room: &DataPlaneRoom) {
        let _unwatched = self
            .0
            .changes
            .send((workspace_id.to_string(), room.clone()));
    }

    /// From now on the cloud refuses pulls of this room.
    pub fn forbid(&self, workspace_id: &str, room: DataPlaneRoom) {
        let entry = (workspace_id.to_string(), room);
        self.0.forbidden.lock().push(entry);
    }

    /// The tokens the workspace was last opened with.
    pub fn tokens(&self, workspace_id: &str) -> Arc<dyn WorkspaceTokens> {
        let tokens = self.0.tokens.lock();
        let (_, last) = tokens
            .iter()
            .rfind(|(ws, _)| ws == workspace_id)
            .expect("workspace was opened");
        Arc::clone(last)
    }
}

impl EngineRooms for FakeRooms {
    fn open(
        &self,
        workspace_id: &WorkspaceId,
        tokens: Arc<dyn WorkspaceTokens>,
    ) -> Arc<dyn WorkspaceRooms> {
        self.0.tokens.lock().push((workspace_id.0.clone(), tokens));
        Arc::new(FakeWorkspace(self.clone(), workspace_id.0.clone()))
    }
}

struct FakeWorkspace(FakeRooms, String);

#[async_trait::async_trait]
impl WorkspaceRooms for FakeWorkspace {
    async fn pull(&self, room: &DataPlaneRoom) -> PortResult<()> {
        let entry = (self.1.clone(), room.clone());
        let scripted = self
            .0
            .0
            .scripted_pulls
            .lock()
            .get_mut(&entry)
            .and_then(VecDeque::pop_front);
        let forbidden = self.0.0.forbidden.lock().contains(&entry);
        self.0.0.log.send_modify(|log| log.pulled.push(entry));
        if let Some(outcome) = scripted {
            return outcome;
        }
        if forbidden {
            return Err(PortError::new(PortErrorKind::Forbidden, "refused"));
        }
        Ok(())
    }

    async fn push(&self, room: &DataPlaneRoom) -> PortResult<()> {
        let entry = (self.1.clone(), room.clone());
        self.0.0.log.send_modify(|log| log.pushed.push(entry));
        Ok(())
    }

    async fn watch(
        &self,
        room: &DataPlaneRoom,
        on_change: &(dyn Fn() + Send + Sync),
    ) -> PortResult<()> {
        let mut changes = self.0.0.changes.subscribe();
        let entry = (self.1.clone(), room.clone());
        self.0
            .0
            .log
            .send_modify(|log| log.watched.push(entry.clone()));
        while let Ok(changed) = changes.recv().await {
            if changed == entry {
                on_change();
            }
        }
        Err(PortError::new(PortErrorKind::Unavailable, "test ended"))
    }

    fn close(&self) {
        self.0
            .0
            .log
            .send_modify(|log| log.closed.push(self.1.clone()));
    }
}
