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
use crate::jsonrpc::error_codes;
pub use lody_ports::{MachineId, SessionId, TurnId, UserId, WorkspaceId};
use serde::de::value::{Error as ValueError, StrDeserializer};
use serde::{Deserialize, Serialize};

/// Maximum encoded application message including its envelope.
pub const MESSAGE_BYTES: u32 = 65_536;
/// Control traffic has an independent reservation.
pub const CONTROL_BYTES: u32 = 4_096;
/// Bound local reads and materialized windows.
pub const MAX_ROWS: u16 = 128;
/// Bound `Position::Anchor` turn identifiers in UTF-8 bytes.
const MAX_ANCHOR_ID_BYTES: usize = 512;

/// Closed set of actions carried by the experimental Desktop v1 adapter.
/// Host-specific operations do not become methods of the portable SDK.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
pub enum DesktopNextAction {
    Cloud,
    Status,
    Blocks,
    Body,
    Composer,
    Pending,
    Drafts,
    Manage,
    Queue,
    Projects,
    Attachments,
    Agents,
    Provider,
    Files,
    Goals,
    Schedule,
    Interaction,
    Terminal,
    Diff,
    Branch,
    Repository,
    Preferences,
    Catalog,
    Search,
    Inbox,
    Proposals,
    Automation,
    Diagnostics,
    Assets,
    Relations,
    Rewrite,
    Doc,
    Bots,
    Workflow,
    Choices,
    New,
}

impl DesktopNextAction {
    /// Only unrelated desktopWorkspace operations may fall through to the old adapter.
    pub fn classify(action: &str, version: u32) -> Result<Option<Self>, Error> {
        let Some(name) = action.strip_prefix("next") else {
            return Ok(None);
        };
        if version != 1 {
            return Err(Error::Unsupported);
        }
        Self::deserialize(StrDeserializer::<ValueError>::new(name))
            .map(Some)
            .map_err(|_| Error::Unsupported)
    }
}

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

/// Stable identity of a submitted input, scoped to the authenticated sender.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputKey {
    pub target: Target,
    pub input_id: InputId,
}

/// A stop always names the activity observed by the caller.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopTurn {
    pub target: Target,
    pub expected_turn_id: TurnId,
}

/// Applied confirms the targeted cancellation request, not the final turn state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StopOutcome {
    Applied,
    Stale,
}

/// Send modes; targeted modes require the turn observed when composing.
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
    // Empty struct variants reject unsupported write options. Unit
    // variants would silently discard fields such as an expected turn.
    Send {},
    Steer { expected_turn_id: TurnId },
    InterruptAndSend { expected_turn_id: TurnId },
    Queue {},
}

/// The host binds the bytes to their position under one frozen input ID.
/// A client cannot supply paths, storage references, or content digests.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AttachmentKind {
    Image,
    File,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Attachment {
    pub kind: AttachmentKind,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
}

/// Maximum number of quoted snippets carried by one `Submit`.
pub const QUOTE_MAX_COUNT: usize = 8;
/// Maximum UTF-8 byte length of a single quote's opaque message ID.
pub const QUOTE_MAX_ID_BYTES: usize = 256;
/// Maximum total UTF-8 byte length across all quote texts in one `Submit`.
pub const QUOTE_MAX_TOTAL_BYTES: usize = 8_192;

/// Pure user-supplied quote snapshot referencing an already displayed message ID.
/// Carries no authority; the server builds the final prompt and spans.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Quote {
    pub id: String,
    pub text: String,
}

/// Frozen intent. The authenticated caller comes from the host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Submit {
    pub target: Target,
    pub input_id: InputId,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Attachment>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub quotes: Vec<Quote>,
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

/// Request to bind a `UiClient` connection to an authorized workspace scope.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceAttachParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
}

/// Capabilities negotiated for a single attached workspace scope.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttachCapabilities {
    pub page_replace: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_delta: Option<u8>,
    pub turn_stop: bool,
    pub input_submit: bool,
    pub input_receipt: bool,
    pub range_read: bool,
    pub replace_watch: bool,
}

/// Authorized attachment returned by `workspace/attach`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceAttachResult {
    pub scope_id: ScopeId,
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub user_id: UserId,
    pub capabilities: AttachCapabilities,
}

/// Parameters for `workspace/detach`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceDetachParams {
    pub scope_id: ScopeId,
}

/// Result of `workspace/detach`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceDetachResult {
    pub detached: bool,
}

/// Parameters for `watch/close`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WatchCloseParams {
    pub watch_id: WatchId,
}

/// Result of `watch/close`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WatchCloseResult {
    pub closed: bool,
}

/// Parameters for `call/cancel`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallCancelParams {
    pub id: u32,
}

/// Result of `call/cancel`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallCancelResult {
    pub accepted: bool,
}

/// Parameters for `attachment/cancel`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttachmentCancelParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub input_id: InputId,
}

/// Result of `attachment/cancel`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttachmentCancelResult {
    pub canceled: bool,
}

/// Scoped command result envelope carried inside canonical JSON-RPC `result`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScopedResult<K, T> {
    pub scope_id: ScopeId,
    pub key: K,
    pub result: T,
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
    CatchingUp,
    Stale,
    Closed,
    Gap,
    Cancelled,
    NotFound,
}

impl Error {
    /// Standard JSON-RPC 2.0 / Lody app-server error code (`i64` matching `jsonrpc::error_codes`).
    pub const fn to_jsonrpc_code(self) -> i64 {
        match self {
            Self::Unauthorized => error_codes::UNAUTHORIZED,
            Self::Unconfirmed | Self::Unsupported | Self::CatchingUp => error_codes::UNAVAILABLE,
            Self::InvalidRequest => error_codes::INVALID_PARAMS,
            Self::BudgetTooSmall => error_codes::PAYLOAD_TOO_LARGE,
            Self::Busy => error_codes::BUSY,
            Self::Stale | Self::Closed | Self::Gap => error_codes::CONFLICT,
            Self::Cancelled => error_codes::CANCELLED,
            Self::NotFound => error_codes::NOT_FOUND,
        }
    }

    /// Stable camelCase wire code shared across Rust, TS, Wasm, and mobile bindings.
    pub const fn wire_code(self) -> &'static str {
        match self {
            Self::Unauthorized => "unauthorized",
            Self::Unconfirmed => "unconfirmed",
            Self::InvalidRequest => "invalidRequest",
            Self::Unsupported => "unsupported",
            Self::BudgetTooSmall => "budgetTooSmall",
            Self::Busy => "busy",
            Self::CatchingUp => "catchingUp",
            Self::Stale => "stale",
            Self::Closed => "closed",
            Self::Gap => "gap",
            Self::Cancelled => "cancelled",
            Self::NotFound => "notFound",
        }
    }

    /// Only transient pre-execution rejections may retry automatically.
    /// `Unconfirmed` is intentionally non-retryable per Protocol §4.4.
    pub const fn is_retryable(self) -> bool {
        matches!(self, Self::Busy | Self::CatchingUp)
    }
}

/// Intersection supplied by the trusted connection. These facts must never
/// be deserialized from individual requests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Capabilities {
    pub role: ClientRole,
    pub history: bool,
    pub submit: bool,
    pub input_receipt: bool,
    pub turn_stop: bool,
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
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unread_only: bool,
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
    /// One workspace-wide badge summary (unread / waiting counts), independent
    /// of list filters, sorting, and pagination.
    Badge { workspace_id: WorkspaceId },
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
    Turns,
}

/// Positions in the authorized *visible* order. Pages always display oldest first.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Position {
    /// Include the first visible row. Seek forward from the beginning.
    Head,
    /// Include the last local message. Seek from the end without a count.
    Tail,
    /// Take the closest older messages, excluding the boundary.
    Before(String),
    /// Take the closest newer messages, excluding the boundary.
    After(String),
    /// One-shot `Query::History` seek ending at the specified message ID.
    Anchor(TurnId),
    /// Seek around the specified message ID in `Query::History`.
    Around(TurnId),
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
    /// Permit `Change::Replace` only when both `watch.push.replace` and the
    /// snapshot's actual `push.replace` are `true`, within window, in-flight
    /// frame, and byte budgets. Prefer `Change::Patch`; otherwise emit `Dirty`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub replace: bool,
}

/// Parameters for `view/watch` on one authorized connection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Watch {
    pub query: Query,
    pub window: Window,
    pub push: Option<Push>,
    /// Existing watch to atomically replace while preserving query and limits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replace: Option<WatchId>,
}

/// Bounded scalar metadata for one turn row without unbounded bodies or blocks.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnSummaryDetail {
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acp_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_wait_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancellation_reason: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub finished: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read: bool,
    #[serde(default)]
    pub item_count: u32,
    #[serde(default)]
    pub plan_count: u32,
    #[serde(default)]
    pub tool_call_count: u32,
    #[serde(default)]
    pub thought_count: u32,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_pending_permission: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_proposed_plan: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_goal: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_subagent_task: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default)]
    pub file_diff_count: u32,
    #[serde(default)]
    pub file_diff_add: u64,
    #[serde(default)]
    pub file_diff_del: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_role_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_kind: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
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
    /// Aggregate badge counts for authorized top-level sessions in one workspace.
    Badge { unread: u32, waiting: u32 },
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
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        is_pinned: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        unread: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        failed_user_msg_id: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        read_only: bool,
    },
    Message {
        role: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        truncated: bool,
    },
    Turn(Box<TurnSummaryDetail>),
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

/// The backing index pins the snapshot for these rows and cursors, or exposes a live source.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Consistency {
    Snapshot,
    Live,
}

/// What the local index has established about this query.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Coverage {
    Complete,
    Partial,
    Limited,
}

/// Explicit outcome for anchor-based seeks (`Anchor` and `Around`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AnchorStatus {
    Hit,
    Missing {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        neighbor: Option<TurnId>,
    },
    Unavailable,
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
#[serde(rename_all = "camelCase")]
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<AnchorStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_detail: Option<String>,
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

/// Refresh reply returning either a lightweight `unchanged` confirmation or a full snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum RefreshResult {
    Unchanged {
        scope_id: ScopeId,
        revision: Revision,
    },
    Snapshot(Snapshot),
}

/// Sub-field targeted when reading structured block details via `Read::Range`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlockSubField {
    Text,
    Input,
    Output,
    Raw,
    Diff,
}

/// Closed set of large fields readable as bounded ranges per Views §2.2.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum FieldTarget {
    Body,
    Blocks,
    BlockDetail {
        item_index: u32,
        sub_field: BlockSubField,
    },
    FileDiffs,
    Plan,
    Assets,
    AssetBytes {
        asset_id: String,
    },
    SubagentRun {
        session_id: SessionId,
        run_id: String,
    },
    UserInput,
}

/// Version-pinned identity of a large field targeted by `Read::Range`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RangeQuery {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub id: TurnId,
    pub version: Revision,
    pub field: FieldTarget,
}

/// Continuation start for a bounded range slice.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum RangeStart {
    Offset(u64),
    Cursor(String),
}

/// Byte and optional row limits for a single range read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RangeWindow {
    pub start: RangeStart,
    pub bytes: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<u16>,
}

/// One-shot bounded slice request carried by `view/read`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RangeRead {
    pub query: RangeQuery,
    pub range: RangeWindow,
}

/// Contiguous slice returned for a version-pinned `RangeRead`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RangeResult {
    pub scope_id: ScopeId,
    pub id: TurnId,
    pub version: Revision,
    pub start: u64,
    pub data: String,
    #[serde(deserialize_with = "Option::deserialize")]
    pub next: Option<RangeStart>,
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

/// A change can advance a known page, replace one row, replace the whole
/// window when opted in and budgets allow, request a fresh read, or close.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Change {
    Patch {
        revision: Revision,
        patch: Patch,
    },
    Replace {
        base: Revision,
        page: Page,
    },
    ReplaceRow {
        base: Revision,
        revision: Revision,
        id: TurnId,
        item: Box<Message>,
        info: PageInfo,
    },
    Dirty,
    Closed,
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

/// Result of comparing two turns in authoritative session order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnOrdering {
    Before,
    Equal,
    After,
    Unknown,
}

/// Typed result for `PointQuery::TurnOrder`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnOrderResult {
    pub ordering: TurnOrdering,
}

/// Typed summary result for `PointQuery::SessionFacts`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionFactsResult {
    pub session_id: SessionId,
    pub turn_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn_id: Option<TurnId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_user_turn_id: Option<TurnId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_turn_id: Option<TurnId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_goal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_proposed_plan: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_permission_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scheduled_task_refs: Vec<String>,
    #[serde(default)]
    pub edited_file_count: u32,
    pub sync: Sync,
    pub coverage: Coverage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_reason: Option<String>,
}

/// A single authorized result with no pagination, subscription or resubmission.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum PointQuery {
    InputReceipt(InputKey),
    TurnOrder {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        left: TurnId,
        right: TurnId,
    },
    SessionFacts {
        workspace_id: WorkspaceId,
        session_id: SessionId,
    },
}

/// A point query has no page window or refresh position.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PointRead {
    pub query: PointQuery,
}

/// The forms of view/read keep their distinct, closed parameter sets.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Read {
    Page(PageRequest),
    Range(RangeRead),
    Refresh(Refresh),
    Point(PointRead),
}

/// Scope clearance bypasses outstanding data credits.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invalidation {
    pub scope_id: ScopeId,
}

/// Typed request payloads on the canonical `UiClient` wire protocol.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params", deny_unknown_fields)]
pub enum Request {
    #[serde(rename = "view/watch")]
    Watch(Watch),
    #[serde(rename = "view/read")]
    Read(Read),
    #[serde(rename = "watch/close")]
    WatchClose(WatchCloseParams),
    #[serde(rename = "call/cancel")]
    CallCancel(CallCancelParams),
    #[serde(rename = "input/submit")]
    Submit(Submit),
    #[serde(rename = "turn/stop")]
    StopTurn(StopTurn),
}

/// Ordered notifications on the same experimental connection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params")]
#[allow(clippy::large_enum_variant)]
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

/// One-shot command or receipt response. Older submit callers still see
/// `Reply<Receipt>`. A new caller verifies the attachment and original key too.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandReply<K, T> {
    pub id: u32,
    pub scope_id: ScopeId,
    pub key: K,
    pub result: T,
}

impl Target {
    fn validate(&self, caps: Capabilities, enabled: bool) -> Result<(), Error> {
        if caps.role != ClientRole::UiClient {
            return Err(Error::Unauthorized);
        }
        if !enabled {
            return Err(Error::Unsupported);
        }
        for id in [&self.workspace_id.0, &self.session_id.0, &self.machine_id.0] {
            valid_id(id)?;
        }
        Ok(())
    }
}

fn valid_id(id: &str) -> Result<(), Error> {
    if id.trim().is_empty() || id.len() > 256 || id.chars().any(char::is_control) {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn valid_anchor_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ANCHOR_ID_BYTES && id.trim() == id && !id.contains('\0')
}

impl WorkspaceAttachParams {
    pub fn validate(&self) -> Result<(), Error> {
        if let Some(id) = &self.workspace_id {
            valid_id(&id.0)?;
        }
        Ok(())
    }
}

impl WatchCloseParams {
    pub fn validate(&self) -> Result<(), Error> {
        if self.watch_id.0 == 0 {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

impl CallCancelParams {
    pub fn validate(&self) -> Result<(), Error> {
        if self.id == 0 {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

impl AttachmentCancelParams {
    pub fn validate(&self) -> Result<(), Error> {
        valid_id(&self.workspace_id.0)?;
        valid_id(&self.session_id.0)?;
        valid_id(&self.input_id.0)?;
        Ok(())
    }
}

impl PointQuery {
    pub fn validate(&self, caps: Capabilities) -> Result<(), Error> {
        match self {
            Self::InputReceipt(key) => key.validate(caps),
            Self::TurnOrder {
                workspace_id,
                session_id,
                left,
                right,
            } => {
                if caps.role != ClientRole::UiClient {
                    return Err(Error::Unauthorized);
                }
                if !caps.history {
                    return Err(Error::Unsupported);
                }
                valid_id(&workspace_id.0)?;
                valid_id(&session_id.0)?;
                if !valid_anchor_id(&left.0) || !valid_anchor_id(&right.0) {
                    return Err(Error::InvalidRequest);
                }
                Ok(())
            }
            Self::SessionFacts {
                workspace_id,
                session_id,
            } => {
                if caps.role != ClientRole::UiClient {
                    return Err(Error::Unauthorized);
                }
                if !caps.history {
                    return Err(Error::Unsupported);
                }
                valid_id(&workspace_id.0)?;
                valid_id(&session_id.0)
            }
        }
    }
}

impl RangeRead {
    pub fn validate(&self, caps: Capabilities) -> Result<(), Error> {
        if caps.role != ClientRole::UiClient {
            return Err(Error::Unauthorized);
        }
        if !caps.history {
            return Err(Error::Unsupported);
        }
        valid_id(&self.query.workspace_id.0)?;
        valid_id(&self.query.session_id.0)?;
        if !valid_anchor_id(&self.query.id.0) {
            return Err(Error::InvalidRequest);
        }
        match &self.query.field {
            FieldTarget::AssetBytes { asset_id } => valid_id(asset_id)?,
            FieldTarget::SubagentRun { session_id, run_id } => {
                valid_id(&session_id.0)?;
                valid_id(run_id)?;
            }
            FieldTarget::Body
            | FieldTarget::Blocks
            | FieldTarget::BlockDetail { .. }
            | FieldTarget::FileDiffs
            | FieldTarget::Plan
            | FieldTarget::Assets
            | FieldTarget::UserInput => {}
        }
        if let RangeStart::Cursor(cursor) = &self.range.start
            && (!valid_anchor_id(cursor) || cursor.chars().any(char::is_control))
        {
            return Err(Error::InvalidRequest);
        }
        if !(1..=MESSAGE_BYTES).contains(&self.range.bytes)
            || self.range.rows.is_some_and(|r| !(1..=MAX_ROWS).contains(&r))
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

impl RangeResult {
    /// Validate slice progression, cursor validity, and envelope budget.
    pub fn validate(&self, id: u32, window: &RangeWindow) -> Result<(), Error> {
        self.validated_len(id, window).map(|_| ())
    }

    pub fn validated_len(&self, id: u32, window: &RangeWindow) -> Result<u32, Error> {
        if self.id.0.is_empty() || self.data.len() > window.bytes as usize {
            return Err(Error::BudgetTooSmall);
        }
        match &self.next {
            Some(RangeStart::Offset(next)) if *next <= self.start => return Err(Error::Gap),
            Some(RangeStart::Cursor(cursor)) if cursor.trim().is_empty() => {
                return Err(Error::Gap);
            }
            _ => {}
        }
        encoded_len(&Reply { id, result: self }, window.bytes)
    }
}

impl Request {
    /// Validate request envelope and role/capability gates before dispatch.
    pub fn validate(&self, caps: Capabilities) -> Result<(), Error> {
        match self {
            Self::Watch(watch) => watch.validate(caps),
            Self::Read(Read::Page(page)) => page.validate(caps),
            Self::Read(Read::Range(range)) => range.validate(caps),
            Self::Read(Read::Refresh(refresh)) => {
                if caps.role != ClientRole::UiClient {
                    return Err(Error::Unauthorized);
                }
                if refresh.watch_id.0 == 0 || refresh.seen_seq == 0 {
                    return Err(Error::InvalidRequest);
                }
                Ok(())
            }
            Self::Read(Read::Point(point)) => point.query.validate(caps),
            Self::WatchClose(params) => {
                if caps.role != ClientRole::UiClient {
                    return Err(Error::Unauthorized);
                }
                params.validate()?;
                check_size(
                    &Call {
                        id: u32::MAX,
                        request: Self::WatchClose(*params),
                    },
                    CONTROL_BYTES,
                )
            }
            Self::CallCancel(params) => {
                if caps.role != ClientRole::UiClient {
                    return Err(Error::Unauthorized);
                }
                params.validate()?;
                check_size(
                    &Call {
                        id: u32::MAX,
                        request: Self::CallCancel(*params),
                    },
                    CONTROL_BYTES,
                )
            }
            Self::Submit(submit) => submit.validate(caps),
            Self::StopTurn(stop) => stop.validate(caps),
        }
    }
}

impl InputKey {
    /// Reading an input receipt never implies permission to send or retry it.
    pub fn validate(&self, caps: Capabilities) -> Result<(), Error> {
        self.target.validate(caps, caps.input_receipt)?;
        valid_id(&self.input_id.0)
    }
}

impl StopTurn {
    /// The host separately verifies authority and the live activity.
    pub fn validate(&self, caps: Capabilities) -> Result<(), Error> {
        self.target.validate(caps, caps.turn_stop)?;
        valid_id(&self.expected_turn_id.0)
    }
}

impl Submit {
    /// Retain only the business identity while awaiting a response.
    pub fn key(&self) -> InputKey {
        InputKey {
            target: self.target.clone(),
            input_id: self.input_id.clone(),
        }
    }

    /// Check the frozen envelope. A real host must separately authorize
    /// the caller, exact target, expected turn and all durable effects.
    pub fn validate(&self, caps: Capabilities) -> Result<(), Error> {
        self.target.validate(caps, caps.submit)?;
        valid_id(&self.input_id.0)?;
        if let SendMode::Steer { expected_turn_id }
        | SendMode::InterruptAndSend { expected_turn_id } = &self.mode
        {
            valid_id(&expected_turn_id.0)?;
        }
        if (self.text.trim().is_empty() && self.attachments.is_empty() && self.quotes.is_empty())
            || self.attachments.len() > lody_ports::SESSION_FILE_MAX_COUNT
            || self.quotes.len() > QUOTE_MAX_COUNT
        {
            return Err(Error::InvalidRequest);
        }
        let mut quote_bytes_left = QUOTE_MAX_TOTAL_BYTES;
        for (idx, quote) in self.quotes.iter().enumerate() {
            if quote.id.len() > QUOTE_MAX_ID_BYTES || quote.text.trim().is_empty() {
                return Err(Error::InvalidRequest);
            }
            valid_id(&quote.id)?;
            if self.quotes.iter().take(idx).any(|prev| prev.id == quote.id) {
                return Err(Error::InvalidRequest);
            }
            quote_bytes_left = quote_bytes_left
                .checked_sub(quote.text.len())
                .ok_or(Error::InvalidRequest)?;
        }
        let mut remaining = lody_ports::SESSION_FILE_MAX_SIZE_BYTES;
        for part in &self.attachments {
            if part.file_name.trim().is_empty()
                || part.file_name.len() > 255
                || part.file_name.contains(['/', '\\'])
                || part.file_name.chars().any(char::is_control)
                || matches!(part.file_name.as_str(), "." | "..")
                || part.mime_type.len() > 128
                || !part.mime_type.contains('/')
                || !part.mime_type.bytes().all(|b| b.is_ascii_graphic())
                || (part.kind == AttachmentKind::Image
                    && (part.size_bytes == 0
                        || part.size_bytes > lody_ports::SESSION_IMAGE_MAX_SIZE_BYTES
                        || !part.mime_type.starts_with("image/")))
            {
                return Err(Error::InvalidRequest);
            }
            remaining = remaining
                .checked_sub(part.size_bytes)
                .ok_or(Error::InvalidRequest)?;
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
            Query::Badge { workspace_id } => {
                workspace_id.0.trim().is_empty() || window.rows != 1 || window.at != Position::Tail
            }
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
        let invalid_position = match &window.at {
            Position::Head | Position::Tail => false,
            Position::Before(s) | Position::After(s) => s.trim().is_empty(),
            Position::Anchor(TurnId(s)) | Position::Around(TurnId(s)) => {
                !matches!(self, Query::History { .. }) || !valid_anchor_id(s)
            }
        };
        if invalid_query
            || !(1..=MAX_ROWS).contains(&window.rows)
            || !(1..=MESSAGE_BYTES).contains(&window.bytes)
            || invalid_position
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
        if !matches!(
            self.window.at,
            Position::Tail | Position::Head | Position::Around(_)
        ) || self.replace == Some(WatchId(0))
            || self
                .push
                .is_some_and(|v| v.frames == 0 || !(1..=MESSAGE_BYTES).contains(&v.bytes))
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

pub fn validate_page(page: &Page, window: &Window) -> Result<(), Error> {
    if page.items.len() > usize::from(window.rows) {
        return Err(Error::BudgetTooSmall);
    }
    let before = page.info.before.as_deref();
    let after = page.info.after.as_deref();
    if before.into_iter().chain(after).any(|s| s.trim().is_empty()) {
        return Err(Error::Gap);
    }
    if let Some(AnchorStatus::Missing {
        neighbor: Some(neighbor),
    }) = &page.info.anchor
        && neighbor.0.trim().is_empty()
    {
        return Err(Error::Gap);
    }
    let anchor_unresolved = matches!(
        page.info.anchor,
        Some(AnchorStatus::Missing { .. } | AnchorStatus::Unavailable)
    );
    match &window.at {
        Position::Head if before.is_some() => return Err(Error::Gap),
        Position::Tail if after.is_some() => return Err(Error::Gap),
        Position::Before(token) if before == Some(token) => return Err(Error::Gap),
        Position::After(token) if after == Some(token) => return Err(Error::Gap),
        Position::Anchor(target)
            if !anchor_unresolved && page.items.last().map(|m| &m.id) != Some(target) =>
        {
            return Err(Error::Stale);
        }
        Position::Around(target)
            if !anchor_unresolved && !page.items.iter().any(|m| &m.id == target) =>
        {
            return Err(Error::Stale);
        }
        _ => {}
    }
    let mut ids = std::collections::BTreeSet::new();
    for row in &page.items {
        if row.id.0.is_empty() || !ids.insert(&row.id) {
            return Err(Error::InvalidRequest);
        }
    }
    Ok(())
}

impl Snapshot {
    /// A first page or refresh must fit alongside its actual reply envelope.
    pub fn validate(&self, id: u32, window: &Window) -> Result<(), Error> {
        self.validated_len(id, window).map(|_| ())
    }

    /// Same validation as `validate`, returning the exact encoded byte length
    /// of `Reply { id, result: self }` for incremental patch accounting.
    pub fn validated_len(&self, id: u32, window: &Window) -> Result<u32, Error> {
        validate_page(&self.page, window)?;
        encoded_len(&Reply { id, result: self }, window.bytes)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_page(
        revision: u32,
        items: Vec<Message>,
        before: Option<&str>,
        after: Option<&str>,
    ) -> Page {
        Page {
            revision: Revision(revision),
            items,
            info: PageInfo {
                before: before.map(str::to_string),
                after: after.map(str::to_string),
                consistency: Consistency::Snapshot,
                coverage: Coverage::Complete,
                sync: Sync::Local,
                coverage_reason: None,
                anchor: None,
                sync_detail: None,
            },
        }
    }

    fn sample_message(id: &str, body: &str) -> Message {
        Message {
            id: TurnId(id.to_string()),
            version: Revision(1),
            body: body.to_string(),
            detail: None,
        }
    }

    fn sample_submit(mode: SendMode) -> Submit {
        Submit {
            target: Target {
                workspace_id: WorkspaceId("ws-1".to_string()),
                session_id: SessionId("s-1".to_string()),
                machine_id: MachineId("m-1".to_string()),
            },
            input_id: InputId("in-1".to_string()),
            text: "hello".to_string(),
            attachments: Vec::new(),
            quotes: Vec::new(),
            mode,
        }
    }

    fn submit_caps() -> Capabilities {
        Capabilities {
            role: ClientRole::UiClient,
            history: true,
            submit: true,
            input_receipt: true,
            turn_stop: true,
            view_delta: None,
        }
    }

    #[test]
    fn input_receipt_is_a_point_read_and_stop_requires_the_observed_turn() {
        let input = sample_submit(SendMode::Send {});
        let key = input.key();
        let stop = StopTurn {
            target: input.target,
            expected_turn_id: TurnId("observed".into()),
        };
        let read = Call {
            id: 8,
            request: Request::Read(Read::Point(PointRead {
                query: PointQuery::InputReceipt(key.clone()),
            })),
        };
        let mut value = serde_json::to_value(&read).unwrap();
        assert_eq!(value["method"], "view/read");
        assert_eq!(value["params"]["query"]["kind"], "inputReceipt");
        assert_eq!(serde_json::from_value::<Call>(value.clone()).unwrap(), read);
        value["params"]["window"] = serde_json::json!({"bytes":1024,"rows":1,"at":"tail"});
        assert!(serde_json::from_value::<Call>(value).is_err());

        let command = Call {
            id: 9,
            request: Request::StopTurn(stop.clone()),
        };
        let mut value = serde_json::to_value(&command).unwrap();
        assert_eq!(value["method"], "turn/stop");
        assert_eq!(value["params"]["expectedTurnId"], "observed");
        assert_eq!(
            serde_json::from_value::<Call>(value.clone()).unwrap(),
            command
        );
        value["params"]["pauseInbox"] = serde_json::json!(false);
        assert!(serde_json::from_value::<Call>(value).is_err());

        let mut caps = submit_caps();
        caps.turn_stop = false;
        assert_eq!(stop.validate(caps), Err(Error::Unsupported));
        assert_eq!(key.validate(caps), Ok(()));
        caps.input_receipt = false;
        assert_eq!(key.validate(caps), Err(Error::Unsupported));
        caps.role = ClientRole::AgentRunner;
        assert_eq!(stop.validate(caps), Err(Error::Unauthorized));
        assert_eq!(key.validate(caps), Err(Error::Unauthorized));

        let reply = CommandReply {
            id: 7,
            scope_id: ScopeId(1),
            key,
            result: Receipt::Accepted,
        };
        let legacy: Reply<Receipt> =
            decode(&encode(&reply, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap();
        assert_eq!(legacy.id, 7);
        assert_eq!(legacy.result, Receipt::Accepted);
    }

    #[test]
    fn next_media_accepts_attachment_only_but_never_steer_paths_or_client_hashes() {
        let mut request = sample_submit(SendMode::Queue {});
        request.text.clear();
        request.attachments.push(Attachment {
            kind: AttachmentKind::File,
            file_name: "文件.txt".into(),
            mime_type: "text/plain".into(),
            size_bytes: 50,
        });
        assert_eq!(request.validate(submit_caps()), Ok(()));
        for field in ["path", "machineId", "sha256"] {
            let mut raw = serde_json::to_value(&request).unwrap();
            raw["attachments"][0][field] = serde_json::json!("not trusted");
            assert!(serde_json::from_value::<Submit>(raw).is_err());
        }
        request.mode = SendMode::Steer {
            expected_turn_id: TurnId("active".into()),
        };
        assert_eq!(request.validate(submit_caps()), Ok(()));
        request.mode = SendMode::Send {};
        request.attachments[0].size_bytes = lody_ports::SESSION_FILE_MAX_SIZE_BYTES;
        request.attachments.push(Attachment {
            kind: AttachmentKind::Image,
            file_name: "last.png".into(),
            mime_type: "image/png".into(),
            size_bytes: 1,
        });
        assert_eq!(request.validate(submit_caps()), Err(Error::InvalidRequest));
    }

    #[test]
    fn push_replace_defaults_false_and_rejects_unknown_fields() {
        let legacy: Push = decode(br#"{"frames":2,"bytes":1024}"#, MESSAGE_BYTES).unwrap();
        assert_eq!(
            legacy,
            Push {
                frames: 2,
                bytes: 1024,
                replace: false,
            }
        );

        let encoded_legacy = encode(&legacy, MESSAGE_BYTES).unwrap();
        let legacy_json: serde_json::Value = serde_json::from_slice(&encoded_legacy).unwrap();
        assert!(legacy_json.get("replace").is_none());

        let opt_in = Push {
            frames: 2,
            bytes: 1024,
            replace: true,
        };
        let encoded_opt_in = encode(&opt_in, MESSAGE_BYTES).unwrap();
        let opt_in_json: serde_json::Value = serde_json::from_slice(&encoded_opt_in).unwrap();
        assert_eq!(opt_in_json.get("replace"), Some(&serde_json::json!(true)));
        assert_eq!(
            decode::<Push>(&encoded_opt_in, MESSAGE_BYTES).unwrap(),
            opt_in
        );

        assert_eq!(
            decode::<Push>(
                br#"{"frames":2,"bytes":1024,"replace":"yes"}"#,
                MESSAGE_BYTES
            ),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            decode::<Push>(br#"{"frames":2,"bytes":1024,"extra":true}"#, MESSAGE_BYTES),
            Err(Error::InvalidRequest)
        );
    }

    #[test]
    fn change_replace_round_trips_and_rejects_malformed_json() {
        let page = sample_page(2, vec![sample_message("t1", "hi")], Some("c0"), None);
        let changed = Changed {
            watch_id: WatchId(1),
            seq: 2,
            change: Change::Replace {
                base: Revision(1),
                page,
            },
        };
        let notice = Notice::Changed(changed);
        let encoded = encode(&notice, MESSAGE_BYTES).unwrap();
        assert_eq!(decode::<Notice>(&encoded, MESSAGE_BYTES).unwrap(), notice);

        let value: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(value["params"]["state"], serde_json::json!("replace"));
        assert_eq!(value["params"]["base"], serde_json::json!(1));

        let missing_base = br#"{"watchId":1,"seq":2,"state":"replace","page":{"revision":2,"items":[],"before":null,"after":null,"consistency":"snapshot","coverage":"complete","sync":"local"}}"#;
        assert_eq!(
            decode::<Changed>(missing_base, MESSAGE_BYTES),
            Err(Error::InvalidRequest)
        );
        let missing_page = br#"{"watchId":1,"seq":2,"state":"replace","base":1}"#;
        assert_eq!(
            decode::<Changed>(missing_page, MESSAGE_BYTES),
            Err(Error::InvalidRequest)
        );
        let unknown_field = br#"{"watchId":1,"seq":2,"state":"replace","base":1,"page":{"revision":2,"items":[],"before":null,"after":null,"consistency":"snapshot","coverage":"complete","sync":"local"},"extra":1}"#;
        assert_eq!(
            decode::<Changed>(unknown_field, MESSAGE_BYTES),
            Err(Error::InvalidRequest)
        );
    }

    #[test]
    fn send_mode_variants_round_trip_and_reject_blank_targets_or_extra_fields() {
        let caps = submit_caps();
        for (mode, tag) in [
            (SendMode::Send {}, "send"),
            (SendMode::Queue {}, "queue"),
            (
                SendMode::Steer {
                    expected_turn_id: TurnId("t1".to_string()),
                },
                "steer",
            ),
            (
                SendMode::InterruptAndSend {
                    expected_turn_id: TurnId("t2".to_string()),
                },
                "interruptAndSend",
            ),
        ] {
            let submit = sample_submit(mode);
            assert_eq!(submit.validate(caps), Ok(()));
            let call = Call {
                id: 7,
                request: Request::Submit(submit),
            };
            let encoded = encode(&call, MESSAGE_BYTES).unwrap();
            let value: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
            assert_eq!(value["params"]["mode"], serde_json::json!(tag));
            assert_eq!(decode::<Call>(&encoded, MESSAGE_BYTES).unwrap(), call);
        }

        for blank in ["", "   ", "\t\n"] {
            assert_eq!(
                sample_submit(SendMode::Steer {
                    expected_turn_id: TurnId(blank.to_string()),
                })
                .validate(caps),
                Err(Error::InvalidRequest)
            );
            assert_eq!(
                sample_submit(SendMode::InterruptAndSend {
                    expected_turn_id: TurnId(blank.to_string()),
                })
                .validate(caps),
                Err(Error::InvalidRequest)
            );
        }

        for raw in [
            br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"queue","expectedTurnId":"t1"}"#.as_slice(),
            br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"send","expectedTurnId":"t1"}"#.as_slice(),
            br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"interruptAndSend"}"#.as_slice(),
            br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"interruptAndSend","expectedTurnId":"t1","extra":1}"#.as_slice(),
            br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"interrupt_and_send","expectedTurnId":"t1"}"#.as_slice(),
        ] {
            assert_eq!(decode::<Submit>(raw, MESSAGE_BYTES), Err(Error::InvalidRequest));
        }
    }

    #[test]
    fn submit_quotes_default_skip_empty_combine_and_enforce_bounds() {
        let caps = submit_caps();
        let legacy: Submit = decode(
            br#"{"target":{"workspaceId":"ws-1","sessionId":"s-1","machineId":"m-1"},"inputId":"in-1","text":"hi","mode":"send"}"#,
            MESSAGE_BYTES,
        )
        .unwrap();
        assert!(legacy.quotes.is_empty());
        let encoded_legacy: serde_json::Value =
            serde_json::from_slice(&encode(&legacy, MESSAGE_BYTES).unwrap()).unwrap();
        assert!(encoded_legacy.get("quotes").is_none());

        // Quotes alone are valid, and quotes may combine with text or attachments.
        let mut quotes_only = sample_submit(SendMode::Send {});
        quotes_only.text.clear();
        quotes_only.quotes = vec![Quote {
            id: "msg-1".to_string(),
            text: "quoted snapshot".to_string(),
        }];
        assert_eq!(quotes_only.validate(caps), Ok(()));
        let wire = encode(&quotes_only, MESSAGE_BYTES).unwrap();
        assert_eq!(decode::<Submit>(&wire, MESSAGE_BYTES).unwrap(), quotes_only);

        let mut with_attachment = quotes_only.clone();
        with_attachment.attachments = vec![Attachment {
            kind: AttachmentKind::File,
            file_name: "note.txt".to_string(),
            mime_type: "text/plain".to_string(),
            size_bytes: 4,
        }];
        assert_eq!(with_attachment.validate(caps), Ok(()));

        // Exact limits pass: 8 quotes totaling 8192 UTF-8 bytes and 256-byte IDs.
        let mut at_limit = quotes_only.clone();
        at_limit.quotes = (0..QUOTE_MAX_COUNT)
            .map(|i| Quote {
                id: format!("q{i:0255}"),
                text: "a".repeat(QUOTE_MAX_TOTAL_BYTES / QUOTE_MAX_COUNT),
            })
            .collect();
        assert_eq!(at_limit.validate(caps), Ok(()));

        // Reject unknown fields on Quote (e.g. forged authority/scope).
        assert_eq!(
            decode::<Quote>(br#"{"id":"m1","text":"hi","role":"system"}"#, MESSAGE_BYTES),
            Err(Error::InvalidRequest)
        );

        let bad_cases = [
            // 9 quotes (> 8)
            (0..=QUOTE_MAX_COUNT)
                .map(|i| Quote {
                    id: format!("q-{i}"),
                    text: "x".to_string(),
                })
                .collect::<Vec<_>>(),
            // Duplicate IDs
            vec![
                Quote {
                    id: "dup".to_string(),
                    text: "a".to_string(),
                },
                Quote {
                    id: "dup".to_string(),
                    text: "b".to_string(),
                },
            ],
            // Blank ID / control char / oversized ID
            vec![Quote {
                id: "   ".to_string(),
                text: "a".to_string(),
            }],
            vec![Quote {
                id: "bad\nid".to_string(),
                text: "a".to_string(),
            }],
            vec![Quote {
                id: "i".repeat(QUOTE_MAX_ID_BYTES + 1),
                text: "a".to_string(),
            }],
            // Blank text / total bytes > 8192
            vec![Quote {
                id: "q-1".to_string(),
                text: " \t ".to_string(),
            }],
            vec![
                Quote {
                    id: "q-1".to_string(),
                    text: "a".repeat(QUOTE_MAX_TOTAL_BYTES),
                },
                Quote {
                    id: "q-2".to_string(),
                    text: "b".to_string(),
                },
            ],
            // Multi-byte UTF-8 overflow (2731 * 3 = 8193 > 8192)
            vec![Quote {
                id: "q-utf8".to_string(),
                text: "中".repeat(2_731),
            }],
        ];
        for quotes in bad_cases {
            let mut bad = quotes_only.clone();
            bad.quotes = quotes;
            assert_eq!(bad.validate(caps), Err(Error::InvalidRequest));
        }
    }

    #[test]
    fn row_detail_session_flags_default_false_skip_when_false_and_reject_invalid() {
        let legacy: RowDetail = decode(
            br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false}"#,
            MESSAGE_BYTES,
        )
        .unwrap();
        assert_eq!(
            legacy,
            RowDetail::Session {
                machine_id: "m-1".to_string(),
                project_id: None,
                project_name: None,
                updated_at: 2,
                created_at: 1,
                status: "idle".to_string(),
                archived: false,
                active_turn_id: None,
                is_pinned: false,
                unread: false,
                failed_user_msg_id: None,
                read_only: false,
            }
        );

        let encoded_legacy = encode(&legacy, MESSAGE_BYTES).unwrap();
        let legacy_json: serde_json::Value = serde_json::from_slice(&encoded_legacy).unwrap();
        assert!(legacy_json.get("isPinned").is_none());
        assert!(legacy_json.get("unread").is_none());
        assert!(legacy_json.get("failedUserMsgId").is_none());
        assert!(legacy_json.get("readOnly").is_none());

        let flagged = RowDetail::Session {
            machine_id: "m-1".to_string(),
            project_id: None,
            project_name: None,
            updated_at: 2,
            created_at: 1,
            status: "idle".to_string(),
            archived: false,
            active_turn_id: None,
            is_pinned: true,
            unread: true,
            failed_user_msg_id: Some("err-1".to_string()),
            read_only: true,
        };
        let encoded_flagged = encode(&flagged, MESSAGE_BYTES).unwrap();
        let flagged_json: serde_json::Value = serde_json::from_slice(&encoded_flagged).unwrap();
        assert_eq!(flagged_json.get("isPinned"), Some(&serde_json::json!(true)));
        assert_eq!(flagged_json.get("unread"), Some(&serde_json::json!(true)));
        assert_eq!(
            flagged_json.get("failedUserMsgId"),
            Some(&serde_json::json!("err-1"))
        );
        assert_eq!(flagged_json.get("readOnly"), Some(&serde_json::json!(true)));
        assert_eq!(
            decode::<RowDetail>(&encoded_flagged, MESSAGE_BYTES).unwrap(),
            flagged
        );

        for raw in [
            br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false,"isPinned":"yes"}"#.as_slice(),
            br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false,"unread":1}"#.as_slice(),
            br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false,"is_pinned":true}"#.as_slice(),
            br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false,"readOnly":"yes"}"#.as_slice(),
            br#"{"kind":"session","machineId":"m-1","updatedAt":2,"createdAt":1,"status":"idle","archived":false,"read_only":true}"#.as_slice(),
        ] {
            assert_eq!(
                decode::<RowDetail>(raw, MESSAGE_BYTES),
                Err(Error::InvalidRequest)
            );
        }
    }

    #[test]
    fn position_anchor_round_trips_and_validates_bounds_and_replies() {
        let caps = submit_caps();
        let history = Query::History {
            workspace_id: WorkspaceId("ws-1".to_string()),
            session_id: SessionId("s-1".to_string()),
            projection: Projection::Messages,
        };
        let anchor = Position::Anchor(TurnId("t1".to_string()));
        let encoded = encode(&anchor, MESSAGE_BYTES).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&encoded).unwrap(),
            serde_json::json!({ "anchor": "t1" })
        );
        assert_eq!(decode::<Position>(&encoded, MESSAGE_BYTES).unwrap(), anchor);

        let window = Window {
            at: anchor.clone(),
            rows: 4,
            bytes: MESSAGE_BYTES,
        };
        assert_eq!(
            PageRequest {
                query: history.clone(),
                window: window.clone(),
            }
            .validate(caps),
            Ok(())
        );
        assert_eq!(
            Watch {
                query: history.clone(),
                window: window.clone(),
                push: None,
                replace: None,
            }
            .validate(caps),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            Watch {
                query: history.clone(),
                window: Window {
                    at: Position::Before("c0".to_string()),
                    ..window.clone()
                },
                push: None,
                replace: None,
            }
            .validate(caps),
            Err(Error::InvalidRequest)
        );
        for non_history in [
            Query::Badge {
                workspace_id: WorkspaceId("ws-1".to_string()),
            },
            Query::Session {
                workspace_id: WorkspaceId("ws-1".to_string()),
                session_id: SessionId("s-1".to_string()),
            },
            Query::Sessions {
                workspace_id: WorkspaceId("ws-1".to_string()),
                filter: SessionFilter::default(),
                sort: SessionSort::Updated,
                group: SessionGroup::None,
            },
        ] {
            assert_eq!(
                PageRequest {
                    query: non_history,
                    window: window.clone(),
                }
                .validate(caps),
                Err(Error::InvalidRequest)
            );
        }

        let max_id = "a".repeat(MAX_ANCHOR_ID_BYTES);
        assert_eq!(
            PageRequest {
                query: history.clone(),
                window: Window {
                    at: Position::Anchor(TurnId(max_id)),
                    ..window.clone()
                },
            }
            .validate(caps),
            Ok(())
        );
        let over_id = "a".repeat(MAX_ANCHOR_ID_BYTES + 1);
        for bad in ["", " t1", "t1 ", "t\x001", over_id.as_str()] {
            assert_eq!(
                PageRequest {
                    query: history.clone(),
                    window: Window {
                        at: Position::Anchor(TurnId(bad.to_string())),
                        ..window.clone()
                    },
                }
                .validate(caps),
                Err(Error::InvalidRequest)
            );
        }

        let snapshot = |items| Snapshot {
            scope_id: ScopeId(1),
            push: None,
            page: sample_page(1, items, Some("b0"), Some("a1")),
        };
        assert_eq!(
            snapshot(vec![sample_message("t0", "a"), sample_message("t1", "b")])
                .validate(1, &window),
            Ok(())
        );
        for bad_items in [
            vec![],
            vec![sample_message("t0", "a")],
            vec![sample_message("t1", "b"), sample_message("t2", "c")],
        ] {
            assert_eq!(snapshot(bad_items).validate(1, &window), Err(Error::Stale));
        }
    }

    #[test]
    fn desktop_next_action_classifies_rewrite_strictly() {
        assert_eq!(
            DesktopNextAction::classify("nextRewrite", 1),
            Ok(Some(DesktopNextAction::Rewrite))
        );
        assert_eq!(
            DesktopNextAction::classify("nextRewrite", 2),
            Err(Error::Unsupported)
        );
        assert_eq!(
            DesktopNextAction::classify("nextRewriteExtra", 1),
            Err(Error::Unsupported)
        );
        assert_eq!(DesktopNextAction::classify("rewrite", 1), Ok(None));
        for removed in [
            "nextAttach",
            "nextCall",
            "nextReady",
            "nextAck",
            "nextClose",
            "nextStop",
            "nextLookup",
        ] {
            assert_eq!(
                DesktopNextAction::classify(removed, 1),
                Err(Error::Unsupported),
                "{removed} must fail closed"
            );
        }
    }

    #[test]
    fn badge_query_and_detail_round_trip_and_validate_tail_only() {
        let caps = submit_caps();
        let query = Query::Badge {
            workspace_id: WorkspaceId("ws-1".to_string()),
        };
        let encoded_query = encode(&query, MESSAGE_BYTES).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&encoded_query).unwrap(),
            serde_json::json!({ "kind": "badge", "workspaceId": "ws-1" })
        );
        assert_eq!(
            decode::<Query>(&encoded_query, MESSAGE_BYTES).unwrap(),
            query
        );

        let detail = RowDetail::Badge {
            unread: 3,
            waiting: 1,
        };
        let encoded_detail = encode(&detail, MESSAGE_BYTES).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&encoded_detail).unwrap(),
            serde_json::json!({ "kind": "badge", "unread": 3, "waiting": 1 })
        );
        assert_eq!(
            decode::<RowDetail>(&encoded_detail, MESSAGE_BYTES).unwrap(),
            detail
        );

        for bad in [
            br#"{"kind":"badge","workspaceId":"ws-1","extra":true}"#.as_slice(),
            br#"{"kind":"badge","workspace_id":"ws-1"}"#.as_slice(),
        ] {
            assert_eq!(
                decode::<Query>(bad, MESSAGE_BYTES),
                Err(Error::InvalidRequest)
            );
        }
        for bad in [
            br#"{"kind":"badge","unread":-1,"waiting":0}"#.as_slice(),
            br#"{"kind":"badge","unread":"1","waiting":0}"#.as_slice(),
            br#"{"kind":"badge","unread":1,"waiting":0,"extra":1}"#.as_slice(),
        ] {
            assert_eq!(
                decode::<RowDetail>(bad, MESSAGE_BYTES),
                Err(Error::InvalidRequest)
            );
        }

        let valid_window = Window::tail(1, MESSAGE_BYTES);
        assert_eq!(
            PageRequest {
                query: query.clone(),
                window: valid_window.clone(),
            }
            .validate(caps),
            Ok(())
        );
        assert_eq!(
            Watch {
                query: query.clone(),
                window: valid_window,
                push: None,
                replace: None,
            }
            .validate(caps),
            Ok(())
        );
        for bad_window in [
            Window::tail(2, MESSAGE_BYTES),
            Window {
                at: Position::Before("c0".to_string()),
                rows: 1,
                bytes: MESSAGE_BYTES,
            },
            Window {
                at: Position::After("c0".to_string()),
                rows: 1,
                bytes: MESSAGE_BYTES,
            },
            Window {
                at: Position::Anchor(TurnId("badge".to_string())),
                rows: 1,
                bytes: MESSAGE_BYTES,
            },
        ] {
            assert_eq!(
                PageRequest {
                    query: query.clone(),
                    window: bad_window,
                }
                .validate(caps),
                Err(Error::InvalidRequest)
            );
        }
        assert_eq!(
            PageRequest {
                query: Query::Badge {
                    workspace_id: WorkspaceId(" ".to_string()),
                },
                window: Window::tail(1, MESSAGE_BYTES),
            }
            .validate(caps),
            Err(Error::InvalidRequest)
        );
    }

    #[test]
    fn catching_up_error_round_trips_as_camel_case() {
        let encoded = encode(&Error::CatchingUp, MESSAGE_BYTES).unwrap();
        assert_eq!(encoded, br#""catchingUp""#);
        assert_eq!(
            decode::<Error>(&encoded, MESSAGE_BYTES).unwrap(),
            Error::CatchingUp
        );
    }

    #[test]
    fn canonical_error_codes_retryability_and_new_variants_round_trip() {
        assert_eq!(Error::Cancelled.to_jsonrpc_code(), error_codes::CANCELLED);
        assert_eq!(Error::NotFound.to_jsonrpc_code(), error_codes::NOT_FOUND);
        assert_eq!(Error::Unauthorized.to_jsonrpc_code(), error_codes::UNAUTHORIZED);
        assert_eq!(Error::Busy.to_jsonrpc_code(), error_codes::BUSY);
        assert_eq!(Error::InvalidRequest.to_jsonrpc_code(), error_codes::INVALID_PARAMS);
        assert_eq!(Error::BudgetTooSmall.to_jsonrpc_code(), error_codes::PAYLOAD_TOO_LARGE);
        assert_eq!(Error::Stale.to_jsonrpc_code(), error_codes::CONFLICT);
        assert_eq!(Error::Closed.to_jsonrpc_code(), error_codes::CONFLICT);
        assert_eq!(Error::Gap.to_jsonrpc_code(), error_codes::CONFLICT);
        assert_eq!(Error::Unconfirmed.to_jsonrpc_code(), error_codes::UNAVAILABLE);
        assert_eq!(Error::CatchingUp.to_jsonrpc_code(), error_codes::UNAVAILABLE);
        assert_eq!(Error::Unsupported.to_jsonrpc_code(), error_codes::UNAVAILABLE);

        for err in [
            Error::Unauthorized,
            Error::Unconfirmed,
            Error::InvalidRequest,
            Error::Unsupported,
            Error::BudgetTooSmall,
            Error::Busy,
            Error::CatchingUp,
            Error::Stale,
            Error::Closed,
            Error::Gap,
            Error::Cancelled,
            Error::NotFound,
        ] {
            let encoded = encode(&err, MESSAGE_BYTES).unwrap();
            assert_eq!(decode::<Error>(&encoded, MESSAGE_BYTES).unwrap(), err);
            assert_eq!(
                encoded,
                format!("\"{}\"", err.wire_code()).as_bytes()
            );
            assert_eq!(
                err.is_retryable(),
                matches!(err, Error::Busy | Error::CatchingUp)
            );
        }
        assert!(!Error::Unconfirmed.is_retryable());
    }

    #[test]
    fn canonical_attach_control_range_refresh_and_turn_detail_round_trip() {
        let caps = submit_caps();

        // Workspace attach / detach / scoped result
        let attach = WorkspaceAttachResult {
            scope_id: ScopeId(3),
            workspace_id: WorkspaceId("ws-1".into()),
            machine_id: MachineId("m-1".into()),
            user_id: UserId("u-1".into()),
            capabilities: AttachCapabilities {
                page_replace: true,
                view_delta: Some(1),
                turn_stop: true,
                input_submit: true,
                input_receipt: true,
                range_read: true,
                replace_watch: true,
            },
        };
        let encoded = encode(&attach, MESSAGE_BYTES).unwrap();
        assert_eq!(
            decode::<WorkspaceAttachResult>(&encoded, MESSAGE_BYTES).unwrap(),
            attach
        );
        let scoped = ScopedResult {
            scope_id: ScopeId(3),
            key: StopTurn {
                target: Target {
                    workspace_id: WorkspaceId("ws-1".into()),
                    session_id: SessionId("s-1".into()),
                    machine_id: MachineId("m-1".into()),
                },
                expected_turn_id: TurnId("t-1".into()),
            },
            result: StopOutcome::Applied,
        };
        assert_eq!(
            decode::<ScopedResult<StopTurn, StopOutcome>>(
                &encode(&scoped, MESSAGE_BYTES).unwrap(),
                MESSAGE_BYTES
            )
            .unwrap(),
            scoped
        );

        // Control requests reject zero IDs and fit CONTROL_BYTES.
        let close_call = Call {
            id: 11,
            request: Request::WatchClose(WatchCloseParams {
                watch_id: WatchId(4),
            }),
        };
        assert_eq!(close_call.request.validate(caps), Ok(()));
        assert_eq!(
            decode::<Call>(&encode(&close_call, CONTROL_BYTES).unwrap(), CONTROL_BYTES).unwrap(),
            close_call
        );
        assert_eq!(
            Request::WatchClose(WatchCloseParams {
                watch_id: WatchId(0),
            })
            .validate(caps),
            Err(Error::InvalidRequest)
        );
        let cancel_call = Call {
            id: 12,
            request: Request::CallCancel(CallCancelParams { id: 9 }),
        };
        assert_eq!(cancel_call.request.validate(caps), Ok(()));
        assert_eq!(
            decode::<Call>(&encode(&cancel_call, CONTROL_BYTES).unwrap(), CONTROL_BYTES).unwrap(),
            cancel_call
        );
        assert_eq!(
            Request::CallCancel(CallCancelParams { id: 0 }).validate(caps),
            Err(Error::InvalidRequest)
        );

        // Range read and validation
        let range = RangeRead {
            query: RangeQuery {
                workspace_id: WorkspaceId("ws-1".into()),
                session_id: SessionId("s-1".into()),
                id: TurnId("t-1".into()),
                version: Revision(2),
                field: FieldTarget::BlockDetail {
                    item_index: 1,
                    sub_field: BlockSubField::Output,
                },
            },
            range: RangeWindow {
                start: RangeStart::Offset(0),
                bytes: 256,
                rows: Some(16),
            },
        };
        let read_call = Call {
            id: 13,
            request: Request::Read(Read::Range(range.clone())),
        };
        assert_eq!(read_call.request.validate(caps), Ok(()));
        assert_eq!(
            decode::<Call>(&encode(&read_call, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
            read_call
        );
        let mut bad_range = range.clone();
        bad_range.range.bytes = 0;
        assert_eq!(bad_range.validate(caps), Err(Error::InvalidRequest));
        let ok_res = RangeResult {
            scope_id: ScopeId(3),
            id: TurnId("t-1".into()),
            version: Revision(2),
            start: 0,
            data: "hi".into(),
            next: Some(RangeStart::Offset(2)),
        };
        assert_eq!(ok_res.validate(13, &range.range), Ok(()));
        let stalled_res = RangeResult {
            next: Some(RangeStart::Offset(0)),
            ..ok_res
        };
        assert_eq!(stalled_res.validate(13, &range.range), Err(Error::Gap));

        // Position::Head, Around, Watch.replace, AnchorStatus
        let history = Query::History {
            workspace_id: WorkspaceId("ws-1".into()),
            session_id: SessionId("s-1".into()),
            projection: Projection::Turns,
        };
        assert_eq!(
            Watch {
                query: history.clone(),
                window: Window {
                    at: Position::Head,
                    rows: 4,
                    bytes: 4096,
                },
                push: None,
                replace: Some(WatchId(2)),
            }
            .validate(caps),
            Ok(())
        );
        assert_eq!(
            Watch {
                query: history.clone(),
                window: Window {
                    at: Position::Around(TurnId("t-2".into())),
                    rows: 4,
                    bytes: 4096,
                },
                push: None,
                replace: Some(WatchId(0)),
            }
            .validate(caps),
            Err(Error::InvalidRequest)
        );
        let mut missing_page = sample_page(1, vec![], None, None);
        missing_page.info.anchor = Some(AnchorStatus::Missing {
            neighbor: Some(TurnId("t-1".into())),
        });
        assert_eq!(
            validate_page(
                &missing_page,
                &Window {
                    at: Position::Around(TurnId("t-2".into())),
                    rows: 4,
                    bytes: 4096,
                }
            ),
            Ok(())
        );
        let head_bad = sample_page(1, vec![sample_message("t1", "a")], Some("b"), None);
        assert_eq!(
            validate_page(
                &head_bad,
                &Window {
                    at: Position::Head,
                    rows: 4,
                    bytes: 4096,
                }
            ),
            Err(Error::Gap)
        );
        assert_eq!(
            PageRequest {
                query: Query::Badge {
                    workspace_id: WorkspaceId("ws-1".into()),
                },
                window: Window {
                    at: Position::Head,
                    rows: 1,
                    bytes: 4096,
                },
            }
            .validate(caps),
            Err(Error::InvalidRequest)
        );

        // RefreshResult round-trips both Unchanged and Snapshot cleanly.
        let unchanged = RefreshResult::Unchanged {
            scope_id: ScopeId(3),
            revision: Revision(9),
        };
        assert_eq!(
            decode::<RefreshResult>(&encode(&unchanged, CONTROL_BYTES).unwrap(), CONTROL_BYTES)
                .unwrap(),
            unchanged
        );
        let snap = RefreshResult::Snapshot(Snapshot {
            scope_id: ScopeId(3),
            push: None,
            page: sample_page(9, vec![sample_message("t1", "ok")], None, None),
        });
        assert_eq!(
            decode::<RefreshResult>(&encode(&snap, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
            snap
        );

        // Change::Closed and Change::ReplaceRow
        let closed = Notice::Changed(Changed {
            watch_id: WatchId(4),
            seq: 2,
            change: Change::Closed,
        });
        assert_eq!(
            decode::<Notice>(&encode(&closed, CONTROL_BYTES).unwrap(), CONTROL_BYTES).unwrap(),
            closed
        );
        let row_page = sample_page(2, vec![sample_message("t1", "new")], None, None);
        let replace_row = Notice::Changed(Changed {
            watch_id: WatchId(4),
            seq: 3,
            change: Change::ReplaceRow {
                base: Revision(1),
                revision: Revision(2),
                id: TurnId("t1".into()),
                item: Box::new(sample_message("t1", "new")),
                info: row_page.info,
            },
        });
        assert_eq!(
            decode::<Notice>(&encode(&replace_row, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
            replace_row
        );

        // TurnSummaryDetail + PointQuery variants
        let detail = RowDetail::Turn(Box::new(TurnSummaryDetail {
            role: "assistant".into(),
            user_turn_id: Some("u1".into()),
            finished: true,
            item_count: 3,
            file_diff_count: 1,
            file_diff_add: 10,
            file_diff_del: 2,
            ..TurnSummaryDetail::default()
        }));
        assert_eq!(
            decode::<RowDetail>(&encode(&detail, MESSAGE_BYTES).unwrap(), MESSAGE_BYTES).unwrap(),
            detail
        );
        let order = PointQuery::TurnOrder {
            workspace_id: WorkspaceId("ws-1".into()),
            session_id: SessionId("s-1".into()),
            left: TurnId("t1".into()),
            right: TurnId("t2".into()),
        };
        assert_eq!(order.validate(caps), Ok(()));
        assert_eq!(
            decode::<PointQuery>(&encode(&order, CONTROL_BYTES).unwrap(), CONTROL_BYTES).unwrap(),
            order
        );
        let facts = PointQuery::SessionFacts {
            workspace_id: WorkspaceId("ws-1".into()),
            session_id: SessionId("s-1".into()),
        };
        assert_eq!(facts.validate(caps), Ok(()));
        assert_eq!(
            decode::<PointQuery>(&encode(&facts, CONTROL_BYTES).unwrap(), CONTROL_BYTES).unwrap(),
            facts
        );
        let facts_res = SessionFactsResult {
            session_id: SessionId("s-1".into()),
            turn_count: 42,
            last_turn_id: Some(TurnId("t42".into())),
            last_user_turn_id: None,
            active_turn_id: None,
            latest_goal: Some("ship phase 1b".into()),
            latest_proposed_plan: None,
            pending_permission_ids: vec!["perm-1".into()],
            scheduled_task_refs: vec![],
            edited_file_count: 3,
            sync: Sync::Local,
            coverage: Coverage::Limited,
            coverage_reason: Some("window".into()),
        };
        assert_eq!(
            decode::<SessionFactsResult>(&encode(&facts_res, CONTROL_BYTES).unwrap(), CONTROL_BYTES)
                .unwrap(),
            facts_res
        );
        let order_res = TurnOrderResult {
            ordering: TurnOrdering::Before,
        };
        assert_eq!(
            decode::<TurnOrderResult>(&encode(&order_res, CONTROL_BYTES).unwrap(), CONTROL_BYTES)
                .unwrap(),
            order_res
        );
    }
}
