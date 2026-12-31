//! The hub's content encryption: names the daemon as writer when a request has none, and adds the
//! second layer of private conversations around the workspace key.

use crate::e2ee_keyring::{KeyringOwner, WorkspaceKeyringOwners};
use crate::hub::WorkspaceE2eeLifecycleRecord;
use lody_ports::{PrivateFrame, PrivateFrameError, PrivateRoomKeys, WorkspaceId};
use loro_repo_engine::{LodyKeyringProtector, RepoEngine};
use loro_repo_types::{
    ClientRequest, ContentProtector, OpenRequest, PayloadKind, ProtectFailureKind, RepoError,
    RoomKey, RoomKind, SealOutput, SealRequest,
};
use parking_lot::{Mutex, RwLock};
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

const PRIVATE_SESSION_PREFIX: &str = "ps1_";
const MAX_KEY_RETRY: Duration = Duration::from_secs(60);

pub(crate) type OwnerStates = Arc<Mutex<BTreeMap<WorkspaceId, WorkspaceKeyringOwners>>>;
type PrivateSession = (WorkspaceId, String);

pub(crate) struct HubContentProtector {
    inner: Arc<LodyKeyringProtector>,
    lifecycle: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceE2eeLifecycleRecord>>>,
    owners: OwnerStates,
    /// Weak, because each owner also holds this hub.
    private_keys: RwLock<BTreeMap<KeyringOwner, Weak<dyn PrivateRoomKeys>>>,
    /// Private sessions whose keys are being loaded. `true` once a frame missed them again.
    loading: Mutex<BTreeMap<PrivateSession, bool>>,
    engine: OnceLock<Weak<RepoEngine>>,
    this: Weak<Self>,
}

impl HubContentProtector {
    pub(crate) fn new(
        inner: Arc<LodyKeyringProtector>,
        lifecycle: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceE2eeLifecycleRecord>>>,
        owners: OwnerStates,
    ) -> Arc<Self> {
        Arc::new_cyclic(|this| Self {
            inner,
            lifecycle,
            owners,
            private_keys: RwLock::default(),
            loading: Mutex::default(),
            engine: OnceLock::new(),
            this: Weak::clone(this),
        })
    }

    pub(crate) fn bind_engine(&self, engine: &Arc<RepoEngine>) {
        self.engine.get_or_init(|| Arc::downgrade(engine));
    }

    pub(crate) fn set_private_keys(&self, owner: KeyringOwner, keys: &Arc<dyn PrivateRoomKeys>) {
        self.private_keys
            .write()
            .insert(owner, Arc::downgrade(keys));
    }

    fn private_keys(&self) -> Vec<(KeyringOwner, Arc<dyn PrivateRoomKeys>)> {
        let sources = self.private_keys.read();
        let live = |(owner, keys): (&KeyringOwner, &Weak<_>)| Some((*owner, keys.upgrade()?));
        sources.iter().filter_map(live).collect()
    }

    fn names_daemon_writer(&self, req: &SealRequest) -> bool {
        let workspace = WorkspaceId(req.namespace.clone());
        let is_v0 = |rec: &WorkspaceE2eeLifecycleRecord| rec.content_version == 0;
        req.writer.is_none() && !self.lifecycle.read().get(&workspace).is_some_and(is_v0)
    }

    /// Runs `frame_op` with each key owner that takes part in this workspace.
    fn with_private_keys(
        &self,
        room: &PrivateRoom<'_>,
        owner: Option<KeyringOwner>,
        epoch: Option<u32>,
        frame_op: impl Fn(&dyn PrivateRoomKeys, &PrivateFrame<'_>) -> Result<Vec<u8>, PrivateFrameError>,
    ) -> Result<(u32, Vec<u8>), RepoError> {
        let workspace_id = WorkspaceId(room.namespace.to_owned());
        let (active, epoch_key) = {
            let owners = self.owners.lock();
            let Some(state) = owners.get(&workspace_id) else {
                return Err(blocked(ProtectFailureKind::UnknownKey));
            };
            (state.owners(), state.content_v1_key(epoch))
        };
        let Some((genesis, epoch, epoch_key)) = epoch_key else {
            return Err(blocked(ProtectFailureKind::UnknownKey));
        };
        let frame = PrivateFrame {
            workspace_id: &workspace_id,
            session_id: room.session_id,
            resource: &room.resource,
            snapshot: room.snapshot,
            genesis: &genesis,
            epoch,
            epoch_key: &epoch_key,
        };
        let mut missing = false;
        for (key_owner, keys) in self.private_keys() {
            if !active.contains(&key_owner) || owner.is_some_and(|only| only != key_owner) {
                continue;
            }
            match frame_op(&*keys, &frame) {
                Ok(bytes) => return Ok((epoch, bytes)),
                Err(PrivateFrameError::MissingKey) => missing = true,
                Err(PrivateFrameError::Rejected) => {}
            }
        }
        if missing {
            self.load_keys(workspace_id, room.session_id);
            return Err(blocked(ProtectFailureKind::UnknownKey));
        }
        Err(blocked(ProtectFailureKind::Unauthorized))
    }

    /// Fetches the keys in the background, then syncs the rooms that waited for them.
    fn load_keys(&self, workspace_id: WorkspaceId, session_id: &str) {
        let session = (workspace_id, session_id.to_owned());
        let already_loading = self.loading.lock().insert(session.clone(), true).is_some();
        if already_loading {
            return;
        }
        let (Ok(runtime), Some(this)) =
            (tokio::runtime::Handle::try_current(), self.this.upgrade())
        else {
            self.loading.lock().remove(&session);
            return;
        };
        runtime.spawn(async move { this.load_until_synced(session).await });
    }

    async fn load_until_synced(&self, session: PrivateSession) {
        let (workspace_id, session_id) = &session;
        let mut wait = Duration::from_secs(1);
        while self.owners.lock().contains_key(workspace_id) {
            let mut loaded = false;
            for (_, keys) in self.private_keys() {
                loaded |= keys.load(workspace_id, session_id).await.is_ok();
            }
            if loaded {
                let Some(engine) = self.engine.get().and_then(Weak::upgrade) else {
                    break;
                };
                self.loading.lock().insert(session.clone(), false);
                let synced = engine
                    .execute_async(ClientRequest::SyncRooms {
                        namespace: workspace_id.0.clone(),
                        rooms: private_rooms(workspace_id, session_id),
                        remote_id: None,
                        pull_only: false,
                    })
                    .await;
                let mut loading = self.loading.lock();
                if synced.is_ok() && loading.get(&session) == Some(&false) {
                    loading.remove(&session);
                    return;
                }
            }
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(MAX_KEY_RETRY);
        }
        self.loading.lock().remove(&session);
    }
}

impl ContentProtector for HubContentProtector {
    fn seal(&self, req: &SealRequest) -> Result<SealOutput, RepoError> {
        let mut req = req.clone();
        if self.names_daemon_writer(&req) {
            req.writer = Some(lody_ports::MACHINE_WRITER_ID.to_owned());
        }
        let Some(room) = PrivateRoom::of(&req.namespace, &req.room, req.kind) else {
            return self.inner.seal(&req);
        };
        let owner = match req.writer.as_deref() {
            Some(lody_ports::MACHINE_WRITER_ID) => KeyringOwner::Machine,
            _ => KeyringOwner::Personal,
        };
        let (epoch, sealed) = self.with_private_keys(&room, Some(owner), None, |keys, frame| {
            keys.seal(frame, &req.plaintext)
        })?;
        let out = self.inner.seal(&SealRequest {
            plaintext: sealed,
            ..req.clone()
        })?;
        // Both layers must name one epoch. The workspace key may rotate between them.
        if FrameHead::of(&out.sealed).is_none_or(|head| head.epoch != epoch) {
            self.load_keys(WorkspaceId(req.namespace.clone()), room.session_id);
            return Err(blocked(ProtectFailureKind::UnknownKey));
        }
        Ok(out)
    }

    fn open(&self, req: &OpenRequest) -> Result<Vec<u8>, RepoError> {
        let opened = self.inner.open(req)?;
        let Some(room) = PrivateRoom::of(&req.namespace, &req.room, req.kind) else {
            return Ok(opened);
        };
        let head =
            FrameHead::of(&req.sealed).ok_or_else(|| blocked(ProtectFailureKind::InvalidFrame))?;
        let (_, plaintext) =
            self.with_private_keys(&room, None, Some(head.epoch), |keys, frame| {
                keys.open(frame, &head.author, &opened)
            })?;
        Ok(plaintext)
    }

    fn open_batch(&self, requests: &[OpenRequest]) -> Option<Vec<Result<Vec<u8>, RepoError>>> {
        // Private sessions also need a room key and may trigger key loading.
        // Keep them on the complete two-layer path, including mixed batches.
        if requests.iter().any(|req| {
            req.room.kind != RoomKind::RoostStream
                || req.kind != PayloadKind::UpdateBatch
                || PrivateRoom::of(&req.namespace, &req.room, req.kind).is_some()
        }) {
            return None;
        }
        self.inner.open_batch(requests)
    }
}

struct PrivateRoom<'a> {
    namespace: &'a str,
    session_id: &'a str,
    resource: String,
    snapshot: bool,
}

impl<'a> PrivateRoom<'a> {
    fn of(namespace: &'a str, room: &'a RoomKey, kind: PayloadKind) -> Option<Self> {
        let session_id = match room.kind {
            RoomKind::LoroDoc => room.id.strip_prefix("session-")?,
            RoomKind::RoostStream => room.id.split_once(":sh:")?.1,
            RoomKind::Meta | RoomKind::Flock => return None,
        };
        session_id
            .starts_with(PRIVATE_SESSION_PREFIX)
            .then(|| Self {
                namespace,
                session_id,
                resource: LodyKeyringProtector::resource_for_room(room),
                snapshot: matches!(kind, PayloadKind::Snapshot),
            })
    }
}

fn private_rooms(workspace_id: &WorkspaceId, session_id: &str) -> Vec<RoomKey> {
    vec![
        RoomKey::new(RoomKind::LoroDoc, format!("session-{session_id}")),
        RoomKey::new(
            RoomKind::RoostStream,
            format!("{}:sh:{session_id}", workspace_id.0),
        ),
    ]
}

/// The public start of a content-v1 frame: version, epoch, two zero bytes, author device.
struct FrameHead {
    epoch: u32,
    author: [u8; 32],
}

impl FrameHead {
    fn of(sealed: &[u8]) -> Option<Self> {
        Some(Self {
            epoch: u32::from_be_bytes(sealed.get(1..5)?.try_into().ok()?),
            author: sealed.get(7..39)?.try_into().ok()?,
        })
    }
}

fn blocked(kind: ProtectFailureKind) -> RepoError {
    RepoError::ProtectionBlocked {
        kind,
        message: "private conversation is sealed for its readers".to_owned(),
    }
}
