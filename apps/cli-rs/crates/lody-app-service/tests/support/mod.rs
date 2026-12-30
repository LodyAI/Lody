//! Synthetic local adapter shared by the native tests and browser trace.
//! Deliberately single-threaded so portable interfaces cannot require Send.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use lody_app_protocol::next::*;
use lody_app_service::{Access, Authority, LocalHistory, LocalWindow};

pub const CAPS: Capabilities = Capabilities {
    role: ClientRole::UiClient,
    submit: true,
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
        window: Window {
            at: Position::Tail,
            rows: 24,
            bytes: 32768,
        },
        push: Some(Push {
            frames: 2,
            bytes: 1024,
        }),
    }
}

pub fn page(version: u32, text: &str) -> Page {
    Page {
        revision: Revision(version),
        items: vec![Message {
            id: TurnId("a7".into()),
            version: Revision(version),
            body: text.into(),
        }],
        info: PageInfo {
            before: None,
            after: None,
            consistency: Consistency::Snapshot,
            coverage: Coverage::Complete,
            sync: Sync::CatchingUp,
        },
    }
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
    fn subscribe(&self, watch: &Watch) -> Result<Lease, Error> {
        if watch.window.at != Position::Tail {
            return Err(Error::Stale);
        }
        Ok(Lease(Rc::clone(&self.local)))
    }
}

impl LocalWindow for Lease {
    fn snapshot(&self) -> Result<Page, Error> {
        Ok(self.0.try_borrow().map_err(|_| Error::Busy)?.clone())
    }
}
