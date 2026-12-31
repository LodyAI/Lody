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

//! Portable service decisions behind trusted host adapters.

extern crate alloc;

pub mod delivery;
mod history;
pub mod plugin;
pub mod plugin_tools;
pub mod ticket;

pub use history::{
    IndexedMessage, LocalRange, LocalRead, LocalWindow, read, read_range, slice_utf8_range,
};

use alloc::{borrow::ToOwned, boxed::Box, collections::VecDeque};

use lody_app_protocol::next::{
    Ack, AppendText, CONTROL_BYTES, Capabilities, Change, Changed, Error, Field, Invalidation,
    Message, Meta, Notice, Page, PageInfo, Patch, Push, Query, Refresh, RefreshResult, Reply,
    Revision, ScopeId, Snapshot, TurnId, Watch, WatchId, Window, check_size,
};

/// Verified facts supplied by the trusted connection host, never by the renderer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Allowed(ScopeId),
    Unconfirmed,
    Denied,
}

/// Decisions must use the authenticated principal and current generation.
/// A host may use verified offline evidence without a network round-trip.
pub trait Authority {
    fn check(&self, query: &Query) -> Access;
}

/// Register locally before reading. The returned handle owns the registration.
/// Adapters must neither wait for sync nor scan history in this call. They can
/// return Busy while preparing a local window in their own execution context.
pub trait LocalHistory {
    type Lease: LocalWindow;
    fn subscribe(&self, watch: &Watch) -> Result<Self::Lease, Error>;
}

/// A single authorized subscription. It owns no executor, thread, lock or timer.
/// Downstream scheduling calls `poll` only when the ordered transport can take
/// the result. Failure to queue an emitted frame terminates this subscription.
pub struct Observation<L> {
    id: WatchId,
    watch: Watch,
    current: Snapshot,
    lease: Option<L>,
    seq: u32,
    outstanding: VecDeque<(u32, Revision)>,
    pending: bool,
    dirty: bool,
}

/// A denial on a read has two effects. Send the control on the independent
/// lane to every holder of this scope, then finish the call as Unauthorized.
/// Keeping the control here avoids relying on a future poll of a closed lease.
#[derive(Debug, PartialEq, Eq)]
pub enum RefreshError {
    Failed(Error),
    Invalidated(Invalidation),
}

fn authorize(access: Access) -> Result<ScopeId, Error> {
    match access {
        Access::Allowed(scope) => Ok(scope),
        Access::Unconfirmed => Err(Error::Unconfirmed),
        Access::Denied => Err(Error::Unauthorized),
    }
}

/// One read cut. Queue the answer before polling changes for this ID.
pub fn open<S: LocalHistory>(
    authority: &impl Authority,
    source: &S,
    caps: Capabilities,
    id: WatchId,
    watch: Watch,
) -> Result<(Observation<S::Lease>, Reply<Snapshot>), Error> {
    watch.validate(caps)?;
    let scope_id = authorize(authority.check(&watch.query))?;
    let push = watch
        .push
        .filter(|_| caps.view_delta == Some(1))
        .map(|p| Push {
            frames: p.frames.min(2),
            bytes: p.bytes,
            replace: p.replace,
        });
    let lease = source.subscribe(&watch)?;
    let page = LocalRead {
        scope_id,
        query: &watch.query,
        window: &watch.window,
        push,
    }
    .load(&lease, authority)?;
    let current = Snapshot {
        scope_id,
        push,
        page,
    };
    current.validate(id.0, &watch.window)?;
    let reply = Reply {
        id: id.0,
        result: current.clone(),
    };
    let obs = Observation {
        id,
        watch,
        current,
        lease: Some(lease),
        seq: 0,
        outstanding: VecDeque::new(),
        pending: false,
        dirty: false,
    };
    Ok((obs, reply))
}

impl<L: LocalWindow> Observation<L> {
    /// A burst while blocked occupies one bit per watch.
    pub fn changed(&mut self) {
        self.pending = self.lease.is_some();
    }

    /// True when a coalesced source update is waiting to be polled once
    /// in-flight frame credit is released.
    pub fn has_pending(&self) -> bool {
        self.lease.is_some() && self.pending && !self.dirty
    }

    /// Invalidate immediately, independently of whether any data credit is free.
    pub fn close(&mut self) {
        self.lease = None;
        self.pending = false;
        self.outstanding.clear();
        self.current.page.items.clear();
        self.current.page.info.before = None;
        self.current.page.info.after = None;
    }

    fn recheck(&self, authority: &impl Authority) -> Result<(), Error> {
        if self.lease.is_none() {
            return Err(Error::Closed);
        }
        match authority.check(&self.watch.query) {
            Access::Allowed(scope) if scope == self.current.scope_id => Ok(()),
            Access::Unconfirmed => Err(Error::Unconfirmed),
            _ => Err(Error::Unauthorized),
        }
    }

    fn invalidate(&mut self) -> Invalidation {
        self.close();
        Invalidation {
            scope_id: self.current.scope_id,
        }
    }

    fn read_checked(&self, authority: &impl Authority) -> Result<Page, Error> {
        LocalRead {
            scope_id: self.current.scope_id,
            query: &self.watch.query,
            window: &self.watch.window,
            push: self.current.push,
        }
        .load(self.lease.as_ref().ok_or(Error::Closed)?, authority)
    }

    /// A failed check retires this scope before any data can leave. A temporary
    /// lack of evidence stops delivery without pretending that access was revoked.
    pub fn poll(&mut self, authority: &impl Authority) -> Result<Option<Notice>, Error> {
        match self.poll_authorized(authority) {
            Err(Error::Unauthorized) => Ok(Some(Notice::Invalidated(self.invalidate()))),
            result => result,
        }
    }

    fn poll_authorized(&mut self, authority: &impl Authority) -> Result<Option<Notice>, Error> {
        self.recheck(authority)?;
        let capacity = self.current.push.map_or(1, |p| usize::from(p.frames));
        if !self.pending || self.dirty || self.outstanding.len() >= capacity {
            return Ok(None);
        }
        let next_seq = self.seq.checked_add(1).ok_or(Error::Closed)?;
        if let Some(push) = self.current.push {
            let next = match self.read_checked(authority) {
                Ok(page) => page,
                // A moved boundary or an oversized new tail must wake the
                // reader even if this was the last write to the session.
                Err(Error::Stale | Error::BudgetTooSmall) => return self.mark_dirty(next_seq),
                Err(error) => return Err(error),
            };
            if next == self.current.page {
                self.pending = false;
                return Ok(None);
            }
            let replacement = Snapshot {
                scope_id: self.current.scope_id,
                push: Some(push),
                page: next,
            };
            if replacement.validate(self.id.0, &self.watch.window).is_ok() {
                if let Some(patch) = append(&self.current.page, &replacement.page) {
                    let revision = replacement.page.revision;
                    let frame = Notice::Changed(Changed {
                        watch_id: self.id,
                        seq: next_seq,
                        change: Change::Patch { revision, patch },
                    });
                    if check_size(&frame, push.bytes).is_ok() {
                        self.current = replacement;
                        self.outstanding.push_back((next_seq, revision));
                        self.pending = false;
                        self.seq = next_seq;
                        return Ok(Some(frame));
                    }
                }
                if let Some((id, item, info)) = replace_row(&self.current.page, &replacement.page) {
                    let revision = replacement.page.revision;
                    let base = self.current.page.revision;
                    let frame = Notice::Changed(Changed {
                        watch_id: self.id,
                        seq: next_seq,
                        change: Change::ReplaceRow {
                            base,
                            revision,
                            id,
                            item: Box::new(item),
                            info,
                        },
                    });
                    if check_size(&frame, push.bytes).is_ok() {
                        self.current = replacement;
                        self.outstanding.push_back((next_seq, revision));
                        self.pending = false;
                        self.seq = next_seq;
                        return Ok(Some(frame));
                    }
                }
                if self.watch.push.is_some_and(|p| p.replace)
                    && push.replace
                    && replacement.page.revision != self.current.page.revision
                {
                    let revision = replacement.page.revision;
                    let base = self.current.page.revision;
                    let frame = Notice::Changed(Changed {
                        watch_id: self.id,
                        seq: next_seq,
                        change: Change::Replace {
                            base,
                            page: replacement.page.clone(),
                        },
                    });
                    if check_size(&frame, push.bytes).is_ok() {
                        self.current = replacement;
                        self.outstanding.push_back((next_seq, revision));
                        self.pending = false;
                        self.seq = next_seq;
                        return Ok(Some(frame));
                    }
                }
            }
        }
        self.mark_dirty(next_seq)
    }

    fn mark_dirty(&mut self, next_seq: u32) -> Result<Option<Notice>, Error> {
        self.pending = false;
        self.seq = next_seq;
        self.dirty = true;
        let hint = Notice::Changed(Changed {
            watch_id: self.id,
            seq: next_seq,
            change: Change::Dirty,
        });
        check_size(&hint, CONTROL_BYTES)?;
        Ok(Some(hint))
    }

    /// Prefix acknowledgement cannot jump a hint or release another watch's credit.
    pub fn acknowledge(&mut self, ack: Ack) -> bool {
        if self.id != ack.watch_id {
            return false;
        }
        let Some(i) = self
            .outstanding
            .iter()
            .position(|&(seq, rev)| (seq, rev) == (ack.seen_seq, ack.revision))
        else {
            return false;
        };
        self.outstanding.drain(..=i);
        true
    }

    /// Emit a terminal `Change::Closed` control frame and release the lease.
    pub fn terminate(&mut self) -> Result<Changed, Error> {
        if self.lease.is_none() {
            return Err(Error::Closed);
        }
        let seq = self.seq.checked_add(1).ok_or(Error::Closed)?;
        let frame = Changed {
            watch_id: self.id,
            seq,
            change: Change::Closed,
        };
        check_size(&Notice::Changed(frame.clone()), CONTROL_BYTES)?;
        self.close();
        self.seq = seq;
        Ok(frame)
    }

    /// Atomically replace this watch's window while preserving its query and
    /// push settings. Definite failures under a valid grant preserve the old
    /// watch and its outstanding state.
    pub fn replace_window<S: LocalHistory<Lease = L>>(
        &mut self,
        authority: &impl Authority,
        source: &S,
        caps: Capabilities,
        new_id: WatchId,
        new_window: Window,
    ) -> Result<Reply<Snapshot>, Error> {
        if self.lease.is_none() {
            return Err(Error::Closed);
        }
        if new_id.0 == 0 || new_id == self.id {
            return Err(Error::InvalidRequest);
        }
        let candidate = Watch {
            query: self.watch.query.clone(),
            window: new_window.clone(),
            push: self.watch.push,
            replace: Some(self.id),
        };
        candidate.validate(caps)?;
        let scope_id = match authority.check(&candidate.query) {
            Access::Allowed(scope) if scope == self.current.scope_id => scope,
            Access::Unconfirmed => return Err(Error::Unconfirmed),
            _ => {
                self.invalidate();
                return Err(Error::Unauthorized);
            }
        };
        let new_lease = source.subscribe(&candidate)?;
        let page = match (LocalRead {
            scope_id,
            query: &candidate.query,
            window: &candidate.window,
            push: self.current.push,
        }
        .load(&new_lease, authority))
        {
            Ok(page) => page,
            Err(Error::Unauthorized) => {
                self.invalidate();
                return Err(Error::Unauthorized);
            }
            Err(err) => return Err(err),
        };
        let snapshot = Snapshot {
            scope_id,
            push: self.current.push,
            page,
        };
        snapshot.validate(new_id.0, &new_window)?;
        self.id = new_id;
        self.watch = candidate;
        self.current = snapshot.clone();
        self.lease = Some(new_lease);
        self.seq = 0;
        self.outstanding.clear();
        self.pending = false;
        self.dirty = false;
        Ok(Reply {
            id: new_id.0,
            result: snapshot,
        })
    }

    /// Reread the same window for a matching hint only. An unsuccessful read
    /// leaves the hint outstanding. Invalidated grants can never reopen it.
    pub fn refresh(
        &mut self,
        authority: &impl Authority,
        id: u32,
        req: Refresh,
    ) -> Result<Reply<Snapshot>, RefreshError> {
        self.refresh_authorized(authority, id, req)
            .map_err(|reason| match reason {
                Error::Unauthorized => RefreshError::Invalidated(self.invalidate()),
                other => RefreshError::Failed(other),
            })
    }

    /// Refresh returning `RefreshResult::Unchanged` when the entire page
    /// (`revision`, `items`, `info`) matches the previous baseline.
    pub fn refresh_result(
        &mut self,
        authority: &impl Authority,
        id: u32,
        req: Refresh,
    ) -> Result<Reply<RefreshResult>, RefreshError> {
        self.refresh_result_authorized(authority, id, req)
            .map_err(|reason| match reason {
                Error::Unauthorized => RefreshError::Invalidated(self.invalidate()),
                other => RefreshError::Failed(other),
            })
    }

    fn refresh_snapshot(
        &mut self,
        authority: &impl Authority,
        req: Refresh,
    ) -> Result<Snapshot, Error> {
        self.recheck(authority)?;
        if !self.dirty
            || req.watch_id != self.id
            || req.seen_seq != self.seq
            || req.if_revision != self.current.page.revision
        {
            return Err(Error::Stale);
        }
        let page = self.read_checked(authority)?;
        Ok(Snapshot {
            scope_id: self.current.scope_id,
            push: self.current.push,
            page,
        })
    }

    fn refresh_authorized(
        &mut self,
        authority: &impl Authority,
        id: u32,
        req: Refresh,
    ) -> Result<Reply<Snapshot>, Error> {
        let result = self.refresh_snapshot(authority, req)?;
        result.validate(id, &self.watch.window)?;
        self.current = result.clone();
        self.outstanding.clear();
        self.pending = false;
        self.dirty = false;
        Ok(Reply { id, result })
    }

    fn refresh_result_authorized(
        &mut self,
        authority: &impl Authority,
        id: u32,
        req: Refresh,
    ) -> Result<Reply<RefreshResult>, Error> {
        let next = self.refresh_snapshot(authority, req)?;
        if next.page == self.current.page {
            let reply = Reply {
                id,
                result: RefreshResult::Unchanged {
                    scope_id: self.current.scope_id,
                    revision: self.current.page.revision,
                },
            };
            check_size(&reply, self.watch.window.bytes)?;
            self.outstanding.clear();
            self.pending = false;
            self.dirty = false;
            return Ok(reply);
        }
        next.validate(id, &self.watch.window)?;
        let reply = Reply {
            id,
            result: RefreshResult::Snapshot(next.clone()),
        };
        check_size(&reply, self.watch.window.bytes)?;
        self.current = next;
        self.outstanding.clear();
        self.pending = false;
        self.dirty = false;
        Ok(reply)
    }
}

/// Detect a single modified row with identical ordering and IDs.
fn replace_row(before: &Page, after: &Page) -> Option<(TurnId, Message, PageInfo)> {
    if before.revision == after.revision || before.items.len() != after.items.len() {
        return None;
    }
    let mut changed: Option<&Message> = None;
    for (old, new) in before.items.iter().zip(after.items.iter()) {
        if old.id != new.id {
            return None;
        }
        if old != new {
            if changed.is_some() || old.version == new.version {
                return None;
            }
            changed = Some(new);
        }
    }
    let item = changed?;
    Some((item.id.clone(), item.clone(), after.info.clone()))
}

/// The fast path is intentionally narrow. Reordering, rewrites and other
/// changes require a fresh projection. Comparisons never escape the local page.
fn append(before: &Page, after: &Page) -> Option<Patch> {
    let (old, unchanged) = before.items.split_last()?;
    let (new, prefix) = after.items.split_last()?;
    if before.revision == after.revision
        || unchanged != prefix
        || old.id != new.id
        || old.version == new.version
        || old.detail != new.detail
    {
        return None;
    }
    let text = new.body.strip_prefix(&old.body)?;
    if text.is_empty() {
        return None;
    }
    Some(Patch {
        base: before.revision,
        append_text: AppendText {
            id: old.id.clone(),
            field: Field::Body,
            offset: u32::try_from(old.body.len()).ok()?,
            text: text.to_owned(),
        },
        meta: Meta {
            row_version: new.version,
            info: after.info.clone(),
        },
    })
}
