//! The cloud reader supplies the same verified plaintext Roost rows as the
//! local adapter. Keep sibling handling, directional cursors and wire budgeting
//! in one place. One projection belongs to one already-authorized observation.
use super::{Anchor, Cursors, Frame, Row, Source, history, history_boundary};
use crate::next::CAPS;
use lody_app_protocol::next::{
    Capabilities, Error, Page, PageRequest, Position, Projection, Query, RowDetail, ScopeId,
    SessionId, WatchId, Window, WorkspaceId,
};
use lody_app_service::{Access, Authority};
use lody_client::desktop_workspace::NextRoostPage;
use parking_lot::Mutex;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub(crate) struct HistoryProjection {
    scope: ScopeId,
    watch_id: WatchId,
    query: Query,
    cursors: Arc<Mutex<Cursors>>,
    stop: CancellationToken,
}

pub(crate) struct Seek {
    pub(crate) reverse: bool,
    pub(crate) boundary: Option<String>,
    position: Option<(u64, Anchor)>,
    request: PageRequest,
}

const READ_ONLY: Capabilities = Capabilities {
    submit: false,
    ..CAPS
};

impl Authority for HistoryProjection {
    fn check(&self, query: &Query) -> Access {
        if query == &self.query && !self.stop.is_cancelled() {
            Access::Allowed(self.scope)
        } else {
            Access::Denied
        }
    }
}

impl HistoryProjection {
    pub(crate) fn new(
        scope: ScopeId,
        watch_id: WatchId,
        workspace_id: WorkspaceId,
        session_id: SessionId,
        stop: CancellationToken,
    ) -> Self {
        Self {
            scope,
            watch_id,
            query: Query::History {
                workspace_id,
                session_id,
                projection: Projection::Messages,
            },
            cursors: Arc::default(),
            stop,
        }
    }

    pub(crate) fn seek(&self, window: Window) -> Result<Seek, Error> {
        let request = PageRequest {
            query: self.query.clone(),
            window,
        };
        request.validate(READ_ONLY)?;
        let position = self.cursors.lock().seek(&self.query, &request.window.at)?;
        let reverse = !matches!(request.window.at, Position::After(_));
        let boundary = history_boundary(position.as_ref(), reverse)?;
        Ok(Seek {
            reverse,
            boundary,
            position,
            request,
        })
    }

    pub(crate) fn check_position(&self, at: &Position) -> Result<(), Error> {
        self.cursors.lock().seek(&self.query, at).map(|_| ())
    }

    pub(crate) fn page(&self, seek: Seek, raw: NextRoostPage) -> Result<Page, Error> {
        let mut frame = history(raw, seek.reverse, seek.position.as_ref())?;
        loop {
            // The portable service can drop farther rows. If even the nearest
            // row exceeds the budget, shorten its UTF-8 preview only. Keep
            // its original version and both edges, including a legacy sibling.
            let first = frame.rows.first().map(|row| Row {
                message: row.message.clone(),
                before: row.before.clone(),
                after: row.after.clone(),
                loro_idx: row.loro_idx,
                roost_key: row.roost_key.clone(),
            });
            let (revision, partial) = (frame.revision, frame.partial);
            let src = Source {
                frame: Arc::new(Mutex::new(Some(frame))),
                cursors: self.cursors.clone(),
            };
            match lody_app_service::read(self, &src, READ_ONLY, self.watch_id.0, &seek.request) {
                Ok(reply) => return Ok(reply.result.page),
                Err(Error::BudgetTooSmall) => {}
                Err(error) => return Err(error),
            }
            let mut row = first.ok_or(Error::BudgetTooSmall)?;
            let Some(RowDetail::Message { truncated, .. }) = row.message.detail.as_mut() else {
                return Err(Error::BudgetTooSmall);
            };
            let body = &mut row.message.body;
            let mut end = body.len() / 2;
            while !body.is_char_boundary(end) {
                end -= 1;
            }
            if end == 0 {
                return Err(Error::BudgetTooSmall);
            }
            body.truncate(end);
            *truncated = true;
            frame = Frame {
                revision,
                partial,
                rows: vec![row],
                continuation: None,
            };
        }
    }
}
