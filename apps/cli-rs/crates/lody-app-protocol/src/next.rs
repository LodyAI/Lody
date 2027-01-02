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
pub use crate::commands::{
    ConfigOptionValue, CreateSessionParams, CreateSessionSource, MemoryBinding,
    ProjectGroupMemberBranch, TurnRunConfig,
};
use crate::jsonrpc::error_codes;
pub use crate::navigation::{
    ArchiveSort, NAVIGATION_DEFAULT_PAGE_LIMIT, NAVIGATION_MAX_FILTER_COUNT,
    NAVIGATION_MAX_ID_BYTES, NAVIGATION_MAX_KEY_BYTES, NAVIGATION_MAX_PAGE_LIMIT,
    NAVIGATION_MAX_SEARCH_BYTES, NAVIGATION_MAX_ZONE_BYTES, NavCountKind, NavDiffStats,
    NavExternalHistoryProvider, NavFoldedActivity, NavGitHostKind, NavGroupDetail, NavGroupKind,
    NavHistoryBackend, NavLocateDetail, NavOwner, NavPrCiState, NavPrReadiness, NavPrStatus,
    NavPrSummary, NavSessionDetail, NavSharingAccess, NavSharingPrivateReason, NavSharingState,
    NavSharingVisibility, NavSidebarItemKind, NavTabSummary, NavigationGroupBy, NavigationList,
    NavigationPart, NavigationScope,
};
pub use crate::workspace_commands::{
    BotKind, BotRow, BotSessionStatus, BotVisibility, BotWorkItemSummary, InteractionOptionRow,
    InteractionRow, MAX_MACHINE_FLOCK_FAMILIES, MAX_MACHINE_FLOCK_FAMILY_BYTES, MachineFlockRow,
    RuntimeAccessState, RuntimeAgentPhase, RuntimeCloudState, RuntimeMetaState,
    RuntimePermissionState, RuntimeStateRow, ScheduleRow, WorkspaceCatalogRow,
    validate_machine_flock_families,
};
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
/// Local operations use canonical top-level RPC methods in `METHOD_CATALOG`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
pub enum DesktopNextAction {
    Cloud,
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

impl Submit {
    /// Returns the effective execution prompt and whether it differs from the
    /// composed display text (for example when host-generated GenUI state notes
    /// are appended to `prompt` while keeping authored display text clean).
    pub fn effective_prompt<'a>(&'a self, display: &'a str) -> (&'a str, bool) {
        match self.prompt.as_deref().filter(|p| !p.trim().is_empty()) {
            Some(prompt) if prompt != display => (prompt, true),
            _ => (display, false),
        }
    }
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Attachment>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub quotes: Vec<Quote>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_config: Option<TurnRunConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_session: Option<CreateSessionParams>,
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
    Internal,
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
            Self::Internal => error_codes::INTERNAL_ERROR,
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
            Self::Internal => "internal",
        }
    }

    /// Only transient pre-execution rejections may retry automatically.
    /// `Unconfirmed` and `Internal` are intentionally non-retryable per Protocol §4.4.
    pub const fn is_retryable(self) -> bool {
        matches!(self, Self::Busy | Self::CatchingUp)
    }
}

impl core::fmt::Display for Error {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(self.wire_code())
    }
}

impl std::error::Error for Error {}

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
    /// Canonical demand-driven navigation query (`specs/rust-app-server-views.md` §6.3).
    Navigation {
        workspace_id: WorkspaceId,
        list: Box<NavigationList>,
        part: Box<NavigationPart>,
    },
    /// Secret-free live runtime status (`specs/rust-app-server-views.md` §6.1).
    RuntimeState { workspace_id: WorkspaceId },
    /// Pending interaction requests for one session, carrying opaque binding tokens.
    Interactions {
        workspace_id: WorkspaceId,
        session_id: SessionId,
    },
    /// Secret-free workspace catalog entries (`pinSection`, `mcpServer`, `agentRole`, `bot`, `projectGroup`, `gitCommitIdentity`).
    WorkspaceCatalog { workspace_id: WorkspaceId },
    /// Secret-free machine flock entries for one machine, optionally filtered by family.
    MachineFlock {
        workspace_id: WorkspaceId,
        machine_id: MachineId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        families: Option<Vec<String>>,
    },
    /// Secret-free schedule registry entries and runtime status.
    Schedules { workspace_id: WorkspaceId },
    /// Bot catalog entries with bounded work-item summaries.
    Bots { workspace_id: WorkspaceId },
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
    pub author_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_creation_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_output_tokens: Option<u64>,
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
    pub has_turn_metadata: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

/// Optional structured metadata attached to a session row or history message.
///
/// `NavGroup`, `NavSession`, and `NavLocate` wrap their 1-to-1 TS row payloads
/// under `"group"`, `"session"`, and `"locate"` on the wire so inner `"kind"`
/// fields never collide with the outer `RowDetail` `"kind"` discriminator.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RowDetail {
    /// A visible position with no verified body at this revision.
    Unavailable {},
    /// Aggregate badge counts for authorized top-level sessions in one workspace.
    Badge {
        unread: u32,
        waiting: u32,
    },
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
        failed_user_msg_id: Option<String>,
        read_only: bool,
    },
    Message {
        role: String,
        turn_id: Option<String>,
        truncated: bool,
    },
    Turn(Box<TurnSummaryDetail>),
    NavGroup(Box<NavGroupDetail>),
    NavSession(Box<NavSessionDetail>),
    NavLocate(Box<NavLocateDetail>),
    RuntimeState(Box<RuntimeStateRow>),
    Interaction(Box<InteractionRow>),
    WorkspaceCatalog(Box<WorkspaceCatalogRow>),
    MachineFlock(Box<MachineFlockRow>),
    Schedule(Box<ScheduleRow>),
    Bot(Box<BotRow>),
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum RowDetailWireRef<'a> {
    Unavailable {},
    Badge {
        unread: u32,
        waiting: u32,
    },
    Session {
        machine_id: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        project_id: &'a Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        project_name: &'a Option<String>,
        updated_at: u64,
        created_at: u64,
        status: &'a str,
        archived: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        active_turn_id: &'a Option<String>,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        is_pinned: bool,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        unread: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        failed_user_msg_id: &'a Option<String>,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        read_only: bool,
    },
    Message {
        role: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: &'a Option<String>,
        truncated: bool,
    },
    Turn(&'a TurnSummaryDetail),
    NavGroup {
        group: &'a NavGroupDetail,
    },
    NavSession {
        session: &'a NavSessionDetail,
    },
    NavLocate {
        locate: &'a NavLocateDetail,
    },
    RuntimeState {
        state: &'a RuntimeStateRow,
    },
    Interaction {
        interaction: &'a InteractionRow,
    },
    WorkspaceCatalog {
        entry: &'a WorkspaceCatalogRow,
    },
    MachineFlock {
        entry: &'a MachineFlockRow,
    },
    Schedule {
        schedule: &'a ScheduleRow,
    },
    Bot {
        bot: &'a BotRow,
    },
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum RowDetailWire {
    Unavailable {},
    Badge {
        unread: u32,
        waiting: u32,
    },
    Session {
        machine_id: String,
        #[serde(default)]
        project_id: Option<String>,
        #[serde(default)]
        project_name: Option<String>,
        updated_at: u64,
        created_at: u64,
        status: String,
        archived: bool,
        #[serde(default)]
        active_turn_id: Option<String>,
        #[serde(default)]
        is_pinned: bool,
        #[serde(default)]
        unread: bool,
        #[serde(default)]
        failed_user_msg_id: Option<String>,
        #[serde(default)]
        read_only: bool,
    },
    Message {
        role: String,
        #[serde(default)]
        turn_id: Option<String>,
        truncated: bool,
    },
    Turn(Box<TurnSummaryDetail>),
    NavGroup {
        group: Box<NavGroupDetail>,
    },
    NavSession {
        session: Box<NavSessionDetail>,
    },
    NavLocate {
        locate: Box<NavLocateDetail>,
    },
    RuntimeState {
        state: Box<RuntimeStateRow>,
    },
    Interaction {
        interaction: Box<InteractionRow>,
    },
    WorkspaceCatalog {
        entry: Box<WorkspaceCatalogRow>,
    },
    MachineFlock {
        entry: Box<MachineFlockRow>,
    },
    Schedule {
        schedule: Box<ScheduleRow>,
    },
    Bot {
        bot: Box<BotRow>,
    },
}

impl Serialize for RowDetail {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let wire = match self {
            Self::Unavailable {} => RowDetailWireRef::Unavailable {},
            Self::Badge { unread, waiting } => RowDetailWireRef::Badge {
                unread: *unread,
                waiting: *waiting,
            },
            Self::Session {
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
                failed_user_msg_id,
                read_only,
            } => RowDetailWireRef::Session {
                machine_id,
                project_id,
                project_name,
                updated_at: *updated_at,
                created_at: *created_at,
                status,
                archived: *archived,
                active_turn_id,
                is_pinned: *is_pinned,
                unread: *unread,
                failed_user_msg_id,
                read_only: *read_only,
            },
            Self::Message {
                role,
                turn_id,
                truncated,
            } => RowDetailWireRef::Message {
                role,
                turn_id,
                truncated: *truncated,
            },
            Self::Turn(summary) => RowDetailWireRef::Turn(summary),
            Self::NavGroup(group) => RowDetailWireRef::NavGroup { group },
            Self::NavSession(session) => RowDetailWireRef::NavSession { session },
            Self::NavLocate(locate) => RowDetailWireRef::NavLocate { locate },
            Self::RuntimeState(state) => RowDetailWireRef::RuntimeState { state },
            Self::Interaction(interaction) => RowDetailWireRef::Interaction { interaction },
            Self::WorkspaceCatalog(entry) => RowDetailWireRef::WorkspaceCatalog { entry },
            Self::MachineFlock(entry) => RowDetailWireRef::MachineFlock { entry },
            Self::Schedule(schedule) => RowDetailWireRef::Schedule { schedule },
            Self::Bot(bot) => RowDetailWireRef::Bot { bot },
        };
        wire.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for RowDetail {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(match RowDetailWire::deserialize(deserializer)? {
            RowDetailWire::Unavailable {} => Self::Unavailable {},
            RowDetailWire::Badge { unread, waiting } => Self::Badge { unread, waiting },
            RowDetailWire::Session {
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
                failed_user_msg_id,
                read_only,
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
                failed_user_msg_id,
                read_only,
            },
            RowDetailWire::Message {
                role,
                turn_id,
                truncated,
            } => Self::Message {
                role,
                turn_id,
                truncated,
            },
            RowDetailWire::Turn(summary) => Self::Turn(summary),
            RowDetailWire::NavGroup { group } => Self::NavGroup(group),
            RowDetailWire::NavSession { session } => Self::NavSession(session),
            RowDetailWire::NavLocate { locate } => Self::NavLocate(locate),
            RowDetailWire::RuntimeState { state } => Self::RuntimeState(state),
            RowDetailWire::Interaction { interaction } => Self::Interaction(interaction),
            RowDetailWire::WorkspaceCatalog { entry } => Self::WorkspaceCatalog(entry),
            RowDetailWire::MachineFlock { entry } => Self::MachineFlock(entry),
            RowDetailWire::Schedule { schedule } => Self::Schedule(schedule),
            RowDetailWire::Bot { bot } => Self::Bot(bot),
        })
    }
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
#[allow(clippy::large_enum_variant)]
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
            || self
                .range
                .rows
                .is_some_and(|r| !(1..=MAX_ROWS).contains(&r))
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
            || self.prompt.as_deref().is_some_and(|p| p.trim().is_empty())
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
        if let Some(run_config) = &self.run_config {
            run_config.validate()?;
        }
        if let Some(create_session) = &self.create_session {
            create_session.validate()?;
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
            Query::Navigation {
                workspace_id,
                list,
                part,
            } => {
                valid_id(&workspace_id.0)?;
                list.validate()?;
                part.validate()?;
                matches!(part.as_ref(), NavigationPart::Locate { .. })
                    && (window.rows != 1 || window.at != Position::Tail)
            }
            Query::RuntimeState { workspace_id } => {
                valid_id(&workspace_id.0)?;
                window.rows != 1 || window.at != Position::Tail
            }
            Query::Interactions {
                workspace_id,
                session_id,
            } => {
                valid_id(&workspace_id.0)?;
                valid_id(&session_id.0)?;
                false
            }
            Query::WorkspaceCatalog { workspace_id }
            | Query::Schedules { workspace_id }
            | Query::Bots { workspace_id } => {
                valid_id(&workspace_id.0)?;
                false
            }
            Query::MachineFlock {
                workspace_id,
                machine_id,
                families,
            } => {
                valid_id(&workspace_id.0)?;
                valid_id(&machine_id.0)?;
                validate_machine_flock_families(families.as_deref())?;
                false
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
#[path = "next_tests.rs"]
mod tests;
