//! Pure S3+S4 runtime contract types, validation, and CRDT payload builders
//! matching `packages/cloud-runtime/src/contract/sessions.ts`,
//! `packages/cloud-runtime/src/runtime/{billing,create-session,directory-tab,edit-session,fork-session,generate-session-title,session,session-parent}.ts`,
//! and `RuntimeContract.generated.swift`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value, json};

use crate::catalog::{FlockRow, Session};
use crate::s1::{doc_fields_from_meta, is_sensitive_config_option_key};
use crate::session::s2_supported_methods;
use crate::session_items::{MessageReference, split_message_quotes, trimmed_non_empty};

/// Free-plan workspace session cap (`FREE_SESSION_LIMIT_PER_WORKSPACE`).
pub const FREE_SESSION_LIMIT_PER_WORKSPACE: usize = 200;
const MAX_MESSAGE_BYTES_CHARS: usize = 32_000;
const MAX_TOTAL_ATTACHMENTS: usize = 16;
const MAX_IMAGE_ATTACHMENTS: usize = 8;
const MAX_FILE_ATTACHMENTS: usize = 8;
const MAX_TITLE_LENGTH: usize = 200;
const QUOTE_HEADER: &str = "<message-quote>\nQuoted message (context):\n";
const QUOTE_FOOTER: &str = "\n</message-quote>";
const MESSAGE_QUOTE_VERSION: u64 = 1;

/// New JSON-RPC methods introduced in Wave S3 + S4-A.
pub const S3_S4_NEW_METHODS: [&str; 16] = [
    "checkTurnQuota",
    "sendTurn",
    "manageMessageQueue",
    "retryPendingInput",
    "forgetPendingInput",
    "createSession",
    "createTab",
    "controlTurn",
    "respondPermission",
    "setCollaborationStopped",
    "forkSession",
    "editSession",
    "generateSessionTitle",
    "setParentConversation",
    "setSessionOwner",
    "setTabClosed",
];

/// Returns all runtime JSON-RPC methods supported through Wave S3+S4-A.
pub fn s3_s4_supported_methods() -> Vec<String> {
    let mut methods = s2_supported_methods();
    methods.extend(S3_S4_NEW_METHODS.iter().map(|m| (*m).to_string()));
    methods
}

/// Returns `true` if `method` is supported through Wave S3+S4-A.
pub fn is_s3_s4_supported_method(method: &str) -> bool {
    crate::session::is_s2_supported_method(method) || S3_S4_NEW_METHODS.contains(&method)
}

/// Boxed clearable string matching `ClearableString` (`{ value: string | null }`),
/// while also accepting a bare JSON string for convenience.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClearableString {
    pub value: Option<String>,
}

impl ClearableString {
    pub fn as_deref(&self) -> Option<&str> {
        self.value.as_deref()
    }
}

impl Serialize for ClearableString {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut s = serializer.serialize_struct("ClearableString", 1)?;
        s.serialize_field("value", &self.value)?;
        s.end()
    }
}

impl<'de> Deserialize<'de> for ClearableString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = Value::deserialize(deserializer)?;
        match raw {
            Value::String(s) => Ok(Self { value: Some(s) }),
            Value::Object(obj) => match obj.get("value") {
                None | Some(Value::Null) => Ok(Self { value: None }),
                Some(Value::String(s)) => Ok(Self {
                    value: Some(s.clone()),
                }),
                Some(other) => Err(serde::de::Error::custom(format!(
                    "expected ClearableString.value string or null, got {other}"
                ))),
            },
            Value::Null => Ok(Self { value: None }),
            other => Err(serde::de::Error::custom(format!(
                "expected ClearableString object or string, got {other}"
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BillingEntitlement {
    pub effective_plan_tier: String,
    pub checkout_pending: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaReason {
    WorkspacePaymentRequired,
    FreeSessionLimitReached,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckTurnQuotaParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    #[serde(default)]
    pub billing_entitlement: Option<BillingEntitlement>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum CheckTurnQuotaResult {
    Allowed,
    NotSent { reason: QuotaReason },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageQuoteInput {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub background_task_id: Option<String>,
    #[serde(default)]
    pub queue: Option<bool>,
    #[serde(default)]
    pub guide: Option<bool>,
    /// The assistant observed by the composer before any uploads or sync.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steer_target: Option<String>,
    /// Immutable handoff, persisted by the caller before the second invocation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_request: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_revision: Option<String>,
    #[serde(default)]
    pub machine_id: String,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default, alias = "prompt")]
    pub text: String,
    #[serde(default)]
    pub attachment_blocks: Option<Vec<Value>>,
    #[serde(default)]
    pub attachments: Option<Vec<Value>>,
    #[serde(default)]
    pub images: Option<Vec<Value>>,
    #[serde(default)]
    pub files: Option<Vec<Value>>,
    #[serde(default)]
    pub quotes: Option<Vec<MessageQuoteInput>>,
    #[serde(default)]
    pub cli_type: Option<String>,
    #[serde(default)]
    pub agent_type: Option<String>,
    #[serde(default)]
    pub switch_agent_config_id: Option<String>,
    #[serde(default)]
    pub resume: Option<String>,
    #[serde(default)]
    pub model_id: Option<ClearableString>,
    #[serde(default)]
    pub mode_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<ClearableString>,
    #[serde(default)]
    pub reasoning_effort_config_id: Option<String>,
    #[serde(default)]
    pub fast_mode: Option<bool>,
    #[serde(default)]
    pub speed_tier: Option<String>,
    #[serde(default)]
    pub plan_mode: Option<bool>,
    #[serde(default)]
    pub config_option_values: Option<Map<String, Value>>,
    #[serde(default)]
    pub agent_role_id: Option<ClearableString>,
    #[serde(default)]
    pub mcp_server_ids: Option<Vec<String>>,
    #[serde(default)]
    pub billing_entitlement: Option<BillingEntitlement>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SendTurnResult {
    #[serde(rename_all = "camelCase")]
    NotSent {
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Unknown {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Uploaded {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        awaiting_guide: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Queued {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revision_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Prepared {
        id: String,
        owned_request: String,
        owned_revision: String,
    },
    #[serde(rename_all = "camelCase")]
    Accepted {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rpc_accepted: Option<bool>,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    pub machine_id: String,
    pub agent_config_id: String,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub prefer_roost: Option<bool>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub use_worktree: Option<bool>,
    #[serde(default)]
    pub agent_role_id: Option<String>,
    #[serde(default)]
    pub agent_role_revision: Option<u64>,
    #[serde(default)]
    pub project_group_id: Option<String>,
    #[serde(default)]
    pub parent_session_id: Option<String>,
    #[serde(default)]
    pub parent_conversation_id: Option<String>,
    #[serde(default)]
    pub work_context: Option<Value>,
    #[serde(default)]
    pub billing_entitlement: Option<BillingEntitlement>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub attachment_blocks: Option<Vec<Value>>,
    #[serde(default)]
    pub attachments: Option<Vec<Value>>,
    #[serde(default)]
    pub images: Option<Vec<Value>>,
    #[serde(default)]
    pub files: Option<Vec<Value>>,
    #[serde(default)]
    pub quotes: Option<Vec<MessageQuoteInput>>,
    #[serde(default)]
    pub model_id: Option<ClearableString>,
    #[serde(default)]
    pub mode_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<ClearableString>,
    #[serde(default)]
    pub reasoning_effort_config_id: Option<String>,
    #[serde(default)]
    pub fast_mode: Option<bool>,
    #[serde(default)]
    pub speed_tier: Option<String>,
    #[serde(default)]
    pub plan_mode: Option<bool>,
    #[serde(default)]
    pub config_option_values: Option<Map<String, Value>>,
    #[serde(default)]
    pub mcp_server_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTabParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    pub parent_session_id: String,
    #[serde(default)]
    pub prefer_roost: Option<bool>,
    pub title: String,
    #[serde(default)]
    pub billing_entitlement: Option<BillingEntitlement>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub attachment_blocks: Option<Vec<Value>>,
    #[serde(default)]
    pub attachments: Option<Vec<Value>>,
    #[serde(default)]
    pub quotes: Option<Vec<MessageQuoteInput>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CreateSessionRejectReason {
    WorkspacePaymentRequired,
    FreeSessionLimitReached,
    MetadataNotReady,
    MachineNotReady,
    ConnectionSwitched,
    MachineUnavailable,
    AgentUnavailable,
    ProjectUnavailable,
    ProjectGroupUnavailable,
    BranchRequired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedSession {
    pub id: String,
    pub machine_id: String,
    pub title: String,
    pub status: String,
    pub archived: bool,
    pub pinned: bool,
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum CreateSessionResult {
    Created {
        session: CreatedSession,
    },
    Unknown {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session: Option<CreatedSession>,
    },
    Rejected {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<CreateSessionRejectReason>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ControlTurnAction {
    Stop,
    #[serde(alias = "cancel")]
    Cancel,
    Steer,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlTurnParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub action: ControlTurnAction,
    pub session_id: String,
    #[serde(default)]
    pub machine_id: String,
    #[serde(default)]
    pub turn_id: String,
    #[serde(default)]
    pub message_id: Option<String>,
    #[serde(default)]
    pub interrupt: Option<bool>,
    #[serde(default)]
    pub pause_inbox: Option<bool>,
    #[serde(default)]
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ControlTurnResult {
    Stopped,
    Applied,
    NotApplied {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RespondPermissionParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    #[serde(default, alias = "turnId")]
    pub entry_id: String,
    #[serde(default)]
    pub item_id: String,
    pub request_id: String,
    #[serde(default)]
    pub option_id: String,
    #[serde(default)]
    pub answers: Option<Map<String, Value>>,
    #[serde(default)]
    pub cancelled: Option<bool>,
    #[serde(default)]
    pub outcome: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RespondPermissionResultState {
    Accepted,
    Stale,
    Conflict,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RespondPermissionResult {
    pub state: RespondPermissionResultState,
}

// An omitted queue setting keeps its value. Native clients use bare null to clear it.
fn queue_setting<'de, D: Deserializer<'de>>(d: D) -> Result<Option<ClearableString>, D::Error> {
    ClearableString::deserialize(d).map(Some)
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum ManageMessageQueueParams {
    #[serde(rename_all = "camelCase")]
    Remove {
        #[serde(default)]
        workspace_id: Option<String>,
        session_id: String,
        item_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Reorder {
        #[serde(default)]
        workspace_id: Option<String>,
        session_id: String,
        ordered_ids: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Lock {
        #[serde(default)]
        workspace_id: Option<String>,
        session_id: String,
        item_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Unlock {
        #[serde(default)]
        workspace_id: Option<String>,
        session_id: String,
        item_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Save {
        #[serde(default)]
        workspace_id: Option<String>,
        session_id: String,
        item_id: String,
        user_id: String,
        #[serde(default)]
        user_name: Option<String>,
        text: String,
        #[serde(default)]
        quotes: Option<Vec<MessageQuoteInput>>,
        #[serde(default)]
        retained_ids: Option<Vec<String>>,
        #[serde(default)]
        attachment_blocks: Option<Vec<Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attachments: Option<Vec<Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fast_mode: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        speed_tier: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        plan_mode: Option<bool>,
        #[serde(default)]
        config_changed: Option<bool>,
        #[serde(
            default,
            deserialize_with = "queue_setting",
            skip_serializing_if = "Option::is_none"
        )]
        model_id: Option<ClearableString>,
        #[serde(default)]
        mode_id: Option<String>,
        #[serde(
            default,
            deserialize_with = "queue_setting",
            skip_serializing_if = "Option::is_none"
        )]
        reasoning_effort: Option<ClearableString>,
        #[serde(default)]
        reasoning_effort_config_id: Option<String>,
        #[serde(default)]
        config_option_values: Option<Map<String, Value>>,
        #[serde(
            default,
            deserialize_with = "queue_setting",
            skip_serializing_if = "Option::is_none"
        )]
        agent_role_id: Option<ClearableString>,
    },
    #[serde(rename_all = "camelCase")]
    Send {
        #[serde(default)]
        workspace_id: Option<String>,
        session_id: String,
        machine_id: String,
        item_id: String,
        user_id: String,
        #[serde(default)]
        user_name: Option<String>,
    },
}

impl ManageMessageQueueParams {
    pub fn workspace_id(&self) -> Option<&str> {
        match self {
            Self::Remove { workspace_id, .. }
            | Self::Reorder { workspace_id, .. }
            | Self::Lock { workspace_id, .. }
            | Self::Unlock { workspace_id, .. }
            | Self::Save { workspace_id, .. }
            | Self::Send { workspace_id, .. } => workspace_id.as_deref(),
        }
    }

    pub fn session_id(&self) -> &str {
        match self {
            Self::Remove { session_id, .. }
            | Self::Reorder { session_id, .. }
            | Self::Lock { session_id, .. }
            | Self::Unlock { session_id, .. }
            | Self::Save { session_id, .. }
            | Self::Send { session_id, .. } => session_id.as_str(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ManageMessageQueueResultState {
    Ok,
    Gone,
    Rejected,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManageMessageQueueResult {
    pub state: ManageMessageQueueResultState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgetPendingInputParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    pub input_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RetryPendingInputState {
    Pending,
    Accepted,
    Queued,
    Settled,
    NotSaved,
    Terminal,
    SteerConfirming,
    SteerApplied,
    SteerWaiting,
    SteerRejected,
    SteerUnknown,
    DeliveryUnknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryPendingInputResult {
    pub state: RetryPendingInputState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetCollaborationStoppedParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    pub stopped: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetTabClosedParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    pub closed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionOwnerParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    pub user_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetParentConversationParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    #[serde(default)]
    pub parent_conversation_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusViewCommandResult {
    pub writes: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForkSessionDestination {
    Shared,
    NewWorktree,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForkSessionConfirmationReason {
    SourceWorktreeDirty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForkSessionRejectReason {
    UnsupportedProvider,
    Archived,
    ReadOnly,
    TurnUnavailable,
    NotReady,
    WorktreeUnavailable,
    WorktreeFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForkSessionAction {
    Read,
    Send,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkSessionParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub source_session_id: String,
    pub source_turn_id: String,
    pub action: ForkSessionAction,
    #[serde(default)]
    pub target_session_id: Option<String>,
    #[serde(default)]
    pub destination: Option<ForkSessionDestination>,
    #[serde(default)]
    pub acknowledge_dirty_source: Option<bool>,
    #[serde(default)]
    pub target_placement: Option<ForkSessionPlacement>,
}

/// Where the forked child opens: a Side Chat of the source conversation instead of a Tab.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ForkSessionPlacement {
    SidePanel,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ForkSessionResult {
    #[serde(rename_all = "camelCase")]
    Ready {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        worktree_available: Option<bool>,
    },
    Created,
    ConfirmationRequired {
        reason: ForkSessionConfirmationReason,
    },
    Rejected {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<ForkSessionRejectReason>,
    },
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum EditSessionParams {
    #[serde(rename_all = "camelCase")]
    Read {
        #[serde(default)]
        workspace_id: Option<String>,
        session_id: String,
        expected_user_turn_id: String,
        #[serde(default)]
        id: Option<String>,
        user_id: String,
        #[serde(default)]
        billing_entitlement: Option<BillingEntitlement>,
    },
    #[serde(rename_all = "camelCase")]
    Send {
        #[serde(default)]
        workspace_id: Option<String>,
        session_id: String,
        expected_user_turn_id: String,
        #[serde(default)]
        id: Option<String>,
        user_id: String,
        #[serde(default)]
        billing_entitlement: Option<BillingEntitlement>,
        #[serde(default)]
        background_task_id: Option<String>,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        retained_ids: Option<Vec<String>>,
        #[serde(default)]
        attachment_blocks: Option<Vec<Value>>,
        #[serde(default)]
        quotes: Option<Vec<MessageQuoteInput>>,
    },
}

impl EditSessionParams {
    pub fn workspace_id(&self) -> Option<&str> {
        match self {
            Self::Read { workspace_id, .. } | Self::Send { workspace_id, .. } => {
                workspace_id.as_deref()
            }
        }
    }

    pub fn session_id(&self) -> &str {
        match self {
            Self::Read { session_id, .. } | Self::Send { session_id, .. } => session_id.as_str(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EditAttachment {
    #[serde(rename_all = "camelCase")]
    Image {
        edit_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        file_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mime_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        size_bytes: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        storage_session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        image_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        width: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        height: Option<f64>,
    },
    #[serde(rename_all = "camelCase")]
    File {
        edit_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        file_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mime_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        size_bytes: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        storage_session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        file_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sha256: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text_preview: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        transport: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        uploaded_at: Option<f64>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum EditSessionResult {
    #[serde(rename_all = "camelCase")]
    Ready {
        id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quotes: Option<Vec<MessageQuoteInput>>,
        attachments: Vec<EditAttachment>,
    },
    Accepted {
        id: String,
    },
    NotSent {
        reason: String,
    },
    Unknown {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GenerateSessionTitleErrorCode {
    SessionNotFound,
    SessionArchived,
    MachineAccessDenied,
    EmptyHistory,
    ProviderUnavailable,
    GenerationFailed,
    Timeout,
    Cancelled,
    Unsupported,
    InternalError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum GenerateSessionTitleParams {
    #[serde(rename_all = "camelCase")]
    Generate {
        #[serde(default)]
        workspace_id: Option<String>,
        session_id: String,
        #[serde(default)]
        request_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Cancel {
        #[serde(default)]
        workspace_id: Option<String>,
        session_id: String,
        request_id: String,
    },
}

impl GenerateSessionTitleParams {
    pub fn workspace_id(&self) -> Option<&str> {
        match self {
            Self::Generate { workspace_id, .. } | Self::Cancel { workspace_id, .. } => {
                workspace_id.as_deref()
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum GenerateSessionTitleResult {
    Ready {
        title: String,
    },
    Failed {
        code: GenerateSessionTitleErrorCode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
}

// ---------------------------------------------------------------------------
// Quota, attachment, RunConfig, and quote helpers
// ---------------------------------------------------------------------------

pub fn check_session_quota_reason(
    entitlement: Option<&BillingEntitlement>,
    current_session_count: Option<usize>,
) -> Option<QuotaReason> {
    if entitlement.is_some_and(|e| e.checkout_pending) {
        return Some(QuotaReason::WorkspacePaymentRequired);
    }
    let tier = entitlement.map(|e| e.effective_plan_tier.as_str());
    let count = current_session_count?;
    if tier == Some("free") && count >= FREE_SESSION_LIMIT_PER_WORKSPACE {
        return Some(QuotaReason::FreeSessionLimitReached);
    }
    None
}

pub fn check_turn_quota_reason(
    entitlement: Option<&BillingEntitlement>,
    _current_turn_count: Option<usize>,
) -> Option<QuotaReason> {
    if entitlement.is_some_and(|e| e.checkout_pending) {
        return Some(QuotaReason::WorkspacePaymentRequired);
    }
    None
}

pub fn count_active_workspace_sessions(meta_rows: &[FlockRow]) -> usize {
    meta_rows
        .iter()
        .filter(|row| {
            row.key.len() == 2
                && row.key[0].as_str() == Some("e")
                && row.key[1].as_str().is_some_and(|k| {
                    k.starts_with("session-") && !k.starts_with("session-comment-")
                })
                && row.value == Some(Value::Bool(true))
        })
        .count()
}

pub fn count_billable_turns(history: &[Value], mq: &[Value]) -> usize {
    history
        .iter()
        .filter(|entry| {
            entry.get("role").and_then(Value::as_str) == Some("user")
                && entry.get("status").and_then(Value::as_str) != Some("abandoned")
        })
        .count()
        + mq.len()
}

pub fn validate_uuid_like(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, b) in bytes.iter().enumerate() {
        match idx {
            8 | 13 | 18 | 23 => {
                if *b != b'-' {
                    return false;
                }
            }
            _ => {
                if !b.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

fn quote_preview_label(text: &str, fallback_id: &str) -> String {
    let collapsed: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return fallback_id.to_string();
    }
    let truncated: String = collapsed.chars().take(60).collect();
    if collapsed.chars().count() > 60 {
        format!("{truncated}...")
    } else {
        truncated
    }
}

/// Appends composer quote cards after `text` in the exact `<message-quote>` format
/// decoded by [`split_message_quotes`].
pub fn append_message_quotes(
    text: &str,
    existing_spans: Vec<MessageReference>,
    quotes: &[MessageQuoteInput],
) -> (String, Vec<MessageReference>) {
    if quotes.is_empty() {
        return (text.to_string(), existing_spans);
    }
    let mut out = text.to_string();
    let mut spans = existing_spans;
    for quote in quotes {
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        let quoted_lines: Vec<String> = quote
            .text
            .split('\n')
            .map(|line| format!("> {line}"))
            .collect();
        let block = format!("{QUOTE_HEADER}{}{QUOTE_FOOTER}", quoted_lines.join("\n"));
        let start = out.encode_utf16().count();
        out.push_str(&block);
        let end = out.encode_utf16().count();
        spans.push(MessageReference {
            start,
            end,
            kind: "message_quote".to_string(),
            label: quote_preview_label(&quote.text, &quote.id),
            target: Some(quote.id.clone()),
            mark: None,
            quote_version: Some(MESSAGE_QUOTE_VERSION),
            quote: None,
        });
        if let Some(comment) = quote
            .comment
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
        {
            out.push_str("\n\n");
            out.push_str(comment);
        }
    }
    (out, spans)
}

/// Enforces the 8-image / 8-file / 16-total attachment caps across combined attachment blocks
/// (counting both uploaded `image`/`file` blocks and retained desktop `local_attachment` blocks,
/// matching `SessionInputBlocksSchema` in `packages/shared/src/message-schemas.ts:417-420`).
pub fn check_attachment_limits(attachments: &[Value]) -> Result<(), &'static str> {
    let image_count = attachments
        .iter()
        .filter(|b| match b.get("type").and_then(Value::as_str) {
            Some("image") => true,
            Some("local_attachment") => b.get("kind").and_then(Value::as_str) == Some("image"),
            _ => false,
        })
        .count();
    let file_count = attachments
        .iter()
        .filter(|b| match b.get("type").and_then(Value::as_str) {
            Some("file") => true,
            Some("local_attachment") => b.get("kind").and_then(Value::as_str) == Some("file"),
            _ => false,
        })
        .count();
    if image_count > MAX_IMAGE_ATTACHMENTS
        || file_count > MAX_FILE_ATTACHMENTS
        || image_count.saturating_add(file_count) > MAX_TOTAL_ATTACHMENTS
    {
        return Err("attachment_limit");
    }
    Ok(())
}

/// Strips explicit JSON `null` values on optional keys of `"image"` and `"file"`
/// attachment blocks while leaving all other block kinds untouched.
pub fn strip_null_optional_attachment_keys(block: &mut Value) {
    let Some(obj) = block.as_object_mut() else {
        return;
    };
    let opt_keys: &[&str] = match obj.get("type").and_then(Value::as_str) {
        Some("image") => &[
            "fileName",
            "width",
            "height",
            "machineId",
            "transport",
            "localImageId",
            "encryption",
            "storageSessionId",
        ],
        Some("file") => &["machineId", "sourcePath", "encryption", "storageSessionId"],
        _ => return,
    };
    for key in opt_keys {
        if obj.get(*key).is_some_and(Value::is_null) {
            obj.remove(*key);
        }
    }
}

/// Normalizes attachment blocks from `attachmentBlocks` / `attachments` / `images` / `files`,
/// stripping `null` optional keys and validating 100% in parity with `SessionInputBlocksSchema`
/// (`roost_history_blocks::is_valid_session_image_block_l1` / `is_valid_session_file_block_l1`).
pub fn normalize_and_validate_attachments(
    attachment_blocks: Option<&[Value]>,
    attachments: Option<&[Value]>,
    images: Option<&[Value]>,
    files: Option<&[Value]>,
) -> Result<Vec<Value>, &'static str> {
    let mut combined = Vec::new();
    for list in [attachment_blocks, attachments].into_iter().flatten() {
        combined.extend(list.iter().cloned());
    }
    if let Some(imgs) = images {
        for img in imgs {
            let mut obj = img.as_object().cloned().ok_or("invalid_attachment")?;
            obj.entry("type".to_string())
                .or_insert_with(|| json!("image"));
            combined.push(Value::Object(obj));
        }
    }
    if let Some(fs) = files {
        for f in fs {
            let mut obj = f.as_object().cloned().ok_or("invalid_attachment")?;
            obj.entry("type".to_string())
                .or_insert_with(|| json!("file"));
            combined.push(Value::Object(obj));
        }
    }

    if combined.len() > MAX_TOTAL_ATTACHMENTS {
        return Err("attachment_limit");
    }

    for block in &mut combined {
        let Some(kind) = block
            .as_object()
            .and_then(|o| o.get("type"))
            .and_then(Value::as_str)
            .map(str::to_string)
        else {
            return Err("invalid_attachment");
        };
        if !matches!(kind.as_str(), "image" | "file") {
            return Err("invalid_attachment");
        }
        strip_null_optional_attachment_keys(block);
        let Some(obj) = block.as_object() else {
            return Err("invalid_attachment");
        };
        if kind == "image" {
            if crate::js_text::js_trimmed_non_empty(obj.get("imageId")).is_none()
                || !crate::roost_history_blocks::is_valid_session_image_block_l1(obj)
            {
                return Err("invalid_attachment");
            }
        } else if crate::js_text::js_trimmed_non_empty(obj.get("fileId")).is_none()
            || crate::js_text::js_trimmed_non_empty(obj.get("mimeType")).is_none()
            || !crate::roost_history_blocks::is_valid_session_file_block_l1(obj)
        {
            return Err("invalid_attachment");
        }
    }
    check_attachment_limits(&combined)?;
    Ok(combined)
}

pub fn validate_config_option_values(opts: &Map<String, Value>) -> Result<(), &'static str> {
    if opts.len() > 64 {
        return Err("invalid_config_options");
    }
    for (key, value) in opts {
        if key.is_empty() || key.len() > 128 || is_sensitive_config_option_key(key) {
            return Err("invalid_config_options");
        }
        let valid = value.is_boolean()
            || value
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.len() <= 512);
        if !valid {
            return Err("invalid_config_options");
        }
    }
    Ok(())
}

pub fn apply_run_config_options(
    target: &mut Map<String, Value>,
    reasoning_effort: Option<&ClearableString>,
    reasoning_effort_config_id: Option<&str>,
    fast_mode: Option<bool>,
    speed_tier: Option<&str>,
    plan_mode: Option<bool>,
) {
    if let Some(effort) = reasoning_effort {
        let key = reasoning_effort_config_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("reasoning_effort");
        match effort.as_deref() {
            Some(val) if !val.trim().is_empty() => {
                target.insert(key.to_string(), Value::String(val.trim().to_string()));
            }
            _ => {
                target.remove(key);
                target.remove("reasoning_effort");
                target.remove("effort");
            }
        }
    }
    if let Some(fast) = fast_mode {
        target.insert("fast-mode".to_string(), Value::Bool(fast));
    }
    if let Some(tier) = speed_tier.map(str::trim).filter(|s| !s.is_empty()) {
        target.insert("speed_tier".to_string(), Value::String(tier.to_string()));
    }
    if let Some(plan) = plan_mode {
        target.insert("plan_mode".to_string(), Value::Bool(plan));
    }
}

pub fn build_queue_task_preview(text: &str, attachments: &[Value]) -> String {
    let trimmed = text.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    let image_count = attachments
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("image"))
        .count();
    let file_count = attachments
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("file"))
        .count();
    let mut parts = Vec::new();
    if image_count > 0 {
        parts.push(if image_count == 1 {
            "[1 image]".to_string()
        } else {
            format!("[{image_count} images]")
        });
    }
    if file_count > 0 {
        parts.push(if file_count == 1 {
            "[1 file]".to_string()
        } else {
            format!("[{file_count} files]")
        });
    }
    if parts.is_empty() {
        String::new()
    } else {
        parts.join(" ")
    }
}

// ---------------------------------------------------------------------------
// Queue identity & editSession / forkSession / generateSessionTitle / tab helpers
// ---------------------------------------------------------------------------

pub fn mq_item_turn_id(item: &Value) -> Option<&str> {
    item.get("userTurnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            item.get("operationId")
                .and_then(Value::as_str)
                .and_then(|op| op.strip_prefix("queue:"))
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            item.get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            item.get("$cid")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
}

pub fn mq_item_matches_id(item: &Value, index: usize, target_id: &str) -> bool {
    let trimmed = target_id.trim();
    if trimmed.is_empty() {
        return false;
    }
    if item
        .get("userTurnId")
        .and_then(Value::as_str)
        .map(str::trim)
        == Some(trimmed)
    {
        return true;
    }
    if item
        .get("operationId")
        .and_then(Value::as_str)
        .and_then(|op| op.strip_prefix("queue:"))
        .map(str::trim)
        == Some(trimmed)
    {
        return true;
    }
    if item.get("id").and_then(Value::as_str).map(str::trim) == Some(trimmed) {
        return true;
    }
    if item.get("$cid").and_then(Value::as_str).map(str::trim) == Some(trimmed) {
        return true;
    }
    format!("idx:{index}") == trimmed
}

pub fn editable_user_turn<'a>(
    history: &'a [Value],
    meta: &BTreeMap<String, Value>,
    capability: Option<&Value>,
) -> Option<&'a Value> {
    if meta.get("isArchived").and_then(Value::as_bool) == Some(true)
        || meta
            .get("autoReview")
            .is_some_and(|v| !v.is_null() && v != &Value::Bool(false))
        || meta.get("cliType").and_then(Value::as_str) != Some("builtin")
        || !matches!(
            meta.get("agentType").and_then(Value::as_str),
            Some("codex" | "claude")
        )
    {
        return None;
    }
    let goal_status = history
        .iter()
        .flat_map(|e| {
            e.get("items")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
        })
        .rfind(|item| item.get("type").and_then(Value::as_str) == Some("goal"))
        .and_then(|item| item.get("status").and_then(Value::as_str))
        .or_else(|| {
            meta.get("latestGoal")
                .and_then(|g| g.get("status"))
                .and_then(Value::as_str)
        });
    if goal_status == Some("active") {
        return None;
    }
    let last_user_idx = history
        .iter()
        .rposition(|e| e.get("role").and_then(Value::as_str) == Some("user"))?;
    let turn = &history[last_user_idx];
    if matches!(
        turn.get("status").and_then(Value::as_str),
        Some("pending_apply" | "delivery_unknown")
    ) || turn
        .pointer("/inputConfig/_lodyDeliveryKind")
        .and_then(Value::as_str)
        == Some("steer")
    {
        return None;
    }
    for entry in history[..last_user_idx].iter().rev() {
        let role = entry.get("role").and_then(Value::as_str);
        if role == Some("user") {
            return None;
        }
        if role != Some("assistant") {
            continue;
        }
        let finished = entry.get("finished").and_then(Value::as_bool) == Some(true);
        let has_acp_turn = entry
            .get("acpTurnId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty());
        let cap_ok = capability.and_then(|c| c.get("provenance").and_then(Value::as_str))
            == Some("runtime")
            && capability.and_then(|c| c.get("sessionFork").and_then(Value::as_bool)) == Some(true);
        if !finished || !has_acp_turn || !cap_ok {
            return None;
        }
        break;
    }
    Some(turn)
}

pub fn extract_edit_attachments(turn: &Value) -> Vec<EditAttachment> {
    let mut raw_blocks = Vec::new();
    if let Some(items) = turn.get("items").and_then(Value::as_array) {
        for item in items {
            match item.get("type").and_then(Value::as_str) {
                Some("image_group") => {
                    if let Some(images) = item.get("images").and_then(Value::as_array) {
                        for img in images {
                            raw_blocks.push(("image", img));
                        }
                    }
                }
                Some("image") => raw_blocks.push(("image", item)),
                Some("file") => raw_blocks.push(("file", item)),
                _ => {}
            }
        }
    }
    raw_blocks
        .into_iter()
        .enumerate()
        .map(|(idx, (kind, item))| {
            let edit_id = format!("original:{idx}");
            let s = |k: &str| item.get(k).and_then(Value::as_str).map(ToOwned::to_owned);
            let n = |k: &str| item.get(k).and_then(Value::as_f64);
            if kind == "image" {
                EditAttachment::Image {
                    edit_id,
                    file_name: s("fileName"),
                    mime_type: s("mimeType"),
                    size_bytes: n("sizeBytes"),
                    storage_session_id: s("storageSessionId"),
                    image_id: s("imageId"),
                    width: n("width"),
                    height: n("height"),
                }
            } else {
                EditAttachment::File {
                    edit_id,
                    file_name: s("fileName"),
                    mime_type: s("mimeType"),
                    size_bytes: n("sizeBytes"),
                    storage_session_id: s("storageSessionId"),
                    file_id: s("fileId"),
                    sha256: s("sha256"),
                    text_preview: item.get("textPreview").and_then(Value::as_bool),
                    source_path: s("sourcePath"),
                    transport: s("transport"),
                    machine_id: s("machineId"),
                    uploaded_at: n("uploadedAt"),
                }
            }
        })
        .collect()
}

pub fn extract_edit_text_and_quotes(turn: &Value) -> (String, Vec<MessageQuoteInput>) {
    let mut joined = String::new();
    let mut spans = Vec::new();
    if let Some(items) = turn.get("items").and_then(Value::as_array) {
        for item in items {
            if item.get("type").and_then(Value::as_str) != Some("text") {
                continue;
            }
            if !joined.is_empty() {
                joined.push_str("\n\n");
            }
            let offset = joined.encode_utf16().count();
            if let Some(arr) = item.get("spans").and_then(Value::as_array) {
                for span in arr {
                    if let Some(mut obj) = span.as_object().cloned()
                        && let (Some(start), Some(end)) = (
                            obj.get("start").and_then(Value::as_u64),
                            obj.get("end").and_then(Value::as_u64),
                        )
                    {
                        obj.insert("start".to_string(), json!(start + offset as u64));
                        obj.insert("end".to_string(), json!(end + offset as u64));
                        spans.push(Value::Object(obj));
                    }
                }
            }
            if let Some(t) = item.get("text").and_then(Value::as_str) {
                joined.push_str(t);
            }
        }
    }
    let spans_val = Value::Array(spans);
    let (main_text, quotes) = split_message_quotes(&joined, Some(&spans_val));
    let mapped_quotes = quotes
        .into_iter()
        .map(|q| MessageQuoteInput {
            id: q.id,
            text: q.text,
            comment: if q.comment.is_empty() {
                None
            } else {
                Some(q.comment)
            },
        })
        .collect();
    (main_text, mapped_quotes)
}

/// Builds the prompt blocks used by new turns, queue edits and history replacements.
pub fn input_blocks(
    text: &str,
    spans: &[MessageReference],
    attachments: impl IntoIterator<Item = Value>,
) -> Vec<Value> {
    let mut blocks = Vec::new();
    if !text.is_empty() {
        let mut block = json!({"type":"text", "text":text});
        if !spans.is_empty() {
            block["spans"] = json!(spans);
        }
        blocks.push(block);
    }
    blocks.extend(attachments);
    blocks
}

pub fn build_replacement_input(
    turn: &Value,
    text: &str,
    retained_ids: &[String],
    added: &[Value],
    quotes: &[MessageQuoteInput],
) -> Result<Value, &'static str> {
    if text.chars().count() > MAX_MESSAGE_BYTES_CHARS {
        return Err("invalid_message");
    }
    let mut original_blocks = Vec::new();
    if let Some(items) = turn.get("items").and_then(Value::as_array) {
        for item in items {
            match item.get("type").and_then(Value::as_str) {
                Some("image_group") => {
                    if let Some(images) = item.get("images").and_then(Value::as_array) {
                        for img in images {
                            let mut obj = img.as_object().cloned().unwrap_or_default();
                            obj.entry("type".to_string())
                                .or_insert_with(|| json!("image"));
                            original_blocks.push(Value::Object(obj));
                        }
                    }
                }
                Some("image" | "file") => original_blocks.push(item.clone()),
                _ => {}
            }
        }
    }
    let seen_retained: HashSet<&str> = retained_ids.iter().map(String::as_str).collect();
    if seen_retained.len() != retained_ids.len() {
        return Err("invalid_attachment");
    }
    for rid in retained_ids {
        let Some(idx_str) = rid.strip_prefix("original:") else {
            return Err("invalid_attachment");
        };
        let Ok(idx) = idx_str.parse::<usize>() else {
            return Err("invalid_attachment");
        };
        if idx >= original_blocks.len() {
            return Err("invalid_attachment");
        }
    }
    let validated_added = normalize_and_validate_attachments(Some(added), None, None, None)?;
    let mut attachments = Vec::new();
    for (idx, mut blk) in original_blocks.into_iter().enumerate() {
        if seen_retained.contains(format!("original:{idx}").as_str()) {
            strip_null_optional_attachment_keys(&mut blk);
            attachments.push(blk);
        }
    }
    attachments.extend(validated_added);
    check_attachment_limits(&attachments)?;

    let (composed_text, composed_spans) = append_message_quotes(text.trim(), Vec::new(), quotes);
    if composed_text.is_empty() && attachments.is_empty() {
        return Err("empty_message");
    }

    let mut cfg = turn
        .get("inputConfig")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    cfg.insert("prompt".to_string(), Value::String(composed_text.clone()));
    let mut blocks = input_blocks(&composed_text, &composed_spans, attachments);
    if let Some(items) = turn.get("items").and_then(Value::as_array) {
        for item in items {
            if matches!(
                item.get("type").and_then(Value::as_str),
                Some("comment_reference" | "visual_annotation_reference")
            ) {
                blocks.push(item.clone());
            }
        }
    }
    cfg.insert("inputBlocks".to_string(), Value::Array(blocks));
    Ok(Value::Object(cfg))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForkWorktreeStatus {
    Available,
    Unavailable,
    ProbeLocalGit,
}

pub fn fork_turn_reject_reason(
    history: Option<&[Value]>,
    meta: Option<&BTreeMap<String, Value>>,
    capability: Option<&Value>,
    turn_id: &str,
    read_only: bool,
    machine_ready: bool,
) -> Option<ForkSessionRejectReason> {
    let meta = meta?;
    let history = history?;
    if read_only {
        return Some(ForkSessionRejectReason::ReadOnly);
    }
    if meta.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Some(ForkSessionRejectReason::Archived);
    }
    let has_machine = trimmed_non_empty(meta.get("machineId")).is_some();
    let has_agent = trimmed_non_empty(meta.get("agentConfigId")).is_some();
    if !has_machine || !has_agent {
        return Some(ForkSessionRejectReason::UnsupportedProvider);
    }
    if !machine_ready {
        return Some(ForkSessionRejectReason::NotReady);
    }
    let cap = capability?;
    if cap.get("provenance").and_then(Value::as_str) != Some("runtime")
        || cap.get("sessionFork").and_then(Value::as_bool) != Some(true)
    {
        return Some(ForkSessionRejectReason::UnsupportedProvider);
    }
    let valid_turn = history.iter().any(|turn| {
        turn.get("id").and_then(Value::as_str) == Some(turn_id)
            && turn.get("role").and_then(Value::as_str) == Some("assistant")
            && turn.get("finished").and_then(Value::as_bool) == Some(true)
            && turn
                .get("acpTurnId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
    });
    if valid_turn {
        None
    } else {
        Some(ForkSessionRejectReason::TurnUnavailable)
    }
}

pub fn fork_worktree_availability(
    meta: Option<&BTreeMap<String, Value>>,
    capability: Option<&Value>,
    local_project: Option<&Value>,
) -> ForkWorktreeStatus {
    let Some(cap) = capability else {
        return ForkWorktreeStatus::Unavailable;
    };
    if cap.get("provenance").and_then(Value::as_str) != Some("runtime")
        || cap.get("sessionForkWorktree").and_then(Value::as_bool) != Some(true)
    {
        return ForkWorktreeStatus::Unavailable;
    }
    let Some(project) = meta
        .and_then(|m| m.get("project"))
        .and_then(Value::as_object)
    else {
        return ForkWorktreeStatus::Unavailable;
    };
    let kind = project.get("kind").and_then(Value::as_str);
    if matches!(kind, Some("github" | "gitlab")) {
        return ForkWorktreeStatus::Available;
    }
    if kind != Some("local") {
        return ForkWorktreeStatus::Unavailable;
    }
    if meta
        .and_then(|m| m.get("isWorktree"))
        .and_then(Value::as_bool)
        == Some(true)
        || project.get("useWorktree").and_then(Value::as_bool) == Some(true)
    {
        return ForkWorktreeStatus::Available;
    }
    if let Some(git) = local_project
        .and_then(|p| p.get("git"))
        .and_then(Value::as_bool)
    {
        return if git {
            ForkWorktreeStatus::Available
        } else {
            ForkWorktreeStatus::Unavailable
        };
    }
    if project
        .get("localProjectId")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
    {
        ForkWorktreeStatus::ProbeLocalGit
    } else {
        ForkWorktreeStatus::Unavailable
    }
}

pub fn map_fork_error_code(
    code: Option<&str>,
    destination: ForkSessionDestination,
) -> Option<ForkSessionRejectReason> {
    match code {
        Some("SOURCE_SESSION_ARCHIVED") => Some(ForkSessionRejectReason::Archived),
        Some("SOURCE_TURN_NOT_FORKABLE" | "SOURCE_SESSION_BUSY") => {
            Some(ForkSessionRejectReason::TurnUnavailable)
        }
        Some("SOURCE_PROJECT_NOT_WORKTREE_CAPABLE" | "SOURCE_HEAD_UNAVAILABLE") => {
            Some(ForkSessionRejectReason::WorktreeUnavailable)
        }
        Some("WORKTREE_CREATE_FAILED" | "WORKTREE_SETUP_FAILED") => {
            Some(ForkSessionRejectReason::WorktreeFailed)
        }
        Some("MACHINE_ACCESS_DENIED") => Some(ForkSessionRejectReason::ReadOnly),
        _ if destination == ForkSessionDestination::NewWorktree => {
            Some(ForkSessionRejectReason::WorktreeFailed)
        }
        _ => None,
    }
}

pub fn supports_session_title_regeneration(capabilities: Option<&Value>) -> bool {
    capabilities
        .and_then(|c| c.get("sessionTitleRegeneration"))
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
        .is_some_and(|v| v >= 1)
}

pub fn decode_generate_session_title_reply(
    session_id: &str,
    result: &Value,
) -> GenerateSessionTitleResult {
    let Some(obj) = result.as_object() else {
        return GenerateSessionTitleResult::Failed {
            code: GenerateSessionTitleErrorCode::GenerationFailed,
            message: None,
        };
    };
    if obj.get("type").and_then(Value::as_str) != Some("session/generate-title_response")
        || obj.get("sessionId").and_then(Value::as_str) != Some(session_id)
    {
        return GenerateSessionTitleResult::Failed {
            code: GenerateSessionTitleErrorCode::GenerationFailed,
            message: None,
        };
    }
    if obj.get("success").and_then(Value::as_bool) == Some(true) {
        if let Some(raw_title) = obj.get("title").and_then(Value::as_str) {
            let normalized: String = raw_title
                .replace(['\r', '\n'], " ")
                .trim()
                .chars()
                .take(MAX_TITLE_LENGTH)
                .collect();
            if !normalized.is_empty() {
                return GenerateSessionTitleResult::Ready { title: normalized };
            }
        }
        return GenerateSessionTitleResult::Failed {
            code: GenerateSessionTitleErrorCode::GenerationFailed,
            message: None,
        };
    }
    let err_obj = obj.get("error").and_then(Value::as_object);
    let daemon_code = err_obj
        .and_then(|e| e.get("code"))
        .and_then(Value::as_str)
        .map(str::trim);
    let code = match daemon_code {
        Some("SESSION_NOT_FOUND") => GenerateSessionTitleErrorCode::SessionNotFound,
        Some("SESSION_ARCHIVED") => GenerateSessionTitleErrorCode::SessionArchived,
        Some("MACHINE_ACCESS_DENIED") => GenerateSessionTitleErrorCode::MachineAccessDenied,
        Some("EMPTY_HISTORY") => GenerateSessionTitleErrorCode::EmptyHistory,
        Some("PROVIDER_UNAVAILABLE") => GenerateSessionTitleErrorCode::ProviderUnavailable,
        Some("GENERATION_FAILED") => GenerateSessionTitleErrorCode::GenerationFailed,
        Some("TIMEOUT") => GenerateSessionTitleErrorCode::Timeout,
        Some("CANCELLED") => GenerateSessionTitleErrorCode::Cancelled,
        Some("UNSUPPORTED") => GenerateSessionTitleErrorCode::Unsupported,
        Some("INTERNAL_ERROR") => GenerateSessionTitleErrorCode::InternalError,
        _ => GenerateSessionTitleErrorCode::GenerationFailed,
    };
    let message = err_obj
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    GenerateSessionTitleResult::Failed { code, message }
}

pub fn validate_set_parent_conversation(
    session_id: &str,
    parent_conversation_id: Option<&str>,
    sessions: &[Session],
) -> Result<Option<String>, &'static str> {
    let by_id: HashMap<&str, &Session> = sessions.iter().map(|s| (s.id.as_str(), s)).collect();
    let Some(session) = by_id.get(session_id) else {
        return Err("session_not_found");
    };
    if session.archived {
        return Err("session_archived");
    }
    if session
        .parent_session_id
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        return Err("child_tab_unsupported");
    }
    let Some(target_raw) = parent_conversation_id else {
        return Ok(None);
    };
    let target = target_raw.trim();
    if target.is_empty() {
        return Err("parent_not_found");
    }
    let root_of = |start: &str| -> Option<&Session> {
        let mut cur = Some(start);
        let mut seen = HashSet::new();
        while let Some(id) = cur {
            if !seen.insert(id) {
                return None;
            }
            let s = by_id.get(id)?;
            match s
                .parent_session_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                Some(owner) => cur = Some(owner),
                None => return Some(*s),
            }
        }
        None
    };
    fn logical_parent_of(s: &Session) -> Option<&str> {
        let raw = match &s.parent_conversation_id {
            Some(explicit) => explicit.as_deref(),
            None => s.opened_by_session_id.as_deref(),
        };
        raw.map(str::trim).filter(|v| !v.is_empty())
    }

    let Some(parent) = root_of(target) else {
        return Err("parent_not_found");
    };
    if parent.archived {
        return Err("parent_archived");
    }
    if parent.id == session_id {
        return Err("self_parent");
    }
    let mut visited = HashSet::new();
    visited.insert(parent.id.as_str());
    let mut cursor = logical_parent_of(parent);
    while let Some(cur_id) = cursor {
        let root_id = root_of(cur_id).map(|s| s.id.as_str()).unwrap_or(cur_id);
        if root_id == session_id {
            return Err("cycle");
        }
        if !visited.insert(root_id) {
            break;
        }
        cursor = by_id.get(root_id).and_then(|s| logical_parent_of(s));
    }
    Ok(Some(parent.id.clone()))
}

/// Resolves the root tab owner (`parentSessionId == None`) and inherited directory context
/// for `createTab` or `createSession(parentSessionId)`.
pub fn resolve_tab_owner_meta(
    meta_rows: &[FlockRow],
    parent_session_id: &str,
) -> Option<(String, BTreeMap<String, Value>)> {
    let mut current = parent_session_id.trim().to_string();
    let mut seen = BTreeSet::new();
    while !current.is_empty() && seen.insert(current.clone()) {
        let doc_id = format!("session-{current}");
        let fields: BTreeMap<String, Value> = doc_fields_from_meta(meta_rows, &doc_id)
            .into_iter()
            .collect();
        if fields.is_empty() || fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
            return None;
        }
        match fields
            .get("parentSessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(next) => current = next.to_string(),
            None => return Some((current, fields)),
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_items::present_message_text;

    #[test]
    fn supported_methods_includes_all_s3_s4_and_excludes_s5() {
        let methods = s3_s4_supported_methods();
        for m in S3_S4_NEW_METHODS {
            assert!(methods.contains(&m.to_string()), "missing {m}");
            assert!(is_s3_s4_supported_method(m));
        }
        for s5 in ["listDir", "readFile", "schedules", "remoteSettings"] {
            assert!(!methods.contains(&s5.to_string()), "unexpected {s5}");
            assert!(!is_s3_s4_supported_method(s5));
        }
    }

    #[test]
    fn clearable_string_deserializes_boxed_and_bare_variants() {
        let boxed: ClearableString =
            serde_json::from_value(json!({ "value": "gpt-5" })).expect("boxed string");
        assert_eq!(boxed.as_deref(), Some("gpt-5"));

        let cleared: ClearableString =
            serde_json::from_value(json!({ "value": null })).expect("boxed null");
        assert_eq!(cleared.as_deref(), None);

        let bare: ClearableString = serde_json::from_value(json!("sonnet")).expect("bare string");
        assert_eq!(bare.as_deref(), Some("sonnet"));
    }

    #[test]
    fn append_message_quotes_roundtrips_with_split_message_quotes() {
        let quotes = vec![MessageQuoteInput {
            id: "turn-1".to_string(),
            text: "line one\nline two".to_string(),
            comment: Some("please fix this".to_string()),
        }];
        let (composed, spans) = append_message_quotes("Check this:", Vec::new(), &quotes);
        let spans_val = serde_json::to_value(&spans).expect("serialize spans");
        let (main, restored) = split_message_quotes(&composed, Some(&spans_val));
        assert_eq!(main, "Check this:");
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].id, "turn-1");
        assert_eq!(restored[0].text, "line one\nline two");
        assert_eq!(restored[0].comment, "please fix this");

        let (presented, refs, _) = present_message_text(&composed, Some(&spans_val));
        assert!(presented.contains("line one\nline two"));
        assert_eq!(refs.len(), 1);
    }

    #[test]
    fn quota_checks_enforce_free_limits_and_fail_open_on_paid_or_unknown() {
        let free = BillingEntitlement {
            effective_plan_tier: "free".to_string(),
            checkout_pending: false,
        };
        assert_eq!(check_turn_quota_reason(Some(&free), Some(29)), None);
        assert_eq!(check_turn_quota_reason(Some(&free), Some(30)), None);
        assert_eq!(check_turn_quota_reason(Some(&free), Some(31)), None);
        assert_eq!(
            check_session_quota_reason(Some(&free), Some(200)),
            Some(QuotaReason::FreeSessionLimitReached)
        );
        let pending = BillingEntitlement {
            effective_plan_tier: "plus".to_string(),
            checkout_pending: true,
        };
        assert_eq!(
            check_turn_quota_reason(Some(&pending), Some(0)),
            Some(QuotaReason::WorkspacePaymentRequired)
        );
        assert_eq!(check_turn_quota_reason(None, Some(999)), None);
    }

    #[test]
    fn normalize_and_validate_attachments_strips_optional_nulls_and_rejects_unknown_keys() {
        let blocks = vec![
            json!({
                "type": "image",
                "imageId": "img-1",
                "mimeType": "image/png",
                "sizeBytes": 1024,
                "fileName": null,
                "width": null,
                "height": null,
                "machineId": null,
            }),
            json!({
                "type": "file",
                "fileId": "file-1",
                "fileName": "report.txt",
                "mimeType": "text/plain",
                "sizeBytes": 512,
                "sha256": "deadbeef",
                "textPreview": true,
                "transport": "r2",
                "uploadedAt": 1_700_000_000,
                "machineId": null,
            }),
        ];
        let normalized =
            normalize_and_validate_attachments(Some(&blocks), None, None, None).expect("valid");
        assert_eq!(normalized.len(), 2);
        let img = normalized[0].as_object().expect("img obj");
        for key in ["fileName", "width", "height", "machineId"] {
            assert!(
                !img.contains_key(key),
                "image null key {key} must be stripped"
            );
        }
        let file = normalized[1].as_object().expect("file obj");
        assert!(!file.contains_key("machineId"));
        assert_eq!(file.get("fileName"), Some(&json!("report.txt")));

        let bad_image = vec![json!({
            "type": "image",
            "imageId": "img-2",
            "mimeType": "image/png",
            "sizeBytes": 64,
            "unknownExtraKey": true,
        })];
        assert_eq!(
            normalize_and_validate_attachments(Some(&bad_image), None, None, None),
            Err("invalid_attachment")
        );

        let bad_file = vec![json!({
            "type": "file",
            "fileId": "file-2",
            "fileName": "a.txt",
            "mimeType": "text/plain",
            "sizeBytes": 64,
            "unexpected": "x",
        })];
        assert_eq!(
            normalize_and_validate_attachments(Some(&bad_file), None, None, None),
            Err("invalid_attachment")
        );

        // C2-8 / C4-9: 0-byte file accepted, 0-byte image rejected, 1e20 & over-cap rejected,
        // NEL accepted / BOM rejected on IDs, optional null keys stripped.
        let zero_byte_file = vec![json!({
            "type": "file",
            "fileId": "\u{0085}f0",
            "fileName": "empty.txt",
            "mimeType": "text/plain",
            "sizeBytes": 0,
            "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "textPreview": false,
            "transport": "r2",
            "uploadedAt": 1_700_000_000,
            "sourcePath": null,
            "encryption": null,
            "storageSessionId": null,
        })];
        let norm_zero = normalize_and_validate_attachments(Some(&zero_byte_file), None, None, None)
            .expect("0-byte file must be accepted");
        assert!(norm_zero[0].get("sourcePath").is_none());
        assert!(norm_zero[0].get("encryption").is_none());
        assert!(norm_zero[0].get("storageSessionId").is_none());

        // P1-4 Counterexample A: parity with SessionInputBlocksSchema — reject width:0/neg/float,
        // non-allowlisted image MIME, invalid local image/file, missing required file fields,
        // traversal sourcePath, and malformed encryption.
        for rejected_block in [
            json!({ "type": "image", "imageId": "i0", "mimeType": "image/png", "sizeBytes": 0 }),
            json!({ "type": "image", "imageId": "i-big", "mimeType": "image/png", "sizeBytes": 5 * 1024 * 1024 + 1 }),
            json!({ "type": "image", "imageId": "i-w0", "mimeType": "image/png", "sizeBytes": 128, "width": 0, "height": 100 }),
            json!({ "type": "image", "imageId": "i-hneg", "mimeType": "image/png", "sizeBytes": 128, "width": 100, "height": -1 }),
            json!({ "type": "image", "imageId": "i-wflt", "mimeType": "image/png", "sizeBytes": 128, "width": 12.5 }),
            json!({ "type": "image", "imageId": "i-heic", "mimeType": "image/heic", "sizeBytes": 128 }),
            json!({ "type": "image", "imageId": "i-svg", "mimeType": "image/svg+xml", "sizeBytes": 128 }),
            json!({ "type": "image", "imageId": "550e8400-e29b-41d4-a716-446655440000", "mimeType": "image/png", "sizeBytes": 128, "transport": "local" }),
            json!({ "type": "image", "imageId": "not-a-uuid", "localImageId": "not-a-uuid", "machineId": "m-1", "mimeType": "image/png", "sizeBytes": 128, "transport": "local" }),
            json!({ "type": "image", "imageId": "i-enc-bad", "mimeType": "image/png", "sizeBytes": 128, "encryption": { "v": 2 } }),
            json!({ "type": "file", "fileId": "f-missing-fields", "fileName": "a.txt", "mimeType": "text/plain", "sizeBytes": 64 }),
            json!({ "type": "file", "fileId": "f-local-null-mid", "fileName": "a.txt", "mimeType": "text/plain", "sizeBytes": 64, "sha256": "aa", "textPreview": true, "transport": "local", "machineId": null, "uploadedAt": 1 }),
            json!({ "type": "file", "fileId": "f-traversal", "fileName": "a.txt", "mimeType": "text/plain", "sizeBytes": 64, "sha256": "aa", "textPreview": true, "transport": "r2", "sourcePath": "../etc/passwd", "uploadedAt": 1 }),
            json!({ "type": "file", "fileId": "f-enc-bad", "fileName": "a.txt", "mimeType": "text/plain", "sizeBytes": 64, "sha256": "aa", "textPreview": true, "transport": "r2", "uploadedAt": 1, "encryption": { "v": 1, "kind": "image" } }),
            json!({ "type": "file", "fileId": "f-big", "fileName": "a.txt", "mimeType": "text/plain", "sizeBytes": 100 * 1024 * 1024 + 1, "sha256": "aa", "textPreview": false, "transport": "r2", "uploadedAt": 1 }),
            json!({ "type": "file", "fileId": "f-sci", "fileName": "a.txt", "mimeType": "text/plain", "sizeBytes": 1e20, "sha256": "aa", "textPreview": false, "transport": "r2", "uploadedAt": 1 }),
            json!({ "type": "file", "fileId": "f-unsafe", "fileName": "a.txt", "mimeType": "text/plain", "sizeBytes": (1u64 << 53), "sha256": "aa", "textPreview": false, "transport": "r2", "uploadedAt": 1 }),
            json!({ "type": "image", "imageId": "\u{FEFF}", "mimeType": "image/png", "sizeBytes": 10 }),
        ] {
            assert_eq!(
                normalize_and_validate_attachments(
                    Some(std::slice::from_ref(&rejected_block)),
                    None,
                    None,
                    None
                ),
                Err("invalid_attachment"),
                "must reject invalid block: {rejected_block}"
            );
        }

        // Valid local image + valid local file with safe relative sourcePath MUST succeed.
        let valid_locals = vec![
            json!({
                "type": "image",
                "imageId": "550e8400-e29b-41d4-a716-446655440000",
                "localImageId": "550e8400-e29b-41d4-a716-446655440000",
                "machineId": "m-1",
                "transport": "local",
                "mimeType": "image/webp",
                "sizeBytes": 256,
                "width": 640,
                "height": 480
            }),
            json!({
                "type": "file",
                "fileId": "f-local-ok",
                "fileName": "src/main.rs",
                "mimeType": "text/plain",
                "sizeBytes": 100,
                "sha256": "abc123",
                "textPreview": true,
                "sourcePath": "src/main.rs",
                "transport": "local",
                "machineId": "m-1",
                "uploadedAt": 1_700_000_001
            }),
        ];
        assert_eq!(
            normalize_and_validate_attachments(Some(&valid_locals), None, None, None)
                .expect("valid local attachments")
                .len(),
            2
        );

        // C4-10: build_replacement_input strips null optional keys on retained image/file blocks.
        let edit_turn = json!({
            "id": "u-edit",
            "role": "user",
            "items": [
                {
                    "type": "image",
                    "imageId": "img-old",
                    "mimeType": "image/png",
                    "sizeBytes": 128,
                    "fileName": null,
                    "width": null,
                    "height": null,
                    "machineId": null,
                },
                {
                    "type": "file",
                    "fileId": "file-old",
                    "fileName": "old.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 0,
                    "sha256": "abc",
                    "textPreview": false,
                    "transport": "r2",
                    "uploadedAt": 1_700_000_000,
                    "machineId": null,
                    "sourcePath": null,
                }
            ],
            "inputConfig": { "cliType": "builtin", "agentType": "claude-code", "prompt": "old" }
        });
        let cfg = build_replacement_input(
            &edit_turn,
            "new prompt",
            &["original:0".to_string(), "original:1".to_string()],
            &[],
            &[],
        )
        .expect("build_replacement_input");
        let blocks = cfg["inputBlocks"].as_array().unwrap();
        let ret_img = blocks.iter().find(|b| b["type"] == "image").unwrap();
        for k in ["fileName", "width", "height", "machineId"] {
            assert!(
                ret_img.get(k).is_none(),
                "retained image null {k} must be stripped"
            );
        }
        let ret_file = blocks.iter().find(|b| b["type"] == "file").unwrap();
        for k in ["machineId", "sourcePath"] {
            assert!(
                ret_file.get(k).is_none(),
                "retained file null {k} must be stripped"
            );
        }

        // Round-5 P1: check_attachment_limits MUST count retained `local_attachment` blocks by
        // `kind` (`"image"` / `"file"`), matching `SessionInputBlocksSchema:417-420`.
        let local_img = |i: usize| {
            json!({
                "type": "local_attachment",
                "machineId": "m-1",
                "path": format!("/tmp/img-{i}.png"),
                "kind": "image",
                "fileName": format!("img-{i}.png"),
                "mimeType": "image/png",
                "sizeBytes": 128
            })
        };
        let local_file = |i: usize| {
            json!({
                "type": "local_attachment",
                "machineId": "m-1",
                "path": format!("/tmp/doc-{i}.txt"),
                "kind": "file",
                "fileName": format!("doc-{i}.txt"),
                "mimeType": "text/plain",
                "sizeBytes": 64
            })
        };
        let mut mixed_9_imgs: Vec<Value> = (0..5).map(local_img).collect();
        mixed_9_imgs.extend((0..4).map(|i| {
            json!({
                "type": "image",
                "imageId": format!("u-img-{i}"),
                "mimeType": "image/png",
                "sizeBytes": 128
            })
        }));
        assert_eq!(
            check_attachment_limits(&mixed_9_imgs),
            Err("attachment_limit"),
            "5 local_attachment(image) + 4 image = 9 images must exceed 8-image cap"
        );
        mixed_9_imgs.pop();
        assert_eq!(check_attachment_limits(&mixed_9_imgs), Ok(()));

        let mut mixed_9_files: Vec<Value> = (0..5).map(local_file).collect();
        mixed_9_files.extend((0..4).map(|i| {
            json!({
                "type": "file",
                "fileId": format!("u-file-{i}"),
                "fileName": format!("u-{i}.txt"),
                "mimeType": "text/plain",
                "sizeBytes": 64,
                "sha256": "aa",
                "textPreview": true,
                "transport": "r2",
                "uploadedAt": 1
            })
        }));
        assert_eq!(
            check_attachment_limits(&mixed_9_files),
            Err("attachment_limit"),
            "5 local_attachment(file) + 4 file = 9 files must exceed 8-file cap"
        );
        mixed_9_files.pop();
        assert_eq!(check_attachment_limits(&mixed_9_files), Ok(()));
    }

    #[test]
    fn detached_parent_conversation_does_not_trigger_cycle() {
        let make =
            |id: &str, opened_by: Option<&str>, parent_conv: Option<Option<&str>>| -> Session {
                let mut s: Session = serde_json::from_value(json!({
                    "id": id,
                    "cliType": "builtin",
                    "agentType": "claude",
                    "resume": "r",
                    "machineId": "m1",
                    "title": id,
                    "status": "idle",
                    "archived": false,
                    "pinned": false,
                    "projectId": "m1:repo:a",
                    "createdAt": "2026-11-01T00:00:00Z"
                }))
                .expect("session fixture");
                s.opened_by_session_id = opened_by.map(str::to_string);
                s.parent_conversation_id = parent_conv.map(|inner| inner.map(str::to_string));
                s
            };
        // `b` was opened by `a`, then explicitly detached (`Some(None)`).
        // Reparenting `a` under `b` must succeed without a false cycle error.
        let sessions = vec![make("a", None, None), make("b", Some("a"), Some(None))];
        assert_eq!(
            validate_set_parent_conversation("a", Some("b"), &sessions),
            Ok(Some("b".to_string()))
        );
    }
}
