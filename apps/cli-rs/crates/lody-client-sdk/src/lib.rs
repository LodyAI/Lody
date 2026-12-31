#![forbid(unsafe_code)]
#![no_std]
#![cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]

//! Per-window client state for the experimental protocol.

extern crate alloc;

pub mod transport;
pub mod window;

#[cfg(not(feature = "atomic-ids"))]
use alloc::rc::Rc;
#[cfg(feature = "atomic-ids")]
use alloc::sync::Arc;
#[cfg(not(feature = "atomic-ids"))]
use core::cell::Cell;
use core::marker::PhantomData;
#[cfg(feature = "atomic-ids")]
use core::sync::atomic::{AtomicU32, Ordering};
use lody_app_protocol::next::{
    Ack, CONTROL_BYTES, Call, CallCancelParams, Capabilities, Change, Changed, CommandReply, Error,
    InputKey, Invalidation, MESSAGE_BYTES, Notice, Page, PageRequest, Patch, PointQuery, PointRead,
    RangeRead, RangeResult, RangeWindow, Read, Receipt, Refresh, RefreshResult, Reply, Request,
    Revision, ScopeId, Snapshot, StopOutcome, StopTurn, Submit, TurnId, Watch, WatchCloseParams,
    WatchId, Window, check_size, encoded_len, validate_page,
};

#[cfg(not(feature = "atomic-ids"))]
type Sequence = Rc<Cell<u32>>;
#[cfg(feature = "atomic-ids")]
type Sequence = Arc<AtomicU32>;

#[cfg(not(feature = "atomic-ids"))]
fn next_call(next: &Sequence, request: Request) -> Result<Call, Error> {
    let id = next.get();
    let call = Call { id, request };
    check_size(&call, MESSAGE_BYTES)?;
    next.set(id.checked_add(1).ok_or(Error::Closed)?);
    Ok(call)
}

// Only the sequence is shared, never page data. Do not wrap at exhaustion
// or reuse an ID when cancel/close retires a pending request.
#[cfg(feature = "atomic-ids")]
fn next_call(next: &Sequence, request: Request) -> Result<Call, Error> {
    let mut call = Call {
        id: next.load(Ordering::Relaxed),
        request,
    };
    loop {
        check_size(&call, MESSAGE_BYTES)?;
        let after = call.id.checked_add(1).ok_or(Error::Closed)?;
        match next.compare_exchange(call.id, after, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return Ok(call),
            Err(current) => call.id = current,
        }
    }
}

/// One direction on a single authenticated connection. The host creates a fresh
/// instance on reconnect and routes only events from that generation to it.
pub struct Connection {
    caps: Capabilities,
    next: Sequence,
}

impl Connection {
    /// The renderer receives negotiated capabilities, never host credentials.
    pub fn new(caps: Capabilities) -> Self {
        Self {
            caps,
            #[cfg(not(feature = "atomic-ids"))]
            next: Rc::new(Cell::new(1)),
            #[cfg(feature = "atomic-ids")]
            next: Arc::new(AtomicU32::new(1)),
        }
    }

    fn request(&self, request: Request) -> Result<Call, Error> {
        next_call(&self.next, request)
    }

    /// Scope comes from the authorized attachment. Recording it before the
    /// first reply lets the host invalidate an in-flight initial read.
    pub fn observe(&self, scope: ScopeId, watch: Watch) -> Result<(View, Call), Error> {
        watch.validate(self.caps)?;
        let call = self.request(Request::Watch(watch.clone()))?;
        let view = View {
            next: Sequence::clone(&self.next),
            view_delta: self.caps.view_delta,
            scope,
            id: WatchId(call.id),
            watch,
            baseline: None,
            baseline_bytes: 0,
            state: State::Waiting(call.id),
            applied: 0,
            acknowledged: 0,
            retries: 0,
        };
        Ok((view, call))
    }

    /// Issue a one-shot authorized page read without creating a subscription.
    /// Recording `scope` before the reply lets `PendingRead::invalidate` kill
    /// an in-flight read before data arrives.
    pub fn read(&self, scope: ScopeId, request: PageRequest) -> Result<(PendingRead, Call), Error> {
        request.validate(self.caps)?;
        let window = request.window.clone();
        let call = self.request(Request::Read(Read::Page(request)))?;
        let pending = PendingRead::in_process(scope, call.id, window)?;
        Ok((pending, call))
    }

    /// Freeze an input with a separate wire ID. Only the service decides
    /// whether recovery of an earlier acceptance is safe.
    pub fn submit(&self, input: Submit) -> Result<Call, Error> {
        input.validate(self.caps)?;
        self.request(Request::Submit(input))
    }

    /// Prepare a submission and retain only the scope and original business key.
    pub fn submit_tracked(
        &self,
        scope: ScopeId,
        input: Submit,
    ) -> Result<(PendingReceipt, Call), Error> {
        let key = input.key();
        let call = self.submit(input)?;
        Ok((PendingReceipt::new(scope, call.id, key), call))
    }

    /// An unknown outcome can be reconciled without resubmitting any input.
    pub fn input_receipt(
        &self,
        scope: ScopeId,
        key: InputKey,
    ) -> Result<(PendingReceipt, Call), Error> {
        key.validate(self.caps)?;
        let call = self.request(Request::Read(Read::Point(PointRead {
            query: PointQuery::InputReceipt(key.clone()),
        })))?;
        Ok((PendingReceipt::new(scope, call.id, key), call))
    }

    /// Request cancellation of exactly the observed activity.
    pub fn stop_turn(
        &self,
        scope: ScopeId,
        request: StopTurn,
    ) -> Result<(PendingStop, Call), Error> {
        request.validate(self.caps)?;
        let call = self.request(Request::StopTurn(request.clone()))?;
        check_size(&call, CONTROL_BYTES)?;
        Ok((PendingStop::new(scope, call.id, request), call))
    }

    /// Issue a control-lane `watch/close` request for the given watch ID.
    pub fn watch_close(&self, watch_id: WatchId) -> Result<Call, Error> {
        let req = Request::WatchClose(WatchCloseParams { watch_id });
        req.validate(self.caps)?;
        let call = self.request(req)?;
        check_size(&call, CONTROL_BYTES)?;
        Ok(call)
    }

    /// Issue a control-lane `call/cancel` request for a pending read ID.
    pub fn call_cancel(&self, id: u32) -> Result<Call, Error> {
        let req = Request::CallCancel(CallCancelParams { id });
        req.validate(self.caps)?;
        let call = self.request(req)?;
        check_size(&call, CONTROL_BYTES)?;
        Ok(call)
    }

    /// Issue a one-shot version-pinned `Read::Range` slice request.
    pub fn read_range(
        &self,
        scope: ScopeId,
        request: RangeRead,
    ) -> Result<(PendingRange, Call), Error> {
        request.validate(self.caps)?;
        let expected_id = request.query.id.clone();
        let expected_version = request.query.version;
        let window = request.range.clone();
        let call = self.request(Request::Read(Read::Range(request)))?;
        Ok((
            PendingRange {
                scope,
                id: call.id,
                expected_id,
                expected_version,
                window,
                revoked: false,
            },
            call,
        ))
    }

    /// Atomically move an existing watch to a new window while preserving its query.
    pub fn observe_replace(
        &self,
        scope: ScopeId,
        old_watch_id: WatchId,
        mut watch: Watch,
    ) -> Result<(View, Call), Error> {
        if old_watch_id.0 == 0 {
            return Err(Error::InvalidRequest);
        }
        watch.replace = Some(old_watch_id);
        self.observe(scope, watch)
    }
}

/// One-shot pending `Read::Range` request bound to scope, ID, version, and window.
pub struct PendingRange {
    scope: ScopeId,
    id: u32,
    expected_id: TurnId,
    expected_version: Revision,
    window: RangeWindow,
    revoked: bool,
}

impl PendingRange {
    /// Immediately poison this in-flight range read when its scope is invalidated.
    pub fn invalidate(&mut self, event: Invalidation) {
        if event.scope_id == self.scope {
            self.revoked = true;
        }
    }

    /// Verify correlation, scope, version pin, progression, and budget.
    pub fn receive(self, reply: Reply<RangeResult>) -> Result<RangeResult, Error> {
        if self.revoked {
            return Err(Error::Closed);
        }
        if reply.id != self.id {
            return Err(Error::Stale);
        }
        let result = reply.result;
        if result.scope_id != self.scope {
            return Err(Error::Unauthorized);
        }
        if result.id != self.expected_id || result.version != self.expected_version {
            return Err(Error::Stale);
        }
        result.validate(self.id, &self.window)?;
        Ok(result)
    }
}

/// An input submission and its receipt query share the same business key.
pub type PendingReceipt = PendingCommand<InputKey, Receipt>;
/// Cancellation replies never stand in for a terminal turn state.
pub type PendingStop = PendingCommand<StopTurn, StopOutcome>;

/// One response on one attachment. Dropping this handle cannot retry the action.
pub struct PendingCommand<K, T> {
    scope: ScopeId,
    id: u32,
    key: K,
    revoked: bool,
    result: PhantomData<T>,
}

impl<K: PartialEq, T> PendingCommand<K, T> {
    fn new(scope: ScopeId, id: u32, key: K) -> Self {
        Self {
            scope,
            id,
            key,
            revoked: false,
            result: PhantomData,
        }
    }

    /// A late response can never revive this authorization.
    pub fn invalidate(&mut self, event: Invalidation) {
        self.revoked |= event.scope_id == self.scope;
    }

    /// Correlate the response to the attachment, request and original business key.
    pub fn receive(self, reply: CommandReply<K, T>) -> Result<T, Error> {
        if self.revoked {
            return Err(Error::Closed);
        }
        if self.scope != reply.scope_id {
            return Err(Error::Unauthorized);
        }
        if self.id != reply.id || self.key != reply.key {
            return Err(Error::Stale);
        }
        Ok(reply.result)
    }
}

/// One-shot pending `view/read` page request. Consumed by [`Self::receive`],
/// so it never caches pages or turns into a subscription.
pub struct PendingRead {
    scope: ScopeId,
    id: u32,
    window: Window,
    revoked: bool,
}

impl PendingRead {
    /// Use the same reply checks for a host operation that already runs in
    /// process. The host owns the unique request ID and authorizes its source.
    /// This guard conveys no access to the source and never opens a transport.
    pub fn in_process(scope: ScopeId, id: u32, window: Window) -> Result<Self, Error> {
        if !(1..=lody_app_protocol::next::MAX_ROWS).contains(&window.rows)
            || !(1..=MESSAGE_BYTES).contains(&window.bytes)
        {
            return Err(Error::InvalidRequest);
        }
        Ok(Self {
            scope,
            id,
            window,
            revoked: false,
        })
    }

    /// Immediately poison this in-flight read if its scope is invalidated.
    pub fn invalidate(&mut self, event: Invalidation) {
        if event.scope_id == self.scope {
            self.revoked = true;
        }
    }

    /// Validate identity, scope, absence of push credits, and window limits
    /// before returning the single page.
    pub fn receive(self, reply: Reply<Snapshot>) -> Result<Page, Error> {
        if self.revoked {
            return Err(Error::Closed);
        }
        if reply.id != self.id {
            return Err(Error::Stale);
        }
        let snapshot = reply.result;
        if snapshot.scope_id != self.scope {
            return Err(Error::Unauthorized);
        }
        if snapshot.push.is_some() {
            return Err(Error::InvalidRequest);
        }
        snapshot.validate(self.id, &self.window)?;
        Ok(snapshot.page)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Waiting(u32),
    Live,
    Dirty(u32),
    Refreshing { id: u32, seq: u32 },
    Backoff { id: u32, seq: u32 },
    Verifying { id: u32, seq: u32 },
    Closed,
    Revoked,
}

/// Only the current projection is owned here. New windows have independent
/// sequence numbers, credits and lifecycle even when they show the same session.
pub struct View {
    next: Sequence,
    view_delta: Option<u8>,
    scope: ScopeId,
    id: WatchId,
    watch: Watch,
    baseline: Option<Snapshot>,
    baseline_bytes: u32,
    state: State,
    applied: u32,
    acknowledged: u32,
    retries: u8,
}

/// A hint never acknowledges a missing patch. Send exactly one refresh.
#[derive(Debug, PartialEq, Eq)]
pub enum Update {
    Applied,
    Refresh,
    Duplicate,
    Closed,
}

/// Read retries are scoped to the failed request. A timer alone cannot prove access.
#[derive(Debug, PartialEq, Eq)]
pub enum Retry {
    Backoff(u8),
    AwaitAccess(ScopeId),
}

fn u32_digits(n: u32) -> i64 {
    i64::from(n.max(1).ilog10()) + 1
}

impl View {
    pub fn id(&self) -> WatchId {
        self.id
    }
    pub fn page(&self) -> Option<&Page> {
        self.baseline.as_ref().map(|v| &v.page)
    }

    /// Validate the identity and bytes of the initial page or a refresh before
    /// exposing it. A refresh supersedes the dirty hint and all earlier patches.
    pub fn receive(&mut self, reply: Reply<Snapshot>) -> Result<(), Error> {
        let (id, covered) = match self.state {
            State::Waiting(id) => (id, 0),
            State::Refreshing { id, seq } => (id, seq),
            State::Closed | State::Revoked => return Err(Error::Closed),
            _ => return Err(Error::Stale),
        };
        if reply.id != id {
            return Err(Error::Stale);
        }
        let next = reply.result;
        if next.scope_id != self.scope {
            self.revoke();
            return Err(Error::Unauthorized);
        }
        let allowed = match (self.watch.push, next.push) {
            (_, None) => true,
            (Some(req), Some(grant)) => {
                self.view_delta == Some(1)
                    && (1..=req.frames).contains(&grant.frames)
                    && (1..=req.bytes).contains(&grant.bytes)
                    && (!grant.replace || req.replace)
            }
            _ => false,
        };
        if !allowed || self.baseline.as_ref().is_some_and(|v| v.push != next.push) {
            self.close();
            return Err(Error::InvalidRequest);
        }
        let reply_bytes = match next.validated_len(id, &self.watch.window) {
            Ok(bytes) => bytes,
            Err(reason) => {
                self.close();
                return Err(reason);
            }
        };
        let limit = self.watch.window.bytes.min(MESSAGE_BYTES);
        let adjusted = i64::from(reply_bytes) + u32_digits(self.id.0) - u32_digits(id);
        let baseline_bytes = match u32::try_from(adjusted).ok().filter(|&n| n <= limit) {
            Some(bytes) => bytes,
            None => {
                self.close();
                return Err(Error::BudgetTooSmall);
            }
        };
        self.baseline = Some(next);
        self.baseline_bytes = baseline_bytes;
        self.applied = covered;
        self.acknowledged = covered;
        self.state = State::Live;
        Ok(())
    }

    /// Validate a refresh reply carrying either `Unchanged` or a full `Snapshot`.
    /// Returns `Ok(true)` when the baseline page changed and `Ok(false)` for `Unchanged`.
    pub fn receive_refresh(&mut self, reply: Reply<RefreshResult>) -> Result<bool, Error> {
        match reply.result {
            RefreshResult::Snapshot(snapshot) => {
                self.receive(Reply {
                    id: reply.id,
                    result: snapshot,
                })?;
                Ok(true)
            }
            RefreshResult::Unchanged { scope_id, revision } => {
                let (id, seq) = match self.state {
                    State::Refreshing { id, seq } => (id, seq),
                    State::Closed | State::Revoked => return Err(Error::Closed),
                    _ => return Err(Error::Stale),
                };
                if reply.id != id {
                    return Err(Error::Stale);
                }
                if scope_id != self.scope {
                    self.revoke();
                    return Err(Error::Unauthorized);
                }
                if self.baseline.as_ref().map(|b| b.page.revision) != Some(revision) {
                    self.close();
                    return Err(Error::Stale);
                }
                self.applied = seq;
                self.acknowledged = seq;
                self.state = State::Live;
                Ok(false)
            }
        }
    }

    /// Only contiguous changes can move the visible baseline. Any mismatch
    /// retires this subscription so no partial application can be acknowledged.
    pub fn change(&mut self, frame: Changed) -> Result<Update, Error> {
        if frame.watch_id != self.id {
            return Err(Error::Stale);
        }
        if matches!(self.state, State::Closed | State::Revoked) {
            return Err(Error::Closed);
        }
        if frame.seq <= self.applied
            || matches!(self.state,State::Dirty(n)|State::Refreshing{seq:n,..}|State::Backoff{seq:n,..}|State::Verifying{seq:n,..} if n==frame.seq)
        {
            return Ok(Update::Duplicate);
        }
        let result = self.apply(frame);
        if result.is_err() {
            self.close();
        }
        result
    }

    fn apply(&mut self, frame: Changed) -> Result<Update, Error> {
        if matches!(frame.change, Change::Closed) {
            let expected_base = match self.state {
                State::Dirty(seq)
                | State::Refreshing { seq, .. }
                | State::Backoff { seq, .. }
                | State::Verifying { seq, .. } => seq,
                _ => self.applied,
            };
            if expected_base.checked_add(1) != Some(frame.seq) {
                return Err(Error::Gap);
            }
            check_size(&Notice::Changed(frame), CONTROL_BYTES)?;
            self.close();
            return Ok(Update::Closed);
        }
        if self.state != State::Live || self.applied.checked_add(1) != Some(frame.seq) {
            return Err(Error::Gap);
        }
        let current = self.baseline.as_mut().ok_or(Error::Gap)?;
        let seq = frame.seq;
        let limit = match &frame.change {
            Change::Dirty | Change::Closed => CONTROL_BYTES,
            Change::Patch { .. } | Change::Replace { .. } | Change::ReplaceRow { .. } => {
                let push = current.push.ok_or(Error::Unsupported)?;
                if seq.saturating_sub(self.acknowledged) > u32::from(push.frames) {
                    return Err(Error::Gap);
                }
                if matches!(&frame.change, Change::Replace { .. })
                    && (!self.watch.push.is_some_and(|req| req.replace) || !push.replace)
                {
                    return Err(Error::Unsupported);
                }
                push.bytes
            }
        };
        let notice = Notice::Changed(frame);
        check_size(&notice, limit)?;
        let Notice::Changed(frame) = notice else {
            return Err(Error::InvalidRequest);
        };
        match frame.change {
            Change::Closed => {
                self.close();
                Ok(Update::Closed)
            }
            Change::Dirty => {
                self.retries = 0;
                self.state = State::Dirty(seq);
                Ok(Update::Refresh)
            }
            Change::Patch { revision, patch } => {
                let Patch {
                    base,
                    append_text,
                    meta,
                } = patch;
                if base != current.page.revision || revision == base || append_text.text.is_empty()
                {
                    return Err(Error::Gap);
                }
                let row = current
                    .page
                    .items
                    .iter_mut()
                    .find(|m| m.id == append_text.id)
                    .ok_or(Error::Gap)?;
                if row.body.len() != append_text.offset as usize || row.version == meta.row_version
                {
                    return Err(Error::Gap);
                }
                let win_limit = self.watch.window.bytes.min(MESSAGE_BYTES);
                let text_delta = encoded_len(&append_text.text, win_limit)?
                    .checked_sub(2)
                    .ok_or(Error::InvalidRequest)?;
                let old_info_bytes = encoded_len(&current.page.info, win_limit)?;
                let new_info_bytes = encoded_len(&meta.info, win_limit)?;
                let next_bytes = i64::from(self.baseline_bytes)
                    + i64::from(text_delta)
                    + (i64::from(new_info_bytes) - i64::from(old_info_bytes))
                    + (u32_digits(revision.0) - u32_digits(current.page.revision.0))
                    + (u32_digits(meta.row_version.0) - u32_digits(row.version.0));
                let next_bytes = u32::try_from(next_bytes)
                    .ok()
                    .filter(|&n| n <= win_limit)
                    .ok_or(Error::BudgetTooSmall)?;
                row.body
                    .try_reserve(append_text.text.len())
                    .map_err(|_| Error::Busy)?;
                row.body.push_str(&append_text.text);
                row.version = meta.row_version;
                current.page.info = meta.info;
                current.page.revision = revision;
                validate_page(&current.page, &self.watch.window)?;
                self.baseline_bytes = next_bytes;
                self.applied = seq;
                Ok(Update::Applied)
            }
            Change::ReplaceRow {
                base,
                revision,
                id,
                item,
                info,
            } => {
                if base != current.page.revision || revision == base || item.id != id {
                    return Err(Error::Gap);
                }
                let mut replacement = current.clone();
                let row = replacement
                    .page
                    .items
                    .iter_mut()
                    .find(|m| m.id == id)
                    .ok_or(Error::Gap)?;
                if row.version == item.version {
                    return Err(Error::Gap);
                }
                *row = *item;
                replacement.page.info = info;
                replacement.page.revision = revision;
                let next_bytes = replacement.validated_len(self.id.0, &self.watch.window)?;
                *current = replacement;
                self.baseline_bytes = next_bytes;
                self.applied = seq;
                Ok(Update::Applied)
            }
            Change::Replace { base, page } => {
                if base != current.page.revision || page.revision == base {
                    return Err(Error::Gap);
                }
                let replacement = Snapshot {
                    scope_id: current.scope_id,
                    push: current.push,
                    page,
                };
                let next_bytes = replacement.validated_len(self.id.0, &self.watch.window)?;
                *current = replacement;
                self.baseline_bytes = next_bytes;
                self.applied = seq;
                Ok(Update::Applied)
            }
        }
    }

    /// Call when transient buffers have actually been released. Calling once
    /// after several patches returns the newest continuously applied revision.
    pub fn acknowledge(&mut self) -> Option<Ack> {
        if self.state != State::Live || self.applied == self.acknowledged {
            return None;
        }
        let revision = self.baseline.as_ref()?.page.revision;
        self.acknowledged = self.applied;
        Some(Ack {
            watch_id: self.id,
            seen_seq: self.applied,
            revision,
        })
    }

    /// Refreshing the exact hint covers earlier outstanding credit.
    pub fn refresh(&mut self) -> Result<Call, Error> {
        let State::Dirty(seq) = self.state else {
            return Err(Error::Stale);
        };
        let if_revision = self.page().ok_or(Error::Closed)?.revision;
        let call = next_call(
            &self.next,
            Request::Read(Read::Refresh(Refresh {
                watch_id: self.id,
                seen_seq: seq,
                if_revision,
            })),
        )?;
        self.state = State::Refreshing { id: call.id, seq };
        Ok(call)
    }

    /// Settle an explicit failure only for the matching read. The host owns
    /// timers and display deadlines. Unknown outcomes require a new watch.
    pub fn read_failed(&mut self, failed_id: u32, reason: Error) -> Result<Retry, Error> {
        let (id, seq) = match self.state {
            State::Waiting(id) => (id, None),
            State::Refreshing { id, seq } => (id, Some(seq)),
            State::Closed | State::Revoked => return Err(Error::Closed),
            _ => return Err(Error::Stale),
        };
        if id != failed_id {
            return Err(Error::Stale);
        }
        if reason == Error::Unauthorized {
            self.revoke();
            return Err(reason);
        }
        let Some(seq) = seq else {
            self.close();
            return Err(reason);
        };
        if self.retries >= 2 || !matches!(reason, Error::Busy | Error::Unconfirmed) {
            self.close();
            return Err(reason);
        }
        self.retries = self.retries.saturating_add(1);
        if reason == Error::Unconfirmed {
            self.state = State::Verifying { id, seq };
            return Ok(Retry::AwaitAccess(self.scope));
        }
        self.state = State::Backoff { id, seq };
        Ok(Retry::Backoff(self.retries))
    }

    /// Only a new, independently verified decision for the same grant can
    /// resume an unconfirmed refresh. Deadlines do not restart here.
    pub fn access_confirmed(&mut self, failed_id: u32, scope: ScopeId) -> Result<Call, Error> {
        let State::Verifying { id, seq } = self.state else {
            return Err(Error::Stale);
        };
        if id != failed_id || scope != self.scope {
            return Err(Error::Stale);
        }
        self.state = State::Dirty(seq);
        self.refresh()
    }

    /// The timer belongs to one failed request. Cancellation, invalidation or
    /// a late tick for another request can never restart this subscription.
    pub fn retry_refresh(&mut self, failed_id: u32) -> Result<Call, Error> {
        let State::Backoff { id, seq } = self.state else {
            return Err(Error::Stale);
        };
        if id != failed_id {
            return Err(Error::Stale);
        }
        self.state = State::Dirty(seq);
        self.refresh()
    }

    /// Immediately drop sensitive data, even before an initial response arrives.
    pub fn invalidate(&mut self, invalidation: Invalidation) {
        if invalidation.scope_id == self.scope {
            self.revoke();
        }
    }

    fn revoke(&mut self) {
        self.state = State::Revoked;
        self.baseline = None;
        self.baseline_bytes = 0;
    }

    /// Closing a read for a local fault never revokes the user's draft.
    pub fn close(&mut self) {
        if self.state != State::Revoked {
            self.state = State::Closed;
        }
        self.baseline = None;
        self.baseline_bytes = 0;
    }
}

/// Host-verified display rights during loss of contact. The local variants
/// require an independent invalidation path. Times use one monotonic clock.
#[derive(Clone, Copy)]
pub enum Retention {
    LocalFolder,
    LocalCloud { confirmed_ms: u64, expires_ms: u64 },
    RemoteOrUnverified,
}

/// The UI owns its draft. Only independently identifiable unsent user text
/// can survive simple expiry, masked until the same authorization is restored.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DraftAction {
    Keep,
    Mask,
    Clear,
}

/// A disconnected view cannot consume callbacks, submit edits or renew itself.
pub struct Disconnected {
    scope: ScopeId,
    page: Option<Page>,
    deadline: Option<u64>,
    draft: DraftAction,
}

impl View {
    /// Disconnect is terminal for this watch. Reconnect requires a fresh view.
    pub fn disconnect(&mut self, retention: Retention) -> Disconnected {
        let snapshot = self.baseline.take();
        self.close();
        let (deadline, draft) = match retention {
            _ if self.state == State::Revoked => (None, DraftAction::Clear),
            Retention::LocalFolder => (None, DraftAction::Keep),
            Retention::LocalCloud {
                confirmed_ms,
                expires_ms,
            } => (
                Some(expires_ms.min(confirmed_ms.saturating_add(300_000))),
                DraftAction::Keep,
            ),
            Retention::RemoteOrUnverified => (None, DraftAction::Clear),
        };
        Disconnected {
            scope: self.scope,
            page: snapshot
                .filter(|_| draft == DraftAction::Keep)
                .map(|s| s.page),
            deadline,
            draft,
        }
    }
}

impl Disconnected {
    /// Schedule expiry even when the device is offline. The host must check
    /// again before every draw or after resuming from suspension.
    pub fn deadline(&self) -> Option<u64> {
        self.deadline
    }

    /// No authorization clock can be renewed by a failed lookup.
    pub fn display(&mut self, now_ms: u64) -> (Option<&Page>, DraftAction) {
        if self.deadline.is_some_and(|at| now_ms >= at) {
            self.page = None;
            self.deadline = None;
            self.draft = DraftAction::Mask;
        }
        (self.page.as_ref(), self.draft)
    }

    /// A definitive denial or lock prevails even after the timer expired.
    pub fn invalidate(&mut self, event: Invalidation) {
        if self.scope == event.scope_id {
            self.page = None;
            self.deadline = None;
            self.draft = DraftAction::Clear;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::string::ToString;
    use lody_app_protocol::next::{
        AppendText, ClientRole, Consistency, Coverage, Field, Message, Meta, PageInfo, Projection,
        Push, Query, Revision, SessionId, Sync, TurnId, WorkspaceId,
    };

    const SCOPE: ScopeId = ScopeId(7);
    const CAPS: Capabilities = Capabilities {
        role: ClientRole::UiClient,
        history: true,
        submit: true,
        input_receipt: true,
        turn_stop: true,
        view_delta: Some(1),
    };

    #[test]
    fn reconnect_and_reused_wire_ids_cannot_confirm_another_input_or_turn() -> Result<(), Error> {
        use lody_app_protocol::next::{InputId, MachineId, SendMode, Target};

        let input = Submit {
            target: Target {
                workspace_id: WorkspaceId("lw_test".into()),
                session_id: SessionId("s1".into()),
                machine_id: MachineId("m1".into()),
            },
            input_id: InputId("original".into()),
            mode: SendMode::Send {},
            text: "once".into(),
            attachments: alloc::vec![],
            quotes: alloc::vec![],
            run_config: None,
            create_session: None,
        };
        let key = input.key();
        let (pending, sent) = Connection::new(CAPS).submit_tracked(SCOPE, input)?;
        let reply = CommandReply {
            id: sent.id,
            scope_id: SCOPE,
            key: key.clone(),
            result: Receipt::Accepted,
        };
        let mut another = reply.clone();
        another.key.input_id = InputId("other".into());
        assert_eq!(pending.receive(another), Err(Error::Stale));

        let next = Connection::new(CAPS);
        let scope = ScopeId(SCOPE.0 + 1);
        let (read, call) = next.input_receipt(scope, key.clone())?;
        assert_eq!(call.id, sent.id);
        assert!(matches!(call.request, Request::Read(Read::Point(_))));
        assert_eq!(read.receive(reply), Err(Error::Unauthorized));

        let stop = StopTurn {
            target: key.target,
            expected_turn_id: TurnId("observed".into()),
        };
        let (pending, call) = next.stop_turn(scope, stop.clone())?;
        let mut response = CommandReply {
            id: call.id,
            scope_id: scope,
            key: stop.clone(),
            result: StopOutcome::Applied,
        };
        response.key.expected_turn_id = TurnId("newer".into());
        assert_eq!(pending.receive(response), Err(Error::Stale));
        let (mut pending, call) = next.stop_turn(scope, stop.clone())?;
        pending.invalidate(Invalidation { scope_id: scope });
        assert_eq!(
            pending.receive(CommandReply {
                id: call.id,
                scope_id: scope,
                key: stop,
                result: StopOutcome::Applied,
            }),
            Err(Error::Closed)
        );
        Ok(())
    }

    fn make_watch(frames: u16, push_bytes: u32, window_bytes: u32, replace: bool) -> Watch {
        Watch {
            query: Query::History {
                workspace_id: WorkspaceId("lw_test".to_string()),
                session_id: SessionId("s1".to_string()),
                projection: Projection::Messages,
            },
            window: Window::tail(2, window_bytes),
            push: Some(Push {
                frames,
                bytes: push_bytes,
                replace,
            }),
            replace: None,
        }
    }

    fn make_page(rev: u32, rows: &[(&str, &str)]) -> Page {
        Page {
            revision: Revision(rev),
            items: rows
                .iter()
                .map(|(id, body)| Message {
                    id: TurnId((*id).to_string()),
                    version: Revision(rev),
                    body: (*body).to_string(),
                    detail: None,
                })
                .collect(),
            info: PageInfo {
                before: None,
                after: None,
                consistency: Consistency::Snapshot,
                coverage: Coverage::Complete,
                sync: Sync::Local,
                coverage_reason: None,
                anchor: None,
                sync_detail: None,
            },
        }
    }

    fn replace_frame(watch_id: WatchId, seq: u32, base: u32, page: Page) -> Changed {
        Changed {
            watch_id,
            seq,
            change: Change::Replace {
                base: Revision(base),
                page,
            },
        }
    }

    fn open_view(
        conn: &Connection,
        req_replace: bool,
        grant_replace: bool,
        frames: u16,
        push_bytes: u32,
        window_bytes: u32,
    ) -> Result<View, Error> {
        let (mut view, call) = conn.observe(
            SCOPE,
            make_watch(frames, push_bytes, window_bytes, req_replace),
        )?;
        view.receive(Reply {
            id: call.id,
            result: Snapshot {
                scope_id: SCOPE,
                push: Some(Push {
                    frames,
                    bytes: push_bytes,
                    replace: grant_replace,
                }),
                page: make_page(1, &[("m1", "a")]),
            },
        })?;
        Ok(view)
    }

    #[test]
    fn replace_applies_coalesces_ack_and_clears_on_disconnect() -> Result<(), Error> {
        let conn = Connection::new(CAPS);
        let mut view = open_view(&conn, true, true, 2, 1_024, 1_024)?;
        let id = view.id();
        let p2 = make_page(2, &[("m1", "a"), ("m2", "b")]);
        let p3 = make_page(3, &[("m2", "b"), ("m3", "c")]);

        assert_eq!(
            view.change(replace_frame(id, 1, 1, p2.clone()))?,
            Update::Applied
        );
        assert_eq!(view.change(replace_frame(id, 1, 1, p2))?, Update::Duplicate);
        assert_eq!(
            view.change(replace_frame(id, 2, 2, p3.clone()))?,
            Update::Applied
        );
        assert_eq!(view.page(), Some(&p3));
        assert_eq!(
            view.acknowledge(),
            Some(Ack {
                watch_id: id,
                seen_seq: 2,
                revision: Revision(3),
            })
        );
        assert_eq!(view.acknowledge(), None);
        // Credit is replenished after cumulative Ack.
        let p4 = make_page(4, &[("m3", "c"), ("m4", "d")]);
        assert_eq!(
            view.change(replace_frame(id, 3, 3, p4.clone()))?,
            Update::Applied
        );
        assert_eq!(view.page(), Some(&p4));
        assert_eq!(
            view.disconnect(Retention::RemoteOrUnverified).display(0),
            (None, DraftAction::Clear)
        );
        assert!(view.page().is_none());
        Ok(())
    }

    #[test]
    fn replace_rejects_escalation_downgrade_and_budget_or_window_violations() -> Result<(), Error> {
        let conn = Connection::new(CAPS);
        // Server cannot escalate `replace: true` when not requested.
        assert_eq!(
            open_view(&conn, false, true, 1, 1_024, 1_024).err(),
            Some(Error::InvalidRequest)
        );
        // Server downgrading to `replace: false` allows connection but blocks Replace.
        let mut downgraded = open_view(&conn, true, false, 1, 1_024, 1_024)?;
        assert_eq!(
            downgraded.change(replace_frame(
                downgraded.id(),
                1,
                1,
                make_page(2, &[("m2", "b")])
            )),
            Err(Error::Unsupported)
        );
        assert!(downgraded.page().is_none());

        // Exceeding in-flight frame credit closes the watch with Gap.
        let mut credit = open_view(&conn, true, true, 1, 1_024, 1_024)?;
        assert_eq!(
            credit.change(replace_frame(
                credit.id(),
                1,
                1,
                make_page(2, &[("m2", "b")])
            ))?,
            Update::Applied
        );
        assert_eq!(
            credit.change(replace_frame(
                credit.id(),
                2,
                2,
                make_page(3, &[("m3", "c")])
            )),
            Err(Error::Gap)
        );
        assert!(credit.page().is_none());

        // Exceeding window.rows, push.bytes, or window.bytes closes and clears baseline.
        let mut too_many = open_view(&conn, true, true, 1, 1_024, 1_024)?;
        let three = make_page(2, &[("m1", "a"), ("m2", "b"), ("m3", "c")]);
        assert_eq!(
            too_many.change(replace_frame(too_many.id(), 1, 1, three)),
            Err(Error::BudgetTooSmall)
        );
        assert!(too_many.page().is_none());

        let mut push_small = open_view(&conn, true, true, 1, 200, 1_024)?;
        let big = make_page(2, &[("m1", &"界".repeat(120))]);
        assert_eq!(
            push_small.change(replace_frame(push_small.id(), 1, 1, big)),
            Err(Error::BudgetTooSmall)
        );
        assert!(push_small.page().is_none());

        let mut win_small = open_view(&conn, true, true, 1, 1_024, 320)?;
        let fits_push_not_win = make_page(2, &[("m1", &"a".repeat(200))]);
        assert_eq!(
            win_small.change(replace_frame(win_small.id(), 1, 1, fits_push_not_win)),
            Err(Error::BudgetTooSmall)
        );
        assert!(win_small.page().is_none());

        // Stale base revision closes the watch and invalidation clears it.
        let mut bad_base = open_view(&conn, true, true, 1, 1_024, 1_024)?;
        assert_eq!(
            bad_base.change(replace_frame(
                bad_base.id(),
                1,
                9,
                make_page(2, &[("m2", "b")])
            )),
            Err(Error::Gap)
        );
        assert!(bad_base.page().is_none());
        let mut revoked = open_view(&conn, true, true, 1, 1_024, 1_024)?;
        revoked.invalidate(Invalidation { scope_id: SCOPE });
        assert_eq!(
            revoked.change(replace_frame(
                revoked.id(),
                1,
                1,
                make_page(2, &[("m2", "b")])
            )),
            Err(Error::Closed)
        );
        assert!(revoked.page().is_none());
        Ok(())
    }

    #[test]
    fn patch_incremental_byte_accounting_matches_full_encoding_and_rejects_overflow()
    -> Result<(), Error> {
        let full_len = |v: &View| {
            encoded_len(
                &Reply {
                    id: v.id().0,
                    result: v.baseline.as_ref().unwrap(),
                },
                MESSAGE_BYTES,
            )
            .unwrap()
        };
        let patch_frame = |v: &View, seq: u32, rev: u32, text: &str, info: PageInfo| {
            let page = v.page().unwrap();
            Changed {
                watch_id: v.id(),
                seq,
                change: Change::Patch {
                    revision: Revision(rev),
                    patch: Patch {
                        base: page.revision,
                        append_text: AppendText {
                            id: TurnId("m1".into()),
                            field: Field::Body,
                            offset: page.items[0].body.len() as u32,
                            text: text.into(),
                        },
                        meta: Meta {
                            row_version: Revision(rev),
                            info,
                        },
                    },
                },
            }
        };

        let conn = Connection::new(CAPS);
        let (mut view, call) = conn.observe(SCOPE, make_watch(2, 1_024, 1_024, true))?;
        view.receive(Reply {
            id: call.id,
            result: Snapshot {
                scope_id: SCOPE,
                push: Some(Push {
                    frames: 2,
                    bytes: 1_024,
                    replace: true,
                }),
                page: make_page(9, &[("m1", "好")]),
            },
        })?;
        assert_eq!(view.baseline_bytes, full_len(&view));

        let mut info = view.page().unwrap().info.clone();
        info.before = Some("cursor-001".into());
        for (seq, rev, text) in [(1, 10, "\"\n\\\u{0007}呀"), (2, 11, "界")] {
            let frame = patch_frame(&view, seq, rev, text, info.clone());
            assert_eq!(view.change(frame)?, Update::Applied);
            assert_eq!(view.baseline_bytes, full_len(&view));
            assert!(view.acknowledge().is_some());
        }

        // Open a real window sized to fit exactly +4 bytes; next escaped quote overflows.
        let probe = open_view(&conn, true, true, 1, 1_024, 1_024)?;
        let tight_limit = full_len(&probe) + 4;
        let mut tight = open_view(&conn, true, true, 1, 1_024, tight_limit)?;
        assert_eq!(full_len(&tight) + 4, tight_limit);
        let base_info = tight.page().unwrap().info.clone();
        let fit = patch_frame(&tight, 1, 2, "abcd", base_info.clone());
        assert_eq!(tight.change(fit)?, Update::Applied);
        assert_eq!(tight.baseline_bytes, full_len(&tight));
        assert!(tight.acknowledge().is_some());

        let overflow = patch_frame(&tight, 2, 3, "\"", base_info);
        assert_eq!(tight.change(overflow), Err(Error::BudgetTooSmall));
        assert!(tight.page().is_none());
        assert_eq!(tight.baseline_bytes, 0);
        Ok(())
    }

    #[test]
    fn connection_control_range_replace_row_closed_and_unchanged_refresh() -> Result<(), Error> {
        use lody_app_protocol::next::{
            FieldTarget, RangeQuery, RangeStart, RangeWindow,
        };

        let conn = Connection::new(CAPS);
        let (mut view, call) = conn.observe_replace(
            SCOPE,
            WatchId(9),
            make_watch(2, 1_024, 1_024, false),
        )?;
        assert_eq!(
            match &call.request {
                Request::Watch(w) => w.replace,
                _ => None,
            },
            Some(WatchId(9))
        );
        view.receive(Reply {
            id: call.id,
            result: Snapshot {
                scope_id: SCOPE,
                push: Some(Push {
                    frames: 2,
                    bytes: 1_024,
                    replace: false,
                }),
                page: make_page(1, &[("m1", "a"), ("m2", "b")]),
            },
        })?;

        // Single-row ReplaceRow works without push.replace opt-in.
        let updated_row = Message {
            id: TurnId("m1".into()),
            version: Revision(2),
            body: "edited".into(),
            detail: None,
        };
        let row_change = Changed {
            watch_id: view.id(),
            seq: 1,
            change: Change::ReplaceRow {
                base: Revision(1),
                revision: Revision(2),
                id: TurnId("m1".into()),
                item: alloc::boxed::Box::new(updated_row.clone()),
                info: view.page().unwrap().info.clone(),
            },
        };
        assert_eq!(view.change(row_change)?, Update::Applied);
        assert_eq!(view.page().unwrap().items[0], updated_row);
        assert_eq!(
            view.acknowledge(),
            Some(Ack {
                watch_id: view.id(),
                seen_seq: 1,
                revision: Revision(2),
            })
        );

        // Dirty -> Refresh -> Unchanged leaves page intact and returns false.
        assert_eq!(
            view.change(Changed {
                watch_id: view.id(),
                seq: 2,
                change: Change::Dirty,
            })?,
            Update::Refresh
        );
        let refresh = view.refresh()?;
        assert!(!view.receive_refresh(Reply {
            id: refresh.id,
            result: RefreshResult::Unchanged {
                scope_id: SCOPE,
                revision: Revision(2),
            },
        })?);
        assert_eq!(view.page().unwrap().revision, Revision(2));

        // Change::Closed after Dirty supersedes the hint and closes the view.
        assert_eq!(
            view.change(Changed {
                watch_id: view.id(),
                seq: 3,
                change: Change::Dirty,
            })?,
            Update::Refresh
        );
        assert_eq!(
            view.change(Changed {
                watch_id: view.id(),
                seq: 4,
                change: Change::Closed,
            })?,
            Update::Closed
        );
        assert!(view.page().is_none());

        // Control calls validate IDs and fit CONTROL_BYTES.
        let close_call = conn.watch_close(WatchId(4))?;
        assert!(matches!(close_call.request, Request::WatchClose(_)));
        assert_eq!(conn.watch_close(WatchId(0)), Err(Error::InvalidRequest));
        let cancel_call = conn.call_cancel(7)?;
        assert!(matches!(cancel_call.request, Request::CallCancel(_)));
        assert_eq!(conn.call_cancel(0), Err(Error::InvalidRequest));

        // PendingRange verifies scope, ID, and version pin.
        let (pending, range_call) = conn.read_range(
            SCOPE,
            RangeRead {
                query: RangeQuery {
                    workspace_id: WorkspaceId("lw_test".into()),
                    session_id: SessionId("s1".into()),
                    id: TurnId("m1".into()),
                    version: Revision(2),
                    field: FieldTarget::Body,
                },
                range: RangeWindow {
                    start: RangeStart::Offset(0),
                    bytes: 256,
                    rows: None,
                },
            },
        )?;
        let res = pending.receive(Reply {
            id: range_call.id,
            result: RangeResult {
                scope_id: SCOPE,
                id: TurnId("m1".into()),
                version: Revision(2),
                start: 0,
                data: "edited".into(),
                next: None,
            },
        })?;
        assert_eq!(res.data, "edited");
        Ok(())
    }
}
