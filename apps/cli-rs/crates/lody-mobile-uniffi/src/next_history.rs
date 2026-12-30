//! Bounded, authorized plaintext cloud history paging for `MobileNextSession`.
//!
//! Reuses the scene's existing `NextCloudReader` and opens `NextCloudHistory`
//! strictly for sessions already delivered through `take_directory`. No machine
//! ID, credential, raw Roost document, or arbitrary query crosses UniFFI.

use super::{MobileNextSession, port};
use crate::{MobileNextError as Error, MobileNextPage};
use lody_app_protocol::next::{
    Consistency, Coverage, MESSAGE_BYTES, Message, Page, PageInfo, Position, Reply, Revision,
    RowDetail, Snapshot, Sync as PageSync, TurnId, Window,
};
use lody_client::desktop_workspace::{
    NextCloudHistory, NextCloudReader, NextPrimary, NextRoostPage,
};
use lody_client_sdk::PendingRead;
use lody_ports::{MonotonicMs, SessionId};
use serde_json::Value;
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use tokio::sync::watch;

#[path = "next_input.rs"]
mod input;
pub use input::{MobileNextInputOutcome, MobileNextInputState, MobileNextInputTarget};

const MAX_HISTORY_ROWS: u8 = 40;
const MAX_SHOWN_SESSIONS: usize = 128;
const MAX_CURSOR_BYTES: usize = 96;
const MAX_BODY_BYTES: usize = 16 * 1024;
const MAX_DELIVERY_MS: u64 = 5_000;
const ROW_OVERHEAD_BYTES: usize = 128;
const PAGE_BUDGET_BYTES: usize = MESSAGE_BYTES.saturating_sub(512) as usize;
const HISTORY_TICKET_TAG: u64 = 1u64 << 63;
const MAX_HISTORY_SCOPE: u32 = 1u32 << 31;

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

struct HistoryRead {
    id: u32,
    guard: PendingRead,
    session_id: String,
    machine_id: String,
    shown_revision: u64,
    shown_visibility: [u8; 32],
    reader: NextCloudReader,
    active: Option<(u64, u64, Arc<NextCloudHistory>)>,
    reverse: bool,
    boundary: Option<String>,
    expected_cursor: Option<HistoryCursor>,
    limit: usize,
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

fn truncate_utf8(raw: &str, max_bytes: usize) -> (&str, bool) {
    if raw.len() <= max_bytes {
        return (raw, false);
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    (raw.get(..end).unwrap_or_default(), true)
}

fn fnv1a_32(parts: &[&str]) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for part in parts {
        for &b in part.as_bytes() {
            hash ^= u32::from(b);
            hash = hash.wrapping_mul(0x0100_0193);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

fn extract_visible_text(entry: &Value) -> String {
    let mut out = String::new();
    if let Some(items) = entry.get("items").and_then(Value::as_array) {
        for item in items {
            if item.get("type").and_then(Value::as_str) != Some("text") {
                continue;
            }
            if let Some(text) = item.get("text").and_then(Value::as_str)
                && !text.is_empty()
            {
                if !out.is_empty() {
                    out.push_str("\n\n");
                }
                out.push_str(text);
                if out.len() >= MAX_BODY_BYTES {
                    break;
                }
            }
        }
    } else if let Some(text) = entry.get("content").and_then(Value::as_str) {
        out.push_str(text);
    }
    out
}

fn project_primary(
    primary: NextPrimary,
    remaining_bytes: usize,
) -> Option<(String, Message, usize)> {
    let key = primary.key;
    let max_body = remaining_bytes
        .saturating_sub(ROW_OVERHEAD_BYTES)
        .min(MAX_BODY_BYTES);
    let Some(entry) = primary.entry else {
        if remaining_bytes < ROW_OVERHEAD_BYTES {
            return None;
        }
        let ver = Revision(fnv1a_32(&[&key, "unavailable"]));
        let msg = Message {
            id: TurnId(key.clone()),
            version: ver,
            body: String::new(),
            detail: Some(RowDetail::Unavailable {}),
        };
        return Some((key, msg, ROW_OVERHEAD_BYTES));
    };
    if remaining_bytes < ROW_OVERHEAD_BYTES {
        return None;
    }
    let id = entry
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .unwrap_or(&key)
        .to_owned();
    let role = match entry.get("role").and_then(Value::as_str) {
        Some("user") => "user",
        Some("system") => "system",
        _ => "assistant",
    };
    let turn_id = entry
        .get("turnId")
        .or_else(|| entry.get("userTurnId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .map(ToOwned::to_owned);
    let raw_text = extract_visible_text(&entry);
    let (body_slice, truncated) = truncate_utf8(&raw_text, max_body);
    let body = body_slice.to_owned();
    let cost = ROW_OVERHEAD_BYTES
        .saturating_add(id.len())
        .saturating_add(body.len());
    let ver = Revision(fnv1a_32(&[&id, role, &body]));
    let msg = Message {
        id: TurnId(id),
        version: ver,
        body,
        detail: Some(RowDetail::Message {
            role: role.to_owned(),
            turn_id,
            truncated,
        }),
    };
    Some((key, msg, cost))
}

fn format_cursor(dir: char, history_id: u64, epoch: u64, boundary: &str) -> String {
    format!("{dir}{history_id:x}-{epoch:x}-{boundary}")
}

fn project_history_page(
    scope: lody_app_protocol::next::ScopeId,
    read: HistoryRead,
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

    let mut entries = roost_page.entries;
    if read.reverse {
        // `reverse == true` returns newest-to-oldest; emit oldest-to-newest so
        // `items.first()` is oldest (`before`) and `items.last()` is newest (`after`).
        entries.reverse();
    }

    let mut remaining = PAGE_BUDGET_BYTES;
    let mut emitted_keys: Vec<String> = Vec::with_capacity(entries.len());
    let mut items: Vec<Message> = Vec::with_capacity(entries.len());
    let mut budget_trimmed = false;

    if read.reverse {
        // Preserve the newest messages when trimming for byte budget.
        for primary in entries.into_iter().rev() {
            match project_primary(primary, remaining) {
                Some((key, msg, cost)) => {
                    remaining = remaining.saturating_sub(cost);
                    emitted_keys.push(key);
                    items.push(msg);
                }
                None => {
                    budget_trimmed = true;
                    break;
                }
            }
        }
        emitted_keys.reverse();
        items.reverse();
    } else {
        for primary in entries {
            match project_primary(primary, remaining) {
                Some((key, msg, cost)) => {
                    remaining = remaining.saturating_sub(cost);
                    emitted_keys.push(key);
                    items.push(msg);
                }
                None => {
                    budget_trimmed = true;
                    break;
                }
            }
        }
    }

    let has_older = if read.reverse {
        budget_trimmed || roost_page.more
    } else {
        read.boundary.is_some()
    };
    let has_newer = if read.reverse {
        read.boundary.is_some()
    } else {
        budget_trimmed || roost_page.more
    };

    let older_boundary = if has_older {
        if read.reverse && !budget_trimmed {
            roost_page
                .continuation
                .clone()
                .or_else(|| emitted_keys.first().cloned())
        } else {
            emitted_keys.first().cloned()
        }
    } else {
        None
    };
    let newer_boundary = if has_newer {
        if !read.reverse && !budget_trimmed {
            roost_page
                .continuation
                .clone()
                .or_else(|| emitted_keys.last().cloned())
        } else {
            emitted_keys.last().cloned()
        }
    } else {
        None
    };

    let before = older_boundary.map(|b| (format_cursor('o', history_id, epoch, &b), b));
    let after = newer_boundary.map(|b| (format_cursor('n', history_id, epoch, &b), b));
    let next_cursor = HistoryCursor {
        history_id,
        epoch,
        source_revision,
        shown_revision: read.shown_revision,
        shown_visibility: read.shown_visibility,
        session_id: read.session_id.clone(),
        machine_id: read.machine_id.clone(),
        before: before.clone(),
        after: after.clone(),
    };

    let coverage = if budget_trimmed || roost_page.partial {
        Coverage::Partial
    } else {
        Coverage::Complete
    };
    let revision = Revision(read.id);
    let snapshot = Snapshot {
        scope_id: scope,
        push: None,
        page: Page {
            items,
            revision,
            info: PageInfo {
                before: before.map(|(tok, _)| tok),
                after: after.map(|(tok, _)| tok),
                consistency: Consistency::Snapshot,
                coverage,
                sync: PageSync::Local,
            },
        },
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
        let guard = PendingRead::in_process(
            self.scope,
            id,
            Window {
                at,
                rows: u16::from(limit),
                bytes: MESSAGE_BYTES,
            },
        )?;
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
            id,
            guard,
            session_id,
            machine_id,
            shown_revision,
            shown_visibility,
            reader,
            active,
            reverse,
            boundary,
            expected_cursor,
            limit: usize::from(limit),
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
                if read.expected_cursor.is_some() {
                    return Err(Error::Stale);
                }
                // `NextCloudHistory::drop` cancels this internal token when retired.
                let h = read
                    .reader
                    .history(
                        SessionId(read.session_id.clone()),
                        &read.machine_id,
                        Default::default(),
                    )
                    .await
                    .map_err(port)?;
                (Arc::new(h), 0, 0)
            }
        };
        let page = handle
            .page(read.reverse, read.boundary.as_deref(), read.limit)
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
        if read.id != state.history.request || !state.history.busy {
            return Err(Error::Stale);
        }
        state.history.busy = false;
        state.check_access()?;
        if !state.history.matches_shown(
            &read.session_id,
            &read.machine_id,
            read.shown_revision,
            &read.shown_visibility,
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
        let session_id = read.session_id.clone();
        let machine_id = read.machine_id.clone();
        let shown_revision = read.shown_revision;
        let shown_visibility = read.shown_visibility;
        let (page, next_cursor) =
            project_history_page(self.scope, read, history_id, epoch, fetched.page)?;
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
    fn project_primary_preserves_unavailable_and_truncates_utf8_safely() {
        let (k, unavail, cost) = project_primary(
            NextPrimary {
                key: "k1".into(),
                entry: None,
            },
            ROW_OVERHEAD_BYTES,
        )
        .expect("unavailable row");
        assert_eq!(k, "k1");
        assert_eq!(cost, ROW_OVERHEAD_BYTES);
        assert_eq!(unavail.detail, Some(RowDetail::Unavailable {}));

        let big = "中".repeat(MAX_BODY_BYTES);
        let (_, msg, _) = project_primary(
            NextPrimary {
                key: "k2".into(),
                entry: Some(json!({
                    "id": "m2",
                    "role": "assistant",
                    "items": [{ "type": "text", "text": big }]
                })),
            },
            PAGE_BUDGET_BYTES,
        )
        .expect("truncated row");
        assert!(msg.body.len() <= MAX_BODY_BYTES);
        assert!(matches!(
            msg.detail,
            Some(RowDetail::Message {
                truncated: true,
                ..
            })
        ));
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
