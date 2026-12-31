//! One bounded local read, shared by one-shot pages, watches, refreshes, and ranges.

use alloc::{string::String, vec::Vec};
use lody_app_protocol::next::{
    Capabilities, Error, MESSAGE_BYTES, Message, Page, PageInfo, PageRequest, Position, Projection,
    Push, Query, RangeRead, RangeResult, RangeStart, Reply, Revision, ScopeId, Snapshot, TurnId,
    Window, encoded_len,
};

use crate::{Authority, authorize};

/// The host seeks into an authorized local index. A lease additionally owns
/// its registration until drop. Neither path waits for the cloud or a count.
pub trait LocalWindow {
    fn snapshot(&self, read: &LocalRead<'_>) -> Result<Page, Error>;
}

/// Version-pinned bounded slice reader for large message fields.
pub trait LocalRange {
    fn slice(&self, read: &RangeRead, scope_id: ScopeId) -> Result<RangeResult, Error>;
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
    /// Seek backward for Tail/Before/Anchor/Around and forward for Head/After.
    /// Adapters handling `Around` center around the target ID directly. The
    /// adapter bounds work on raw candidates separately and can return a
    /// partial page with a continuation.
    pub fn reverse(&self) -> bool {
        !matches!(self.window.at, Position::Head | Position::After(_))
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

/// Slice a UTF-8 string on char boundaries within `max_bytes` raw bytes and
/// `MESSAGE_BYTES` envelope limits, never panicking or indexing unchecked.
pub fn slice_utf8_range(
    scope_id: ScopeId,
    id: TurnId,
    version: Revision,
    full: &str,
    start_offset: u64,
    max_bytes: u32,
) -> Result<RangeResult, Error> {
    if !(1..=MESSAGE_BYTES).contains(&max_bytes) {
        return Err(Error::InvalidRequest);
    }
    let start = usize::try_from(start_offset).map_err(|_| Error::InvalidRequest)?;
    if start > full.len() || !full.is_char_boundary(start) {
        return Err(Error::InvalidRequest);
    }
    let rest = full.get(start..).ok_or(Error::InvalidRequest)?;
    let mut end = rest.len().min(max_bytes as usize);
    while end > 0 && !rest.is_char_boundary(end) {
        end -= 1;
    }
    if end == 0 && !rest.is_empty() {
        return Err(Error::BudgetTooSmall);
    }
    let data = String::from(rest.get(..end).ok_or(Error::InvalidRequest)?);
    let next_offset = start.checked_add(end).ok_or(Error::InvalidRequest)?;
    let next = (next_offset < full.len())
        .then(|| u64::try_from(next_offset).ok())
        .flatten()
        .map(RangeStart::Offset);
    Ok(RangeResult {
        scope_id,
        id,
        version,
        start: start_offset,
        data,
        next,
    })
}

/// Fetch one authorized, version-pinned bounded field slice.
pub fn read_range(
    authority: &impl Authority,
    source: &impl LocalRange,
    caps: Capabilities,
    id: u32,
    request: &RangeRead,
) -> Result<Reply<RangeResult>, Error> {
    request.validate(caps)?;
    let auth_query = Query::History {
        workspace_id: request.query.workspace_id.clone(),
        session_id: request.query.session_id.clone(),
        projection: Projection::Messages,
    };
    let scope_id = authorize(authority.check(&auth_query))?;
    let result = source.slice(request, scope_id);
    if authorize(authority.check(&auth_query))? != scope_id {
        return Err(Error::Unauthorized);
    }
    let result = result?;
    if result.scope_id != scope_id {
        return Err(Error::Unauthorized);
    }
    if result.id != request.query.id || result.version != request.query.version {
        return Err(Error::Stale);
    }
    result.validate(id, &request.range)?;
    Ok(Reply { id, result })
}
