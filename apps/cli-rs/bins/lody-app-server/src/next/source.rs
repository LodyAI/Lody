//! Prepare one seek from a verified local snapshot. The portable service
//! applies the encoded byte budget, including both opaque continuation tokens.
#[cfg(feature = "connected")]
#[path = "cloud_projection.rs"]
pub(super) mod cloud_projection;

use super::{Host, Owner, list, message, port};
use lody_app_protocol::next::*;
use lody_app_service::{Access, Authority, IndexedMessage, LocalHistory, LocalRead, LocalWindow};
use lody_mobile_projection::next_message::{around_anchor_status, project_turns};
use lody_client::desktop_workspace::{
    MAX_NEXT_LORO_WINDOW_ROWS, NextLoroHistoryRequest, NextLoroHistoryWindow, NextMeta,
    NextRoostPage,
};
use lody_ports::{PortError, PortErrorKind};
use parking_lot::Mutex;
use std::{
    collections::VecDeque,
    sync::{Arc, Weak},
};
use tokio_util::sync::CancellationToken;

/// Only the two edges that were actually delivered are kept. The connection
/// owns these tokens. A different window, projection, direction or revision
/// cannot accidentally resume a read.
#[derive(Default)]
pub(super) struct Cursors {
    pages: VecDeque<Cursor>,
    children: VecDeque<ChildCursor>,
    loro_bodies: VecDeque<LoroBodyHint>,
    roost_bodies: VecDeque<RoostBodyHint>,
}

struct Cursor {
    token: String,
    query: Arc<Query>,
    revision: u64,
    older: bool,
    anchor: Anchor,
}

struct ChildCursor {
    token: String,
    parent_id: String,
    revision: u64,
    after_id: String,
}

/// Server-side pointer from a delivered Loro row identity to its
/// `(room_tx_id, idx)`. Never stores body text and never leaves the host.
struct LoroBodyHint {
    session_id: SessionId,
    id: String,
    version: Revision,
    room_tx_id: u64,
    /// `None` poisons an ambiguous duplicate `(session_id, id, version)` at `room_tx_id`.
    idx: Option<u64>,
}

/// Server-side pointer from a delivered Roost row identity to its 32-hex
/// primary turn key. Never stores body text and never leaves the host.
struct RoostBodyHint {
    session_id: SessionId,
    id: String,
    version: Revision,
    key: String,
}

const MAX_CHILD_CURSORS: usize = 64;
const MAX_LORO_BODY_HINTS: usize = 256;
const MAX_ROOST_BODY_HINTS: usize = 256;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Anchor {
    List(String),
    History { key: String, include_sibling: bool },
    Loro(u64),
}

impl Cursors {
    pub(super) fn clear(&mut self) {
        self.pages.clear();
        self.children.clear();
        self.loro_bodies.clear();
        self.roost_bodies.clear();
    }
    fn upsert_roost_body(
        &mut self,
        session_id: &SessionId,
        id: String,
        version: Revision,
        key: String,
    ) {
        if let Some(pos) = self
            .roost_bodies
            .iter()
            .position(|h| &h.session_id == session_id && h.id == id && h.version == version)
        {
            self.roost_bodies.remove(pos);
        } else if self.roost_bodies.len() >= MAX_ROOST_BODY_HINTS {
            self.roost_bodies.pop_front();
        }
        self.roost_bodies.push_back(RoostBodyHint {
            session_id: session_id.clone(),
            id,
            version,
            key,
        });
    }
    fn seek_roost_body(
        &self,
        session_id: &SessionId,
        id: &str,
        version: Revision,
    ) -> Option<String> {
        self.roost_bodies
            .iter()
            .rev()
            .find(|h| &h.session_id == session_id && h.id == id && h.version == version)
            .map(|h| h.key.clone())
    }
    fn upsert_loro_body(
        &mut self,
        session_id: &SessionId,
        id: String,
        version: Revision,
        room_tx_id: u64,
        idx: Option<u64>,
    ) {
        if let Some(pos) = self
            .loro_bodies
            .iter()
            .position(|h| &h.session_id == session_id && h.id == id && h.version == version)
        {
            let Some(mut hint) = self.loro_bodies.remove(pos) else {
                return;
            };
            if hint.room_tx_id > room_tx_id {
                self.loro_bodies.insert(pos, hint);
                return;
            }
            if hint.room_tx_id == room_tx_id {
                hint.idx = match (hint.idx, idx) {
                    (Some(prev), Some(next)) if prev == next => Some(prev),
                    _ => None,
                };
            } else {
                hint.room_tx_id = room_tx_id;
                hint.idx = idx;
            }
            self.loro_bodies.push_back(hint);
            return;
        }
        if self.loro_bodies.len() >= MAX_LORO_BODY_HINTS {
            self.loro_bodies.pop_front();
        }
        self.loro_bodies.push_back(LoroBodyHint {
            session_id: session_id.clone(),
            id,
            version,
            room_tx_id,
            idx,
        });
    }
    fn seek_loro_body(
        &self,
        session_id: &SessionId,
        id: &str,
        version: Revision,
    ) -> Result<(u64, u64), Error> {
        self.loro_bodies
            .iter()
            .rev()
            .find(|h| &h.session_id == session_id && h.id == id && h.version == version)
            .and_then(|h| h.idx.map(|idx| (h.room_tx_id, idx)))
            .ok_or(Error::Stale)
    }
    fn seek(&self, query: &Query, at: &Position) -> Result<Option<(u64, Anchor)>, Error> {
        let (token, older) = match at {
            Position::Head | Position::Tail | Position::Anchor(_) | Position::Around(_) => {
                return Ok(None);
            }
            Position::Before(s) => (s, true),
            Position::After(s) => (s, false),
        };
        self.pages
            .iter()
            .rev()
            .find(|c| &c.token == token && c.older == older && c.query.as_ref() == query)
            .map(|c| Some((c.revision, c.anchor.clone())))
            .ok_or(Error::Stale)
    }
    fn remember(&mut self, edge: Cursor) {
        if self.pages.iter().any(|c| c.token == edge.token) {
            return;
        }
        if self.pages.len() >= 256 {
            self.pages.pop_front();
        }
        self.pages.push_back(edge);
    }
    pub(super) fn seek_child(&self, parent_id: &str, token: &str) -> Result<(u64, String), Error> {
        self.children
            .iter()
            .rev()
            .find(|c| c.token == token && c.parent_id == parent_id)
            .map(|c| (c.revision, c.after_id.clone()))
            .ok_or(Error::Stale)
    }
    pub(super) fn remember_child(
        &mut self,
        parent_id: &str,
        revision: u64,
        after_id: &str,
    ) -> String {
        if let Some(existing) =
            self.children.iter().rev().find(|c| {
                c.parent_id == parent_id && c.revision == revision && c.after_id == after_id
            })
        {
            return existing.token.clone();
        }
        let token = uuid::Uuid::new_v4().simple().to_string();
        if self.children.len() >= MAX_CHILD_CURSORS {
            self.children.pop_front();
        }
        self.children.push_back(ChildCursor {
            token: token.clone(),
            parent_id: parent_id.to_owned(),
            revision,
            after_id: after_id.to_owned(),
        });
        token
    }
}

/// The local Desktop server has one verified owner. Do not pin a window,
/// repository or projection after its last connected reader has gone away.
#[derive(Default)]
pub(crate) struct ListRegistry(Mutex<Weak<ListIndex>>);

impl ListRegistry {
    pub(super) fn acquire(&self, owner: &Owner, meta: &NextMeta) -> Arc<ListIndex> {
        let mut entry = self.0.lock();
        if let Some(live) = entry.upgrade()
            && live.owner == *owner
            && live.source.same_source(meta)
            && live.readers.is_active()
        {
            return live;
        }
        let index = Arc::new(ListIndex {
            owner: owner.clone(),
            source: meta.clone(),
            state: Mutex::default(),
            readers: ReaderGroup::default(),
        });
        *entry = Arc::downgrade(&index);
        index
    }
}

struct ReaderGroup<T>(Mutex<Option<Vec<Weak<T>>>>);

impl<T> Default for ReaderGroup<T> {
    fn default() -> Self {
        Self(Mutex::new(Some(Vec::new())))
    }
}

impl<T> ReaderGroup<T> {
    fn is_active(&self) -> bool {
        self.0.lock().is_some()
    }

    fn register(&self, member: &Arc<T>) -> bool {
        let mut guard = self.0.lock();
        let Some(list) = guard.as_mut() else {
            return false;
        };
        list.retain(|weak| weak.strong_count() > 0);
        if !list
            .iter()
            .any(|weak| weak.upgrade().is_some_and(|cur| Arc::ptr_eq(&cur, member)))
        {
            list.push(Arc::downgrade(member));
        }
        true
    }

    fn unregister(&self, member: &Arc<T>) {
        let mut guard = self.0.lock();
        let Some(list) = guard.as_mut() else {
            return;
        };
        list.retain(|weak| weak.upgrade().is_some_and(|cur| !Arc::ptr_eq(&cur, member)));
    }

    fn revoke(&self) -> Vec<Arc<T>> {
        self.0
            .lock()
            .take()
            .into_iter()
            .flatten()
            .filter_map(|weak| weak.upgrade())
            .collect()
    }
}

pub(super) const BADGE_ROW_ID: &str = "badge";

#[derive(Default)]
struct IndexState {
    catalog: list::Catalog,
    badge: Option<(u32, (u32, u32))>,
}

fn next_badge_revision(prev: Option<(u32, (u32, u32))>, counts: (u32, u32)) -> (u32, (u32, u32)) {
    match prev {
        Some((rev, prev_counts)) if prev_counts == counts => (rev, prev_counts),
        Some((rev, _)) => (rev.wrapping_add(1).max(1), counts),
        None => (1, counts),
    }
}

fn badge_frame(revision: u32, unread: u32, waiting: u32) -> Frame {
    Frame {
        revision: u64::from(revision),
        rows: vec![Row {
            message: Message {
                id: TurnId(BADGE_ROW_ID.to_owned()),
                version: Revision(revision),
                body: String::new(),
                detail: Some(RowDetail::Badge { unread, waiting }),
            },
            before: None,
            after: None,
            loro_idx: None,
            roost_key: None,
        }],
        partial: false,
        continuation: None,
    }
}

pub(super) struct ListIndex {
    owner: Owner,
    // Identity only. Use the caller's live handle for every read so closing
    // the first window never cancels the other readers.
    source: NextMeta,
    state: Mutex<IndexState>,
    readers: ReaderGroup<Host>,
}

impl ListIndex {
    pub(super) fn register(&self, host: &Arc<Host>) -> bool {
        self.readers.register(host)
    }

    pub(super) fn unregister(&self, host: &Arc<Host>) {
        self.readers.unregister(host);
    }

    pub(super) fn revoke_readers(&self) {
        // Release the member lock before calling `Host::revoke()` on siblings.
        for host in self.readers.revoke() {
            host.revoke();
        }
    }
}

fn log_list_index(
    catalog: bool,
    rebuild: bool,
    visited: usize,
    changed: usize,
    examined: usize,
    rows: usize,
) {
    lody_telemetry::tracing::debug!(
        catalog,
        rebuild,
        visited,
        changed,
        examined,
        rows,
        "Next session list index"
    );
}

fn check_cancelled(cancel: &CancellationToken) -> Result<(), Error> {
    if cancel.is_cancelled() {
        Err(Error::Closed)
    } else {
        Ok(())
    }
}

/// Applies a validated snapshot or delta without mutating the shared `Catalog`
/// if the caller was cancelled before commit.
fn apply_sync(
    catalog: &mut list::Catalog,
    is_full_rebuild: bool,
    through: u64,
    batch: Vec<(String, Option<list::ProjectedRow>)>,
    cancel: &CancellationToken,
) -> Result<usize, Error> {
    check_cancelled(cancel)?;
    if is_full_rebuild {
        let mut rebuilt = list::Catalog::default();
        let changed = rebuilt.advance_with_children(through, batch);
        check_cancelled(cancel)?;
        *catalog = rebuilt;
        Ok(changed)
    } else {
        Ok(catalog.advance_with_children(through, batch))
    }
}

/// Streams a full rebuild into a temporary `Catalog` and swaps only after the
/// entire visit finishes without cancellation or error (never buffers a full batch).
fn rebuild_catalog_streaming<F>(
    catalog: &mut list::Catalog,
    cancel: &CancellationToken,
    visit: F,
) -> Result<(usize, usize), Error>
where
    F: FnOnce(
        &mut dyn FnMut(&str, Option<list::ProjectedRow>) -> Result<(), Error>,
    ) -> Result<u64, Error>,
{
    let mut rebuilt = list::Catalog::default();
    rebuilt.seed_default_view(0);
    let mut visited = 0usize;
    let mut changed = 0usize;
    let mut apply = |id: &str, row: Option<list::ProjectedRow>| -> Result<(), Error> {
        check_cancelled(cancel)?;
        visited += 1;
        if let Some(row) = row
            && rebuilt.apply_row(0, id.to_owned(), Some(row))
        {
            changed += 1;
        }
        Ok(())
    };
    let through = visit(&mut apply)?;
    check_cancelled(cancel)?;
    rebuilt.finish_rebuild(through);
    *catalog = rebuilt;
    Ok((visited, changed))
}

impl ListIndex {
    fn sync_locked(
        &self,
        catalog: &mut list::Catalog,
        meta: &NextMeta,
        allow_rebuild: bool,
        cancel: &CancellationToken,
    ) -> Result<(bool, usize, usize), Error> {
        check_cancelled(cancel)?;
        let project = |id: &str, m: &serde_json::Map<String, serde_json::Value>| {
            if !list::visible_history(id, m, &self.owner.user.0, &self.owner.machine.0) {
                return None;
            }
            list::ProjectedRow::from_meta(id, m)
        };
        let mut batch = Vec::new();
        let mut visited = 0usize;
        let delta = match catalog.through {
            Some(cut) => meta
                .try_visit_since(cut, |id, m| {
                    check_cancelled(cancel)?;
                    visited += 1;
                    batch.push((id.to_owned(), m.and_then(|m| project(id, m))));
                    Ok(())
                })
                .map_err(port)??,
            None => None,
        };
        if let Some(through) = delta {
            let changed = apply_sync(catalog, false, through, batch, cancel)?;
            return Ok((false, visited, changed));
        }
        if !allow_rebuild {
            return Err(Error::Stale);
        }
        drop(batch);
        let (visited, changed) = rebuild_catalog_streaming(catalog, cancel, |apply| {
            meta.try_visit(|id, m| apply(id, project(id, m)))
                .map_err(port)?
        })?;
        Ok((true, visited, changed))
    }

    /// Reads workspace-wide unread/waiting counts from the same incremental
    /// Catalog as session lists, keeping revision stable while counts match.
    fn badge(&self, meta: &NextMeta, cancel: &CancellationToken) -> Result<Frame, Error> {
        let mut state = self.state.lock();
        // Re-check cancellation after acquiring the shared lock so a queued window
        // that closed while waiting does not trigger rebuilds or harm sibling windows.
        check_cancelled(cancel)?;
        let (rebuild, visited, changed) =
            self.sync_locked(&mut state.catalog, meta, true, cancel)?;
        if rebuild || visited != 0 {
            // Record the real rebuild cost here so callers running `badge()` before
            // the first `page()` do not lose the initial `rebuild = true` telemetry.
            log_list_index(true, rebuild, visited, changed, 0, state.catalog.len());
        }
        let counts = state.catalog.badge();
        let next = next_badge_revision(state.badge, counts);
        state.badge = Some(next);
        let (revision, (unread, waiting)) = next;
        Ok(badge_frame(revision, unread, waiting))
    }

    /// Reads one bounded, incremental child page without rescanning full Meta
    /// on cursor continuation or invalidation.
    pub(super) fn children_page(
        &self,
        meta: &NextMeta,
        parent_id: &str,
        after: Option<(u64, &str)>,
        limit: usize,
        cancel: &CancellationToken,
    ) -> Result<(u64, Vec<list::ChildEntry>, bool), Error> {
        let mut state = self.state.lock();
        check_cancelled(cancel)?;
        let (rebuild, visited, changed) =
            self.sync_locked(&mut state.catalog, meta, after.is_none(), cancel)?;
        if rebuild || visited != 0 {
            log_list_index(true, rebuild, visited, changed, 0, state.catalog.len());
        }
        check_cancelled(cancel)?;
        state.catalog.children_page(parent_id, after, limit)
    }

    /// Runs on a blocking worker. Serialize only readers of this owner, never
    /// hold the shared Meta lock while sorting, seeking or serializing a page.
    fn page(
        &self,
        meta: &NextMeta,
        query: Query,
        seek: Option<(u64, Anchor)>,
        reverse: bool,
        limit: usize,
        cancel: &CancellationToken,
    ) -> Result<Frame, Error> {
        let Query::Sessions {
            filter,
            sort,
            group,
            ..
        } = query
        else {
            return Err(Error::InvalidRequest);
        };
        let mut state = self.state.lock();
        check_cancelled(cancel)?;
        // A cursor seek fails stale immediately when the delta log wraps instead
        // of triggering an O(N) rebuild before rejecting the old anchor.
        let (rebuild, visited, changed) =
            self.sync_locked(&mut state.catalog, meta, seek.is_none(), cancel)?;
        if cancel.is_cancelled() {
            if rebuild || visited != 0 {
                log_list_index(true, rebuild, visited, changed, 0, state.catalog.len());
            }
            return Err(Error::Closed);
        }
        let (view, examined) = state.catalog.select(filter, sort, group)?;
        check_cancelled(cancel)?;
        let revision = view.revision;
        log_list_index(false, rebuild, visited, changed, examined, view.rows.len());
        let anchor = match &seek {
            Some((rev, Anchor::List(id))) if *rev == revision => Some(id.as_str()),
            None => None,
            _ => return Err(Error::Stale),
        };
        let rows = view
            .rows
            .page(anchor, reverse, limit)?
            .into_iter()
            .map(|(message, older, newer)| Row {
                before: older.then(|| Anchor::List(message.id.0.clone())),
                after: newer.then(|| Anchor::List(message.id.0.clone())),
                message,
                loro_idx: None,
                roost_key: None,
            })
            .collect();
        Ok(Frame {
            revision,
            rows,
            partial: false,
            continuation: None,
        })
    }
}

pub(super) struct Row {
    message: Message,
    before: Option<Anchor>,
    pub(super) after: Option<Anchor>,
    loro_idx: Option<u64>,
    pub(super) roost_key: Option<String>,
}

pub(super) struct Frame {
    pub(super) revision: u64,
    pub(super) rows: Vec<Row>,
    pub(super) partial: bool,
    // Raw candidates can all be invisible. Still expose a progressing seek.
    pub(super) continuation: Option<Anchor>,
}

/// One frame slot per watch. An asynchronous read fills it before each
/// synchronous service step. Slow windows never queue another page here.
#[derive(Clone)]
pub(super) struct Source {
    frame: Arc<Mutex<Option<Frame>>>,
    cursors: Arc<Mutex<Cursors>>,
}

impl Source {
    pub(super) fn replace(&self, next: Source) {
        *self.frame.lock() = next.frame.lock().take();
    }
}

impl LocalHistory for Source {
    type Lease = Self;
    fn subscribe(&self, _: &Watch) -> Result<Self, Error> {
        Ok(self.clone())
    }
}

impl LocalWindow for Source {
    fn snapshot(&self, read: &LocalRead<'_>) -> Result<Page, Error> {
        let Frame {
            revision,
            rows,
            partial,
            continuation,
        } = self.frame.lock().take().ok_or(Error::Busy)?;
        let query = Arc::new(read.query.clone());
        let mut staged = Vec::new();
        let mut cursors = self.cursors.lock();
        let mut make = |older: bool, anchor: Anchor| {
            if let Some(c) = cursors.pages.iter().rev().find(|c| {
                c.revision == revision && c.older == older && c.anchor == anchor && c.query == query
            }) {
                return c.token.clone();
            }
            let token = uuid::Uuid::new_v4().simple().to_string();
            staged.push(Cursor {
                token: token.clone(),
                query: query.clone(),
                revision,
                older,
                anchor,
            });
            token
        };
        let anchor = matches!(&read.window.at, Position::Around(_)).then(|| {
            let hit = matches!(&read.window.at, Position::Around(t) if rows.iter().any(|r| &r.message.id == t));
            around_anchor_status(hit, partial)
        });
        let mut info = PageInfo {
            before: None,
            after: None,
            consistency: Consistency::Snapshot,
            coverage: if partial {
                Coverage::Partial
            } else {
                Coverage::Complete
            },
            sync: Sync::Local,
            coverage_reason: None,
            anchor,
            sync_detail: None,
        };
        if let Some(anchor) = continuation {
            if read.reverse() {
                info.before = Some(make(true, anchor));
            } else {
                info.after = Some(make(false, anchor));
            }
        }
        let mut staged_loro: Vec<(String, Revision, Option<u64>, bool)> = Vec::new();
        let mut staged_roost: Vec<(String, Revision, String)> = Vec::new();
        if matches!(query.as_ref(), Query::History { .. }) {
            for row in &rows {
                if let Some(key) = row.roost_key.as_ref() {
                    staged_roost.push((row.message.id.0.clone(), row.message.version, key.clone()));
                }
                let Some(idx) = row.loro_idx else {
                    continue;
                };
                let eligible = is_loro_hint_candidate(row.message.detail.as_ref());
                if let Some(existing) = staged_loro
                    .iter_mut()
                    .find(|(id, ver, _, _)| id == &row.message.id.0 && *ver == row.message.version)
                {
                    existing.2 = None;
                    existing.3 |= eligible;
                } else {
                    staged_loro.push((
                        row.message.id.0.clone(),
                        row.message.version,
                        Some(idx),
                        eligible,
                    ));
                }
            }
        }
        let indexed = rows.into_iter().map(|row| {
            Ok(IndexedMessage {
                message: row.message,
                before: row.before.map(|a| make(true, a)),
                after: row.after.map(|a| make(false, a)),
            })
        });
        let page = read.page(Revision(revision as u32), info, indexed)?;
        for cursor in staged {
            if page.info.before.as_ref() == Some(&cursor.token)
                || page.info.after.as_ref() == Some(&cursor.token)
            {
                cursors.remember(cursor);
            }
        }
        if !staged_roost.is_empty()
            && let Query::History { session_id, .. } = query.as_ref()
        {
            for item in &page.items {
                if let Some(pos) = staged_roost
                    .iter()
                    .position(|(id, ver, _)| id == &item.id.0 && *ver == item.version)
                {
                    let (id, version, key) = staged_roost.swap_remove(pos);
                    cursors.upsert_roost_body(session_id, id, version, key);
                }
            }
        }
        if !staged_loro.is_empty()
            && let Query::History { session_id, .. } = query.as_ref()
        {
            for item in &page.items {
                if let Some(pos) = staged_loro
                    .iter()
                    .position(|(id, ver, _, _)| id == &item.id.0 && *ver == item.version)
                {
                    let (id, version, idx, eligible) = staged_loro.swap_remove(pos);
                    if eligible
                        || idx.is_none()
                        || cursors.loro_bodies.iter().any(|hint| {
                            &hint.session_id == session_id
                                && hint.id == id
                                && hint.version == version
                                && hint.room_tx_id == revision
                        })
                    {
                        cursors.upsert_loro_body(session_id, id, version, revision, idx);
                    }
                }
            }
        }
        Ok(page)
    }
}

impl Host {
    pub(super) async fn capture(&self, query: &Query, window: &Window) -> Result<Source, Error> {
        self.capture_with_backend(query, window, None).await
    }

    pub(super) async fn capture_with_backend(
        &self,
        query: &Query,
        window: &Window,
        expected_backend: Option<HistoryBackend>,
    ) -> Result<Source, Error> {
        match self.check(query) {
            Access::Allowed(_) => {}
            Access::Denied => return Err(Error::Unauthorized),
            Access::Unconfirmed => return Err(Error::Unconfirmed),
        }
        let seek = self.cursors.lock().seek(query, &window.at)?;
        let reverse = !matches!(window.at, Position::Head | Position::After(_));
        let limit = usize::from(window.rows);
        let frame = match query {
            Query::Navigation { .. } => return Err(Error::Unsupported),
            Query::Badge { .. } => {
                if window.at != Position::Tail || window.rows != 1 {
                    return Err(Error::InvalidRequest);
                }
                let meta = self.meta.clone();
                let cache = self.list_index.lock().clone().ok_or(Error::Closed)?;
                let cancel = self.cancel.clone();
                tokio::task::spawn_blocking(move || {
                    check_cancelled(&cancel)?;
                    cache.badge(&meta, &cancel)
                })
                .await
                .map_err(|_| Error::Busy)??
            }
            Query::Session { session_id, .. } => {
                if window.at != Position::Tail {
                    return Err(Error::InvalidRequest);
                }
                let (revision, meta) = self.view_session_header(session_id)?;
                let message = list::header(&session_id.0, &meta).ok_or(Error::Unauthorized)?;
                Frame {
                    revision,
                    rows: vec![Row {
                        message,
                        before: None,
                        after: None,
                        loro_idx: None,
                        roost_key: None,
                    }],
                    partial: false,
                    continuation: None,
                }
            }
            Query::Sessions { .. } => {
                if matches!(window.at, Position::Anchor(_)) {
                    return Err(Error::InvalidRequest);
                }
                let meta = self.meta.clone();
                let query = query.clone();
                let cache = self.list_index.lock().clone().ok_or(Error::Closed)?;
                let cancel = self.cancel.clone();
                tokio::task::spawn_blocking(move || {
                    check_cancelled(&cancel)?;
                    cache.page(&meta, query, seek, reverse, limit, &cancel)
                })
                .await
                .map_err(|_| Error::Busy)??
            }
            Query::History {
                workspace_id,
                session_id,
                projection,
            } => {
                let projection = *projection;
                read_history_with_backend_guard(
                    expected_backend,
                    || {
                        let (_, meta) = self.view_session_header(session_id)?;
                        history_backend(&meta)
                    },
                    |backend| async move {
                        match backend {
                            HistoryBackend::Loro => {
                                if matches!(window.at, Position::Anchor(_)) {
                                    return Err(Error::InvalidRequest);
                                }
                                if matches!(window.at, Position::Around(_)) {
                                    return Ok(empty_around_frame(true));
                                }
                                fetch_loro_history_frame_with(
                                    reverse,
                                    seek.as_ref(),
                                    limit,
                                    projection,
                                    |req| {
                                        self.window.next_loro_history_window(
                                            workspace_id,
                                            session_id,
                                            req,
                                        )
                                    },
                                )
                                .await
                            }
                            HistoryBackend::Roost => match &window.at {
                                Position::Anchor(target_id) => {
                                    self.locate_history_frame(
                                        workspace_id,
                                        session_id,
                                        &target_id.0,
                                        limit,
                                    )
                                    .await
                                }
                                Position::Around(target_id) => {
                                    Box::pin(self.around_history_frame(
                                        workspace_id,
                                        session_id,
                                        &target_id.0,
                                        limit,
                                        projection,
                                    ))
                                    .await
                                }
                                _ => {
                                    let boundary = history_boundary(seek.as_ref(), reverse)?;
                                    let raw = self
                                        .window
                                        .next_roost_page(
                                            workspace_id,
                                            session_id,
                                            reverse,
                                            boundary.as_deref(),
                                            limit,
                                        )
                                        .await
                                        .map_err(|e| history_page_error(boundary.is_some(), e))?;
                                    lody_telemetry::tracing::debug!(
                                        tail = seek.is_none(),
                                        scanned = raw.scanned,
                                        read = raw.entries.len(),
                                        partial = raw.partial,
                                        limit,
                                        "Next history seek"
                                    );
                                    history_with_projection(raw, reverse, seek.as_ref(), projection)
                                }
                            },
                        }
                    },
                )
                .await?
            }
        };
        self.verify().await?;
        Ok(Source {
            frame: Arc::new(Mutex::new(Some(frame))),
            cursors: self.cursors.clone(),
        })
    }
}

/// The Roost cursor is exclusive. To split a legacy user + assistant pair,
/// re-read the same physical row and drop the half already shown.
pub(super) fn inclusive(key: &str, reverse: bool) -> Result<String, Error> {
    let n = u128::from_str_radix(key, 16).map_err(|_| Error::Stale)?;
    let adjacent = if reverse {
        n.checked_add(1)
    } else {
        n.checked_sub(1)
    }
    .ok_or(Error::Stale)?;
    Ok(format!("{adjacent:032x}"))
}

/// Builds a reverse [`Frame`] anchored so `target_id` is always the newest (last displayed)
/// row, taking up to `limit - 1` earlier rows without cloning `raw`. Drops a leading sibling
/// on a legacy compact pair when `target_id` is the user half, preserving `include_sibling`
/// cursors in both directions. Missing items or mismatched keys fail closed with `Stale`.
pub(super) fn anchored_history_frame(
    raw: NextRoostPage,
    anchor_key: &str,
    target_id: &str,
) -> Result<Frame, Error> {
    if raw.entries.first().map(|row| row.key.as_str()) != Some(anchor_key) {
        return Err(Error::Stale);
    }
    let seek = (
        raw.revision,
        Anchor::History {
            key: anchor_key.to_owned(),
            include_sibling: false,
        },
    );
    let mut frame = history_with_projection(raw, true, Some(&seek), Projection::Messages)?;
    let Some(idx) = frame
        .rows
        .iter()
        .position(|row| row.message.id.0 == target_id)
    else {
        if frame
            .rows
            .first()
            .is_some_and(|row| matches!(row.message.detail, Some(RowDetail::Unavailable {})))
        {
            return Err(Error::Busy);
        }
        return Err(Error::Stale);
    };
    if idx > 0 {
        frame.rows.drain(..idx);
    }
    Ok(frame)
}

#[cfg(test)]
pub(super) fn badge_source_for_test(revision: u32, unread: u32, waiting: u32) -> Source {
    Source {
        frame: Arc::new(Mutex::new(Some(badge_frame(revision, unread, waiting)))),
        cursors: Arc::new(Mutex::new(Cursors::default())),
    }
}

#[cfg(test)]
pub(super) fn anchor_source_for_test(frame: Frame, cursors: Arc<Mutex<Cursors>>) -> Source {
    Source {
        frame: Arc::new(Mutex::new(Some(frame))),
        cursors,
    }
}

#[cfg(test)]
pub(super) fn cursor_count(cursors: &Arc<Mutex<Cursors>>) -> usize {
    cursors.lock().pages.len()
}

#[cfg(test)]
pub(super) fn replay_history_cursor(
    cursors: &Arc<Mutex<Cursors>>,
    query: &Query,
    at: &Position,
    entries: &[lody_client::desktop_workspace::NextPrimary],
    limit: usize,
    revision: u64,
) -> Result<(Page, Option<String>), Error> {
    let seek = cursors.lock().seek(query, at)?;
    let reverse = !matches!(at, Position::After(_));
    let boundary = history_boundary(seek.as_ref(), reverse)?;
    let matched: Vec<_> = if reverse {
        entries
            .iter()
            .rev()
            .filter(|e| boundary.as_deref().is_none_or(|b| e.key.as_str() < b))
            .cloned()
            .collect()
    } else {
        entries
            .iter()
            .filter(|e| boundary.as_deref().is_none_or(|b| e.key.as_str() > b))
            .cloned()
            .collect()
    };
    let (mut taken, mut keys, mut last) = (Vec::new(), 0usize, None);
    for item in &matched {
        if last != Some(item.key.as_str()) {
            if keys >= limit {
                break;
            }
            keys += 1;
            last = Some(item.key.as_str());
        }
        taken.push(item.clone());
    }
    let more = taken.len() < matched.len();
    let continuation = more.then(|| taken.last().map(|e| e.key.clone())).flatten();
    let raw = NextRoostPage {
        scanned: taken.len(),
        entries: taken,
        more,
        continuation,
        partial: false,
        revision,
    };
    let frame = history_with_projection(raw, reverse, seek.as_ref(), Projection::Messages)?;
    let src = Source {
        frame: Arc::new(Mutex::new(Some(frame))),
        cursors: Arc::clone(cursors),
    };
    let req = PageRequest {
        query: query.clone(),
        window: Window {
            at: at.clone(),
            rows: limit as u16,
            bytes: MESSAGE_BYTES,
        },
    };
    let reply = lody_app_service::read(&tests::Allow, &src, super::CAPS, 0, &req)?;
    reply.result.validate(0, &req.window)?;
    Ok((reply.result.page, boundary))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum HistoryBackend {
    Roost,
    Loro,
}

pub(super) fn history_backend(
    meta: &serde_json::Map<String, serde_json::Value>,
) -> Result<HistoryBackend, Error> {
    match meta
        .get("historyBackend")
        .and_then(serde_json::Value::as_str)
    {
        Some("roost") => Ok(HistoryBackend::Roost),
        Some("loro") => Ok(HistoryBackend::Loro),
        _ => Err(Error::Unauthorized),
    }
}

pub(super) fn validate_history_backend(
    meta: &serde_json::Map<String, serde_json::Value>,
    expected: HistoryBackend,
) -> Result<(), Error> {
    if history_backend(meta)? != expected {
        return Err(Error::Stale);
    }
    Ok(())
}

async fn read_history_with_backend_guard<C, F, Fut>(
    expected: Option<HistoryBackend>,
    mut check_meta: C,
    read: F,
) -> Result<Frame, Error>
where
    C: FnMut() -> Result<HistoryBackend, Error>,
    F: FnOnce(HistoryBackend) -> Fut,
    Fut: std::future::Future<Output = Result<Frame, Error>>,
{
    let backend = check_meta()?;
    if expected.is_some_and(|want| want != backend) {
        return Err(Error::Stale);
    }
    let result = read(backend).await;
    // Re-check backend and access even when the underlying read failed so a
    // mid-read switch or revocation never leaks the old backend's error.
    let after = check_meta()?;
    if after != backend {
        return Err(Error::Stale);
    }
    result
}

fn is_loro_budget_exceeded(e: &PortError) -> bool {
    e.kind == PortErrorKind::Unavailable && e.message == "next_loro_history_budget_exceeded"
}

fn loro_page_error(has_known_revision: bool, e: PortError) -> Error {
    if has_known_revision && e.kind == PortErrorKind::Conflict {
        Error::Stale
    } else {
        port(e)
    }
}

fn loro_seek(seek: Option<&(u64, Anchor)>) -> Result<Option<(u64, u64)>, Error> {
    match seek {
        None => Ok(None),
        Some((rev, Anchor::Loro(idx))) => Ok(Some((*rev, *idx))),
        Some(_) => Err(Error::Stale),
    }
}

fn project_loro_row_with(entry: &serde_json::Value, projection: Projection) -> Option<Message> {
    let role = entry.get("role").and_then(serde_json::Value::as_str)?;
    if !matches!(role, "user" | "assistant" | "system") {
        return None;
    }
    let mut projected = match projection {
        Projection::Messages => message::project(entry),
        Projection::Turns => project_turns(entry),
    };
    (projected.len() == 1).then(|| projected.pop()).flatten()
}

#[cfg(test)]
fn project_loro_row(entry: &serde_json::Value) -> Option<Message> {
    project_loro_row_with(entry, Projection::Messages)
}

fn loro_unavailable_frame(
    idx: u64,
    len: u64,
    room_tx_id: u64,
    reverse: bool,
    has_near: bool,
) -> Frame {
    let mut before = (idx > 0).then_some(Anchor::Loro(idx));
    let mut after = (idx + 1 < len).then_some(Anchor::Loro(idx + 1));
    if !has_near {
        if reverse {
            after = None;
        } else {
            before = None;
        }
    }
    Frame {
        revision: room_tx_id,
        rows: vec![Row {
            message: Message {
                id: TurnId(format!("unavailable:loro:{idx}")),
                body: String::new(),
                version: Revision(room_tx_id as u32),
                detail: Some(RowDetail::Unavailable {}),
            },
            before,
            after,
            loro_idx: None,
            roost_key: None,
        }],
        partial: false,
        continuation: None,
    }
}

#[cfg(test)]
fn loro_frame(
    window: &NextLoroHistoryWindow,
    reverse: bool,
    seek: Option<&(u64, Anchor)>,
) -> Result<Frame, Error> {
    loro_frame_with_projection(window, reverse, seek, Projection::Messages)
}

fn loro_frame_with_projection(
    window: &NextLoroHistoryWindow,
    reverse: bool,
    seek: Option<&(u64, Anchor)>,
    projection: Projection,
) -> Result<Frame, Error> {
    let bounded = loro_seek(seek)?;
    if bounded.is_some_and(|(rev, _)| rev != window.room_tx_id) {
        return Err(Error::Stale);
    }
    let has_near = bounded.is_some();
    let mut rows = Vec::new();
    let pairs: Vec<(u64, &serde_json::Value)> =
        (window.start..window.end).zip(&window.rows).collect();
    let iter: Box<dyn Iterator<Item = (u64, &serde_json::Value)>> = if reverse {
        Box::new(pairs.into_iter().rev())
    } else {
        Box::new(pairs.into_iter())
    };
    for (idx, entry) in iter {
        let Some(message) = project_loro_row_with(entry, projection) else {
            continue;
        };
        rows.push(Row {
            message,
            before: (idx > 0).then_some(Anchor::Loro(idx)),
            after: (idx + 1 < window.len).then_some(Anchor::Loro(idx + 1)),
            loro_idx: Some(idx),
            roost_key: None,
        });
    }
    if !has_near && let Some(first) = rows.first_mut() {
        if reverse {
            first.after = None;
        } else {
            first.before = None;
        }
    }
    let mut continuation = if reverse {
        (window.start > 0).then_some(Anchor::Loro(window.start))
    } else {
        (window.end < window.len).then_some(Anchor::Loro(window.end))
    };
    if let Some(last) = rows.last_mut() {
        if reverse {
            last.before = continuation.take();
        } else {
            last.after = continuation.take();
        }
    }
    Ok(Frame {
        revision: window.room_tx_id,
        partial: window.truncated || (rows.is_empty() && continuation.is_some()),
        rows,
        continuation,
    })
}

fn seek_loro_body_request(
    cursors: &Cursors,
    session_id: &SessionId,
    id: &str,
    version: Revision,
) -> Result<(u64, u64, NextLoroHistoryRequest), Error> {
    let (room_tx_id, idx) = cursors.seek_loro_body(session_id, id, version)?;
    let end = idx.checked_add(1).ok_or(Error::Stale)?;
    Ok((
        room_tx_id,
        idx,
        NextLoroHistoryRequest {
            start: Some(idx),
            end: Some(end),
            limit: 1,
            expected_room_tx_id: Some(room_tx_id),
        },
    ))
}

fn is_loro_hint_candidate(detail: Option<&RowDetail>) -> bool {
    match detail {
        Some(RowDetail::Message {
            role, truncated, ..
        }) => *truncated || role == "assistant",
        _ => false,
    }
}

#[cfg(test)]
fn extract_loro_body_chunk(
    window: &NextLoroHistoryWindow,
    room_tx_id: u64,
    idx: u64,
    id: &str,
    offset: u32,
    version: Revision,
) -> Result<(String, bool), Error> {
    let entry = extract_loro_entry(window, room_tx_id, idx, id, version)?;
    message::body_chunk(&entry, id, offset, version)
}

fn extract_loro_entry(
    window: &NextLoroHistoryWindow,
    room_tx_id: u64,
    idx: u64,
    id: &str,
    version: Revision,
) -> Result<serde_json::Value, Error> {
    let end = idx.checked_add(1).ok_or(Error::Stale)?;
    if window.room_tx_id != room_tx_id
        || window.start != idx
        || window.end != end
        || idx >= window.len
    {
        return Err(Error::Stale);
    }
    let [entry] = window.rows.as_slice() else {
        return Err(Error::Stale);
    };
    let projected = project_loro_row_with(entry, Projection::Messages).ok_or(Error::Stale)?;
    if projected.id.0 != id || projected.version != version {
        return Err(Error::Stale);
    }
    Ok(entry.clone())
}

impl Host {
    /// Point-reads one previously delivered history entry under explicit backend
    /// pinning and before/after authorization. Legacy Loro reads require a
    /// verified `(session_id, id, version) -> (room_tx_id, idx)` hint and never
    /// scan the list.
    pub(super) async fn read_blocks_entry(
        &self,
        session_id: &SessionId,
        id: &str,
        version: Revision,
    ) -> Result<(HistoryBackend, Option<serde_json::Value>), Error> {
        if id.trim().is_empty() || id.len() > 256 {
            return Err(Error::InvalidRequest);
        }
        let backend = {
            let (_, meta) = self.view_session_header(session_id)?;
            history_backend(&meta)?
        };
        match backend {
            HistoryBackend::Loro => {
                let (room_tx_id, idx, req) =
                    seek_loro_body_request(&self.cursors.lock(), session_id, id, version)?;
                let result = self
                    .window
                    .next_loro_history_window(&self.owner.ws, session_id, req)
                    .await;
                self.verify().await?;
                let (_, after_meta) = self.view_session_header(session_id)?;
                validate_history_backend(&after_meta, HistoryBackend::Loro)?;
                let window = result.map_err(|e| {
                    if is_loro_budget_exceeded(&e) {
                        Error::BudgetTooSmall
                    } else {
                        loro_page_error(true, e)
                    }
                })?;
                extract_loro_entry(&window, room_tx_id, idx, id, version)
                    .map(|entry| (backend, Some(entry)))
            }
            HistoryBackend::Roost => {
                let hinted_key = self.cursors.lock().seek_roost_body(session_id, id, version);
                let result = if let Some(key) = hinted_key {
                    let direct = self
                        .window
                        .next_roost_read_key(&self.owner.ws, session_id, &key)
                        .await
                        .map_err(port)?;
                    match direct {
                        Some(entry)
                            if project_turns(&entry)
                                .iter()
                                .any(|row| row.id.0 == id && row.version == version) =>
                        {
                            Ok(Some(entry))
                        }
                        _ => {
                            // Cold turn with a separate `state:*` patch inside the tail
                            // window: check only the bounded tail without triggering
                            // full index catch-up.
                            let tail = self
                                .window
                                .next_roost_page(&self.owner.ws, session_id, true, None, 24)
                                .await
                                .map_err(port)?;
                            Ok(tail
                                .entries
                                .into_iter()
                                .filter_map(|row| row.entry)
                                .find(|entry| {
                                    project_turns(entry)
                                        .iter()
                                        .any(|row| row.id.0 == id && row.version == version)
                                }))
                        }
                    }
                } else {
                    self.turn(session_id, id).await
                };
                self.verify().await?;
                let (_, after_meta) = self.view_session_header(session_id)?;
                validate_history_backend(&after_meta, HistoryBackend::Roost)?;
                Ok((backend, result?))
            }
        }
    }

    pub(super) fn recheck_blocks_backend(
        &self,
        session_id: &SessionId,
        expected: HistoryBackend,
    ) -> Result<(), Error> {
        let (_, meta) = self.view_session_header(session_id)?;
        validate_history_backend(&meta, expected)
    }

    /// Expands one chunk of a previously delivered message body with strict
    /// before/after authorization and explicit backend pinning.
    pub(super) async fn read_body_chunk(
        &self,
        session_id: &SessionId,
        id: &str,
        offset: u32,
        version: Revision,
    ) -> Result<(String, bool), Error> {
        let (_, entry) = self.read_blocks_entry(session_id, id, version).await?;
        let entry = entry.ok_or(Error::Stale)?;
        message::body_chunk(&entry, id, offset, version)
    }
}

pub(super) fn empty_around_frame(partial: bool) -> Frame {
    Frame {
        revision: 0,
        rows: Vec::new(),
        partial,
        continuation: None,
    }
}

pub(super) fn set_frame_after(frame: &mut Frame, key: String) {
    if let Some(first) = frame.rows.first_mut() {
        first.after = Some(Anchor::History {
            key,
            include_sibling: false,
        });
    }
}

#[cfg(test)]
async fn fetch_loro_history_frame<F, Fut>(
    reverse: bool,
    seek: Option<&(u64, Anchor)>,
    limit: usize,
    fetch: F,
) -> Result<Frame, Error>
where
    F: FnMut(NextLoroHistoryRequest) -> Fut,
    Fut: std::future::Future<Output = lody_ports::PortResult<NextLoroHistoryWindow>>,
{
    fetch_loro_history_frame_with(reverse, seek, limit, Projection::Messages, fetch).await
}

async fn fetch_loro_history_frame_with<F, Fut>(
    reverse: bool,
    seek: Option<&(u64, Anchor)>,
    limit: usize,
    projection: Projection,
    mut fetch: F,
) -> Result<Frame, Error>
where
    F: FnMut(NextLoroHistoryRequest) -> Fut,
    Fut: std::future::Future<Output = lody_ports::PortResult<NextLoroHistoryWindow>>,
{
    if limit == 0 {
        return Err(Error::InvalidRequest);
    }
    let bounded = loro_seek(seek)?;
    let has_boundary = bounded.is_some();
    let mut known_rev = bounded.map(|(rev, _)| rev);
    let mut target_end = if reverse {
        bounded.map(|(_, idx)| idx)
    } else {
        None
    };
    let fixed_start = if reverse {
        None
    } else {
        bounded.map(|(_, idx)| idx)
    };
    let mut req_limit = (limit as u64).min(MAX_NEXT_LORO_WINDOW_ROWS);

    loop {
        let req = NextLoroHistoryRequest {
            start: fixed_start,
            end: target_end,
            limit: req_limit,
            expected_room_tx_id: known_rev,
        };
        match fetch(req).await {
            Ok(window) => {
                known_rev = Some(window.room_tx_id);
                let expected_end = target_end.unwrap_or(window.len);
                // List slices always run forward from `window.start`. Narrow reverse
                // reads when truncated before `expected_end` so newest rows are not skipped.
                if reverse && window.truncated && window.end < expected_end {
                    if req_limit > 1 {
                        target_end = Some(expected_end);
                        req_limit = (req_limit / 2).max(1);
                        continue;
                    }
                    let idx = expected_end.checked_sub(1).ok_or(Error::Stale)?;
                    return Ok(loro_unavailable_frame(
                        idx,
                        window.len,
                        window.room_tx_id,
                        true,
                        has_boundary,
                    ));
                }
                if !reverse && window.truncated && window.rows.is_empty() {
                    if req_limit > 1 {
                        req_limit = (req_limit / 2).max(1);
                        continue;
                    }
                    let idx = fixed_start.unwrap_or(window.start);
                    return Ok(loro_unavailable_frame(
                        idx,
                        window.len,
                        window.room_tx_id,
                        false,
                        has_boundary,
                    ));
                }
                return loro_frame_with_projection(&window, reverse, seek, projection);
            }
            Err(e) if is_loro_budget_exceeded(&e) => {
                if req_limit > 1 {
                    req_limit = (req_limit / 2).max(1);
                    continue;
                }
                let probe = fetch(NextLoroHistoryRequest {
                    start: Some(0),
                    end: Some(0),
                    limit: 1,
                    expected_room_tx_id: known_rev,
                })
                .await
                .map_err(|pe| loro_page_error(known_rev.is_some(), pe))?;
                let idx = if reverse {
                    target_end
                        .unwrap_or(probe.len)
                        .checked_sub(1)
                        .ok_or(Error::Stale)?
                } else {
                    fixed_start.ok_or(Error::Stale)?
                };
                if idx >= probe.len {
                    return Err(Error::Stale);
                }
                return Ok(loro_unavailable_frame(
                    idx,
                    probe.len,
                    probe.room_tx_id,
                    reverse,
                    has_boundary,
                ));
            }
            Err(e) => return Err(loro_page_error(known_rev.is_some(), e)),
        }
    }
}

fn history_page_error(has_boundary: bool, e: PortError) -> Error {
    if has_boundary && e.kind == PortErrorKind::Unavailable && e.message == "next_roost_catching_up"
    {
        Error::CatchingUp
    } else {
        port(e)
    }
}

fn history_boundary(seek: Option<&(u64, Anchor)>, reverse: bool) -> Result<Option<String>, Error> {
    match seek {
        Some((
            _,
            Anchor::History {
                key,
                include_sibling,
            },
        )) => Ok(Some(if *include_sibling {
            inclusive(key, reverse)?
        } else {
            key.clone()
        })),
        None => Ok(None),
        _ => Err(Error::Stale),
    }
}

#[cfg(feature = "connected")]
pub(super) fn history(
    raw: NextRoostPage,
    reverse: bool,
    seek: Option<&(u64, Anchor)>,
) -> Result<Frame, Error> {
    history_with_projection(raw, reverse, seek, Projection::Messages)
}

pub(super) fn history_with_projection(
    raw: NextRoostPage,
    reverse: bool,
    seek: Option<&(u64, Anchor)>,
    projection: Projection,
) -> Result<Frame, Error> {
    if seek.is_some_and(|(v, _)| *v != raw.revision) {
        return Err(Error::Stale);
    }
    let sibling = matches!(
        seek,
        Some((
            _,
            Anchor::History {
                include_sibling: true,
                ..
            }
        ))
    );
    if sibling
        && raw.entries.first().map(|row| &row.key)
            != seek.and_then(|(_, a)| match a {
                Anchor::History { key, .. } => Some(key),
                _ => None,
            })
    {
        return Err(Error::Stale);
    }
    let has_near = seek.is_some();
    let mut rows = Vec::new();
    // The shared projection may already have split one compact physical
    // turn into a user and assistant. Group those before applying the
    // boundary, including when the byte budget cuts between the two.
    for (position, group) in raw.entries.chunk_by(|a, b| a.key == b.key).enumerate() {
        let Some(primary) = group.first() else {
            continue;
        };
        let messages: Vec<_> = group
            .iter()
            .flat_map(|entry| {
                let Some(value) = entry.entry.as_ref() else {
                    return vec![Message {
                        id: TurnId(format!("unavailable:{}", entry.key)),
                        body: String::new(),
                        version: Revision(raw.revision as u32),
                        detail: Some(RowDetail::Unavailable {}),
                    }];
                };
                let mut logical = match projection {
                    Projection::Messages => message::project(value),
                    Projection::Turns => project_turns(value),
                };
                if reverse {
                    logical.reverse();
                }
                logical
            })
            .collect();
        let pair = messages.len() == 2;
        let skip = sibling && position == 0;
        if skip && !pair {
            return Err(Error::Stale);
        }
        for (i, message) in messages.into_iter().enumerate().skip(usize::from(skip)) {
            let edge = |older: bool| Anchor::History {
                key: primary.key.clone(),
                include_sibling: pair && (older == reverse) == (i == 0),
            };
            rows.push(Row {
                message,
                before: Some(edge(true)),
                after: Some(edge(false)),
                loro_idx: None,
                roost_key: Some(primary.key.clone()),
            });
        }
    }
    if !has_near && let Some(first) = rows.first_mut() {
        if reverse {
            first.after = None;
        } else {
            first.before = None;
        }
    }
    let mut continuation = if raw.more {
        Some(Anchor::History {
            key: raw.continuation.ok_or(Error::Gap)?,
            include_sibling: false,
        })
    } else {
        None
    };
    if let Some(last) = rows.last_mut() {
        if reverse {
            last.before = continuation.take();
        } else {
            last.after = continuation.take();
        }
    }
    Ok(Frame {
        revision: raw.revision,
        rows,
        partial: raw.partial,
        continuation,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_client::desktop_workspace::NextPrimary;
    use serde_json::json;

    const K0: &str = "00000000000000000000000000000008";
    const K1: &str = "00000000000000000000000000000010";
    pub(super) struct Allow;
    impl Authority for Allow {
        fn check(&self, _: &Query) -> Access {
            Access::Allowed(ScopeId(1))
        }
    }

    fn query(sid: &str) -> Query {
        Query::History {
            workspace_id: WorkspaceId("lw_test".into()),
            session_id: SessionId(sid.into()),
            projection: Projection::Messages,
        }
    }

    fn sample(body: &str) -> Vec<NextPrimary> {
        vec![
            NextPrimary {
                key: K0.into(),
                entry: Some(json!({"id":"u0","role":"user","items":[{"type":"text","text":body}]})),
            },
            NextPrimary {
                key: K1.into(),
                entry: Some(json!({"id":"u1","role":"user","items":[{"type":"text","text":body}]})),
            },
            NextPrimary {
                key: K1.into(),
                entry: Some(
                    json!({"id":"a1","userTurnId":"u1","role":"assistant","items":[{"type":"text","text":body}]}),
                ),
            },
        ]
    }

    fn raw_slice(
        entries: &[NextPrimary],
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
        rev: u64,
    ) -> NextRoostPage {
        let matched: Vec<_> = if reverse {
            entries
                .iter()
                .rev()
                .filter(|e| boundary.is_none_or(|b| e.key.as_str() < b))
                .cloned()
                .collect()
        } else {
            entries
                .iter()
                .filter(|e| boundary.is_none_or(|b| e.key.as_str() > b))
                .cloned()
                .collect()
        };
        let (mut taken, mut keys, mut last) = (Vec::new(), 0usize, None);
        for item in &matched {
            if last != Some(item.key.as_str()) {
                if keys >= limit {
                    break;
                }
                keys += 1;
                last = Some(item.key.as_str());
            }
            taken.push(item.clone());
        }
        let more = taken.len() < matched.len();
        let continuation = more.then(|| taken.last().map(|e| e.key.clone())).flatten();
        NextRoostPage {
            scanned: taken.len(),
            entries: taken,
            more,
            continuation,
            partial: false,
            revision: rev,
        }
    }

    fn fetch(
        cursors: &Arc<Mutex<Cursors>>,
        entries: &[NextPrimary],
        q: &Query,
        window: Window,
        rev: u64,
    ) -> Result<Page, Error> {
        let seek = cursors.lock().seek(q, &window.at)?;
        let reverse = !matches!(window.at, Position::After(_));
        let boundary = history_boundary(seek.as_ref(), reverse)?;
        let raw = raw_slice(
            entries,
            reverse,
            boundary.as_deref(),
            usize::from(window.rows),
            rev,
        );
        let frame = history_with_projection(raw, reverse, seek.as_ref(), Projection::Messages)?;
        let src = Source {
            frame: Arc::new(Mutex::new(Some(frame))),
            cursors: Arc::clone(cursors),
        };
        let req = PageRequest {
            query: q.clone(),
            window,
        };
        Ok(
            lody_app_service::read(&Allow, &src, super::super::CAPS, 1, &req)?
                .result
                .page,
        )
    }

    fn ids(page: &Page) -> Vec<&str> {
        page.items.iter().map(|m| m.id.0.as_str()).collect()
    }

    #[test]
    fn an_unconfirmed_edit_preserves_paging_without_exposing_old_text() -> Result<(), Error> {
        let mut entries = sample("healthy");
        entries.truncate(2);
        entries.last_mut().ok_or(Error::Gap)?.entry = None;
        let cursors = Arc::new(Mutex::new(Cursors::default()));
        let q = query("s1");
        let read = |at| {
            fetch(
                &cursors,
                &entries,
                &q,
                Window {
                    at,
                    rows: 1,
                    bytes: MESSAGE_BYTES,
                },
                5,
            )
        };
        let page = read(Position::Tail)?;
        let row = page.items.first().ok_or(Error::Gap)?;
        assert_eq!(row.detail, Some(RowDetail::Unavailable {}));
        assert!(row.body.is_empty());
        let previous = read(Position::Before(
            page.info.before.clone().ok_or(Error::Gap)?,
        ))?;
        assert_eq!(ids(&previous), vec!["u0"]);
        assert_eq!(
            read(Position::After(previous.info.after.ok_or(Error::Gap)?))?.items,
            page.items
        );
        Ok(())
    }

    #[test]
    fn same_key_pair_pages_and_truncates_and_rejects_bad_cursors() -> Result<(), Error> {
        let entries = sample(&"x".repeat(48));
        let cursors = Arc::new(Mutex::new(Cursors::default()));
        let (q, other) = (query("s1"), query("s2"));
        let w = |at, rows, bytes| Window { at, rows, bytes };

        // Backward limit=1 splits same-key user + assistant without skipping or duplicating.
        let p_a1 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Tail, 1, MESSAGE_BYTES),
            5,
        )?;
        let b1 = p_a1.info.before.clone().ok_or(Error::Gap)?;
        assert_eq!((ids(&p_a1), p_a1.info.after.as_deref()), (vec!["a1"], None));
        let p_u1 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Before(b1.clone()), 1, MESSAGE_BYTES),
            5,
        )?;
        let b2 = p_u1.info.before.clone().ok_or(Error::Gap)?;
        assert_eq!(ids(&p_u1), vec!["u1"]);
        let p_u0 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Before(b2), 1, MESSAGE_BYTES),
            5,
        )?;
        let a0 = p_u0.info.after.clone().ok_or(Error::Gap)?;
        assert_eq!(
            (ids(&p_u0), p_u0.info.before.as_deref()),
            (vec!["u0"], None)
        );

        // Forward limit=1 walks back through the same-key pair in display order.
        let f_u1 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::After(a0), 1, MESSAGE_BYTES),
            5,
        )?;
        let a1 = f_u1.info.after.clone().ok_or(Error::Gap)?;
        assert_eq!(ids(&f_u1), vec!["u1"]);
        let f_a1 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::After(a1), 1, MESSAGE_BYTES),
            5,
        )?;
        assert_eq!((ids(&f_a1), f_a1.info.after.as_deref()), (vec!["a1"], None));

        // Byte truncation splits the same-key pair cleanly with identical rows/bytes.
        let one_row = Reply {
            id: u32::MAX,
            result: Snapshot {
                scope_id: ScopeId(1),
                push: None,
                page: p_u1,
            },
        };
        let budget = encoded_len(&one_row, MESSAGE_BYTES)? + 16;
        let t1 = fetch(&cursors, &entries, &q, w(Position::Tail, 4, budget), 5)?;
        let tb1 = t1.info.before.clone().ok_or(Error::Gap)?;
        assert_eq!(ids(&t1), vec!["a1"]);
        let t2 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Before(tb1), 4, budget),
            5,
        )?;
        let tb2 = t2.info.before.clone().ok_or(Error::Gap)?;
        assert_eq!(ids(&t2), vec!["u1"]);
        let t3 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Before(tb2), 4, budget),
            5,
        )?;
        assert_eq!((ids(&t3), t3.info.before.as_deref()), (vec!["u0"], None));

        // Cross-query, wrong-direction, stale-revision, and unknown tokens are rejected.
        assert_eq!(
            fetch(
                &cursors,
                &entries,
                &other,
                w(Position::Before(b1.clone()), 1, MESSAGE_BYTES),
                5
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            fetch(
                &cursors,
                &entries,
                &q,
                w(Position::After(b1.clone()), 1, MESSAGE_BYTES),
                5
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            fetch(
                &cursors,
                &entries,
                &q,
                w(Position::Before(b1), 1, MESSAGE_BYTES),
                6
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            fetch(
                &cursors,
                &entries,
                &q,
                w(Position::Before("bogus".into()), 1, MESSAGE_BYTES),
                5
            ),
            Err(Error::Stale)
        );
        Ok(())
    }

    #[test]
    fn empty_page_continuation_is_preserved_in_frame_snapshot() -> Result<(), Error> {
        let cursors = Arc::new(Mutex::new(Cursors::default()));
        let q = query("s1");
        let anchor = Anchor::History {
            key: K0.to_owned(),
            include_sibling: false,
        };
        for (at, expect_before) in [
            (Position::Tail, true),
            (Position::After("resume".into()), false),
        ] {
            let src = Source {
                frame: Arc::new(Mutex::new(Some(Frame {
                    revision: 7,
                    rows: Vec::new(),
                    partial: true,
                    continuation: Some(anchor.clone()),
                }))),
                cursors: Arc::clone(&cursors),
            };
            let req = PageRequest {
                query: q.clone(),
                window: Window {
                    at,
                    rows: 10,
                    bytes: MESSAGE_BYTES,
                },
            };
            let page = lody_app_service::read(&Allow, &src, super::super::CAPS, 1, &req)?
                .result
                .page;
            assert!(page.items.is_empty());
            assert_eq!(page.info.coverage, Coverage::Partial);
            if expect_before {
                assert!(page.info.before.is_some());
                assert!(page.info.after.is_none());
            } else {
                assert!(page.info.after.is_some());
                assert!(page.info.before.is_none());
            }
        }
        Ok(())
    }

    #[test]
    fn badge_revision_is_monotonic_and_suppresses_unchanged_counts() {
        assert_eq!(next_badge_revision(None, (0, 0)), (1, (0, 0)));
        // Initial revision is fixed at 1, independent of Meta cut.
        let initial = next_badge_revision(None, (1, 0));
        assert_eq!(initial, (1, (1, 0)));

        // Unrelated Meta edits leaving counts unchanged keep the revision stable across views.
        let unchanged = next_badge_revision(Some(initial), (1, 0));
        assert_eq!(unchanged, (1, (1, 0)));

        // Count changes bump strictly monotonically and never regress on revert.
        let bumped = next_badge_revision(Some(unchanged), (2, 0));
        assert_eq!(bumped, (2, (2, 0)));
        let reverted = next_badge_revision(Some(bumped), (1, 0));
        assert_eq!(reverted, (3, (1, 0)));
        assert_eq!(
            next_badge_revision(Some((u32::MAX, (0, 0))), (0, 1)),
            (1, (0, 1))
        );

        let frame = badge_frame(reverted.0, reverted.1.0, reverted.1.1);
        assert_eq!(frame.revision, 3);
        assert!(!frame.partial);
        assert!(frame.continuation.is_none());
        assert_eq!(frame.rows.len(), 1);
        let row = &frame.rows[0];
        assert_eq!(row.message.id, TurnId(BADGE_ROW_ID.to_owned()));
        assert_eq!(row.message.version, Revision(3));
        assert!(row.message.body.is_empty());
        assert_eq!(
            row.message.detail,
            Some(RowDetail::Badge {
                unread: 1,
                waiting: 0
            })
        );
        assert!(row.before.is_none());
        assert!(row.after.is_none());
    }

    #[test]
    fn history_page_error_maps_catching_up_only_for_bounded_unavailable() {
        let catching_up = || PortError::new(PortErrorKind::Unavailable, "next_roost_catching_up");
        assert_eq!(history_page_error(true, catching_up()), Error::CatchingUp);
        assert_eq!(history_page_error(false, catching_up()), Error::Busy);
        assert_eq!(
            history_page_error(
                true,
                PortError::new(PortErrorKind::Unavailable, "next_roost_index_busy"),
            ),
            Error::Busy
        );
        assert_eq!(
            history_page_error(
                true,
                PortError::new(PortErrorKind::Conflict, "next_roost_catching_up"),
            ),
            Error::Busy
        );
        assert_eq!(
            history_page_error(
                true,
                PortError::new(PortErrorKind::Forbidden, "next_roost_catching_up"),
            ),
            Error::Unauthorized
        );
        assert_eq!(
            history_page_error(
                true,
                PortError::new(PortErrorKind::InvalidInput, "next_roost_catching_up"),
            ),
            Error::InvalidRequest
        );
    }

    #[test]
    fn cancelled_sync_preserves_existing_shared_catalog_state() {
        let mut catalog = list::Catalog::default();
        let make_row = |id: &str, title: &str, unread: bool| {
            let mut m = serde_json::Map::new();
            m.insert("userId".into(), serde_json::json!("local:owner"));
            m.insert("machineId".into(), serde_json::json!("m-1"));
            m.insert("historyBackend".into(), serde_json::json!("roost"));
            m.insert("title".into(), serde_json::json!(title));
            m.insert("createdAt".into(), serde_json::json!(100));
            m.insert(
                "lastMessageAt".into(),
                serde_json::json!(if unread { 200 } else { 100 }),
            );
            m.insert("lastReadAt".into(), serde_json::json!(100));
            if unread {
                m.insert("unreadMessageAt".into(), serde_json::json!(200));
            }
            (id.to_owned(), list::ProjectedRow::from_meta(id, &m))
        };

        let live = CancellationToken::new();
        let changed = apply_sync(
            &mut catalog,
            true,
            1,
            vec![make_row("s-old", "Old", true)],
            &live,
        )
        .expect("initial snapshot");
        assert_eq!(changed, 1);
        assert_eq!(catalog.through, Some(1));
        assert_eq!(catalog.badge(), (1, 0));
        assert_eq!(catalog.len(), 1);

        // A cancelled full rebuild or delta must return Closed without corrupting the shared catalog.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert_eq!(
            apply_sync(
                &mut catalog,
                true,
                2,
                vec![make_row("s-new", "New", false)],
                &cancelled,
            ),
            Err(Error::Closed)
        );
        assert_eq!(catalog.through, Some(1));
        assert_eq!(catalog.badge(), (1, 0));
        assert_eq!(catalog.len(), 1);

        assert_eq!(
            apply_sync(
                &mut catalog,
                false,
                2,
                vec![("s-old".to_owned(), None)],
                &cancelled,
            ),
            Err(Error::Closed)
        );
        assert_eq!(catalog.through, Some(1));
        assert_eq!(catalog.badge(), (1, 0));
        assert_eq!(catalog.len(), 1);

        // An uncancelled rebuild cleanly replaces the snapshot.
        let replaced = apply_sync(
            &mut catalog,
            true,
            2,
            vec![make_row("s-new", "New", false)],
            &live,
        )
        .expect("uncancelled rebuild");
        assert_eq!(replaced, 1);
        assert_eq!(catalog.through, Some(2));
        assert_eq!(catalog.badge(), (0, 0));
        assert_eq!(catalog.len(), 1);
    }

    #[test]
    fn rebuild_catalog_streaming_matches_batch_and_is_atomic_on_cancel_or_error() {
        let meta = |title: &str, status: &str, parent: Option<&str>, unread: bool| {
            let mut m = serde_json::Map::new();
            m.insert("machineId".into(), serde_json::json!("m-1"));
            m.insert("title".into(), serde_json::json!(title));
            m.insert("status".into(), serde_json::json!({ "type": status }));
            m.insert("isArchived".into(), serde_json::json!(false));
            m.insert("createdAt".into(), serde_json::json!(100));
            m.insert("lastMessageAt".into(), serde_json::json!(200));
            m.insert(
                "lastReadAt".into(),
                serde_json::json!(if unread { 100 } else { 200 }),
            );
            if unread {
                m.insert("unreadMessageAt".into(), serde_json::json!(200));
            }
            if let Some(pid) = parent {
                m.insert("parentSessionId".into(), serde_json::json!(pid));
            }
            m
        };
        let rows = [
            (
                "c-1",
                Some(meta("Child", "waiting_permission", Some("s-1"), false)),
            ),
            ("s-1", Some(meta("Parent", "idle", None, true))),
            ("s-2", Some(meta("Second", "idle", None, false))),
            ("s-skip", None),
        ];

        let mut expected = list::Catalog::default();
        let batch: Vec<_> = rows
            .iter()
            .filter_map(|(id, m)| {
                m.as_ref()
                    .and_then(|obj| list::ProjectedRow::from_meta(id, obj))
                    .map(|r| ((*id).to_owned(), Some(r)))
            })
            .collect();
        let exp_changed = expected.advance_with_children(9, batch);

        let live = CancellationToken::new();
        let mut streamed = list::Catalog::default();
        let (visited, changed) = rebuild_catalog_streaming(&mut streamed, &live, |apply| {
            for (id, m) in &rows {
                let proj = m
                    .as_ref()
                    .and_then(|obj| list::ProjectedRow::from_meta(id, obj));
                apply(id, proj)?;
            }
            Ok(9)
        })
        .expect("streaming rebuild");
        assert_eq!((visited, changed), (rows.len(), exp_changed));
        assert_eq!(streamed.through, Some(9));
        assert_eq!(streamed.len(), expected.len());
        assert_eq!(streamed.badge(), expected.badge());
        assert_eq!(streamed.badge(), (0, 1));
        assert_eq!(
            streamed.children_page("s-1", None, 10),
            expected.children_page("s-1", None, 10)
        );
        assert_eq!(streamed.children_page("s-1", None, 10).expect("kids").0, 9);
        let (view, examined) = streamed
            .select(
                SessionFilter::default(),
                SessionSort::Updated,
                SessionGroup::None,
            )
            .expect("default view");
        assert_eq!((view.revision, examined, view.rows.len()), (9, 0, 2));

        // Cancel mid-visit leaves the previous snapshot untouched.
        let mid_cancel = CancellationToken::new();
        assert_eq!(
            rebuild_catalog_streaming(&mut streamed, &mid_cancel, |apply| {
                apply(
                    "s-other",
                    list::ProjectedRow::from_meta("s-other", &meta("Other", "idle", None, true)),
                )?;
                mid_cancel.cancel();
                apply("s-never", None)?;
                Ok(10)
            }),
            Err(Error::Closed)
        );
        assert_eq!(streamed.through, Some(9));
        assert_eq!(streamed.len(), 2);
        assert_eq!(streamed.badge(), (0, 1));

        // Error mid-visit also leaves the previous snapshot untouched.
        assert_eq!(
            rebuild_catalog_streaming(&mut streamed, &live, |apply| {
                apply(
                    "s-other",
                    list::ProjectedRow::from_meta("s-other", &meta("Other", "idle", None, true)),
                )?;
                Err(Error::Busy)
            }),
            Err(Error::Busy)
        );
        assert_eq!(streamed.through, Some(9));
        assert_eq!(streamed.len(), 2);
        assert_eq!(streamed.badge(), (0, 1));
    }

    #[test]
    fn reader_group_revokes_once_rejects_late_joiners_and_prunes_closed_members() {
        let group: ReaderGroup<u8> = ReaderGroup::default();
        let h1 = Arc::new(1u8);
        let h2 = Arc::new(2u8);
        let h3 = Arc::new(3u8);
        let ephemeral = Arc::new(4u8);

        assert!(group.is_active());
        assert!(group.register(&h1));
        assert!(group.register(&h2));
        assert!(group.register(&ephemeral));
        drop(ephemeral);

        // Unregistering one closed window prunes dead entries and never retires the group.
        group.unregister(&h1);
        assert!(group.is_active());
        assert!(group.register(&h1));
        assert!(group.register(&h1));

        // Revocation detaches the entire group once and permanently blocks new admissions.
        let revoked = group.revoke();
        assert_eq!(revoked.len(), 2);
        assert!(!group.is_active());
        assert!(!group.register(&h3));
        assert!(group.revoke().is_empty());
    }

    fn loro_msg(id: &str, role: &str, text: &str) -> serde_json::Value {
        json!({"id":id,"role":role,"items":[{"type":"text","text":text}]})
    }

    #[tokio::test]
    async fn loro_history_pages_bidirectionally_skips_non_messages_and_enforces_stale()
    -> Result<(), Error> {
        let rows = vec![
            loro_msg("u0", "user", "first"),
            json!({"id":"c0","userPrompt":"legacy","assistantBlocks":[{"kind":"text","text":"x"}]}),
            json!({"id":"x0","role":"tool","items":[]}),
            loro_msg("a0", "assistant", "reply"),
            json!({"id":"s0","role":"system","items":[
                {"type":"text","text":"internal only"},
                {"type":"system_notice","text":"note"}
            ]}),
        ];
        let room_tx_id = 42u64;
        let cursors = Arc::new(Mutex::new(Cursors::default()));
        let q = query("loro-1");
        let read = |at: Position, limit: u16, rev: u64| {
            let cursors = Arc::clone(&cursors);
            let rows = rows.clone();
            let q = q.clone();
            async move {
                let seek = cursors.lock().seek(&q, &at)?;
                let reverse = !matches!(at, Position::After(_));
                let frame =
                    fetch_loro_history_frame(reverse, seek.as_ref(), usize::from(limit), |req| {
                        let rows = rows.clone();
                        async move {
                            if req
                                .expected_room_tx_id
                                .is_some_and(|expected| expected != rev)
                            {
                                return Err(PortError::new(
                                    PortErrorKind::Conflict,
                                    "next_loro_history_revision_changed",
                                ));
                            }
                            let len = rows.len() as u64;
                            let (start, end) = match (req.start, req.end) {
                                (None, None) => (len.saturating_sub(req.limit), len),
                                (None, Some(e)) => (e.saturating_sub(req.limit), e),
                                (Some(s), None) => (s, s.saturating_add(req.limit).min(len)),
                                (Some(s), Some(e)) => (s, e),
                            };
                            Ok(NextLoroHistoryWindow {
                                len,
                                start,
                                end,
                                room_tx_id: rev,
                                rows: rows[start as usize..end as usize].to_vec(),
                                truncated: false,
                            })
                        }
                    })
                    .await?;
                let src = Source {
                    frame: Arc::new(Mutex::new(Some(frame))),
                    cursors,
                };
                let req = PageRequest {
                    query: q,
                    window: Window {
                        at,
                        rows: limit,
                        bytes: MESSAGE_BYTES,
                    },
                };
                Ok(
                    lody_app_service::read(&Allow, &src, super::super::CAPS, 1, &req)?
                        .result
                        .page,
                )
            }
        };

        // LocalRead returns a backward scan in chronological order.
        let tail = read(Position::Tail, 2, room_tx_id).await?;
        assert_eq!(ids(&tail), vec!["a0", "s0"]);
        assert_eq!(tail.items[1].body, "note");
        assert!(tail.info.after.is_none());
        let b1 = tail.info.before.clone().ok_or(Error::Gap)?;

        // Empty page over non-message rows preserves a progressing backward continuation.
        let empty = read(Position::Before(b1.clone()), 2, room_tx_id).await?;
        assert!(empty.items.is_empty());
        assert_eq!(empty.info.coverage, Coverage::Partial);
        let b2 = empty.info.before.clone().ok_or(Error::Gap)?;

        let oldest = read(Position::Before(b2), 2, room_tx_id).await?;
        assert_eq!(ids(&oldest), vec!["u0"]);
        assert!(oldest.info.before.is_none());
        let a0 = oldest.info.after.clone().ok_or(Error::Gap)?;

        // Forward paging walks back through the empty window to assistant + system.
        let fwd_empty = read(Position::After(a0), 2, room_tx_id).await?;
        assert!(fwd_empty.items.is_empty());
        assert_eq!(fwd_empty.info.coverage, Coverage::Partial);
        let a1 = fwd_empty.info.after.clone().ok_or(Error::Gap)?;

        let fwd_end = read(Position::After(a1), 2, room_tx_id).await?;
        assert_eq!(fwd_end.items, tail.items);
        assert!(fwd_end.info.after.is_none());

        // Revision change invalidates Loro cursor; Roost/list anchors reject Loro and vice versa.
        assert_eq!(
            read(Position::Before(b1.clone()), 2, room_tx_id + 1).await,
            Err(Error::Stale)
        );
        assert_eq!(
            history_boundary(Some(&(room_tx_id, Anchor::Loro(2))), true),
            Err(Error::Stale)
        );
        assert_eq!(
            loro_seek(Some(&(
                room_tx_id,
                Anchor::History {
                    key: K0.to_owned(),
                    include_sibling: false,
                }
            ))),
            Err(Error::Stale)
        );
        Ok(())
    }

    #[tokio::test]
    async fn loro_history_narrows_reverse_truncation_and_marks_oversized_row_unavailable()
    -> Result<(), Error> {
        let mut requested = Vec::new();
        let frame = fetch_loro_history_frame(true, None, 100, |req| {
            requested.push((req.start, req.end, req.limit, req.expected_room_tx_id));
            async move {
                assert!(req.limit <= MAX_NEXT_LORO_WINDOW_ROWS);
                if req.limit > 2 {
                    Ok(NextLoroHistoryWindow {
                        len: 10,
                        start: 0,
                        end: 3,
                        room_tx_id: 9,
                        rows: vec![
                            loro_msg("m0", "user", "a"),
                            loro_msg("m1", "user", "b"),
                            loro_msg("m2", "user", "c"),
                        ],
                        truncated: true,
                    })
                } else {
                    let end = req.end.unwrap_or(10);
                    Ok(NextLoroHistoryWindow {
                        len: 10,
                        start: end - 2,
                        end,
                        room_tx_id: 9,
                        rows: vec![
                            loro_msg("m8", "user", "h"),
                            loro_msg("m9", "assistant", "i"),
                        ],
                        truncated: false,
                    })
                }
            }
        })
        .await?;
        // First request clamped to 64; narrowed reverse retries keep end=10 and room_tx_id=9.
        assert_eq!(requested[0], (None, None, MAX_NEXT_LORO_WINDOW_ROWS, None));
        assert_eq!(
            requested.last().copied(),
            Some((None, Some(10), 2, Some(9)))
        );
        assert_eq!(
            frame
                .rows
                .iter()
                .map(|r| r.message.id.0.as_str())
                .collect::<Vec<_>>(),
            vec!["m9", "m8"]
        );
        assert_eq!(frame.rows[1].before, Some(Anchor::Loro(8)));
        assert!(frame.rows[0].after.is_none());

        // Oversized single row narrows to limit=1, probes (len, room_tx_id), emits Unavailable.
        let mut oversized_calls = Vec::new();
        let seek = (9u64, Anchor::Loro(4));
        let unavailable = fetch_loro_history_frame(true, Some(&seek), 4, |req| {
            oversized_calls.push((req.start, req.end, req.limit));
            async move {
                if req.start == Some(0) && req.end == Some(0) {
                    return Ok(NextLoroHistoryWindow {
                        len: 5,
                        start: 0,
                        end: 0,
                        room_tx_id: 9,
                        rows: Vec::new(),
                        truncated: false,
                    });
                }
                Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "next_loro_history_budget_exceeded",
                ))
            }
        })
        .await?;
        assert_eq!(oversized_calls.last().copied(), Some((Some(0), Some(0), 1)));
        assert_eq!(unavailable.rows.len(), 1);
        assert_eq!(
            unavailable.rows[0].message.detail,
            Some(RowDetail::Unavailable {})
        );
        assert_eq!(unavailable.rows[0].before, Some(Anchor::Loro(3)));
        assert_eq!(unavailable.rows[0].after, Some(Anchor::Loro(4)));
        Ok(())
    }

    #[tokio::test]
    async fn history_backend_guard_rejects_switch_before_and_after_read_including_errors() {
        let empty = || Frame {
            revision: 1,
            rows: Vec::new(),
            partial: false,
            continuation: None,
        };

        // Pre-read switch refuses to touch the wrong backend.
        let mut called = false;
        let err = read_history_with_backend_guard(
            Some(HistoryBackend::Loro),
            || Ok(HistoryBackend::Roost),
            |_| async {
                called = true;
                Ok(empty())
            },
        )
        .await;
        assert_eq!(err.err(), Some(Error::Stale));
        assert!(!called);

        // Mid-read switch turns both Ok and Err from the old backend into Stale.
        for read_err in [None, Some(Error::Busy), Some(Error::CatchingUp)] {
            let mut checks = [Ok(HistoryBackend::Loro), Ok(HistoryBackend::Roost)].into_iter();
            let res = read_history_with_backend_guard(
                Some(HistoryBackend::Loro),
                || checks.next().unwrap_or(Err(Error::InvalidRequest)),
                |backend| async move {
                    assert_eq!(backend, HistoryBackend::Loro);
                    match read_err {
                        Some(e) => Err(e),
                        None => Ok(empty()),
                    }
                },
            )
            .await;
            assert_eq!(res.err(), Some(Error::Stale));
        }

        // Mid-read revocation overrides the backend's error instead of leaking Busy.
        let mut checks = [Ok(HistoryBackend::Loro), Err(Error::Unauthorized)].into_iter();
        let revoked = read_history_with_backend_guard(
            None,
            || checks.next().unwrap_or(Err(Error::InvalidRequest)),
            |_| async { Err(Error::Busy) },
        )
        .await;
        assert_eq!(revoked.err(), Some(Error::Unauthorized));

        // Stable backend preserves the original backend error.
        let unchanged = read_history_with_backend_guard(
            Some(HistoryBackend::Roost),
            || Ok(HistoryBackend::Roost),
            |_| async { Err(Error::CatchingUp) },
        )
        .await;
        assert_eq!(unchanged.err(), Some(Error::CatchingUp));
    }

    #[tokio::test]
    async fn initial_loro_tail_narrowing_maps_known_revision_conflict_to_stale() {
        let mut calls = 0usize;
        let err = fetch_loro_history_frame(true, None, 100, |req| {
            calls += 1;
            let n = calls;
            async move {
                if n == 1 {
                    assert_eq!(req.expected_room_tx_id, None);
                    Ok(NextLoroHistoryWindow {
                        len: 10,
                        start: 0,
                        end: 3,
                        room_tx_id: 7,
                        rows: vec![
                            loro_msg("m0", "user", "a"),
                            loro_msg("m1", "user", "b"),
                            loro_msg("m2", "user", "c"),
                        ],
                        truncated: true,
                    })
                } else {
                    assert_eq!(req.expected_room_tx_id, Some(7));
                    Err(PortError::new(
                        PortErrorKind::Conflict,
                        "next_loro_history_revision_changed",
                    ))
                }
            }
        })
        .await;
        assert_eq!(calls, 2);
        assert_eq!(err.err(), Some(Error::Stale));

        // Same when Conflict arrives on the single-row probe after `known_rev` is pinned.
        let mut probe_calls = 0usize;
        let probe_err = fetch_loro_history_frame(true, None, 2, |req| {
            probe_calls += 1;
            let n = probe_calls;
            async move {
                match n {
                    1 => Ok(NextLoroHistoryWindow {
                        len: 10,
                        start: 0,
                        end: 1,
                        room_tx_id: 7,
                        rows: vec![loro_msg("m0", "user", "a")],
                        truncated: true,
                    }),
                    2 => {
                        assert_eq!(req.limit, 1);
                        assert_eq!(req.expected_room_tx_id, Some(7));
                        Err(PortError::new(
                            PortErrorKind::Unavailable,
                            "next_loro_history_budget_exceeded",
                        ))
                    }
                    _ => {
                        assert_eq!((req.start, req.end, req.limit), (Some(0), Some(0), 1));
                        assert_eq!(req.expected_room_tx_id, Some(7));
                        Err(PortError::new(
                            PortErrorKind::Conflict,
                            "next_loro_history_revision_changed",
                        ))
                    }
                }
            }
        })
        .await;
        assert_eq!(probe_calls, 3);
        assert_eq!(probe_err.err(), Some(Error::Stale));
    }

    #[test]
    fn loro_body_hints_record_only_delivered_truncated_rows_and_fail_closed() -> Result<(), Error> {
        let q = query("loro-body-1");
        let Query::History { ref session_id, .. } = q else {
            unreachable!();
        };
        let long_text = "x".repeat(40_000);
        let short_entry = loro_msg("s1", "assistant", "short");
        let long_entry = loro_msg("l1", "assistant", &long_text);
        let long_msg = project_loro_row(&long_entry).ok_or(Error::Stale)?;
        let long_ver = long_msg.version;
        let long_preview_len = long_msg.body.len() as u32;
        assert!(matches!(
            long_msg.detail,
            Some(RowDetail::Message {
                truncated: true,
                ..
            })
        ));

        let cursors = Arc::new(Mutex::new(Cursors::default()));
        let deliver_rows = |rows: Vec<serde_json::Value>, rev: u64, max_rows: u16, bytes: u32| {
            let win = NextLoroHistoryWindow {
                len: rows.len() as u64,
                start: 0,
                end: rows.len() as u64,
                room_tx_id: rev,
                rows,
                truncated: false,
            };
            let frame = loro_frame(&win, true, None)?;
            let src = Source {
                frame: Arc::new(Mutex::new(Some(frame))),
                cursors: Arc::clone(&cursors),
            };
            let req = PageRequest {
                query: q.clone(),
                window: Window {
                    at: Position::Tail,
                    rows: max_rows,
                    bytes,
                },
            };
            Ok::<_, Error>(
                lody_app_service::read(&Allow, &src, super::super::CAPS, 1, &req)?
                    .result
                    .page,
            )
        };
        let deliver =
            |rows: Vec<serde_json::Value>, rev: u64, bytes: u32| deliver_rows(rows, rev, 10, bytes);

        // Non-truncated user row is not cached; delivered assistant row and truncated row are.
        let short_user = loro_msg("u1", "user", "hi");
        let page = deliver(
            vec![short_user, short_entry.clone(), long_entry.clone()],
            10,
            MESSAGE_BYTES,
        )?;
        assert_eq!(page.items.len(), 3);
        let short_user_ver = page.items[0].version;
        let short_asst_ver = page.items[1].version;
        assert_eq!(
            cursors
                .lock()
                .seek_loro_body(session_id, "u1", short_user_ver),
            Err(Error::Stale)
        );
        assert_eq!(
            cursors
                .lock()
                .seek_loro_body(session_id, "s1", short_asst_ver),
            Ok((10, 1))
        );
        let (rev, idx, req) = seek_loro_body_request(&cursors.lock(), session_id, "l1", long_ver)?;
        assert_eq!(
            (rev, idx, req.start, req.end, req.limit),
            (10, 2, Some(2), Some(3), 1)
        );
        assert_eq!(req.expected_room_tx_id, Some(10));

        // Duplicate short assistant `(id, version)` at the same revision also poisons lookup.
        // Cap delivered rows to 1 so `validate_page` accepts the single delivered item while
        // `staged_loro` observes both duplicate rows in the same frame.
        deliver_rows(
            vec![short_entry.clone(), short_entry.clone()],
            10,
            1,
            MESSAGE_BYTES,
        )?;
        assert_eq!(
            cursors
                .lock()
                .seek_loro_body(session_id, "s1", short_asst_ver),
            Err(Error::Stale)
        );

        assert!(matches!(
            deliver(vec![short_entry.clone(), short_entry], 10, MESSAGE_BYTES),
            Err(Error::InvalidRequest)
        ));

        // Single-row extraction returns remainder and rejects drift/bounds/version mismatches.
        let one = NextLoroHistoryWindow {
            len: 2,
            start: 1,
            end: 2,
            room_tx_id: 10,
            rows: vec![long_entry.clone()],
            truncated: false,
        };
        let (tail_text, more) =
            extract_loro_body_chunk(&one, 10, 1, "l1", long_preview_len, long_ver)?;
        assert!(!more);
        assert_eq!(tail_text.len() + long_preview_len as usize, long_text.len());
        assert_eq!(
            extract_loro_body_chunk(&one, 11, 1, "l1", 0, long_ver),
            Err(Error::Stale)
        );
        assert_eq!(
            extract_loro_body_chunk(&one, 10, 1, "other", 0, long_ver),
            Err(Error::Stale)
        );
        assert_eq!(
            extract_loro_body_chunk(&one, 10, 1, "l1", 0, Revision(long_ver.0.wrapping_add(1))),
            Err(Error::Stale)
        );
        let oob = NextLoroHistoryWindow {
            len: 1,
            ..one.clone()
        };
        assert_eq!(
            extract_loro_body_chunk(&oob, 10, 1, "l1", 0, long_ver),
            Err(Error::Stale)
        );

        // Duplicate `(id, version)` at the same revision poisons lookup.
        deliver(
            vec![long_entry.clone(), long_entry.clone()],
            10,
            MESSAGE_BYTES,
        )?;
        assert_eq!(
            cursors.lock().seek_loro_body(session_id, "l1", long_ver),
            Err(Error::Stale)
        );

        // Stale older revision cannot overwrite; newer revision restores unique entry.
        deliver(vec![long_entry.clone()], 9, MESSAGE_BYTES)?;
        assert_eq!(
            cursors.lock().seek_loro_body(session_id, "l1", long_ver),
            Err(Error::Stale)
        );
        deliver(vec![long_entry.clone()], 11, MESSAGE_BYTES)?;
        assert_eq!(
            cursors.lock().seek_loro_body(session_id, "l1", long_ver),
            Ok((11, 0))
        );

        // Cross-page duplicate at same revision poisons again.
        cursors
            .lock()
            .upsert_loro_body(session_id, "l1".to_owned(), long_ver, 11, Some(3));
        assert_eq!(
            cursors.lock().seek_loro_body(session_id, "l1", long_ver),
            Err(Error::Stale)
        );

        // Bounded eviction at 256 entries and `clear()` drops all hints.
        for i in 0..=MAX_LORO_BODY_HINTS {
            cursors.lock().upsert_loro_body(
                session_id,
                format!("cap-{i}"),
                Revision(1),
                12,
                Some(i as u64),
            );
        }
        assert_eq!(cursors.lock().loro_bodies.len(), MAX_LORO_BODY_HINTS);
        assert_eq!(
            cursors
                .lock()
                .seek_loro_body(session_id, "cap-0", Revision(1)),
            Err(Error::Stale)
        );
        assert_eq!(
            cursors.lock().seek_loro_body(
                session_id,
                &format!("cap-{MAX_LORO_BODY_HINTS}"),
                Revision(1)
            ),
            Ok((12, MAX_LORO_BODY_HINTS as u64))
        );
        cursors.lock().clear();
        assert!(cursors.lock().loro_bodies.is_empty());

        // Missing/unknown history backend fails closed with Unauthorized (never falls back).
        let empty = serde_json::Map::new();
        assert_eq!(history_backend(&empty), Err(Error::Unauthorized));
        Ok(())
    }

    #[test]
    fn extract_loro_entry_enforces_revision_range_id_and_version() -> Result<(), Error> {
        let entry = loro_msg("m-7", "assistant", "hello");
        let projected = project_loro_row(&entry).ok_or(Error::Stale)?;
        let win = |room_tx_id: u64, start: u64, end: u64, len: u64, rows| NextLoroHistoryWindow {
            len,
            start,
            end,
            room_tx_id,
            rows,
            truncated: false,
        };
        let ok = extract_loro_entry(
            &win(9, 3, 4, 10, vec![entry.clone()]),
            9,
            3,
            "m-7",
            projected.version,
        )?;
        assert_eq!(ok, entry);
        assert_eq!(
            extract_loro_entry(
                &win(8, 3, 4, 10, vec![entry.clone()]),
                9,
                3,
                "m-7",
                projected.version
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            extract_loro_entry(
                &win(9, 2, 4, 10, vec![entry.clone()]),
                9,
                3,
                "m-7",
                projected.version
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            extract_loro_entry(
                &win(9, 3, 4, 10, vec![entry.clone()]),
                9,
                3,
                "other",
                projected.version
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            extract_loro_entry(
                &win(9, 3, 4, 10, vec![entry]),
                9,
                3,
                "m-7",
                Revision(projected.version.0.wrapping_add(1)),
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            extract_loro_entry(
                &win(9, 3, 4, 10, Vec::new()),
                9,
                3,
                "m-7",
                projected.version
            ),
            Err(Error::Stale)
        );
        Ok(())
    }
}
