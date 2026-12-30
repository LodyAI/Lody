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

//! Typed Lody Next calls. Only the opt-in local Desktop adapter carries them over its UI channel.

pub use crate::ClientRole;
pub use lody_ports::{MachineId, SessionId, TurnId, WorkspaceId};
use serde::{Deserialize, Serialize};

/// Maximum encoded application message including its envelope.
pub const MESSAGE_BYTES: u32 = 65_536;
/// Control traffic has an independent reservation.
pub const CONTROL_BYTES: u32 = 4_096;
/// Bound local reads and materialized windows.
pub const MAX_ROWS: u16 = 128;

/// Generation of a verified scope. This ID never grants access.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScopeId(pub u32);
/// The original watch request ID, unique within its connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WatchId(pub u32);
/// Opaque version within one history projection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Revision(pub u32);
/// Stable identity chosen before submitting, independent of request IDs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InputId(pub String);

/// Immutable routing identity, independent of the current selection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub machine_id: MachineId,
}

/// A steer targets the turn observed when composing.
///
/// ```compile_fail
/// use lody_app_protocol::next::{SessionId, SendMode};
/// let target = SessionId("conversation".into());
/// let _mode = SendMode::Steer { expected_turn_id: target };
/// ```
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SendMode {
    // An empty struct variant rejects unsupported write options. A unit
    // variant would silently discard fields such as an expected turn.
    Send {},
    Steer { expected_turn_id: TurnId },
}

/// Frozen text intent. The authenticated caller comes from the host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Submit {
    pub target: Target,
    pub input_id: InputId,
    pub text: String,
    #[serde(flatten)]
    pub mode: SendMode,
}

/// Sender ordering evidence. No variant reports model success.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Receipt {
    Unknown,
    Accepted,
    SavedInOrder,
    Taken,
    Rejected,
    Abandoned,
}

/// Machine-readable reasons local to the failing call or observation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Error {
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

/// Intersection supplied by the trusted connection. These facts must never
/// be deserialized from individual requests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Capabilities {
    pub role: ClientRole,
    pub history: bool,
    pub submit: bool,
    pub view_delta: Option<u8>,
}

/// Server-side session list filter. `search` and `archived` are always required.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionFilter {
    pub search: String,
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

/// Stable ordering for session list views.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionSort {
    Updated,
    Created,
    Title,
}

/// Grouping mode for session list views.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionGroup {
    None,
    Project,
    Status,
}

/// Closed server-defined selectors, with no free-form expressions.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Query {
    /// One session header, independent of the current list filters and page.
    Session {
        workspace_id: WorkspaceId,
        session_id: SessionId,
    },
    History {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        projection: Projection,
    },
    Sessions {
        workspace_id: WorkspaceId,
        filter: SessionFilter,
        sort: SessionSort,
        group: SessionGroup,
    },
}

/// Server-defined projection, with no free-form expressions.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Projection {
    Messages,
}

/// Positions in the authorized *visible* order. Pages always display oldest first.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Position {
    /// Include the last local message. Seek from the end without a count.
    Tail,
    /// Take the closest older messages, excluding the boundary.
    Before(String),
    /// Take the closest newer messages, excluding the boundary.
    After(String),
}

/// Limits apply even when an adapter returns more rows or bytes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Window {
    pub at: Position,
    pub rows: u16,
    pub bytes: u32,
}

impl Window {
    /// Start at the last visible row (the equivalent of an end-relative -1).
    pub fn tail(rows: u16, bytes: u32) -> Self {
        Self {
            at: Position::Tail,
            rows,
            bytes,
        }
    }
}

/// One local page. This read does not create a watch or grant push credit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageRequest {
    pub query: Query,
    pub window: Window,
}

/// Outstanding notification count and encoded size per notification.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Push {
    pub frames: u16,
    pub bytes: u32,
}

/// Parameters for `view/watch` on one authorized connection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Watch {
    pub query: Query,
    pub window: Window,
    pub push: Option<Push>,
}

/// Optional structured metadata attached to a session row or history message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum RowDetail {
    /// A visible position with no verified body at this revision.
    Unavailable {},
    Session {
        machine_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_name: Option<String>,
        updated_at: u64,
        created_at: u64,
        status: String,
        archived: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active_turn_id: Option<String>,
    },
    Message {
        role: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        truncated: bool,
    },
}

/// A1 only appends to complete text bodies starting at byte zero.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    pub id: TurnId,
    pub version: Revision,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<RowDetail>,
}

/// The backing index pins the snapshot for these rows and cursors.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Consistency {
    Snapshot,
}

/// What the local index has established about this query.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Coverage {
    Complete,
    Partial,
}

/// Remote progress is independent of local coverage.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Sync {
    Local,
    CatchingUp,
    PendingUpload,
    Failed,
}

/// Cursors come from the authorized local adapter at this revision.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageInfo {
    /// Explicit null proves the older edge. A missing edge is a malformed page.
    #[serde(deserialize_with = "Option::deserialize")]
    pub before: Option<String>,
    /// Explicit null proves the newer edge.
    #[serde(deserialize_with = "Option::deserialize")]
    pub after: Option<String>,
    pub consistency: Consistency,
    pub coverage: Coverage,
    pub sync: Sync,
}

/// Bounded projection at one read point.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Page {
    pub revision: Revision,
    pub items: Vec<Message>,
    #[serde(flatten)]
    pub info: PageInfo,
}

/// Initial answer including the actual negotiated push budget.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub scope_id: ScopeId,
    pub push: Option<Push>,
    pub page: Page,
}

/// Only a complete visible message body is appendable in v1.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Field {
    Body,
}

/// Offset counts UTF-8 bytes from the beginning of the field.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppendText {
    pub id: TurnId,
    pub field: Field,
    pub offset: u32,
    pub text: String,
}

/// Non-text changes carried atomically with an append.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    pub row_version: Revision,
    #[serde(flatten)]
    pub info: PageInfo,
}

/// An append must prove that the old window is the exact prefix.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Patch {
    pub base: Revision,
    pub append_text: AppendText,
    pub meta: Meta,
}

/// A change can advance a known page or require a single fresh read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Change {
    Patch { revision: Revision, patch: Patch },
    Dirty,
}

/// Sequence numbers are contiguous per watch, starting at one after the snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Changed {
    pub watch_id: WatchId,
    pub seq: u32,
    #[serde(flatten)]
    pub change: Change,
}

/// Acknowledgement of a continuously applied prefix.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ack {
    pub watch_id: WatchId,
    pub seen_seq: u32,
    pub revision: Revision,
}

/// Exact baseline and outstanding dirty hint to refresh.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Refresh {
    pub watch_id: WatchId,
    pub seen_seq: u32,
    pub if_revision: Revision,
}

/// Both forms of view/read keep their distinct, closed parameter sets.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Read {
    Page(PageRequest),
    Refresh(Refresh),
}

/// Scope clearance bypasses outstanding data credits.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invalidation {
    pub scope_id: ScopeId,
}

/// Typed request payloads on the isolated experimental connection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params", deny_unknown_fields)]
pub enum Request {
    #[serde(rename = "view/watch")]
    Watch(Watch),
    #[serde(rename = "view/read")]
    Read(Read),
    #[serde(rename = "input/submit")]
    Submit(Submit),
}

/// Ordered notifications on the same experimental connection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params")]
pub enum Notice {
    #[serde(rename = "view/changed")]
    Changed(Changed),
    #[serde(rename = "view/ack")]
    Ack(Ack),
    #[serde(rename = "scope/invalidated")]
    Invalidated(Invalidation),
}

/// Requests get their ID from one direction of a connection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Call {
    pub id: u32,
    #[serde(flatten)]
    pub request: Request,
}

/// Successful answer bound to the exact caller's request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reply<T> {
    pub id: u32,
    pub result: T,
}

impl Submit {
    /// Check the frozen text envelope. A real host must separately authorize
    /// the caller, exact target, expected turn and all durable effects.
    pub fn validate(&self, caps: Capabilities) -> Result<(), Error> {
        if caps.role != ClientRole::UiClient {
            return Err(Error::Unauthorized);
        }
        if !caps.submit {
            return Err(Error::Unsupported);
        }
        if self.input_id.0.is_empty()
            || self.text.is_empty()
            || self.target.session_id.0.is_empty()
            || self.target.workspace_id.0.is_empty()
            || self.target.machine_id.0.is_empty()
            || matches!(&self.mode,SendMode::Steer{expected_turn_id} if expected_turn_id.0.is_empty())
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

impl Query {
    fn validate_window(&self, window: &Window, caps: Capabilities) -> Result<(), Error> {
        if caps.role != ClientRole::UiClient {
            return Err(Error::Unauthorized);
        }
        if !caps.history {
            return Err(Error::Unsupported);
        }
        let invalid_query = match self {
            Query::Session {
                workspace_id,
                session_id,
            } => {
                workspace_id.0.trim().is_empty()
                    || session_id.0.trim().is_empty()
                    || window.rows != 1
                    || window.at != Position::Tail
            }
            Query::History {
                workspace_id,
                session_id,
                ..
            } => workspace_id.0.trim().is_empty() || session_id.0.trim().is_empty(),
            Query::Sessions {
                workspace_id,
                filter,
                ..
            } => {
                workspace_id.0.trim().is_empty()
                    || filter
                        .project_id
                        .as_deref()
                        .is_some_and(|s| s.trim().is_empty())
                    || filter
                        .machine_id
                        .as_deref()
                        .is_some_and(|s| s.trim().is_empty())
                    || filter
                        .status
                        .as_deref()
                        .is_some_and(|s| s.trim().is_empty())
            }
        };
        if invalid_query
            || !(1..=MAX_ROWS).contains(&window.rows)
            || !(1..=MESSAGE_BYTES).contains(&window.bytes)
            || matches!(&window.at, Position::Before(s) | Position::After(s) if s.trim().is_empty())
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

impl PageRequest {
    /// Check the same capability and window limits as a watch.
    pub fn validate(&self, caps: Capabilities) -> Result<(), Error> {
        self.query.validate_window(&self.window, caps)
    }
}

impl Watch {
    /// Validate wire limits before reserving storage or reading local data.
    pub fn validate(&self, caps: Capabilities) -> Result<(), Error> {
        self.query.validate_window(&self.window, caps)?;
        if self
            .push
            .is_some_and(|v| v.frames == 0 || !(1..=MESSAGE_BYTES).contains(&v.bytes))
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

impl Snapshot {
    /// A first page or refresh must fit alongside its actual reply envelope.
    pub fn validate(&self, id: u32, window: &Window) -> Result<(), Error> {
        if self.page.items.len() > usize::from(window.rows) {
            return Err(Error::BudgetTooSmall);
        }
        let before = self.page.info.before.as_deref();
        let after = self.page.info.after.as_deref();
        if before.into_iter().chain(after).any(|s| s.trim().is_empty())
            || match &window.at {
                Position::Tail => after.is_some(),
                Position::Before(token) => before == Some(token),
                Position::After(token) => after == Some(token),
            }
        {
            return Err(Error::Gap);
        }
        let mut ids = std::collections::BTreeSet::new();
        for row in &self.page.items {
            if row.id.0.is_empty() || !ids.insert(&row.id) {
                return Err(Error::InvalidRequest);
            }
        }
        check_size(&Reply { id, result: self }, window.bytes)
    }
}

/// A bounded in-memory writer avoids allocating an entire escaped payload before
/// discovering that it is too large. Measuring a page never copies its text.
struct Encoder<'a> {
    remaining: u32,
    output: Option<&'a mut Vec<u8>>,
}

impl std::io::Write for Encoder<'_> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        use std::io::ErrorKind;
        self.remaining = u32::try_from(data.len())
            .ok()
            .and_then(|n| self.remaining.checked_sub(n))
            .ok_or(ErrorKind::WriteZero)?;
        if let Some(buf) = &mut self.output {
            buf.try_reserve(data.len())
                .map_err(|_| ErrorKind::OutOfMemory)?;
            buf.extend_from_slice(data);
        }
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn write_frame(
    value: &impl Serialize,
    limit: u32,
    output: Option<&mut Vec<u8>>,
) -> Result<u32, Error> {
    let limit = limit.min(MESSAGE_BYTES);
    let mut writer = Encoder {
        remaining: limit,
        output,
    };
    serde_json::to_writer(&mut writer, value).map_err(|err| match err.io_error_kind() {
        Some(std::io::ErrorKind::WriteZero) => Error::BudgetTooSmall,
        Some(std::io::ErrorKind::OutOfMemory) => Error::Busy,
        _ => Error::InvalidRequest,
    })?;
    Ok(limit - writer.remaining)
}

/// Count escaped JSON bytes without allocating the encoded representation.
pub fn encoded_len(value: &impl Serialize, limit: u32) -> Result<u32, Error> {
    write_frame(value, limit, None)
}

/// Measure a complete frame before enqueueing it, including all escaped text.
pub fn check_size(value: &impl Serialize, limit: u32) -> Result<(), Error> {
    encoded_len(value, limit).map(|_| ())
}

/// Serialize a typed message with the negotiated per-hop upper bound.
pub fn encode(value: &impl Serialize, limit: u32) -> Result<Vec<u8>, Error> {
    let mut bytes = Vec::new();
    write_frame(value, limit, Some(&mut bytes))?;
    Ok(bytes)
}

/// Reject oversized input before parsing and reject unsupported enum variants.
pub fn decode<'a, T: Deserialize<'a>>(input: &'a [u8], limit: u32) -> Result<T, Error> {
    if input.len() > limit.min(MESSAGE_BYTES) as usize {
        return Err(Error::BudgetTooSmall);
    }
    serde_json::from_slice(input).map_err(|_| Error::InvalidRequest)
}
