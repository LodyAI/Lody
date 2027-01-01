//! Session queue protocol v1. The client names the revision it saw, never a list position.
use crate::{LoroPendingUserTurn, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A selection made from matching history and a host activation. This value
/// travels only inside the daemon and is never written as a history status.
pub const OWNED_INPUT_READY: &str = "owned_input_ready";

/// A paused resend has its own history ID but uses the original queue head.
pub fn source_input_id(id: &str) -> &str {
    id.strip_prefix("queue-resend:").unwrap_or(id)
}

pub fn destination_id(input: &str, paused: bool) -> String {
    if paused {
        format!("queue-resend:{input}")
    } else {
        input.to_owned()
    }
}

pub fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b":._-".contains(&c))
}

/// Meta can precede the claim and history. Reserve both IDs of a paused
/// input without granting permission to execute or settle either one.
pub fn has_owned_input_marker(fields: &serde_json::Map<String, Value>, id: &str) -> bool {
    let source = source_input_id(id);
    [
        fields.get("processingOwnedInputId"),
        fields.get("queueActivation").and_then(|a| a.get("inputId")),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .any(|marker| source_input_id(marker) == source)
}

/// Authority and time come from the daemon. They are never taken from a message body.
pub struct QueueContext<'a> {
    pub workspace_id: &'a WorkspaceId,
    pub session_id: &'a str,
    pub machine_id: &'a str,
    pub user_id: &'a str,
    pub now_ms: u64,
    pub timestamp: &'a str,
}

/// Original input, ordered blocks and the resolved prompt/config travel as one value.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueueBody {
    pub task: String,
    pub acp_session_config: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueueRequest {
    pub session_id: String,
    pub machine_id: String,
    pub user_id: String,
    pub operation_id: String,
    pub command: QueueCommand,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum QueueCommand {
    /// Store a direct send. A target always means Steer, even if it has ended.
    Dispatch {
        input_id: String,
        body: QueueBody,
        history_backend: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_turn_id: Option<String>,
    },
    Enqueue {
        input_id: String,
        body: QueueBody,
    },
    /// Close a lost enqueue attempt if the owner has not accepted it.
    ResolveEnqueue {
        input_id: String,
    },
    Lock {
        revision_id: String,
        lease_id: String,
    },
    Unlock {
        revision_id: String,
        lease_id: String,
    },
    Save {
        revision_id: String,
        lease_id: String,
        body: QueueBody,
    },
    Remove {
        revision_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lease_id: Option<String>,
    },
    Reorder {
        expected: Vec<String>,
        ordered: Vec<String>,
    },
    Send {
        revision_id: String,
    },
    Steer {
        revision_id: String,
        expected_turn_id: String,
    },
    Interrupt {
        revision_id: String,
        expected_turn_id: String,
    },
}

/// Recovery steps are not client commands. Only a fresh submission fence returns a Steer.
pub enum QueueStep<'a> {
    /// Check a lost storage receipt without joining an in-flight provider call.
    Inspect {
        request: &'a QueueRequest,
    },
    /// Check the reserved identity before a legacy RPC or startup recovery.
    Lookup {
        input_id: &'a str,
    },
    Decide {
        request: &'a QueueRequest,
        /// The caller observed the selected assistant on the active execution.
        interrupt_target_matches: bool,
    },
    Advance {
        automatic: bool,
    },
    /// Only the idle serialized drain may close an abandoned submission.
    Recover,
    /// Must commit before a versioned ordinary input crosses the executor boundary.
    Submit {
        turn: &'a LoroPendingUserTurn,
        execution_id: &'a str,
    },
    /// Associate the original Steer request with the provider generation under test.
    BindSteer {
        operation_id: &'a str,
        execution_id: &'a str,
        generation: u64,
    },
    /// Check the still-active, exact binding immediately before the provider call.
    /// This read cannot authorize retrying a previous call.
    VerifySubmission {
        input_id: &'a str,
        execution_id: &'a str,
        generation: Option<u64>,
    },
    Settle {
        operation_id: &'a str,
        attempt: Option<(&'a str, u64)>,
        verdict: DeliveryVerdict,
    },
    /// Settle every input absorbed by the same execution, including earlier Steers.
    Finish {
        execution_id: &'a str,
        status: &'a str,
    },
    /// The first cancellation decides how a proven undelivered Steer is handled.
    Cancel {
        target: &'a str,
        preserve: bool,
    },
    Pause,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueueReceipt {
    pub operation_id: String,
    pub action: String,
    pub state: String,
    pub fingerprint: String,
    /// The owner's exact stored revision, independent of lease and delivery state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision_id: Option<String>,
    /// Save returns the resulting revision and names the edit it replaced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_revision_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<InputDelivery>,
}

impl QueueReceipt {
    pub fn is_steer(&self) -> bool {
        self.action == "steer" || (self.action == "dispatch" && self.expected_turn_id.is_some())
    }
}

/// Only a definitive negative can authorize an ordinary activation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryVerdict {
    Applied,
    NotApplied,
    Unknown,
    Preserve,
}

/// An activation is stored separately from its external submission and result.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryPhase {
    Ready,
    Submitting,
    Steering,
    Applied,
    Unknown,
    Preserved,
}

/// The assistant ID uniquely names a run. Provider generations are slot-local
/// and are never used on their own to identify an execution after restart.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputDelivery {
    pub phase: DeliveryPhase,
    pub history_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
}

#[derive(Default)]
pub struct QueueProgress {
    pub receipt: Option<QueueReceipt>,
    /// Present exactly once, after handoff to the original target has been fenced.
    pub steer: Option<LoroPendingUserTurn>,
    /// The host may need to check again when the current editor's lease expires.
    pub lease_remaining_ms: Option<u64>,
    /// The bound turn was stopped before the call. The existing cancellation
    /// policy still decides whether an unsent Steer may become a follow-up.
    pub submission_canceled: bool,
    pub changed: bool,
}
