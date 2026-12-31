//! Connection-scoped opaque cursor and body-hint ring buffers for Next views.
//!
//! Pure L1 state container shared between Desktop `lody-app-server` and mobile
//! hosts: stores only bounded tokens, revisions, anchors, and primary-key hints
//! (never body bytes) and binds every cursor to its `(query, revision, direction)`.

use lody_app_protocol::next::{Error, Position, Query, Revision, SessionId};
use std::collections::VecDeque;
use std::sync::Arc;

const MAX_PAGE_CURSORS: usize = 256;
const MAX_CHILD_CURSORS: usize = 64;
pub const MAX_LORO_BODY_HINTS: usize = 256;
const MAX_ROOST_BODY_HINTS: usize = 256;

/// Opaque server-side cursor anchor kind.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Anchor {
    List(String),
    Nav(String),
    History { key: String, include_sibling: bool },
    Loro(u64),
}

/// One delivered page-edge cursor token.
pub struct PageCursor {
    pub token: String,
    pub query: Arc<Query>,
    pub revision: u64,
    pub older: bool,
    pub anchor: Anchor,
}

struct ChildCursor {
    token: String,
    parent_id: String,
    revision: u64,
    after_id: String,
}

struct LoroBodyHint {
    session_id: SessionId,
    id: String,
    version: Revision,
    room_tx_id: u64,
    /// `None` poisons an ambiguous duplicate `(session_id, id, version)` at `room_tx_id`.
    idx: Option<u64>,
}

struct RoostBodyHint {
    session_id: SessionId,
    id: String,
    version: Revision,
    key: String,
}

/// Connection-scoped bounded cursor and body-hint store.
#[derive(Default)]
pub struct Cursors {
    pages: VecDeque<PageCursor>,
    children: VecDeque<ChildCursor>,
    loro_bodies: VecDeque<LoroBodyHint>,
    roost_bodies: VecDeque<RoostBodyHint>,
}

impl Cursors {
    pub fn clear(&mut self) {
        self.pages.clear();
        self.children.clear();
        self.loro_bodies.clear();
        self.roost_bodies.clear();
    }

    pub fn page_count(&self) -> usize {
        self.pages.len()
    }

    pub fn loro_body_count(&self) -> usize {
        self.loro_bodies.len()
    }

    pub fn has_loro_body_hint(
        &self,
        session_id: &SessionId,
        id: &str,
        version: Revision,
        room_tx_id: u64,
    ) -> bool {
        self.loro_bodies.iter().any(|hint| {
            &hint.session_id == session_id
                && hint.id == id
                && hint.version == version
                && hint.room_tx_id == room_tx_id
        })
    }

    pub fn find_page_token(
        &self,
        query: &Arc<Query>,
        revision: u64,
        older: bool,
        anchor: &Anchor,
    ) -> Option<String> {
        self.pages
            .iter()
            .rev()
            .find(|c| {
                c.revision == revision
                    && c.older == older
                    && c.anchor == *anchor
                    && c.query == *query
            })
            .map(|c| c.token.clone())
    }

    pub fn seek(&self, query: &Query, at: &Position) -> Result<Option<(u64, Anchor)>, Error> {
        let (token, older) = match at {
            Position::Head | Position::Tail | Position::Anchor(_) | Position::Around(_) => {
                return Ok(None);
            }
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

    pub fn remember(&mut self, edge: PageCursor) {
        if self.pages.iter().any(|c| c.token == edge.token) {
            return;
        }
        if self.pages.len() >= MAX_PAGE_CURSORS {
            self.pages.pop_front();
        }
        self.pages.push_back(edge);
    }

    pub fn seek_child(&self, parent_id: &str, token: &str) -> Result<(u64, String), Error> {
        self.children
            .iter()
            .rev()
            .find(|c| c.token == token && c.parent_id == parent_id)
            .map(|c| (c.revision, c.after_id.clone()))
            .ok_or(Error::Stale)
    }

    pub fn remember_child_with(
        &mut self,
        parent_id: &str,
        revision: u64,
        after_id: &str,
        make_token: impl FnOnce() -> String,
    ) -> String {
        if let Some(existing) =
            self.children.iter().rev().find(|c| {
                c.parent_id == parent_id && c.revision == revision && c.after_id == after_id
            })
        {
            return existing.token.clone();
        }
        let token = make_token();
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

    pub fn upsert_roost_body(
        &mut self,
        session_id: &SessionId,
        id: String,
        version: Revision,
        key: String,
    ) {
        if let Some(pos) = self
            .roost_bodies
            .iter()
            .position(|h| &h.session_id == session_id && h.id == id && h.version == version)
        {
            self.roost_bodies.remove(pos);
        } else if self.roost_bodies.len() >= MAX_ROOST_BODY_HINTS {
            self.roost_bodies.pop_front();
        }
        self.roost_bodies.push_back(RoostBodyHint {
            session_id: session_id.clone(),
            id,
            version,
            key,
        });
    }

    pub fn seek_roost_body(
        &self,
        session_id: &SessionId,
        id: &str,
        version: Revision,
    ) -> Option<String> {
        self.roost_bodies
            .iter()
            .rev()
            .find(|h| &h.session_id == session_id && h.id == id && h.version == version)
            .map(|h| h.key.clone())
    }

    pub fn upsert_loro_body(
        &mut self,
        session_id: &SessionId,
        id: String,
        version: Revision,
        room_tx_id: u64,
        idx: Option<u64>,
    ) {
        if let Some(pos) = self
            .loro_bodies
            .iter()
            .position(|h| &h.session_id == session_id && h.id == id && h.version == version)
        {
            let Some(mut hint) = self.loro_bodies.remove(pos) else {
                return;
            };
            if hint.room_tx_id > room_tx_id {
                self.loro_bodies.insert(pos, hint);
                return;
            }
            if hint.room_tx_id == room_tx_id {
                hint.idx = match (hint.idx, idx) {
                    (Some(prev), Some(next)) if prev == next => Some(prev),
                    _ => None,
                };
            } else {
                hint.room_tx_id = room_tx_id;
                hint.idx = idx;
            }
            self.loro_bodies.push_back(hint);
            return;
        }
        if self.loro_bodies.len() >= MAX_LORO_BODY_HINTS {
            self.loro_bodies.pop_front();
        }
        self.loro_bodies.push_back(LoroBodyHint {
            session_id: session_id.clone(),
            id,
            version,
            room_tx_id,
            idx,
        });
    }

    pub fn seek_loro_body(
        &self,
        session_id: &SessionId,
        id: &str,
        version: Revision,
    ) -> Result<(u64, u64), Error> {
        self.loro_bodies
            .iter()
            .rev()
            .find(|h| &h.session_id == session_id && h.id == id && h.version == version)
            .and_then(|h| h.idx.map(|idx| (h.room_tx_id, idx)))
            .ok_or(Error::Stale)
    }
}
