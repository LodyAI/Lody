//! One bounded local read, shared by one-shot pages, watches and refreshes.

use alloc::{string::String, vec::Vec};
use lody_app_protocol::next::{
    Capabilities, Error, Message, Page, PageInfo, PageRequest, Position, Push, Query, Reply,
    Revision, ScopeId, Snapshot, Window, encoded_len,
};

use crate::{Authority, authorize};

/// The host seeks into an authorized local index. A lease additionally owns
/// its registration until drop. Neither path waits for the cloud or a count.
pub trait LocalWindow {
    fn snapshot(&self, read: &LocalRead<'_>) -> Result<Page, Error>;
}

/// A cursor is exclusive and names a boundary in the visible order, including
/// the logical part when one physical record yields more than one message.
pub struct IndexedMessage {
    pub message: Message,
    pub before: Option<String>,
    pub after: Option<String>,
}

/// Inputs to a single seek. The adapter must validate tokens against its
/// connection, scope, query, direction, budget and pinned index revision.
/// An expired or mismatched cursor is stale, never a request for the tail.
pub struct LocalRead<'a> {
    pub scope_id: ScopeId,
    pub query: &'a Query,
    pub window: &'a Window,
    pub(crate) push: Option<Push>,
}

impl LocalRead<'_> {
    /// Seek backward for Tail/Before and forward for After. The iterator
    /// starts at the nearest qualifying row. The adapter bounds work on raw
    /// candidates separately and can return a partial page with a continuation.
    pub fn reverse(&self) -> bool {
        !matches!(self.window.at, Position::After(_))
    }

    /// Consume at most the requested number of already projected rows. Keep
    /// the near edge fixed when the byte limit shortens the page. The initial
    /// info supplies both cursors for an empty scan with progress.
    pub fn page(
        &self,
        revision: Revision,
        info: PageInfo,
        rows: impl Iterator<Item = Result<IndexedMessage, Error>>,
    ) -> Result<Page, Error> {
        let reverse = self.reverse();
        let mut frame = Reply {
            // A cursor replay must not change the cut when the call ID grows.
            id: u32::MAX,
            result: Snapshot {
                scope_id: self.scope_id,
                push: self.push,
                page: Page {
                    revision,
                    items: Vec::new(),
                    info,
                },
            },
        };
        let mut items = Vec::new();
        let limit = usize::from(self.window.rows);
        items.try_reserve_exact(limit).map_err(|_| Error::Busy)?;
        let mut used = 0u32;
        for row in rows.take(limit) {
            let IndexedMessage {
                message,
                before,
                after,
            } = row?;
            let (far, near) = if reverse {
                (before, after)
            } else {
                (after, before)
            };
            let info = &mut frame.result.page.info;
            let (outgoing, incoming) = if reverse {
                (&mut info.before, &mut info.after)
            } else {
                (&mut info.after, &mut info.before)
            };
            if items.is_empty() {
                *incoming = near;
            }
            let more = far.is_some();
            let previous = core::mem::replace(outgoing, far);
            // Only measure the empty envelope and the new row. Already
            // accepted bodies are never encoded again to estimate a fit.
            let remaining = self
                .window
                .bytes
                .saturating_sub(used + u32::from(!items.is_empty()));
            let size = encoded_len(&frame, remaining)
                .and_then(|header| encoded_len(&message, remaining - header));
            match size {
                Ok(n) => used = self.window.bytes - remaining + n,
                Err(Error::BudgetTooSmall) if !items.is_empty() => {
                    let info = &mut frame.result.page.info;
                    if reverse {
                        info.before = previous;
                    } else {
                        info.after = previous;
                    }
                    break;
                }
                Err(e) => return Err(e),
            }
            items.push(message);
            if !more {
                break;
            }
        }
        if reverse {
            items.reverse();
        }
        frame.result.page.items = items;
        Ok(frame.result.page)
    }

    pub(crate) fn load(
        &self,
        source: &impl LocalWindow,
        authority: &impl Authority,
    ) -> Result<Page, Error> {
        let result = source.snapshot(self);
        // Revocation wins over contention or malformed local data at this cut.
        if authorize(authority.check(self.query))? != self.scope_id {
            return Err(Error::Unauthorized);
        }
        result
    }
}

/// Fetch one authorized page without allocating a watch or any push credit.
pub fn read(
    authority: &impl Authority,
    source: &impl LocalWindow,
    caps: Capabilities,
    id: u32,
    request: &PageRequest,
) -> Result<Reply<Snapshot>, Error> {
    request.validate(caps)?;
    let scope_id = authorize(authority.check(&request.query))?;
    let local = LocalRead {
        scope_id,
        query: &request.query,
        window: &request.window,
        push: None,
    };
    let page = local.load(source, authority)?;
    let result = Snapshot {
        scope_id,
        push: None,
        page,
    };
    result.validate(id, &request.window)?;
    Ok(Reply { id, result })
}
