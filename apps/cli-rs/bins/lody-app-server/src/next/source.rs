//! Prepare one seek from a verified local snapshot. The portable service
//! applies the encoded byte budget, including both opaque continuation tokens.
#[cfg(feature = "connected")]
#[path = "cloud_projection.rs"]
pub(super) mod cloud_projection;

use super::{Host, Owner, list, message, port};
use lody_app_protocol::next::*;
use lody_app_service::{Access, Authority, IndexedMessage, LocalHistory, LocalRead, LocalWindow};
use lody_client::desktop_workspace::{NextMeta, NextRoostPage};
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

const MAX_CHILD_CURSORS: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq)]
enum Anchor {
    List(String),
    History { key: String, include_sibling: bool },
}

impl Cursors {
    pub(super) fn clear(&mut self) {
        self.pages.clear();
        self.children.clear();
    }
    fn seek(&self, query: &Query, at: &Position) -> Result<Option<(u64, Anchor)>, Error> {
        let (token, older) = match at {
            Position::Tail | Position::Anchor(_) => return Ok(None),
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
            if !list::visible(id, m, &self.owner.user.0, &self.owner.machine.0) {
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
        let is_full_rebuild = delta.is_none();
        let through = match delta {
            Some(cut) => cut,
            None => {
                if !allow_rebuild {
                    return Err(Error::Stale);
                }
                meta.try_visit(|id, m| {
                    check_cancelled(cancel)?;
                    visited += 1;
                    if let Some(row) = project(id, m) {
                        batch.push((id.to_owned(), Some(row)));
                    }
                    Ok(())
                })
                .map_err(port)??
            }
        };
        // Swap only after a complete, uncancelled snapshot or delta; never install partial state.
        let changed = apply_sync(catalog, is_full_rebuild, through, batch, cancel)?;
        Ok((is_full_rebuild, visited, changed))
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

struct Row {
    message: Message,
    before: Option<Anchor>,
    after: Option<Anchor>,
}

pub(super) struct Frame {
    revision: u64,
    rows: Vec<Row>,
    partial: bool,
    // Raw candidates can all be invisible. Still expose a progressing seek.
    continuation: Option<Anchor>,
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
        };
        if let Some(anchor) = continuation {
            if read.reverse() {
                info.before = Some(make(true, anchor));
            } else {
                info.after = Some(make(false, anchor));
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
        Ok(page)
    }
}

impl Host {
    pub(super) async fn capture(&self, query: &Query, window: &Window) -> Result<Source, Error> {
        match self.check(query) {
            Access::Allowed(_) => {}
            Access::Denied => return Err(Error::Unauthorized),
            Access::Unconfirmed => return Err(Error::Unconfirmed),
        }
        let seek = self.cursors.lock().seek(query, &window.at)?;
        let reverse = !matches!(window.at, Position::After(_));
        let limit = usize::from(window.rows);
        let frame = match query {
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
                if matches!(window.at, Position::Anchor(_)) {
                    return Err(Error::InvalidRequest);
                }
                let (revision, meta) = self.session_header(session_id)?;
                let message = list::header(&session_id.0, &meta).ok_or(Error::Unauthorized)?;
                Frame {
                    revision,
                    rows: vec![Row {
                        message,
                        before: None,
                        after: None,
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
                ..
            } => {
                if let Position::Anchor(target_id) = &window.at {
                    self.locate_history_frame(workspace_id, session_id, &target_id.0, limit)
                        .await?
                } else {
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
                    history(raw, reverse, seek.as_ref())?
                }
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
    let mut frame = history(raw, true, Some(&seek))?;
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
    let frame = history(raw, reverse, seek.as_ref())?;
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

fn history(
    raw: NextRoostPage,
    reverse: bool,
    seek: Option<&(u64, Anchor)>,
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
                let mut logical = message::project(value);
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
        let frame = history(raw, reverse, seek.as_ref())?;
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
}
