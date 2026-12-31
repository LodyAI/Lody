//! Pure, per-attachment state shared by the browser and native bindings.
//! A fresh host connection owns a fresh handle. The handle never opens a
//! transport or keeps a second copy of a submitted body.
use crate::{
    Connection, Disconnected, DraftAction, PendingRange, PendingRead, PendingReceipt, PendingStop,
    Retention, Update, View,
};
use alloc::{boxed::Box, collections::BTreeMap, string::String, vec::Vec};
use lody_app_protocol::next::{
    Ack, CONTROL_BYTES, Call, Capabilities, Change, Changed, ClientRole, Error, InputKey,
    MESSAGE_BYTES, Notice, Page, PageInfo, PageRequest, Query, RangeRead, RangeResult, Receipt,
    RefreshResult, Reply, Revision, ScopeId, Snapshot, StopOutcome, StopTurn, Submit, TurnId,
    Watch, WatchId, decode,
};

/// Outstanding subscriptions in one window, including initial reads (aligned with S18 server cap).
pub const MAX_WATCHES: usize = 64;
/// Ordinary requests. A separate control slot remains available for stop.
pub const MAX_PENDING: usize = 96;

enum Pending {
    Watch(WatchId),
    Read(PendingRead),
    Range(PendingRange),
    Receipt(PendingReceipt),
    Stop(PendingStop),
}

/// A verified answer to a command or an explicit receipt query.
pub enum Completion {
    Receipt(Receipt),
    Stop(StopOutcome),
}

/// The transport sends acknowledgements and refreshes. The UI only needs a
/// wake-up for the first unconsumed change and must clear on invalidation.
pub enum Effect {
    Duplicate,
    Invalidated(bool),
    Closed(WatchId),
    Applied { ack: Ack, wake: bool },
    Refresh { watch_id: WatchId, call: Box<Call> },
}

/// A UTF-8 suffix of a previously delivered row.
pub struct Suffix {
    pub id: TurnId,
    pub version: Revision,
    pub offset: u32,
    pub text: String,
}

/// A native subscriber takes all changes since its previous delivery together.
pub enum Delivery {
    Replace(Page),
    Append {
        base: Revision,
        revision: Revision,
        info: PageInfo,
        rows: Vec<Suffix>,
    },
}

enum Unread {
    Replace,
    Append {
        base: Revision,
        offsets: BTreeMap<String, u32>,
    },
}

/// One UI window under one negotiated scope. Invalidation and release are
/// terminal. Reconnecting requires a newly authorized handle.
pub struct WindowClient {
    scope: ScopeId,
    connection: Connection,
    watches: BTreeMap<u32, View>,
    pending: BTreeMap<u32, Pending>,
    unread: BTreeMap<u32, Unread>,
    disconnected: Vec<Disconnected>,
    retention: Option<(Option<u64>, DraftAction)>,
    revoked: bool,
}

impl WindowClient {
    /// The caller supplies host-negotiated limits. Never submit when the
    /// binding lacks the ability to check the original input's receipt.
    pub fn new(scope: ScopeId, mut caps: Capabilities) -> Self {
        caps.submit &= caps.input_receipt;
        Self {
            scope,
            connection: Connection::new(caps),
            watches: BTreeMap::new(),
            pending: BTreeMap::new(),
            unread: BTreeMap::new(),
            disconnected: Vec::new(),
            retention: None,
            revoked: caps.role != ClientRole::UiClient,
        }
    }

    fn open(&self) -> Result<(), Error> {
        if self.revoked {
            Err(Error::Closed)
        } else {
            Ok(())
        }
    }

    fn reserve(&self, control: bool) -> Result<(), Error> {
        self.open()?;
        if self.pending.len() >= MAX_PENDING + usize::from(control) {
            return Err(Error::Busy);
        }
        Ok(())
    }

    /// Request initial state and register the observation before any reply.
    pub fn watch(&mut self, input: &[u8]) -> Result<Call, Error> {
        self.watch_if(input, |_| Ok(()))
    }

    /// Request initial state after checking caller-level query support on the
    /// single decoded request.
    pub fn watch_if(
        &mut self,
        input: &[u8],
        allow: impl FnOnce(&Query) -> Result<(), Error>,
    ) -> Result<Call, Error> {
        self.reserve(false)?;
        if self.watches.len() >= MAX_WATCHES {
            return Err(Error::Busy);
        }
        let watch: Watch = decode(input, MESSAGE_BYTES)?;
        allow(&watch.query)?;
        let (view, call) = self.connection.observe(self.scope, watch)?;
        self.watches.insert(call.id, view);
        self.pending
            .insert(call.id, Pending::Watch(WatchId(call.id)));
        Ok(call)
    }

    /// Read a bounded page at the supplied position without subscribing.
    pub fn read(&mut self, input: &[u8]) -> Result<Call, Error> {
        self.read_if(input, |_| Ok(()))
    }

    /// Read a bounded page after checking caller-level query support on the
    /// single decoded request.
    pub fn read_if(
        &mut self,
        input: &[u8],
        allow: impl FnOnce(&Query) -> Result<(), Error>,
    ) -> Result<Call, Error> {
        self.reserve(false)?;
        let request: PageRequest = decode(input, MESSAGE_BYTES)?;
        allow(&request.query)?;
        let (pending, call) = self.connection.read(self.scope, request)?;
        self.pending.insert(call.id, Pending::Read(pending));
        Ok(call)
    }

    /// Track only the original key after passing the outgoing message to its host.
    pub fn submit(&mut self, input: &[u8]) -> Result<Call, Error> {
        self.reserve(false)?;
        let input: Submit = decode(input, MESSAGE_BYTES)?;
        let (pending, call) = self.connection.submit_tracked(self.scope, input)?;
        self.pending.insert(call.id, Pending::Receipt(pending));
        Ok(call)
    }

    /// Query a specific business identity without resubmitting the input.
    pub fn lookup(&mut self, input: &[u8]) -> Result<Call, Error> {
        self.reserve(false)?;
        let key: InputKey = decode(input, MESSAGE_BYTES)?;
        let (pending, call) = self.connection.input_receipt(self.scope, key)?;
        self.pending.insert(call.id, Pending::Receipt(pending));
        Ok(call)
    }

    /// Stop the observed turn. Canceling a pending call never implies stop.
    pub fn stop(&mut self, input: &[u8]) -> Result<Call, Error> {
        self.reserve(true)?;
        let request: StopTurn = decode(input, CONTROL_BYTES)?;
        let (pending, call) = self.connection.stop_turn(self.scope, request)?;
        self.pending.insert(call.id, Pending::Stop(pending));
        Ok(call)
    }

    /// Issue a control-lane `watch/close` call and release local watch state.
    pub fn close_call(&mut self, watch_id: u32) -> Result<Call, Error> {
        self.reserve(true)?;
        let call = self.connection.watch_close(WatchId(watch_id))?;
        self.close(watch_id);
        Ok(call)
    }

    /// Issue a control-lane `call/cancel` call without settling the pending read.
    pub fn cancel_call(&mut self, id: u32) -> Result<Call, Error> {
        self.reserve(true)?;
        self.connection.call_cancel(id)
    }

    /// Issue a one-shot version-pinned `Read::Range` slice request.
    pub fn read_range(&mut self, input: &[u8]) -> Result<Call, Error> {
        self.reserve(false)?;
        let request: RangeRead = decode(input, MESSAGE_BYTES)?;
        let (pending, call) = self.connection.read_range(self.scope, request)?;
        self.pending.insert(call.id, Pending::Range(pending));
        Ok(call)
    }

    /// Validate and return a `Reply<RangeResult>` matching its pending request.
    pub fn receive_range(
        &mut self,
        expected: Option<u32>,
        bytes: &[u8],
    ) -> Result<RangeResult, Error> {
        self.open()?;
        let reply: Reply<RangeResult> = decode(bytes, MESSAGE_BYTES)?;
        if expected.is_some_and(|id| id != reply.id) {
            return Err(Error::Stale);
        }
        let Some(entry) = self.pending.remove(&reply.id) else {
            return Err(Error::Stale);
        };
        match entry {
            Pending::Range(range) => range.receive(reply),
            other => {
                self.pending.insert(reply.id, other);
                Err(Error::Stale)
            }
        }
    }

    /// Validate a `Reply<RefreshResult>`. Returns `Ok(None)` when unchanged or
    /// `Ok(Some(page))` when a new snapshot replaced the baseline.
    pub fn receive_refresh(
        &mut self,
        expected: Option<u32>,
        bytes: &[u8],
    ) -> Result<Option<Page>, Error> {
        self.open()?;
        let reply: Reply<RefreshResult> = decode(bytes, MESSAGE_BYTES)?;
        if expected.is_some_and(|id| id != reply.id) {
            return Err(Error::Stale);
        }
        let Some(entry) = self.pending.remove(&reply.id) else {
            return Err(Error::Stale);
        };
        match entry {
            Pending::Watch(watch) => {
                let view = self.watches.get_mut(&watch.0).ok_or(Error::Stale)?;
                match view.receive_refresh(reply) {
                    Ok(false) => {
                        self.unread.remove(&watch.0);
                        Ok(None)
                    }
                    Ok(true) => {
                        self.unread.remove(&watch.0);
                        view.page().cloned().map(Some).ok_or(Error::Closed)
                    }
                    Err(error) => {
                        self.close(watch.0);
                        Err(error)
                    }
                }
            }
            other => {
                self.pending.insert(reply.id, other);
                Err(Error::Stale)
            }
        }
    }

    /// Only the caller's original transport ID may consume a pending command.
    pub fn finish(&mut self, id: u32, bytes: &[u8]) -> Result<Completion, Error> {
        self.open()?;
        match self.pending.remove(&id) {
            Some(Pending::Receipt(pending)) => pending
                .receive(decode(bytes, MESSAGE_BYTES)?)
                .map(Completion::Receipt),
            Some(Pending::Stop(pending)) => pending
                .receive(decode(bytes, CONTROL_BYTES)?)
                .map(Completion::Stop),
            Some(other) => {
                self.pending.insert(id, other);
                Err(Error::Stale)
            }
            None => Err(Error::Stale),
        }
    }

    /// A native operation supplies its original ID. A multiplexed channel
    /// may route complete replies itself, as the existing browser bridge does.
    pub fn receive(&mut self, expected: Option<u32>, bytes: &[u8]) -> Result<Page, Error> {
        self.open()?;
        let reply: Reply<Snapshot> = decode(bytes, MESSAGE_BYTES)?;
        if expected.is_some_and(|id| id != reply.id) {
            return Err(Error::Stale);
        }
        let Some(entry) = self.pending.remove(&reply.id) else {
            return Err(Error::Stale);
        };
        match entry {
            other @ (Pending::Receipt(_) | Pending::Stop(_) | Pending::Range(_)) => {
                self.pending.insert(reply.id, other);
                Err(Error::Stale)
            }
            Pending::Read(read) => read.receive(reply),
            Pending::Watch(watch) => {
                let view = self.watches.get_mut(&watch.0).ok_or(Error::Stale)?;
                if let Err(error) = view.receive(reply) {
                    self.close(watch.0);
                    return Err(error);
                }
                self.unread.remove(&watch.0);
                view.page().cloned().ok_or(Error::Closed)
            }
        }
    }

    /// Validate and apply a whole notification before releasing any credit.
    pub fn notice(&mut self, bytes: &[u8]) -> Result<Effect, Error> {
        self.open()?;
        match decode::<Notice>(bytes, MESSAGE_BYTES)? {
            Notice::Invalidated(event) => {
                let matched = event.scope_id == self.scope;
                if matched {
                    self.release();
                }
                Ok(Effect::Invalidated(matched))
            }
            Notice::Changed(frame) => {
                let id = frame.watch_id.0;
                let result = self.apply(frame);
                if result.is_err() {
                    self.close(id);
                }
                result
            }
            Notice::Ack(_) => Err(Error::InvalidRequest),
        }
    }

    fn apply(&mut self, frame: Changed) -> Result<Effect, Error> {
        let watch_id = frame.watch_id;
        let id = watch_id.0;
        let view = self.watches.get_mut(&id).ok_or(Error::Stale)?;
        let append = match &frame.change {
            Change::Patch { patch, .. } => Some((
                patch.base,
                patch.append_text.id.0.clone(),
                patch.append_text.offset,
            )),
            _ => None,
        };
        match view.change(frame)? {
            Update::Duplicate => Ok(Effect::Duplicate),
            Update::Closed => {
                self.close(id);
                Ok(Effect::Closed(watch_id))
            }
            Update::Applied => {
                // Remember only the earliest offset per changed row. A slow
                // consumer holds at most one signal and one bounded baseline.
                let wake = !self.unread.contains_key(&id);
                if let Some((base, row, offset)) = append {
                    let pending = self.unread.entry(id).or_insert_with(|| Unread::Append {
                        base,
                        offsets: BTreeMap::new(),
                    });
                    if let Unread::Append { offsets, .. } = pending {
                        offsets.entry(row).or_insert(offset);
                    }
                } else {
                    self.unread.insert(id, Unread::Replace);
                }
                let ack = view.acknowledge().ok_or(Error::Gap)?;
                Ok(Effect::Applied { ack, wake })
            }
            Update::Refresh => {
                if self.pending.len() >= MAX_PENDING {
                    return Err(Error::Busy);
                }
                let call = view.refresh()?;
                self.unread.remove(&id);
                self.pending.insert(call.id, Pending::Watch(watch_id));
                Ok(Effect::Refresh {
                    watch_id,
                    call: Box::new(call),
                })
            }
        }
    }

    fn page(&self, id: u32) -> Result<&Page, Error> {
        self.open()?;
        self.watches
            .get(&id)
            .ok_or(Error::Stale)?
            .page()
            .ok_or(Error::Closed)
    }

    /// The existing browser binding consumes the current page synchronously.
    pub fn take_page(&mut self, id: u32) -> Result<&Page, Error> {
        self.unread.remove(&id);
        self.page(id)
    }

    /// Consume coalesced row suffixes or a bounded structural replacement.
    pub fn take(&mut self, id: u32) -> Result<Option<Delivery>, Error> {
        self.open()?;
        if !self.watches.contains_key(&id) {
            return Err(Error::Stale);
        }
        let Some(unread) = self.unread.remove(&id) else {
            return Ok(None);
        };
        let page = self.page(id)?;
        let Unread::Append { base, offsets } = unread else {
            return Ok(Some(Delivery::Replace(page.clone())));
        };
        let mut rows = Vec::new();
        for row in &page.items {
            if let Some(&offset) = offsets.get(&row.id.0) {
                let text = row.body.get(offset as usize..).ok_or(Error::Gap)?;
                rows.push(Suffix {
                    id: row.id.clone(),
                    version: row.version,
                    offset,
                    text: String::from(text),
                });
            }
        }
        if rows.len() != offsets.len() {
            return Err(Error::Gap);
        }
        Ok(Some(Delivery::Append {
            base,
            revision: page.revision,
            info: page.info.clone(),
            rows,
        }))
    }

    /// Cancel only this wait. A canceled initial watch or refresh retires
    /// the subscription and reports the ID to release on its transport.
    pub fn cancel(&mut self, id: u32) -> Option<u32> {
        match self.pending.remove(&id) {
            Some(Pending::Watch(watch)) => {
                self.close(watch.0);
                Some(watch.0)
            }
            _ => None,
        }
    }

    /// Idempotently close this observation and its in-flight refresh.
    pub fn close(&mut self, watch: u32) {
        if let Some(mut view) = self.watches.remove(&watch) {
            view.close();
        }
        self.unread.remove(&watch);
        self.pending
            .retain(|_, entry| !matches!(entry, Pending::Watch(w) if w.0 == watch));
    }

    /// Transition every watch into disconnected retention mode and seal this handle.
    pub fn disconnect(&mut self, retention: Retention) -> DraftAction {
        let mut disconnected = Vec::new();
        let watches = core::mem::take(&mut self.watches);
        for (_, mut view) in watches {
            disconnected.push(view.disconnect(retention));
        }
        self.pending.clear();
        self.unread.clear();
        let (deadline, action) = match retention {
            _ if self.revoked => (None, DraftAction::Clear),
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
        self.revoked = true;
        self.disconnected = disconnected;
        self.retention = Some((deadline, action));
        action
    }

    /// Evaluate offline retention expiry using the monotonic host clock.
    pub fn expire(&mut self, now_ms: u64) -> DraftAction {
        let Some((deadline, action)) = self.retention else {
            return if self.revoked {
                DraftAction::Clear
            } else {
                DraftAction::Keep
            };
        };
        let mut next_action = action;
        let mut next_deadline = deadline;
        if deadline.is_some_and(|at| now_ms >= at) {
            next_deadline = None;
            if next_action == DraftAction::Keep {
                next_action = DraftAction::Mask;
            }
        }
        for entry in &mut self.disconnected {
            let (_, view_action) = entry.display(now_ms);
            match view_action {
                DraftAction::Clear => next_action = DraftAction::Clear,
                DraftAction::Mask if next_action == DraftAction::Keep => {
                    next_action = DraftAction::Mask;
                }
                _ => {}
            }
        }
        if next_action != DraftAction::Keep {
            self.disconnected.clear();
        }
        self.retention = Some((next_deadline, next_action));
        next_action
    }

    /// Revoke and discard every page, notification and pending result.
    pub fn release(&mut self) {
        self.revoked = true;
        self.watches.clear();
        self.pending.clear();
        self.unread.clear();
        self.disconnected.clear();
        self.retention = Some((None, DraftAction::Clear));
    }
}

impl Drop for WindowClient {
    fn drop(&mut self) {
        self.release();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app_protocol::next::Request;

    #[test]
    fn exhausted_window_never_reissues_a_canceled_or_closed_id() {
        let mut window = WindowClient::new(
            ScopeId(7),
            Capabilities {
                role: ClientRole::UiClient,
                history: true,
                submit: false,
                input_receipt: false,
                turn_stop: false,
                view_delta: None,
            },
        );
        #[cfg(feature = "atomic-ids")]
        window
            .connection
            .next
            .store(u32::MAX - 2, core::sync::atomic::Ordering::Relaxed);
        #[cfg(not(feature = "atomic-ids"))]
        window.connection.next.set(u32::MAX - 2);
        let request = br#"{
            "query":{"kind":"history","workspaceId":"lw_test","sessionId":"s1","projection":"messages"},
            "window":{"at":"tail","rows":1,"bytes":1024}
        }"#;
        let watch = window.watch(request).unwrap();
        assert_eq!(watch.id, u32::MAX - 2);
        window.close(watch.id);
        let read = window.read(request).unwrap();
        assert_eq!(read.id, u32::MAX - 1);
        assert_eq!(window.cancel(read.id), None);
        assert_eq!(window.watch(request), Err(Error::Closed));
        assert_eq!(window.read(request), Err(Error::Closed));
        window.release();
        assert_eq!(window.watch(&[]), Err(Error::Closed));
    }

    #[test]
    fn query_policy_runs_once_after_capacity_and_decode_checks() {
        fn reject_badge(query: &Query) -> Result<(), Error> {
            if matches!(query, Query::Badge { .. }) {
                Err(Error::Unsupported)
            } else {
                Ok(())
            }
        }

        let mut window = WindowClient::new(
            ScopeId(7),
            Capabilities {
                role: ClientRole::UiClient,
                history: true,
                submit: false,
                input_receipt: false,
                turn_stop: false,
                view_delta: None,
            },
        );
        let badge = br#"{
            "query":{"kind":"badge","workspaceId":"lw_test"},
            "window":{"at":"tail","rows":1,"bytes":1024}
        }"#;
        let history = br#"{
            "query":{"kind":"history","workspaceId":"lw_test","sessionId":"s1","projection":"messages"},
            "window":{"at":"tail","rows":1,"bytes":1024}
        }"#;

        assert_eq!(
            window.watch_if(badge, reject_badge),
            Err(Error::Unsupported)
        );
        assert_eq!(window.read_if(badge, reject_badge), Err(Error::Unsupported));
        assert_eq!(
            window.watch_if(&[0xff], reject_badge),
            Err(Error::InvalidRequest)
        );
        assert_eq!(window.watch_if(history, reject_badge).unwrap().id, 1);

        for _ in 1..MAX_WATCHES {
            window.watch_if(history, reject_badge).unwrap();
        }
        assert_eq!(window.watch_if(badge, reject_badge), Err(Error::Busy));
        assert_eq!(window.read_if(badge, reject_badge), Err(Error::Unsupported));

        window.release();
        assert_eq!(window.watch_if(badge, reject_badge), Err(Error::Closed));
        assert_eq!(window.read_if(badge, reject_badge), Err(Error::Closed));
    }

    #[test]
    fn window_handles_control_range_refresh_closed_and_retention_expiry() {
        let caps = Capabilities {
            role: ClientRole::UiClient,
            history: true,
            submit: false,
            input_receipt: false,
            turn_stop: false,
            view_delta: Some(1),
        };
        let mut window = WindowClient::new(ScopeId(7), caps);
        let watch_req = br#"{
            "query":{"kind":"history","workspaceId":"lw_test","sessionId":"s1","projection":"messages"},
            "window":{"at":"tail","rows":2,"bytes":1024},
            "push":{"frames":2,"bytes":1024}
        }"#;
        let w = window.watch(watch_req).unwrap();
        let initial = alloc::format!(
            r#"{{"id":{},"result":{{"scopeId":7,"push":{{"frames":2,"bytes":1024}},"page":{{"revision":1,"items":[{{"id":"m1","version":1,"body":"hi"}}],"before":null,"after":null,"consistency":"snapshot","coverage":"complete","sync":"local"}}}}}}"#,
            w.id
        );
        assert_eq!(
            window
                .receive(Some(w.id), initial.as_bytes())
                .unwrap()
                .revision,
            Revision(1)
        );

        let replace_row = alloc::format!(
            r#"{{"method":"view/changed","params":{{"watchId":{},"seq":1,"state":"replaceRow","base":1,"revision":2,"id":"m1","item":{{"id":"m1","version":2,"body":"updated"}},"info":{{"before":null,"after":null,"consistency":"snapshot","coverage":"complete","sync":"local"}}}}}}"#,
            w.id
        );
        assert!(matches!(
            window.notice(replace_row.as_bytes()).unwrap(),
            Effect::Applied { wake: true, .. }
        ));
        assert!(matches!(
            window.take(w.id).unwrap(),
            Some(Delivery::Replace(page)) if page.items[0].body == "updated"
        ));

        let dirty = alloc::format!(
            r#"{{"method":"view/changed","params":{{"watchId":{},"seq":2,"state":"dirty"}}}}"#,
            w.id
        );
        let Effect::Refresh { call: refresh, .. } = window.notice(dirty.as_bytes()).unwrap() else {
            panic!("expected refresh");
        };
        let unchanged = alloc::format!(
            r#"{{"id":{},"result":{{"state":"unchanged","scopeId":7,"revision":2}}}}"#,
            refresh.id
        );
        assert_eq!(
            window
                .receive_refresh(Some(refresh.id), unchanged.as_bytes())
                .unwrap(),
            None
        );

        let range_req = br#"{
            "query":{"workspaceId":"lw_test","sessionId":"s1","id":"m1","version":2,"field":{"kind":"body"}},
            "range":{"start":{"offset":0},"bytes":256}
        }"#;
        let range_call = window.read_range(range_req).unwrap();
        let cancel = window.cancel_call(range_call.id).unwrap();
        assert!(matches!(cancel.request, Request::CallCancel(_)));
        let range_reply = alloc::format!(
            r#"{{"id":{},"result":{{"scopeId":7,"id":"m1","version":2,"start":0,"data":"updated","next":null}}}}"#,
            range_call.id
        );
        assert_eq!(
            window
                .receive_range(Some(range_call.id), range_reply.as_bytes())
                .unwrap()
                .data,
            "updated"
        );

        let closed = alloc::format!(
            r#"{{"method":"view/changed","params":{{"watchId":{},"seq":3,"state":"closed"}}}}"#,
            w.id
        );
        assert!(matches!(
            window.notice(closed.as_bytes()).unwrap(),
            Effect::Closed(id) if id == WatchId(w.id)
        ));

        let w2 = window.watch(watch_req).unwrap();
        let close_call = window.close_call(w2.id).unwrap();
        assert!(matches!(close_call.request, Request::WatchClose(_)));

        assert_eq!(
            window.disconnect(Retention::LocalCloud {
                confirmed_ms: 100,
                expires_ms: 500_000,
            }),
            DraftAction::Keep
        );
        assert_eq!(window.expire(300_099), DraftAction::Keep);
        assert_eq!(window.expire(300_100), DraftAction::Mask);
        window.release();
        assert_eq!(window.expire(300_101), DraftAction::Clear);
    }
}
