//! Bounded, authorized plaintext cloud history paging for `MobileNextSession`.
//!
//! Reuses the scene's existing `NextCloudReader` and opens `NextCloudHistory`
//! strictly for sessions already delivered through `take_directory`. No machine
//! ID, credential, raw Roost document, or arbitrary query crosses UniFFI.

use super::{MobileNextSession, port};
use crate::{MobileNextError as Error, MobileNextPage};
use lody_app_protocol::next::{
    Capabilities, ClientRole, Consistency, Coverage, Error as ProtocolError, MESSAGE_BYTES,
    Message, Page, PageInfo, PageRequest, Position, Projection, Query, Reply, Revision, RowDetail,
    SessionId as ProtocolSessionId, Snapshot, Sync as PageSync, TurnId, Window, WorkspaceId,
};
use lody_app_service::{Access, Authority, IndexedMessage, LocalRead, LocalWindow};
use lody_client::desktop_workspace::{
    NextCloudHistory, NextCloudReader, NextPrimary, NextRoostPage,
};
use lody_client_sdk::PendingRead;
use lody_mobile_projection::next_message;
use lody_ports::{MonotonicMs, SessionId};
use std::{cell::Cell, collections::BTreeMap, sync::Arc, time::Duration};
use tokio::sync::watch;

#[path = "next_input.rs"]
mod input;
pub use input::{MobileNextInputOutcome, MobileNextInputState, MobileNextInputTarget};

const MAX_HISTORY_ROWS: u8 = 40;
const MAX_SHOWN_SESSIONS: usize = 128;
const MAX_CURSOR_BYTES: usize = 96;
const MAX_DELIVERY_MS: u64 = 5_000;
const HISTORY_TICKET_TAG: u64 = 1u64 << 63;
const MAX_HISTORY_SCOPE: u32 = 1u32 << 31;
const READ_ONLY_CAPS: Capabilities = Capabilities {
    role: ClientRole::UiClient,
    history: true,
    submit: false,
    input_receipt: false,
    turn_stop: false,
    view_delta: None,
};

/// One bounded, single-use history page bound to the originating scene,
/// session, `history_id`, `epoch`, and Roost `source_revision`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileNextHistoryPage {
    pub session_id: String,
    pub history_id: u64,
    pub epoch: u64,
    pub source_revision: u64,
    pub page: MobileNextPage,
}

#[derive(Clone)]
struct HistoryCursor {
    history_id: u64,
    epoch: u64,
    source_revision: u64,
    shown_revision: u64,
    shown_visibility: [u8; 32],
    session_id: String,
    machine_id: String,
    before: Option<(String, String)>,
    after: Option<(String, String)>,
}

struct HistoryReady {
    ticket: u64,
    at: MonotonicMs,
    session_id: String,
    machine_id: String,
    shown_revision: u64,
    shown_visibility: [u8; 32],
    page: MobileNextHistoryPage,
    next: HistoryCursor,
    handle: Arc<NextCloudHistory>,
}

struct ActiveHistory {
    session_id: String,
    machine_id: String,
    shown_revision: u64,
    shown_visibility: [u8; 32],
    history_id: u64,
    epoch: u64,
    handle: Arc<NextCloudHistory>,
}

#[derive(Default)]
pub(super) struct HistoryState {
    shown_revision: Option<u64>,
    shown_visibility: Option<[u8; 32]>,
    shown_sessions: BTreeMap<String, String>,
    active: Option<ActiveHistory>,
    next_history_id: u64,
    request: u32,
    busy: bool,
    input: input::Input,
    ready: Option<HistoryReady>,
    cursor: Option<HistoryCursor>,
}

impl HistoryState {
    pub(super) fn clear_ready(&mut self) {
        self.ready = None;
    }

    fn matches_shown(
        &self,
        session_id: &str,
        machine_id: &str,
        shown_revision: u64,
        shown_visibility: &[u8; 32],
    ) -> bool {
        self.shown_revision == Some(shown_revision)
            && self.shown_visibility.as_ref() == Some(shown_visibility)
            && self
                .shown_sessions
                .get(session_id)
                .is_some_and(|m| m == machine_id)
    }

    pub(super) fn record_shown(
        &mut self,
        source_revision: u64,
        visibility: [u8; 32],
        targets: Vec<(String, String)>,
    ) {
        if self.shown_revision != Some(source_revision) || self.shown_visibility != Some(visibility)
        {
            self.shown_sessions.clear();
            self.shown_revision = Some(source_revision);
            self.shown_visibility = Some(visibility);
            self.close();
        }
        for (sid, machine) in targets {
            if self.shown_sessions.len() >= MAX_SHOWN_SESSIONS
                && !self.shown_sessions.contains_key(&sid)
                && let Some(evict) = self.shown_sessions.keys().next().cloned()
            {
                self.shown_sessions.remove(&evict);
            }
            self.shown_sessions.insert(sid, machine);
        }
        let active_invalid = self.active.as_ref().is_some_and(|a| {
            !self.matches_shown(
                &a.session_id,
                &a.machine_id,
                a.shown_revision,
                &a.shown_visibility,
            )
        });
        let ready_invalid = self.ready.as_ref().is_some_and(|r| {
            !self.matches_shown(
                &r.session_id,
                &r.machine_id,
                r.shown_revision,
                &r.shown_visibility,
            )
        });
        let cursor_invalid = self.cursor.as_ref().is_some_and(|c| {
            !self.matches_shown(
                &c.session_id,
                &c.machine_id,
                c.shown_revision,
                &c.shown_visibility,
            )
        });
        if active_invalid || ready_invalid || cursor_invalid {
            self.close();
        }
    }

    pub(super) fn close(&mut self) {
        self.input.retire();
        self.active = None;
        self.ready = None;
        self.cursor = None;
        self.busy = false;
        // Advance the monotonic request counter so any in-flight `publish_history`
        // from before `close()` fails `read.id != state.history.request` and cannot
        // reinstall a closed session's handle or ready page.
        self.request = self.request.saturating_add(1);
    }

    fn allocate_history_id(&mut self) -> Result<u64, Error> {
        let next = self.next_history_id.checked_add(1).ok_or(Error::Closed)?;
        self.next_history_id = next;
        Ok(next)
    }
}

struct HistoryPageRequest {
    id: u32,
    guard: PendingRead,
    workspace_id: WorkspaceId,
    session_id: String,
    machine_id: String,
    shown_revision: u64,
    shown_visibility: [u8; 32],
    reverse: bool,
    boundary: Option<String>,
    expected_cursor: Option<HistoryCursor>,
    window: Window,
}

struct HistoryRead {
    page: HistoryPageRequest,
    reader: NextCloudReader,
    active: Option<(u64, u64, Arc<NextCloudHistory>)>,
    access: watch::Receiver<u64>,
}

struct HistoryFetchResult {
    handle: Arc<NextCloudHistory>,
    history_id: u64,
    epoch: u64,
    page: NextRoostPage,
}

fn validate_session_id(raw: &str) -> Result<(), Error> {
    if raw.is_empty()
        || raw.len() > 256
        || raw.trim() != raw
        || raw.contains(['/', '\\'])
        || raw.chars().any(char::is_control)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

struct SingleShotAuthority {
    scope: lody_app_protocol::next::ScopeId,
    query: Query,
}

impl Authority for SingleShotAuthority {
    fn check(&self, query: &Query) -> Access {
        if query == &self.query {
            Access::Allowed(self.scope)
        } else {
            Access::Denied
        }
    }
}

struct SingleShotWindow {
    revision: Revision,
    info: PageInfo,
    rows: Cell<Option<Vec<IndexedMessage>>>,
}

impl LocalWindow for SingleShotWindow {
    fn snapshot(&self, read: &LocalRead<'_>) -> Result<Page, ProtocolError> {
        let rows = self.rows.take().ok_or(ProtocolError::Busy)?;
        read.page(self.revision, self.info.clone(), rows.into_iter().map(Ok))
    }
}

fn project_primary_messages(
    primary: NextPrimary,
    source_revision: u64,
    reverse: bool,
) -> (String, Vec<Message>) {
    let key = primary.key;
    let Some(entry) = primary.entry else {
        let msg = Message {
            id: TurnId(key.clone()),
            version: Revision(source_revision as u32),
            body: String::new(),
            detail: Some(RowDetail::Unavailable {}),
        };
        return (key, vec![msg]);
    };
    let mut projected = next_message::project(&entry);
    if reverse {
        projected.reverse();
    }
    (key, projected)
}

fn format_cursor(dir: char, history_id: u64, epoch: u64, boundary: &str) -> String {
    format!("{dir}{history_id:x}-{epoch:x}-{boundary}")
}

fn project_history_page(
    scope: lody_app_protocol::next::ScopeId,
    read: HistoryPageRequest,
    history_id: u64,
    epoch: u64,
    roost_page: NextRoostPage,
) -> Result<(MobileNextHistoryPage, HistoryCursor), Error> {
    let source_revision = roost_page.revision;
    if let Some(expected) = &read.expected_cursor
        && (expected.history_id != history_id
            || expected.epoch != epoch
            || expected.session_id != read.session_id
            || expected.machine_id != read.machine_id
            || expected.shown_revision != read.shown_revision
            || expected.shown_visibility != read.shown_visibility
            || expected.source_revision != source_revision)
    {
        return Err(Error::Stale);
    }

    let has_near = read.boundary.is_some();
    let entry_count = roost_page.entries.len();
    let mut rows: Vec<IndexedMessage> = Vec::with_capacity(entry_count);
    let mut token_to_key: BTreeMap<String, String> = BTreeMap::new();
    let mut insert_cursor = |dir: char, key: &str| {
        let tok = format_cursor(dir, history_id, epoch, key);
        token_to_key.insert(tok.clone(), key.to_owned());
        tok
    };

    for (entry_idx, primary) in roost_page.entries.into_iter().enumerate() {
        let (key, logical) = project_primary_messages(primary, source_revision, read.reverse);
        let is_last_entry = entry_idx + 1 == entry_count;
        let msg_count = logical.len();
        for (msg_idx, message) in logical.into_iter().enumerate() {
            let is_very_last = is_last_entry && msg_idx + 1 == msg_count;
            let far_key = if is_very_last {
                if roost_page.more {
                    roost_page.continuation.as_deref().unwrap_or(&key)
                } else {
                    ""
                }
            } else {
                &key
            };
            let (before, after) = if read.reverse {
                let before = (!far_key.is_empty()).then(|| insert_cursor('o', far_key));
                let after = has_near.then(|| insert_cursor('n', &key));
                (before, after)
            } else {
                let before = has_near.then(|| insert_cursor('o', &key));
                let after = (!far_key.is_empty()).then(|| insert_cursor('n', far_key));
                (before, after)
            };
            rows.push(IndexedMessage {
                message,
                before,
                after,
            });
        }
    }

    let mut initial_info = PageInfo {
        before: None,
        after: None,
        consistency: Consistency::Snapshot,
        coverage: if roost_page.partial {
            Coverage::Partial
        } else {
            Coverage::Complete
        },
        sync: PageSync::Local,
        coverage_reason: None,
        anchor: None,
        sync_detail: None,
    };
    if rows.is_empty()
        && roost_page.more
        && let Some(cont) = roost_page.continuation.as_deref()
    {
        if read.reverse {
            initial_info.before = Some(insert_cursor('o', cont));
        } else {
            initial_info.after = Some(insert_cursor('n', cont));
        }
    }

    let query = Query::History {
        workspace_id: read.workspace_id,
        session_id: ProtocolSessionId(read.session_id.clone()),
        projection: Projection::Messages,
    };
    let authority = SingleShotAuthority {
        scope,
        query: query.clone(),
    };
    let request = PageRequest {
        query,
        window: read.window,
    };
    let revision = Revision(read.id);
    let total_rows = rows.len();
    let limit = usize::from(request.window.rows);
    let mut truncated_for_budget = false;

    let mut page = loop {
        // Mirror cloud_projection.rs: let lody_app_service::read enforce exact
        // encoded_len wire budgeting; if even the nearest row exceeds the budget,
        // halve its UTF-8 body preview while preserving its original version and edges.
        let first_row = rows
            .first()
            .map(|r| (r.message.clone(), r.before.clone(), r.after.clone()));
        let window = SingleShotWindow {
            revision,
            info: initial_info.clone(),
            rows: Cell::new(Some(rows)),
        };
        match lody_app_service::read(&authority, &window, READ_ONLY_CAPS, read.id, &request) {
            Ok(reply) => break reply.result.page,
            Err(ProtocolError::BudgetTooSmall) => {}
            Err(err) => return Err(err.into()),
        }
        let (mut msg, before, after) = first_row.ok_or(Error::BudgetTooSmall)?;
        let Some(RowDetail::Message { truncated, .. }) = msg.detail.as_mut() else {
            return Err(Error::BudgetTooSmall);
        };
        let mut end = msg.body.len() / 2;
        while !msg.body.is_char_boundary(end) {
            end = end.saturating_sub(1);
        }
        if end == 0 {
            return Err(Error::BudgetTooSmall);
        }
        msg.body.truncate(end);
        *truncated = true;
        truncated_for_budget = true;
        rows = vec![IndexedMessage {
            message: msg,
            before,
            after,
        }];
    };

    if truncated_for_budget || (page.items.len() < total_rows && page.items.len() < limit) {
        page.info.coverage = Coverage::Partial;
    }

    let before = page
        .info
        .before
        .as_ref()
        .and_then(|tok| token_to_key.get(tok).map(|key| (tok.clone(), key.clone())));
    let after = page
        .info
        .after
        .as_ref()
        .and_then(|tok| token_to_key.get(tok).map(|key| (tok.clone(), key.clone())));
    let next_cursor = HistoryCursor {
        history_id,
        epoch,
        source_revision,
        shown_revision: read.shown_revision,
        shown_visibility: read.shown_visibility,
        session_id: read.session_id.clone(),
        machine_id: read.machine_id.clone(),
        before,
        after,
    };

    let snapshot = Snapshot {
        scope_id: scope,
        push: None,
        page,
    };
    let checked = read.guard.receive(Reply {
        id: read.id,
        result: snapshot,
    })?;
    Ok((
        MobileNextHistoryPage {
            session_id: read.session_id,
            history_id,
            epoch,
            source_revision,
            page: checked.into(),
        },
        next_cursor,
    ))
}

impl MobileNextSession {
    fn history_ticket(&self, id: u32) -> Result<u64, Error> {
        // Reserve bit 63 exclusively for history tickets so they can never
        // collide with directory tickets `(scope << 32) | id` for any `id: u32`.
        if self.scope.0 >= MAX_HISTORY_SCOPE {
            return Err(Error::Closed);
        }
        Ok(HISTORY_TICKET_TAG | (u64::from(self.scope.0) << 32) | u64::from(id))
    }

    fn begin_history(
        &self,
        session_id: String,
        cursor: Option<String>,
        limit: u8,
    ) -> Result<HistoryRead, Error> {
        validate_session_id(&session_id)?;
        if self.scope.0 >= MAX_HISTORY_SCOPE {
            return Err(Error::Closed);
        }
        if !(1..=MAX_HISTORY_ROWS).contains(&limit)
            || cursor
                .as_ref()
                .is_some_and(|c| c.is_empty() || c.len() > MAX_CURSOR_BYTES)
        {
            return Err(Error::InvalidRequest);
        }
        let mut locked = self.lock()?;
        let state = locked.as_mut().ok_or(Error::Closed)?;
        state.check_access()?;
        if state.history.busy {
            return Err(Error::Busy);
        }
        let Some(reader) = state.reader.clone() else {
            return Err(Error::Unauthorized);
        };
        let Some(shown_revision) = state.history.shown_revision else {
            return Err(Error::Unauthorized);
        };
        let Some(shown_visibility) = state.history.shown_visibility else {
            return Err(Error::Unauthorized);
        };
        let Some(machine_id) = state.history.shown_sessions.get(&session_id).cloned() else {
            return Err(Error::Unauthorized);
        };
        let access = state.access.clone().ok_or(Error::Unauthorized)?;

        let (reverse, boundary, expected_cursor, at) = match cursor {
            None => (true, None, None, Position::Tail),
            Some(tok) => {
                let Some(cur) = state.history.cursor.as_ref() else {
                    return Err(Error::Stale);
                };
                if cur.session_id != session_id
                    || cur.machine_id != machine_id
                    || cur.shown_revision != shown_revision
                    || cur.shown_visibility != shown_visibility
                {
                    return Err(Error::Stale);
                }
                if let Some((_, bound)) = cur.before.as_ref().filter(|(t, _)| t == &tok) {
                    (
                        true,
                        Some(bound.clone()),
                        Some(cur.clone()),
                        Position::Before(tok),
                    )
                } else if let Some((_, bound)) = cur.after.as_ref().filter(|(t, _)| t == &tok) {
                    (
                        false,
                        Some(bound.clone()),
                        Some(cur.clone()),
                        Position::After(tok),
                    )
                } else {
                    return Err(Error::Stale);
                }
            }
        };

        let id = state.history.request.checked_add(1).ok_or(Error::Closed)?;
        let window = Window {
            at,
            rows: u16::from(limit),
            bytes: MESSAGE_BYTES,
        };
        let guard = PendingRead::in_process(self.scope, id, window.clone())?;
        // A cloud history owns a single tail snapshot. A fresh tail must
        // replace both its observation and any cursors issued for that snapshot.
        if expected_cursor.is_none() {
            state.history.active = None;
            state.history.cursor = None;
        }
        let active = state
            .history
            .active
            .as_ref()
            .filter(|a| {
                a.session_id == session_id
                    && a.machine_id == machine_id
                    && a.shown_revision == shown_revision
                    && a.shown_visibility == shown_visibility
                    && a.handle.current()
            })
            .map(|a| (a.history_id, a.epoch, a.handle.clone()));

        state.history.request = id;
        state.history.busy = true;
        state.history.input.retire();
        state.history.ready = None;
        Ok(HistoryRead {
            page: HistoryPageRequest {
                id,
                guard,
                workspace_id: self.workspace.clone(),
                session_id,
                machine_id,
                shown_revision,
                shown_visibility,
                reverse,
                boundary,
                expected_cursor,
                window,
            },
            reader,
            active,
            access,
        })
    }

    async fn fetch_history(
        &self,
        owner: &crate::MobileLodyClient,
        read: &HistoryRead,
    ) -> Result<HistoryFetchResult, Error> {
        if owner.read_only_offline {
            return Err(Error::Unsupported);
        }
        let runtime = owner.require_client_runtime().map_err(|_| Error::Closed)?;
        self.check_mode(&runtime)?;
        let backend = owner
            .mobile_backend
            .read()
            .map_err(|_| Error::Closed)?
            .clone()
            .ok_or(Error::Closed)?;
        let host = owner
            .host_bridge_adapter()
            .map_err(|_| Error::Closed)?
            .ok_or(Error::Closed)?;
        let token = self.session_token(host.as_ref(), owner).await?;
        // Visibility of an owned session alone is not the mobile workspace
        // owner grant. Refresh that grant even on an existing cursor.
        self.authorize(&backend).await?;
        self.check_mode(&runtime)?;
        if self.session_token(host.as_ref(), owner).await? != token {
            return Err(Error::Unauthorized);
        }
        let (handle, history_id, epoch) = match &read.active {
            Some((hid, ep, h)) if h.current() => (h.clone(), *hid, *ep),
            _ => {
                // Explicit cursor navigation cannot silently reopen a new history epoch.
                if read.page.expected_cursor.is_some() {
                    return Err(Error::Stale);
                }
                // `NextCloudHistory::drop` cancels this internal token when retired.
                let h = read
                    .reader
                    .history(
                        SessionId(read.page.session_id.clone()),
                        &read.page.machine_id,
                        Default::default(),
                    )
                    .await
                    .map_err(port)?;
                (Arc::new(h), 0, 0)
            }
        };
        let page = handle
            .page(
                read.page.reverse,
                read.page.boundary.as_deref(),
                usize::from(read.page.window.rows),
            )
            .await
            .map_err(port)?;
        handle.verify().await.map_err(port)?;
        self.authorize(&backend).await?;
        if self.session_token(host.as_ref(), owner).await? != token
            || read.access.has_changed().unwrap_or(true)
        {
            return Err(Error::Unauthorized);
        }
        self.check_mode(&runtime)?;
        // A newly sealed turn changes the read observation. Keep the scene's
        // receipt evidence for the next tail when its authority is unchanged.
        if !handle.current() {
            return Err(Error::Stale);
        }
        Ok(HistoryFetchResult {
            handle,
            history_id,
            epoch,
            page,
        })
    }

    fn publish_history(
        &self,
        read: HistoryRead,
        result: Result<HistoryFetchResult, Error>,
        now: MonotonicMs,
    ) -> Result<u64, Error> {
        let mut locked = self.lock()?;
        let state = locked.as_mut().ok_or(Error::Closed)?;
        if read.page.id != state.history.request || !state.history.busy {
            return Err(Error::Stale);
        }
        state.history.busy = false;
        state.check_access()?;
        if !state.history.matches_shown(
            &read.page.session_id,
            &read.page.machine_id,
            read.page.shown_revision,
            &read.page.shown_visibility,
        ) {
            state.history.close();
            return Err(Error::Stale);
        }
        let fetched = result?;
        if !fetched.handle.current() {
            return Err(Error::Stale);
        }
        let (history_id, epoch) = if fetched.history_id > 0 {
            (fetched.history_id, fetched.epoch)
        } else {
            let hid = state.history.allocate_history_id()?;
            (hid, 1)
        };
        let session_id = read.page.session_id.clone();
        let machine_id = read.page.machine_id.clone();
        let shown_revision = read.page.shown_revision;
        let shown_visibility = read.page.shown_visibility;
        let (page, next_cursor) =
            project_history_page(self.scope, read.page, history_id, epoch, fetched.page)?;
        let ticket = self.history_ticket(page.page.revision)?;
        state.history.active = Some(ActiveHistory {
            session_id: session_id.clone(),
            machine_id: machine_id.clone(),
            shown_revision,
            shown_visibility,
            history_id,
            epoch,
            handle: fetched.handle.clone(),
        });
        state.history.ready = Some(HistoryReady {
            ticket,
            at: now,
            session_id,
            machine_id,
            shown_revision,
            shown_visibility,
            page,
            next: next_cursor,
            handle: fetched.handle,
        });
        Ok(ticket)
    }

    fn load_history(
        &self,
        session_id: String,
        cursor: Option<String>,
        limit: u8,
    ) -> Result<u64, Error> {
        let owner = self.owner()?;
        let mut closed = self.closed.subscribe();
        let read = self.begin_history(session_id, cursor, limit)?;
        let result = owner
            .block_on_runtime(async {
                tokio::select! {
                    biased;
                    _ = closed.wait_for(|v| *v) => Err(Error::Closed),
                    result = tokio::time::timeout(
                        Duration::from_secs(15),
                        Box::pin(self.fetch_history(&owner, &read)),
                    ) => result.unwrap_or(Err(Error::Unconfirmed)),
                }
            })
            .unwrap_or(Err(Error::Unconfirmed));
        self.owner()?;
        self.publish_history(read, result, owner.clock.now_monotonic_ms())
    }

    fn take_history_inner(&self, ticket: u64) -> Result<MobileNextHistoryPage, Error> {
        let owner = self.owner()?;
        let runtime = owner.require_client_runtime().map_err(|_| Error::Closed)?;
        self.check_mode(&runtime)?;
        let mut locked = self.lock()?;
        let state = locked.as_mut().ok_or(Error::Closed)?;
        state.check_access()?;
        if (ticket & HISTORY_TICKET_TAG) == 0
            || state
                .history
                .ready
                .as_ref()
                .is_none_or(|ready| ready.ticket != ticket)
        {
            return Err(Error::Stale);
        }
        let ready = state.history.ready.take().ok_or(Error::Stale)?;
        if !state.history.matches_shown(
            &ready.session_id,
            &ready.machine_id,
            ready.shown_revision,
            &ready.shown_visibility,
        ) {
            state.history.close();
            return Err(Error::Unauthorized);
        }
        if !ready.handle.current()
            || owner.clock.now_monotonic_ms().elapsed_since(ready.at) > MAX_DELIVERY_MS
        {
            return Err(Error::Stale);
        }
        state.history.input.present(ready.page.page.revision);
        state.history.cursor = Some(ready.next);
        Ok(ready.page)
    }

    pub(super) fn close_history_inner(&self) {
        if let Ok(mut locked) = self.state.lock()
            && let Some(state) = locked.as_mut()
        {
            state.history.close();
        }
    }
}

#[uniffi::export]
impl MobileNextSession {
    /// Run on the platform's I/O dispatcher. Loads one bounded plaintext cloud
    /// history page strictly for a session already displayed via `take_directory`.
    /// Passing `None` starts at the tail; otherwise pass the last `before`/`after` token.
    pub fn read_history(
        &self,
        session_id: String,
        cursor: Option<String>,
        limit: u8,
    ) -> Result<u64, Error> {
        self.guarded(|| self.load_history(session_id, cursor, limit))
    }

    /// Retrieve a history page on the originating UI dispatcher. Re-verifies
    /// ownership, catalog membership, freshness, and observation validity.
    pub fn take_history(&self, ticket: u64) -> Result<MobileNextHistoryPage, Error> {
        self.guarded(|| self.take_history_inner(ticket))
    }

    /// Release the active history observation and discard any queued history page.
    pub fn close_history(&self) {
        self.close_history_inner();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app_protocol::next::ScopeId;
    use serde_json::json;

    #[test]
    fn record_shown_clears_previous_visibility_and_enforces_cap() {
        let mut hs = HistoryState::default();
        let v1 = [1u8; 32];
        let v2 = [2u8; 32];
        hs.record_shown(10, v1, vec![("s-old".into(), "m-1".into())]);
        assert!(hs.shown_sessions.contains_key("s-old"));
        // Changing revision/visibility drops previously shown sessions.
        hs.record_shown(11, v2, vec![("s-new".into(), "m-1".into())]);
        assert!(!hs.shown_sessions.contains_key("s-old"));
        assert!(hs.shown_sessions.contains_key("s-new"));

        let many: Vec<(String, String)> = (0..(MAX_SHOWN_SESSIONS + 5))
            .map(|i| (format!("s-{i:03}"), "m-1".into()))
            .collect();
        hs.record_shown(11, v2, many);
        assert_eq!(hs.shown_sessions.len(), MAX_SHOWN_SESSIONS);
    }

    #[test]
    fn project_primary_preserves_unavailable_and_matches_shared_projection() {
        let (k, unavail) = project_primary_messages(
            NextPrimary {
                key: "k1".into(),
                entry: None,
            },
            42,
            true,
        );
        assert_eq!(k, "k1");
        assert_eq!(unavail.len(), 1);
        assert_eq!(unavail[0].id, TurnId("k1".into()));
        assert_eq!(unavail[0].version, Revision(42));
        assert!(unavail[0].body.is_empty());
        assert_eq!(unavail[0].detail, Some(RowDetail::Unavailable {}));

        // Long escaped UTF-8 body matches next_message::project SHA-256 revision & truncation.
        let big = "中\"\\\n🎉".repeat(6_000);
        let long_entry = json!({
            "id": "m2",
            "role": "assistant",
            "userTurnId": "u2",
            "items": [{ "type": "text", "text": big }]
        });
        let expected_long = next_message::project(&long_entry);
        let (_, actual_long) = project_primary_messages(
            NextPrimary {
                key: "k2".into(),
                entry: Some(long_entry.clone()),
            },
            42,
            true,
        );
        assert_eq!(actual_long, expected_long);
        assert_eq!(actual_long.len(), 1);
        assert!(
            lody_app_protocol::next::encoded_len(
                &actual_long[0].body,
                next_message::MAX_BODY_ESCAPED_BYTES as u32,
            )
            .is_ok()
        );
        assert!(matches!(
            actual_long[0].detail,
            Some(RowDetail::Message {
                truncated: true,
                ..
            })
        ));

        // Media labels, operation completions, system notices, hidden entries, and legacy compact turns.
        let media = json!({
            "id": "u-media",
            "role": "user",
            "items": [
                { "type": "text", "text": "See attached" },
                { "type": "image", "name": "pic.png" },
                { "type": "file", "fileName": "report.pdf", "sourcePath": "/secret/path" }
            ]
        });
        let op = json!({
            "id": "sys-op",
            "role": "system",
            "items": [{
                "type": "operation_completion",
                "operationId": "op-9",
                "operationKind": "session_create",
                "completion": { "type": "result", "value": { "items": [{ "status": "succeeded", "target": { "sessionId": "s-2" } }] } }
            }]
        });
        let notice = json!({
            "id": "sys-switch",
            "role": "system",
            "items": [{ "type": "system_notice", "name": "agent_switched", "meta": { "secret": true } }]
        });
        let hidden = json!({
            "id": "a-hidden",
            "role": "assistant",
            "items": [{ "type": "tool_call", "title": "Bash", "rawInput": { "cmd": "env" } }]
        });
        let compact = json!({
            "lodyTurnId": "cmp-1",
            "userPrompt": "question",
            "assistantBlocks": [{ "kind": "text", "text": "answer" }]
        });
        for entry in [media, op, notice, hidden] {
            let expected = next_message::project(&entry);
            let (_, actual) = project_primary_messages(
                NextPrimary {
                    key: "k".into(),
                    entry: Some(entry),
                },
                9,
                true,
            );
            assert_eq!(actual, expected);
        }
        let mut expected_compact_rev = next_message::project(&compact);
        expected_compact_rev.reverse();
        assert_eq!(expected_compact_rev.len(), 2);
        let (_, actual_compact_rev) = project_primary_messages(
            NextPrimary {
                key: "kc".into(),
                entry: Some(compact),
            },
            9,
            true,
        );
        assert_eq!(actual_compact_rev, expected_compact_rev);
    }

    #[test]
    fn project_history_page_enforces_exact_wire_budget_and_cursor_semantics() {
        let scope = ScopeId(1);
        let ws = WorkspaceId("ws-test".into());

        let make_req = |id: u32,
                        reverse: bool,
                        boundary: Option<&str>,
                        window: Window,
                        expected_cursor: Option<HistoryCursor>| {
            let guard = PendingRead::in_process(scope, id, window.clone()).expect("guard");
            HistoryPageRequest {
                id,
                guard,
                workspace_id: ws.clone(),
                session_id: "s-1".into(),
                machine_id: "m-1".into(),
                shown_revision: 7,
                shown_visibility: [1u8; 32],
                reverse,
                boundary: boundary.map(ToOwned::to_owned),
                expected_cursor,
                window,
            }
        };

        // 3 rows of ~28 KiB each: exact encoded_len budget keeps the newest 2 and trims the oldest.
        let body = "a".repeat(28 * 1024);
        let entries = vec![
            NextPrimary {
                key: "k3".into(),
                entry: Some(
                    json!({ "id": "m3", "role": "assistant", "items": [{ "type": "text", "text": &body }] }),
                ),
            },
            NextPrimary {
                key: "k2".into(),
                entry: Some(
                    json!({ "id": "m2", "role": "user", "items": [{ "type": "text", "text": &body }] }),
                ),
            },
            NextPrimary {
                key: "k1".into(),
                entry: Some(
                    json!({ "id": "m1", "role": "assistant", "items": [{ "type": "text", "text": &body }] }),
                ),
            },
        ];
        let roost = NextRoostPage {
            revision: 100,
            scanned: entries.len(),
            entries,
            more: false,
            partial: false,
            continuation: None,
        };
        let window = Window {
            at: Position::Tail,
            rows: 10,
            bytes: MESSAGE_BYTES,
        };
        let (page, cursor) =
            project_history_page(scope, make_req(1, true, None, window, None), 1, 1, roost)
                .expect("budgeted page");
        assert_eq!(page.page.items.len(), 2);
        assert_eq!(page.page.items[0].id, "m2");
        assert_eq!(page.page.items[1].id, "m3");
        assert_eq!(
            cursor.before,
            Some((format_cursor('o', 1, 1, "k2"), "k2".into()))
        );
        assert!(cursor.after.is_none());
        assert_eq!(page.page.info.coverage, crate::MobileNextCoverage::Partial);

        // Single oversized row under a tight budget triggers UTF-8 safe halving while preserving version.
        let utf8_body = "你好世界".repeat(200);
        let raw_entry = json!({
            "id": "m-big",
            "role": "assistant",
            "userTurnId": "u-big",
            "items": [{ "type": "text", "text": utf8_body }]
        });
        let expected_ver = next_message::project(&raw_entry)[0].version;
        let tight = Window {
            at: Position::Tail,
            rows: 1,
            bytes: 1024,
        };
        let (shrunk, _) = project_history_page(
            scope,
            make_req(2, true, None, tight, None),
            1,
            1,
            NextRoostPage {
                revision: 101,
                scanned: 1,
                entries: vec![NextPrimary {
                    key: "kb".into(),
                    entry: Some(raw_entry),
                }],
                more: false,
                partial: false,
                continuation: None,
            },
        )
        .expect("halved page");
        assert_eq!(shrunk.page.items.len(), 1);
        assert_eq!(shrunk.page.items[0].version, expected_ver.0);
        assert!(matches!(
            shrunk.page.items[0].detail,
            Some(crate::MobileNextDetail::Message {
                truncated: true,
                ..
            })
        ));
        assert_eq!(
            shrunk.page.info.coverage,
            crate::MobileNextCoverage::Partial
        );

        // Empty hidden-only page with continuation preserves outgoing cursor.
        let (empty_page, empty_cursor) = project_history_page(
            scope,
            make_req(
                3,
                true,
                None,
                Window {
                    at: Position::Tail,
                    rows: 10,
                    bytes: MESSAGE_BYTES,
                },
                None,
            ),
            1,
            1,
            NextRoostPage {
                revision: 102,
                scanned: 1,
                entries: vec![NextPrimary {
                    key: "kh".into(),
                    entry: Some(json!({
                        "id": "h1",
                        "role": "assistant",
                        "items": [{ "type": "tool_call", "title": "Read" }]
                    })),
                }],
                more: true,
                partial: false,
                continuation: Some("kh".into()),
            },
        )
        .expect("empty continuation page");
        assert!(empty_page.page.items.is_empty());
        assert_eq!(
            empty_cursor.before,
            Some((format_cursor('o', 1, 1, "kh"), "kh".into()))
        );
    }

    #[test]
    fn opaque_cursor_format_stays_within_limit_and_matches_sdk_position() {
        let boundary = "a".repeat(32);
        let tok = format_cursor('o', u64::MAX, u64::MAX, &boundary);
        assert!(tok.len() <= MAX_CURSOR_BYTES);
        let guard = PendingRead::in_process(
            ScopeId(1),
            1,
            Window {
                at: Position::Before(tok),
                rows: 10,
                bytes: MESSAGE_BYTES,
            },
        );
        assert!(guard.is_ok());
    }

    #[test]
    fn close_advances_request_clears_busy_and_record_shown_checks_cursor_and_machine() {
        let mut hs = HistoryState::default();
        let v1 = [1u8; 32];
        let v2 = [2u8; 32];
        hs.record_shown(7, v1, vec![("s-1".into(), "m-1".into())]);
        hs.request = 4;
        hs.busy = true;
        hs.cursor = Some(HistoryCursor {
            history_id: 1,
            epoch: 1,
            source_revision: 100,
            shown_revision: 7,
            shown_visibility: v1,
            session_id: "s-1".into(),
            machine_id: "m-1".into(),
            before: None,
            after: None,
        });

        // close() drops busy/cursor while advancing request monotonically so late publish fails.
        hs.close();
        assert!(!hs.busy);
        assert_eq!(hs.request, 5);
        assert!(hs.cursor.is_none());

        // Machine change on the same revision/visibility invalidates matches_shown and cursor.
        hs.cursor = Some(HistoryCursor {
            history_id: 2,
            epoch: 1,
            source_revision: 101,
            shown_revision: 7,
            shown_visibility: v1,
            session_id: "s-1".into(),
            machine_id: "m-1".into(),
            before: None,
            after: None,
        });
        assert!(!hs.matches_shown("s-1", "m-2", 7, &v1));
        hs.record_shown(7, v1, vec![("s-1".into(), "m-2".into())]);
        assert!(hs.cursor.is_none());

        // Visibility change clears cursor and previous shown sessions.
        hs.cursor = Some(HistoryCursor {
            history_id: 3,
            epoch: 1,
            source_revision: 102,
            shown_revision: 7,
            shown_visibility: v1,
            session_id: "s-1".into(),
            machine_id: "m-2".into(),
            before: None,
            after: None,
        });
        hs.record_shown(7, v2, vec![("s-2".into(), "m-2".into())]);
        assert!(hs.cursor.is_none());
        assert!(!hs.shown_sessions.contains_key("s-1"));
        assert!(hs.shown_sessions.contains_key("s-2"));

        // Evicting a session referenced by cursor invalidates it.
        hs.cursor = Some(HistoryCursor {
            history_id: 4,
            epoch: 1,
            source_revision: 103,
            shown_revision: 7,
            shown_visibility: v2,
            session_id: "s-2".into(),
            machine_id: "m-2".into(),
            before: None,
            after: None,
        });
        let filler: Vec<(String, String)> = (0..MAX_SHOWN_SESSIONS)
            .map(|i| (format!("z-{i:03}"), "m-2".into()))
            .collect();
        hs.record_shown(7, v2, filler);
        assert!(!hs.shown_sessions.contains_key("s-2"));
        assert!(hs.cursor.is_none());

        // History ticket space (bit 63 set) is disjoint from directory ticket space.
        let scope = 7u32;
        let dir_ticket = (u64::from(scope) << 32) | u64::from(u32::MAX);
        let hist_ticket = HISTORY_TICKET_TAG | (u64::from(scope) << 32) | 1u64;
        assert_ne!(dir_ticket, hist_ticket);
        assert_eq!(dir_ticket & HISTORY_TICKET_TAG, 0);
        assert_ne!(hist_ticket & HISTORY_TICKET_TAG, 0);
    }
}
