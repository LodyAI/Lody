//! Prepare one seek from a verified local snapshot. The portable service
//! applies the encoded byte budget, including both opaque continuation tokens.
#[cfg(feature = "connected")]
#[path = "cloud_projection.rs"]
pub(super) mod cloud_projection;

use super::{Host, Owner, list, message, port};
use lody_app_protocol::next::*;
use lody_app_service::{Access, Authority, IndexedMessage, LocalHistory, LocalRead, LocalWindow};
use lody_client::desktop_workspace::{
    MAX_NEXT_LORO_WINDOW_ROWS, NextLoroHistoryRequest, NextLoroHistoryWindow, NextMeta,
    NextRoostPage,
};
use lody_mobile_projection::next_message::{around_anchor_status, project_turns};
use lody_ports::{PortError, PortErrorKind};
use parking_lot::Mutex;
use std::sync::{Arc, Weak};
use tokio_util::sync::CancellationToken;

#[cfg(test)]
use lody_mobile_projection::next_cursors::MAX_LORO_BODY_HINTS;
pub(super) use lody_mobile_projection::next_cursors::{Anchor, Cursors, PageCursor};

/// The local Desktop server has one verified owner. Do not pin a window,
/// repository or projection after its last connected reader has gone away.
#[derive(Default)]
pub(crate) struct ListRegistry(Mutex<Weak<ListIndex>>);

impl ListRegistry {
    pub(super) fn acquire(&self, owner: &Owner, meta: &NextMeta, is_cloud: bool) -> Arc<ListIndex> {
        let mut entry = self.0.lock();
        if let Some(live) = entry.upgrade()
            && live.owner == *owner
            && live.is_cloud == is_cloud
            && live.source.same_source(meta)
            && live.readers.is_active()
        {
            return live;
        }
        let index = Arc::new(ListIndex {
            owner: owner.clone(),
            is_cloud,
            source: meta.clone(),
            state: Mutex::default(),
            nav: Mutex::default(),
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

pub(crate) struct ListIndex {
    pub(crate) owner: Owner,
    is_cloud: bool,
    // Identity only. Use the caller's live handle for every read so closing
    // the first window never cancels the other readers.
    source: NextMeta,
    state: Mutex<IndexState>,
    pub(crate) nav: Mutex<super::navigation_source::NavCache>,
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

pub(super) fn check_cancelled(cancel: &CancellationToken) -> Result<(), Error> {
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
            let visible = if self.is_cloud {
                list::visible_cloud_history(id, m, &self.owner.user.0)
            } else {
                list::visible_history(id, m, &self.owner.user.0, &self.owner.machine.0)
            };
            if !visible {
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
    #[cfg(test)]
    #[allow(dead_code)]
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

pub(crate) fn nav_row(message: Message, before: Option<Anchor>, after: Option<Anchor>) -> Row {
    Row {
        message,
        before,
        after,
        loro_idx: None,
        roost_key: None,
    }
}

pub(crate) struct Row {
    message: Message,
    before: Option<Anchor>,
    pub(super) after: Option<Anchor>,
    loro_idx: Option<u64>,
    pub(super) roost_key: Option<String>,
}

pub(crate) struct Frame {
    pub(crate) revision: u64,
    pub(crate) rows: Vec<Row>,
    pub(crate) partial: bool,
    // Raw candidates can all be invisible. Still expose a progressing seek.
    pub(crate) continuation: Option<Anchor>,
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
            if let Some(token) = cursors.find_page_token(&query, revision, older, &anchor) {
                return token;
            }
            let token = uuid::Uuid::new_v4().simple().to_string();
            staged.push(PageCursor {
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
                        || cursors.has_loro_body_hint(session_id, &id, version, revision)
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
            Query::Navigation { list, part, .. } => {
                super::navigation_source::capture(self, list, part, seek, &window.at, limit).await?
            }
            Query::RuntimeState { .. } => {
                if self.is_cloud() {
                    return Err(Error::Unsupported);
                }
                if window.at != Position::Tail || window.rows != 1 {
                    return Err(Error::InvalidRequest);
                }
                let row = self.runtime_state_row().await?;
                let rev = self.meta.revision();
                let ver = Revision((rev as u32).max(1));
                Frame {
                    revision: rev,
                    rows: vec![nav_row(
                        Message {
                            id: TurnId("runtimeState".to_owned()),
                            version: ver,
                            body: String::new(),
                            detail: Some(RowDetail::RuntimeState(Box::new(row))),
                        },
                        None,
                        None,
                    )],
                    partial: false,
                    continuation: None,
                }
            }
            Query::Interactions { session_id, .. } => {
                if self.is_cloud() {
                    return Err(Error::Unsupported);
                }
                crate::router_helpers::workspace_commands::capture_interactions_frame(
                    self, session_id, limit, reverse,
                )
                .await?
            }
            Query::WorkspaceCatalog { .. }
            | Query::MachineFlock { .. }
            | Query::Schedules { .. }
            | Query::Bots { .. } => {
                if self.is_cloud() {
                    return Err(Error::Unsupported);
                }
                crate::router_helpers::workspace_commands::capture_workspace_view_frame(
                    self, query, &window.at, limit,
                )
                .await?
            }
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
                let cloud = self.is_cloud();
                read_history_with_backend_guard(
                    expected_backend,
                    || {
                        let (_, meta) = self.view_session_header(session_id)?;
                        history_backend_for(cloud, &meta)
                    },
                    |backend| async move {
                        match backend {
                            HistoryBackend::Loro => {
                                if cloud {
                                    return Err(Error::Unsupported);
                                }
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

impl Host {
    pub(crate) async fn dispatch_workspace_domain(
        self: &Arc<Self>,
        domain: crate::router_helpers::workspace_commands::WorkspaceDomain,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, Error> {
        use crate::router_helpers::workspace_commands::WorkspaceDomain;
        match domain {
            WorkspaceDomain::Manage => self.manage(payload).await,
            WorkspaceDomain::Preferences => self.preferences(payload).await,
            WorkspaceDomain::Schedule => self.schedule(payload).await,
            WorkspaceDomain::Automation => Box::pin(self.automation(payload)).await,
            WorkspaceDomain::Agents => self.agents(payload).await,
            WorkspaceDomain::Provider => self.provider(payload).await,
            WorkspaceDomain::Catalog => self.catalog(payload).await,
            WorkspaceDomain::Projects => self.projects(payload).await,
            WorkspaceDomain::ProjectDialog => self.project_dialog(payload).await,
            WorkspaceDomain::Branch => self.branch(payload).await,
        }
    }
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
    cursors.lock().page_count()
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

#[cfg(test)]
pub(super) fn history_backend(
    meta: &serde_json::Map<String, serde_json::Value>,
) -> Result<HistoryBackend, Error> {
    history_backend_for(false, meta)
}

pub(super) fn history_backend_for(
    allow_omitted_loro: bool,
    meta: &serde_json::Map<String, serde_json::Value>,
) -> Result<HistoryBackend, Error> {
    match meta.get("historyBackend") {
        Some(serde_json::Value::String(b)) if b == "roost" => Ok(HistoryBackend::Roost),
        Some(serde_json::Value::String(b)) if b == "loro" => Ok(HistoryBackend::Loro),
        None | Some(serde_json::Value::Null) if allow_omitted_loro => Ok(HistoryBackend::Loro),
        _ => Err(Error::Unauthorized),
    }
}

#[cfg(test)]
pub(super) fn validate_history_backend(
    meta: &serde_json::Map<String, serde_json::Value>,
    expected: HistoryBackend,
) -> Result<(), Error> {
    validate_history_backend_for(false, meta, expected)
}

pub(super) fn validate_history_backend_for(
    allow_omitted_loro: bool,
    meta: &serde_json::Map<String, serde_json::Value>,
    expected: HistoryBackend,
) -> Result<(), Error> {
    if history_backend_for(allow_omitted_loro, meta)? != expected {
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
            history_backend_for(self.is_cloud(), &meta)?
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
                validate_history_backend_for(self.is_cloud(), &after_meta, HistoryBackend::Loro)?;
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
                let result =
                    if let Some(key) = hinted_key {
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
                                Ok(tail.entries.into_iter().filter_map(|row| row.entry).find(
                                    |entry| {
                                        project_turns(entry)
                                            .iter()
                                            .any(|row| row.id.0 == id && row.version == version)
                                    },
                                ))
                            }
                        }
                    } else {
                        self.turn(session_id, id).await
                    };
                self.verify().await?;
                let (_, after_meta) = self.view_session_header(session_id)?;
                validate_history_backend_for(self.is_cloud(), &after_meta, HistoryBackend::Roost)?;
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
        validate_history_backend_for(self.is_cloud(), &meta, expected)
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
#[path = "source_tests.rs"]
mod tests;
