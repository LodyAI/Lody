//! Pure, per-attachment state shared by the browser and native bindings.
//! A fresh host connection owns a fresh handle. The handle never opens a
//! transport or keeps a second copy of a submitted body.
use crate::{Connection, PendingRead, PendingReceipt, PendingStop, Update, View};
use alloc::{collections::BTreeMap, string::String, vec::Vec};
use lody_app_protocol::next::{
    Ack, CONTROL_BYTES, Call, Capabilities, Change, Changed, ClientRole, Error, InputKey,
    MESSAGE_BYTES, Notice, Page, PageInfo, PageRequest, Query, Receipt, Reply, Revision, ScopeId,
    Snapshot, StopOutcome, StopTurn, Submit, TurnId, Watch, WatchId, decode,
};

/// Outstanding subscriptions in one window, including initial reads.
pub const MAX_WATCHES: usize = 16;
/// Ordinary requests. A separate control slot remains available for stop.
pub const MAX_PENDING: usize = 32;

enum Pending {
    Watch(WatchId),
    Read(PendingRead),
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
    Applied { ack: Ack, wake: bool },
    Refresh { watch_id: WatchId, call: Call },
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
            other @ (Pending::Receipt(_) | Pending::Stop(_)) => {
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
                Ok(Effect::Refresh { watch_id, call })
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

    /// Revoke and discard every page, notification and pending result.
    pub fn release(&mut self) {
        self.revoked = true;
        self.watches.clear();
        self.pending.clear();
        self.unread.clear();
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
}
