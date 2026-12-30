//! A scoped, local-only document view. The client never supplies a room name,
//! raw updates, causal vectors or a writer identity.

#[path = "next_doc_outline.rs"]
mod outline;
#[path = "next_doc_repo.rs"]
mod repo;

use super::DesktopWindow;
use crate::runtime::LodyClientRuntime;
use lody_ports::{PortError, PortErrorKind, PortResult, UserId, WorkspaceId};
use loro::{ExportMode, LoroDoc};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};
use tokio_util::sync::CancellationToken;

const MAX_DOCUMENTS: usize = 16;
const MAX_BODY: usize = 8 * 1024 * 1024;
const MAX_PEERS: usize = 4096;
const MAX_OPS: u64 = 2_000_000;

fn invalid() -> PortError {
    PortError::new(PortErrorKind::InvalidInput, "invalid document request")
}

fn unavailable() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "document unavailable")
}

fn forbidden() -> PortError {
    PortError::new(PortErrorKind::Forbidden, "local document access denied")
}

fn stale() -> PortError {
    PortError::new(PortErrorKind::Conflict, "document changed")
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Binding {
    DailyOutline,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Todo {
    Todo,
    Done,
    None,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Change {
    Append {
        text: String,
    },
    Replace {
        anchor: String,
        start: usize,
        end: usize,
        text: String,
    },
    SetTodo {
        anchor: String,
        state: Todo,
    },
}

impl Change {
    pub fn anchor(&self) -> Option<&str> {
        match self {
            Self::Append { .. } => None,
            Self::Replace { anchor, .. } | Self::SetTodo { anchor, .. } => Some(anchor),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub anchor: String,
    pub editable: bool,
    depth: usize,
    text: String,
    truncated: bool,
    todo: Option<Todo>,
    collapsed: bool,
    has_children: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub version: String,
    pub items: Vec<Row>,
    pub writable: bool,
    pub applied_operation_ids: Vec<String>,
    registered: bool,
    next: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Position {
    pub after: Option<String>,
    pub anchor: Option<String>,
    pub version: Option<String>,
    pub limit: Option<usize>,
}

/// Private local receipt store only. A displayed string or a matching row is
/// never evidence of an operation. The actual room must cover its writer span.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Evidence {
    peer: u64,
    end: i32,
}

type Heads = BTreeMap<String, i32>;

impl Evidence {
    fn confirmed(&self, heads: &Heads) -> bool {
        self.end > 0
            && heads
                .get(&self.peer.to_string())
                .is_some_and(|&v| v >= self.end)
    }
}

fn heads(doc: &LoroDoc) -> Heads {
    doc.oplog_vv()
        .iter()
        .map(|(peer, counter)| (peer.to_string(), *counter))
        .collect()
}

fn check_heads(heads: &Heads) -> PortResult<()> {
    if heads.len() > MAX_PEERS
        || heads.values().any(|&n| n < 0)
        || heads.values().map(|&n| n as u64).sum::<u64>() > MAX_OPS
    {
        return Err(unavailable());
    }
    Ok(())
}

struct State {
    heads: Heads,
    registered: bool,
    writable: bool,
    version: String,
}

struct Snapshot {
    doc: LoroDoc,
    index: outline::Index,
    heads: Heads,
    bytes: usize,
}

/// One writer per editing source. Only a fully observed import permits reuse
/// of a peer. An uncertain operation permanently retires that peer.
#[derive(Default)]
pub struct Writer(Mutex<Option<Evidence>>);

impl Writer {
    fn take_peer(&self, heads: &Heads) -> PortResult<u64> {
        if let Some(prior) = self.0.lock().take()
            && heads.get(&prior.peer.to_string()) == Some(&prior.end)
        {
            return Ok(prior.peer);
        }
        let fresh = u64::from_le_bytes(crate::util::random_bytes()?);
        if heads.contains_key(&fresh.to_string()) {
            return Err(unavailable());
        }
        Ok(fresh)
    }
}

/// All open views of a room in one runtime share one immutable projection.
/// A weak registry owns no window, replica, subscription or worker.
pub struct Document {
    runtime: Weak<LodyClientRuntime>,
    ws: WorkspaceId,
    user: UserId,
    machine: String,
    date: String,
    key: String,
    gate: Arc<Semaphore>,
    cache: Mutex<Option<Arc<Snapshot>>>,
    updates: watch::Sender<()>,
}

impl DesktopWindow {
    pub async fn next_document(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        user: &UserId,
        machine: &str,
        binding: Binding,
        date: &str,
    ) -> PortResult<Arc<Document>> {
        static OPEN: OnceLock<Mutex<Vec<Weak<Document>>>> = OnceLock::new();
        let key = match binding {
            Binding::DailyOutline => outline::id(&user.0, date)?,
        };
        let runtime = Arc::downgrade(self.runtime());
        self.next_local_read_only(ws)?;
        if machine.is_empty()
            || self.acting_user_id(ws).await.as_deref() != Some(user.0.as_str())
            || self.runtime().effective_remote_id_for(ws).is_some()
        {
            return Err(forbidden());
        }
        self.runtime().open_namespace(ws).await?;
        self.next_local_read_only(ws)?;
        let mut open = OPEN.get_or_init(Mutex::default).lock();
        open.retain(|weak| weak.strong_count() > 0);
        if let Some(existing) = open.iter().filter_map(Weak::upgrade).find(|d| {
            d.runtime.ptr_eq(&runtime)
                && d.ws == *ws
                && d.user == *user
                && d.machine == machine
                && d.key == key
        }) {
            return Ok(existing);
        }
        if open.len() >= MAX_DOCUMENTS {
            return Err(unavailable());
        }
        let document = Arc::new(Document {
            runtime,
            ws: ws.clone(),
            user: user.clone(),
            machine: machine.to_owned(),
            date: date.to_owned(),
            key,
            gate: Arc::new(Semaphore::new(1)),
            cache: Mutex::default(),
            updates: watch::channel(()).0,
        });
        open.push(Arc::downgrade(&document));
        Ok(document)
    }
}

impl Document {
    async fn access(&self, window: &DesktopWindow, writing: bool) -> PortResult<bool> {
        if window.is_closed()
            || !self.runtime.ptr_eq(&Arc::downgrade(window.runtime()))
            || window.runtime().effective_remote_id_for(&self.ws).is_some()
            || window.acting_user_id(&self.ws).await.as_deref() != Some(self.user.0.as_str())
        {
            return Err(forbidden());
        }
        let writable = !window.next_local_read_only(&self.ws)?;
        if writing {
            if !writable {
                return Err(forbidden());
            }
            window.authorize_workspace_write(&self.ws).await?;
        }
        Ok(writable)
    }

    async fn state(&self, window: &DesktopWindow, writing: bool) -> PortResult<State> {
        let writable = self.access(window, writing).await?;
        let registered = self.registration(window).await?;
        let current = self.inspect(window).await?;
        if current.is_none() && registered {
            // An absent registered room is unavailable, never a new blank page.
            return Err(unavailable());
        }
        let heads = current.unwrap_or_default();
        check_heads(&heads)?;
        let descriptor = (&self.ws.0, &self.key, registered, writable, &heads);
        let version = hex::encode(Sha256::digest(
            serde_json::to_vec(&descriptor).map_err(|_| unavailable())?,
        ));
        Ok(State {
            heads,
            registered,
            writable,
            version,
        })
    }

    pub async fn read(
        &self,
        window: &DesktopWindow,
        position: Position,
        receipts: Vec<(String, Evidence)>,
    ) -> PortResult<Page> {
        let limit = position.limit.unwrap_or(20);
        if !(1..=40).contains(&limit)
            || receipts.len() > 16
            || (position.after.is_some() && position.version.is_none())
            || (position.after.is_some() && position.anchor.is_some())
        {
            return Err(invalid());
        }
        let _permit = self.gate.acquire().await.map_err(|_| unavailable())?;
        let state = self.state(window, false).await?;
        if position.version.is_some_and(|v| v != state.version) {
            return Err(stale());
        }
        let snapshot = self.snapshot(window, &state.heads).await?;
        let (items, next) = tokio::task::spawn_blocking(move || {
            snapshot
                .index
                .page(position.after.as_deref(), position.anchor.as_deref(), limit)
        })
        .await
        .map_err(|_| unavailable())??;
        self.access(window, false).await?;
        let applied_operation_ids = receipts
            .into_iter()
            .filter_map(|(id, proof)| proof.confirmed(&state.heads).then_some(id))
            .collect();
        Ok(Page {
            version: state.version,
            items,
            writable: state.writable,
            applied_operation_ids,
            registered: state.registered,
            next,
        })
    }

    /// An exact duplicate on an already consumed ticket may query its receipt.
    /// It is never prepared or sent to the engine a second time.
    pub async fn confirmed(&self, window: &DesktopWindow, proof: &Evidence) -> PortResult<bool> {
        let _permit = self.gate.acquire().await.map_err(|_| unavailable())?;
        Ok(proof.confirmed(&self.state(window, false).await?.heads))
    }

    /// Subscribe before probing so an intervening save cannot be lost. Local
    /// commits wake all windows immediately. Reprobe the engine at the idle
    /// deadline for writes made by a different client, with no permanent task.
    pub async fn changed(&self, window: &DesktopWindow, version: &str) -> PortResult<bool> {
        let mut updates = self.updates.subscribe();
        if self.state(window, false).await?.version != version {
            return Ok(true);
        }
        if let Ok(Err(_)) = tokio::time::timeout(Duration::from_secs(7), updates.changed()).await {
            return Err(unavailable());
        }
        Ok(self.state(window, false).await?.version != version)
    }

    /// Serialize the base check, preparation, receipt persistence and import
    /// for this document only. Dropping a prepared write never imports it.
    pub async fn prepare(
        self: &Arc<Self>,
        window: &DesktopWindow,
        writer: &Arc<Writer>,
        version: String,
        change: Change,
    ) -> PortResult<Prepared> {
        let permit = self
            .gate
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| unavailable())?;
        let state = self.state(window, true).await?;
        if version != state.version {
            return Err(stale());
        }
        let base = self.snapshot(window, &state.heads).await?;
        let key = self.key.clone();
        let peer = writer.take_peer(&base.heads)?;
        let delta = tokio::task::spawn_blocking(move || {
            let doc = base.doc.fork();
            doc.set_peer_id(peer).map_err(|_| unavailable())?;
            let same_layout = matches!(change, Change::Replace { .. } | Change::SetTodo { .. });
            let anchor = base.index.apply(&doc, &key, change)?;
            let after = heads(&doc);
            check_heads(&after)?;
            let id = peer.to_string();
            let end = *after.get(&id).ok_or_else(unavailable)?;
            if end <= base.heads.get(&id).copied().unwrap_or(0) {
                return Err(unavailable());
            }
            let bytes = doc
                .export(ExportMode::updates(&base.doc.oplog_vv()))
                .map_err(|_| unavailable())?;
            if bytes.is_empty() || bytes.len() + base.bytes > MAX_BODY {
                return Err(unavailable());
            }
            let projection = same_layout.then(|| {
                Arc::new(Snapshot {
                    index: base.index.same_layout(&doc),
                    doc,
                    heads: after,
                    bytes: base.bytes + bytes.len(),
                })
            });
            Ok(Delta {
                bytes,
                anchor,
                evidence: Evidence { peer, end },
                projection,
            })
        })
        .await
        .map_err(|_| unavailable())??;
        Ok(Prepared {
            document: self.clone(),
            writer: writer.clone(),
            version,
            delta,
            _permit: permit,
        })
    }
}

struct Delta {
    bytes: Vec<u8>,
    anchor: String,
    evidence: Evidence,
    projection: Option<Arc<Snapshot>>,
}

pub struct Prepared {
    document: Arc<Document>,
    writer: Arc<Writer>,
    version: String,
    delta: Delta,
    _permit: OwnedSemaphorePermit,
}

impl Prepared {
    pub fn evidence(&self) -> Evidence {
        self.delta.evidence.clone()
    }

    pub fn anchor(&self) -> &str {
        &self.delta.anchor
    }

    /// A failing import may still have reached the room. Do not retry it.
    /// Only a subsequent causal probe can settle such a receipt.
    pub async fn commit(
        self,
        window: &Arc<DesktopWindow>,
        cancel: &CancellationToken,
    ) -> PortResult<()> {
        let document = &self.document;
        let ns = window.runtime().open_namespace(&document.ws).await?;
        let state = document.state(window, true).await?;
        if state.version != self.version {
            return Err(stale());
        }
        if cancel.is_cancelled() || window.is_closed() {
            return Err(forbidden());
        }
        let handle = ns.doc(&document.key, None);
        let result = handle.import_raw(&self.delta.bytes).await;
        document.updates.send_replace(());
        result.map_err(|_| unavailable())?;
        window.edited(
            &document.ws,
            lody_ports::DataPlaneRoom::Doc {
                doc_id: document.key.clone(),
            },
        );
        let persisted = document.inspect(window).await?.ok_or_else(unavailable)?;
        if !self.delta.evidence.confirmed(&persisted) {
            return Err(unavailable());
        }
        *self.writer.0.lock() = Some(self.delta.evidence);
        if let Some(projection) = self.delta.projection
            && persisted == projection.heads
        {
            *document.cache.lock() = Some(projection);
        }
        if !state.registered && !cancel.is_cancelled() {
            document.register(window).await?;
            document.updates.send_replace(());
        }
        Ok(())
    }
}
