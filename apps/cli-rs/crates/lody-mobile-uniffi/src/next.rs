//! Side-by-side native binding for a host-negotiated UI connection. The host
//! owns transport, credentials and authorization. This object owns only one
//! window's bounded SDK state and never runs the existing mobile runtime.
use lody_app_protocol::next::{
    CONTROL_BYTES, Call, Capabilities, ClientRole, Consistency, Coverage, Error, MESSAGE_BYTES,
    Notice, Page, PageInfo, Query, Receipt, RowDetail, ScopeId, StopOutcome, Sync as PageSync,
    encode,
};
use lody_client_sdk::window::{Completion, Delivery, Effect, WindowClient};
use std::{
    fmt,
    sync::{Arc, Mutex, MutexGuard},
};

/// Negotiated UI options, provided once by the trusted native host.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct MobileNextCapabilities {
    pub history: bool,
    pub input_submit: bool,
    pub input_receipt: bool,
    pub turn_stop: bool,
    pub view_delta: Option<u8>,
}

/// Structured failures independent of service diagnostics and platform text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Error)]
pub enum MobileNextError {
    Unauthorized,
    Unconfirmed,
    InvalidRequest,
    Unsupported,
    BudgetTooSmall,
    Busy,
    Stale,
    Closed,
    Gap,
}

impl From<Error> for MobileNextError {
    fn from(error: Error) -> Self {
        match error {
            Error::Unauthorized => Self::Unauthorized,
            Error::Unconfirmed | Error::Internal => Self::Unconfirmed,
            Error::InvalidRequest => Self::InvalidRequest,
            Error::Unsupported => Self::Unsupported,
            Error::BudgetTooSmall => Self::BudgetTooSmall,
            Error::Busy | Error::CatchingUp => Self::Busy,
            Error::Stale | Error::NotFound => Self::Stale,
            Error::Closed | Error::Cancelled => Self::Closed,
            Error::Gap => Self::Gap,
        }
    }
}

impl fmt::Display for MobileNextError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for MobileNextError {}

/// Send this bounded UTF-8 frame only on the originating connection. Retain
/// the ID separately so an untrusted response cannot select another call.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileNextCall {
    pub id: u32,
    pub frame: Vec<u8>,
}

impl MobileNextCall {
    fn new(call: &Call) -> Result<Self, MobileNextError> {
        Ok(Self {
            id: call.id,
            frame: encode(call, MESSAGE_BYTES)?,
        })
    }
}

/// Confirmation of a particular submission, lookup, or targeted stop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MobileNextCompletion {
    Unknown,
    Accepted,
    SavedInOrder,
    Taken,
    Rejected,
    Abandoned,
    StopApplied,
    StopStale,
}

impl From<Completion> for MobileNextCompletion {
    fn from(done: Completion) -> Self {
        match done {
            Completion::Receipt(Receipt::Unknown) => Self::Unknown,
            Completion::Receipt(Receipt::Accepted) => Self::Accepted,
            Completion::Receipt(Receipt::SavedInOrder) => Self::SavedInOrder,
            Completion::Receipt(Receipt::Taken) => Self::Taken,
            Completion::Receipt(Receipt::Rejected) => Self::Rejected,
            Completion::Receipt(Receipt::Abandoned) => Self::Abandoned,
            Completion::Stop(StopOutcome::Applied) => Self::StopApplied,
            Completion::Stop(StopOutcome::Stale) => Self::StopStale,
        }
    }
}

/// Apply control actions before queuing UI work. Only a first unread update
/// sets `wake`; all continuously applied frames still release transport credit.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileNextNotice {
    Ignored,
    Invalidated,
    Applied {
        watch_id: u32,
        ack: Vec<u8>,
        wake: bool,
    },
    Refresh {
        watch_id: u32,
        call: MobileNextCall,
    },
}

/// Coverage of the local index is independent of remote synchronization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MobileNextCoverage {
    Complete,
    Partial,
}

/// Synchronization state of a rendered page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MobileNextSync {
    Local,
    CatchingUp,
    PendingUpload,
    Failed,
}

/// Every v1 page is a snapshot. Keep opaque cursors as strings throughout.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileNextPageInfo {
    pub before: Option<String>,
    pub after: Option<String>,
    pub coverage: MobileNextCoverage,
    pub sync: MobileNextSync,
}

impl From<PageInfo> for MobileNextPageInfo {
    fn from(info: PageInfo) -> Self {
        match info.consistency {
            Consistency::Snapshot | Consistency::Live => {}
        }
        Self {
            before: info.before,
            after: info.after,
            coverage: match info.coverage {
                Coverage::Complete => MobileNextCoverage::Complete,
                Coverage::Partial | Coverage::Limited => MobileNextCoverage::Partial,
            },
            sync: match info.sync {
                PageSync::Local => MobileNextSync::Local,
                PageSync::CatchingUp => MobileNextSync::CatchingUp,
                PageSync::PendingUpload => MobileNextSync::PendingUpload,
                PageSync::Failed => MobileNextSync::Failed,
            },
        }
    }
}

/// Native timestamps use UInt64 / ULong without a floating-point conversion.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileNextDetail {
    Unavailable,
    Session {
        machine_id: String,
        project_id: Option<String>,
        project_name: Option<String>,
        updated_at: u64,
        created_at: u64,
        status: String,
        archived: bool,
        active_turn_id: Option<String>,
        is_pinned: bool,
        unread: bool,
    },
    Message {
        role: String,
        turn_id: Option<String>,
        truncated: bool,
    },
    /// Secret-free structured JSON payload for Phase 3D/3E canonical views
    /// (`navGroup`, `navSession`, `navLocate`, `runtimeState`, `interaction`,
    /// `workspaceCatalog`, `machineFlock`, `schedule`, `bot`).
    Structured {
        kind: String,
        json: String,
    },
}

fn structured_detail<T: serde::Serialize>(kind: &'static str, value: &T) -> MobileNextDetail {
    match serde_json::to_string(value) {
        Ok(json) => MobileNextDetail::Structured {
            kind: kind.to_owned(),
            json,
        },
        Err(_) => MobileNextDetail::Unavailable,
    }
}

impl From<RowDetail> for MobileNextDetail {
    fn from(detail: RowDetail) -> Self {
        match detail {
            RowDetail::Unavailable {} => Self::Unavailable,
            // The existing native row has no read-only flag. Keep such rows
            // unavailable rather than presenting an editable conversation.
            RowDetail::Badge { .. }
            | RowDetail::Session {
                read_only: true, ..
            } => Self::Unavailable,
            RowDetail::Session {
                machine_id,
                project_id,
                project_name,
                updated_at,
                created_at,
                status,
                archived,
                active_turn_id,
                is_pinned,
                unread,
                ..
            } => Self::Session {
                machine_id,
                project_id,
                project_name,
                updated_at,
                created_at,
                status,
                archived,
                active_turn_id,
                is_pinned,
                unread,
            },
            RowDetail::Message {
                role,
                turn_id,
                truncated,
            } => Self::Message {
                role,
                turn_id,
                truncated,
            },
            RowDetail::Turn(summary) => Self::Message {
                role: summary.role,
                turn_id: summary.user_turn_id,
                truncated: summary.truncated,
            },
            RowDetail::NavGroup(value) => structured_detail("navGroup", value.as_ref()),
            RowDetail::NavSession(value) => structured_detail("navSession", value.as_ref()),
            RowDetail::NavLocate(value) => structured_detail("navLocate", value.as_ref()),
            RowDetail::RuntimeState(value) => structured_detail("runtimeState", value.as_ref()),
            RowDetail::Interaction(value) => structured_detail("interaction", value.as_ref()),
            RowDetail::WorkspaceCatalog(value) => {
                structured_detail("workspaceCatalog", value.as_ref())
            }
            RowDetail::MachineFlock(value) => structured_detail("machineFlock", value.as_ref()),
            RowDetail::Schedule(value) => structured_detail("schedule", value.as_ref()),
            RowDetail::Bot(value) => structured_detail("bot", value.as_ref()),
        }
    }
}

/// A single visible row.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileNextRow {
    pub id: String,
    pub version: u32,
    pub body: String,
    pub detail: Option<MobileNextDetail>,
}

/// Bounded initial, one-shot or replacement page.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileNextPage {
    pub revision: u32,
    pub items: Vec<MobileNextRow>,
    pub info: MobileNextPageInfo,
}

impl From<Page> for MobileNextPage {
    fn from(page: Page) -> Self {
        Self {
            revision: page.revision.0,
            info: page.info.into(),
            items: page
                .items
                .into_iter()
                .map(|row| MobileNextRow {
                    id: row.id.0,
                    version: row.version.0,
                    body: row.body,
                    detail: row.detail.map(Into::into),
                })
                .collect(),
        }
    }
}

/// Append at the byte length of the last delivered UTF-8 prefix.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileNextAppend {
    pub id: String,
    pub version: u32,
    pub offset: u32,
    pub text: String,
}

/// Always apply all changes to a page together.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileNextUpdate {
    Replace {
        page: MobileNextPage,
    },
    Append {
        base: u32,
        revision: u32,
        info: MobileNextPageInfo,
        rows: Vec<MobileNextAppend>,
    },
}

impl From<Delivery> for MobileNextUpdate {
    fn from(delivery: Delivery) -> Self {
        match delivery {
            Delivery::Replace(page) => Self::Replace { page: page.into() },
            Delivery::Append {
                base,
                revision,
                info,
                rows,
            } => Self::Append {
                base: base.0,
                revision: revision.0,
                info: info.into(),
                rows: rows
                    .into_iter()
                    .map(|s| MobileNextAppend {
                        id: s.id.0,
                        version: s.version.0,
                        offset: s.offset,
                        text: s.text,
                    })
                    .collect(),
            },
        }
    }
}

fn allow_mobile_query(query: &Query) -> Result<(), Error> {
    match query {
        Query::Sessions { .. }
        | Query::Session { .. }
        | Query::History { .. }
        | Query::Navigation { .. }
        | Query::RuntimeState { .. }
        | Query::Interactions { .. }
        | Query::WorkspaceCatalog { .. }
        | Query::MachineFlock { .. }
        | Query::Schedules { .. }
        | Query::Bots { .. } => Ok(()),
        Query::Badge { .. } => Err(Error::Unsupported),
    }
}

/// Open one handle per authorized attachment. No callback, transport or
/// foreign code executes while the handle's state is locked.
#[derive(uniffi::Object)]
pub struct MobileNextClient {
    state: Mutex<WindowClient>,
}

impl MobileNextClient {
    fn locked(&self) -> Result<MutexGuard<'_, WindowClient>, MobileNextError> {
        self.state.lock().map_err(|_| MobileNextError::Closed)
    }
}

#[uniffi::export]
impl MobileNextClient {
    /// Call only after host authorization. Do not reuse this object on reconnect.
    #[uniffi::constructor]
    pub fn new(scope_id: u32, caps: MobileNextCapabilities) -> Arc<Self> {
        let negotiated = Capabilities {
            role: ClientRole::UiClient,
            history: caps.history,
            submit: caps.input_submit,
            input_receipt: caps.input_receipt,
            turn_stop: caps.turn_stop,
            view_delta: caps.view_delta,
        };
        Arc::new(Self {
            state: Mutex::new(WindowClient::new(ScopeId(scope_id), negotiated)),
        })
    }

    /// Start observing a tail. The initial request ID is also the watch ID.
    pub fn watch(&self, request: Vec<u8>) -> Result<MobileNextCall, MobileNextError> {
        MobileNextCall::new(&self.locked()?.watch_if(&request, allow_mobile_query)?)
    }

    /// Read exactly one bounded page, including older and newer cursors.
    pub fn read(&self, request: Vec<u8>) -> Result<MobileNextCall, MobileNextError> {
        MobileNextCall::new(&self.locked()?.read_if(&request, allow_mobile_query)?)
    }

    /// Submit the original typed intent, without an implicit resend policy.
    pub fn submit(&self, request: Vec<u8>) -> Result<MobileNextCall, MobileNextError> {
        MobileNextCall::new(&self.locked()?.submit(&request)?)
    }

    /// Resolve an uncertain submission using only its original key.
    pub fn lookup(&self, request: Vec<u8>) -> Result<MobileNextCall, MobileNextError> {
        MobileNextCall::new(&self.locked()?.lookup(&request)?)
    }

    /// Stop exactly the observed activity on the original target.
    pub fn stop(&self, request: Vec<u8>) -> Result<MobileNextCall, MobileNextError> {
        MobileNextCall::new(&self.locked()?.stop(&request)?)
    }

    /// Deliver the response to the original read, watch or refresh.
    pub fn receive(&self, id: u32, reply: Vec<u8>) -> Result<MobileNextPage, MobileNextError> {
        Ok(self.locked()?.receive(Some(id), &reply)?.into())
    }

    /// Deliver the answer to a specific submit, lookup or stop request.
    pub fn finish(&self, id: u32, reply: Vec<u8>) -> Result<MobileNextCompletion, MobileNextError> {
        Ok(self.locked()?.finish(id, &reply)?.into())
    }

    /// Process a notification from this attachment's authorized transport.
    pub fn notice(&self, frame: Vec<u8>) -> Result<MobileNextNotice, MobileNextError> {
        Ok(match self.locked()?.notice(&frame)? {
            Effect::Duplicate | Effect::Invalidated(false) => MobileNextNotice::Ignored,
            Effect::Invalidated(true) | Effect::Closed(_) => MobileNextNotice::Invalidated,
            Effect::Applied { ack, wake } => MobileNextNotice::Applied {
                watch_id: ack.watch_id.0,
                ack: encode(&Notice::Ack(ack), CONTROL_BYTES)?,
                wake,
            },
            Effect::Refresh { watch_id, call } => MobileNextNotice::Refresh {
                watch_id: watch_id.0,
                call: MobileNextCall::new(&call)?,
            },
        })
    }

    /// Take all changes since this subscriber's last successful delivery.
    pub fn take(&self, watch_id: u32) -> Result<Option<MobileNextUpdate>, MobileNextError> {
        Ok(self.locked()?.take(watch_id)?.map(Into::into))
    }

    /// End a wait only. A returned watch ID should be released on the transport.
    /// A canceled submission can be checked with lookup, never replayed here.
    pub fn cancel(&self, id: u32) -> Result<Option<u32>, MobileNextError> {
        Ok(self.locked()?.cancel(id))
    }

    /// Release a watch and any unconsumed update, idempotently.
    pub fn close_watch(&self, watch_id: u32) -> Result<(), MobileNextError> {
        self.locked()?.close(watch_id);
        Ok(())
    }

    /// Retire the entire connection and discard late replies, even if another
    /// foreign reference still retains the object. Dropping it does this too.
    pub fn release(&self) {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .release();
    }
}

#[cfg(test)]
#[path = "next_tests.rs"]
mod tests;
