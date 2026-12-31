//! Synthetic local adapter shared by the native tests and browser trace.
//! Deliberately single-threaded so portable interfaces cannot require Send.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use lody_app_protocol::next::*;
use lody_app_service::{Access, Authority, IndexedMessage, LocalHistory, LocalRead, LocalWindow};
use lody_client_sdk::Connection;

pub const CAPS: Capabilities = Capabilities {
    role: ClientRole::UiClient,
    submit: true,
    input_receipt: true,
    turn_stop: true,
    history: true,
    view_delta: Some(1),
};
pub const SCOPE: ScopeId = ScopeId(7);

pub fn watch() -> Watch {
    Watch {
        query: Query::History {
            workspace_id: WorkspaceId("lw_fixture".into()),
            session_id: SessionId("s1".into()),
            projection: Projection::Messages,
        },
        window: Window::tail(24, 32768),
        push: Some(Push {
            frames: 2,
            bytes: 1024,
            replace: false,
        }),
        replace: None,
    }
}

pub fn page(version: u32, text: &str) -> Page {
    Page {
        revision: Revision(version),
        items: vec![Message {
            id: TurnId("a7".into()),
            version: Revision(version),
            body: text.into(),
            detail: None,
        }],
        info: PageInfo {
            before: None,
            after: None,
            consistency: Consistency::Snapshot,
            coverage: Coverage::Complete,
            sync: Sync::CatchingUp,
            coverage_reason: None,
            anchor: None,
            sync_detail: None,
        },
    }
}

pub fn messages(count: u32) -> Page {
    let mut db = page(1, "");
    db.items = (1..=count)
        .map(|n| Message {
            id: TurnId(format!("m{n}")),
            version: Revision(1),
            body: format!("消息 {n}"),
            detail: None,
        })
        .collect();
    db
}

pub struct Fixture {
    pub grant: Cell<Access>,
    pub local: Rc<RefCell<Page>>,
}

impl Fixture {
    pub fn new() -> Self {
        Self {
            grant: Cell::new(Access::Allowed(SCOPE)),
            local: Rc::new(RefCell::new(page(3, "好"))),
        }
    }

    /// Round trip the actual request and bounded response on the trace connection.
    pub fn fetch(&self, client: &Connection, window: Window) -> Result<Page, Error> {
        let request = PageRequest {
            query: watch().query,
            window,
        };
        let (pending, call) = client.read(SCOPE, request)?;
        let Call {
            id,
            request: Request::Read(Read::Page(req)),
        } = decode(&encode(&call, MESSAGE_BYTES)?, MESSAGE_BYTES)?
        else {
            return Err(Error::InvalidRequest);
        };
        let reply = lody_app_service::read(self, self, CAPS, id, &req)?;
        let bytes = req.window.bytes;
        pending.receive(decode(&encode(&reply, bytes)?, bytes)?)
    }

    pub fn set(&self, next: Page) -> Result<(), Error> {
        *self.local.try_borrow_mut().map_err(|_| Error::Busy)? = next;
        Ok(())
    }
}

impl Authority for Fixture {
    fn check(&self, query: &Query) -> Access {
        if *query == watch().query {
            self.grant.get()
        } else {
            Access::Denied
        }
    }
}

pub struct Lease(Rc<RefCell<Page>>);

impl LocalHistory for Fixture {
    type Lease = Lease;
    fn subscribe(&self, _: &Watch) -> Result<Lease, Error> {
        Ok(Lease(Rc::clone(&self.local)))
    }
}

impl LocalWindow for Fixture {
    fn snapshot(&self, read: &LocalRead<'_>) -> Result<Page, Error> {
        let db = self.local.try_borrow().map_err(|_| Error::Busy)?;
        project(read, &db)
    }
}

impl LocalWindow for Lease {
    fn snapshot(&self, read: &LocalRead<'_>) -> Result<Page, Error> {
        let db = self.0.try_borrow().map_err(|_| Error::Busy)?;
        project(read, &db)
    }
}

// This fixture represents a single connection and a single index. Its
// synthetic tokens are deliberately meaningful only to this adapter.
fn project(read: &LocalRead<'_>, db: &Page) -> Result<Page, Error> {
    if *read.query != watch().query {
        return Err(Error::Unauthorized);
    }
    let prefix = format!(
        "{}:{}:{}:{}:",
        read.scope_id.0, db.revision.0, read.window.rows, read.window.bytes
    );
    let boundary = |token: &str, dir: &str| -> Result<usize, Error> {
        token
            .strip_prefix(&prefix)
            .and_then(|s| s.strip_prefix(dir))
            .and_then(|s| s.parse().ok())
            .filter(|&i| i < db.items.len())
            .ok_or(Error::Stale)
    };
    let index = match &read.window.at {
        Position::Head => (!db.items.is_empty()).then_some(0),
        Position::Tail => db.items.len().checked_sub(1),
        Position::Before(token) => boundary(token, "b")?.checked_sub(1),
        Position::After(token) => boundary(token, "a")?.checked_add(1),
        Position::Anchor(target) => Some(
            db.items
                .iter()
                .position(|m| &m.id == target)
                .ok_or(Error::Stale)?,
        ),
        Position::Around(target) => {
            let found = db
                .items
                .iter()
                .position(|m| &m.id == target)
                .ok_or(Error::Stale)?;
            let after = usize::from(read.window.rows) / 2;
            Some(
                found
                    .saturating_add(after)
                    .min(db.items.len().saturating_sub(1)),
            )
        }
    };
    let indices = std::iter::successors(index, |i| {
        if read.reverse() {
            i.checked_sub(1)
        } else {
            i.checked_add(1)
        }
    });
    let rows = indices.map_while(|i| {
        let message = db.items.get(i)?.clone();
        Some(Ok(IndexedMessage {
            message,
            before: (i > 0).then(|| format!("{prefix}b{i}")),
            after: (i + 1 < db.items.len()).then(|| format!("{prefix}a{i}")),
        }))
    });
    read.page(db.revision, db.info.clone(), rows)
}
