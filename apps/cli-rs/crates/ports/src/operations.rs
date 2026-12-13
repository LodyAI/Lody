use crate::identity::{SessionId, UserId, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const CHAIN_DEPTH_MAX: u32 = 16;
pub const CHAIN_DEPTH_WARN_THRESHOLD: u32 = 8;
pub const OPERATION_DEFAULT_DEADLINE_MS: i64 = 12 * 60 * 60 * 1000;
pub const OPERATION_MIN_DEADLINE_MS: i64 = 60 * 1000;
pub const OPERATION_MAX_DEADLINE_MS: i64 = 7 * 24 * 60 * 60 * 1000;

fn is_false(v: &bool) -> bool {
    !*v
}

pub fn format_iso_millis(ms: i64) -> String {
    let clamped = ms.max(0);
    let total_secs = clamped / 1000;
    let millis = clamped % 1000;
    let days = total_secs / 86_400;
    let day_secs = total_secs % 86_400;
    let hour = day_secs / 3600;
    let minute = (day_secs % 3600) / 60;
    let second = day_secs % 60;
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationKind {
    SessionCreate,
    SessionChat,
}

impl OperationKind {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::SessionCreate => "session_create",
            Self::SessionChat => "session_chat",
        }
    }

    pub fn from_wire_str(raw: &str) -> Option<Self> {
        match raw {
            "session_create" => Some(Self::SessionCreate),
            "session_chat" => Some(Self::SessionChat),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationState {
    Active,
    Finished,
}

impl OperationState {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Finished => "finished",
        }
    }

    pub fn from_wire_str(raw: &str) -> Option<Self> {
        match raw {
            "active" => Some(Self::Active),
            "finished" => Some(Self::Finished),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationItemStatus {
    Accepted,
    Succeeded,
    Failed,
    Cancelled,
    TimedOut,
}

impl OperationItemStatus {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::Accepted => "accepted",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::TimedOut => "timed_out",
        }
    }

    pub fn from_wire_str(raw: &str) -> Option<Self> {
        match raw {
            "accepted" => Some(Self::Accepted),
            "succeeded" => Some(Self::Succeeded),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            "timed_out" => Some(Self::TimedOut),
            _ => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        !matches!(self, Self::Accepted)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationItemError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationItemRecord {
    pub index: u32,
    pub key: String,
    pub status: OperationItemStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<OperationItemError>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub standalone: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub input_durable: bool,
}

impl OperationItemRecord {
    /// Formats this item for TS `LodyOperationSnapshot` (`active.items[]` and `completion.value.items[]`).
    pub fn to_public_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        let mut target = serde_json::Map::new();
        if let Some(sid) = &self.target_session_id {
            target.insert("sessionId".to_string(), json!(sid));
        }
        if let Some(uid) = &self.user_turn_id {
            target.insert("userTurnId".to_string(), json!(uid));
        }
        let has_target = !target.is_empty();

        match self.status {
            OperationItemStatus::Accepted => {
                obj.insert("status".to_string(), json!("active"));
                if has_target {
                    obj.insert("target".to_string(), Value::Object(target));
                }
                obj.insert("inputDurable".to_string(), json!(self.input_durable));
            }
            OperationItemStatus::Succeeded => {
                obj.insert("status".to_string(), json!("succeeded"));
                if has_target {
                    obj.insert("target".to_string(), Value::Object(target));
                }
                if self.standalone {
                    obj.insert("standalone".to_string(), json!(true));
                } else {
                    if let Some(aid) = &self.assistant_turn_id {
                        obj.insert("assistantTurnId".to_string(), json!(aid));
                    }
                    if let Some(text) = &self.output_text {
                        obj.insert("output".to_string(), json!({ "text": text }));
                    }
                }
            }
            OperationItemStatus::Failed => {
                obj.insert("status".to_string(), json!("failed"));
                if has_target {
                    obj.insert("target".to_string(), Value::Object(target));
                }
                let err = self.error.as_ref().map_or_else(
                    || OperationItemError {
                        code: "OPERATION_FAILED".to_string(),
                        message: "Operation item failed".to_string(),
                        retryable: false,
                    },
                    Clone::clone,
                );
                obj.insert("error".to_string(), json!(err));
            }
            OperationItemStatus::TimedOut => {
                obj.insert("status".to_string(), json!("failed"));
                if has_target {
                    obj.insert("target".to_string(), Value::Object(target));
                }
                let message = self
                    .error
                    .as_ref()
                    .map(|e| e.message.as_str())
                    .filter(|m| !m.trim().is_empty())
                    .unwrap_or(
                        "Target Turn was not terminal when the Operation deadline was enforced.",
                    );
                obj.insert(
                    "error".to_string(),
                    json!({
                        "code": "TARGET_TIMEOUT",
                        "message": message,
                        "retryable": false,
                    }),
                );
            }
            OperationItemStatus::Cancelled => {
                obj.insert("status".to_string(), json!("cancelled"));
                if has_target {
                    obj.insert("target".to_string(), Value::Object(target));
                }
            }
        }
        Value::Object(obj)
    }
}

pub fn build_operation_completion_value(items: &[OperationItemRecord]) -> Value {
    let public_items: Vec<Value> = items
        .iter()
        .map(OperationItemRecord::to_public_json)
        .collect();
    json!({
        "type": "result",
        "value": {
            "items": public_items
        }
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredOperationRecord {
    pub workspace_id: String,
    pub owner_machine_id: String,
    pub requester_session_id: String,
    pub requester_user_id: String,
    pub operation_id: String,
    pub kind: OperationKind,
    pub fingerprint: String,
    pub canonical_command_json: String,
    pub frozen_config_json: String,
    pub initiator_chain_depth: u32,
    pub created_at: String,
    pub deadline_at: String,
    pub state: OperationState,
    pub items: Vec<OperationItemRecord>,
    pub completion_json: Option<String>,
    pub finished_at: Option<String>,
}

impl StoredOperationRecord {
    pub fn to_snapshot_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert("id".to_string(), json!(self.operation_id));
        obj.insert("kind".to_string(), json!(self.kind.as_wire_str()));
        obj.insert("state".to_string(), json!(self.state.as_wire_str()));
        obj.insert("createdAt".to_string(), json!(self.created_at));
        obj.insert("deadlineAt".to_string(), json!(self.deadline_at));
        match self.state {
            OperationState::Active => {
                let items: Vec<Value> = self
                    .items
                    .iter()
                    .map(OperationItemRecord::to_public_json)
                    .collect();
                obj.insert("items".to_string(), Value::Array(items));
            }
            OperationState::Finished => {
                let finished_at = self
                    .finished_at
                    .as_deref()
                    .unwrap_or(self.deadline_at.as_str());
                obj.insert("finishedAt".to_string(), json!(finished_at));
                let completion = self
                    .completion_json
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                    .unwrap_or_else(|| build_operation_completion_value(&self.items));
                obj.insert("completion".to_string(), completion);
            }
        }
        if self.initiator_chain_depth >= CHAIN_DEPTH_WARN_THRESHOLD {
            let remaining = CHAIN_DEPTH_MAX.saturating_sub(self.initiator_chain_depth);
            obj.insert(
                "chainBudget".to_string(),
                json!({
                    "depth": self.initiator_chain_depth,
                    "max": CHAIN_DEPTH_MAX,
                    "remaining": remaining,
                }),
            );
        }
        Value::Object(obj)
    }
}

pub fn extract_frozen_source_turn_id(frozen_config_json: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(frozen_config_json).ok()?;
    parsed
        .get("sourceTurnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

pub fn operation_retry_identity_matches(
    existing: &StoredOperationRecord,
    workspace_id: &str,
    kind: OperationKind,
    fingerprint: &str,
    requester_user_id: &str,
    source_turn_id: Option<&str>,
) -> bool {
    let normalized_source = source_turn_id.map(str::trim).filter(|s| !s.is_empty());
    existing.workspace_id == workspace_id
        && existing.kind == kind
        && existing.fingerprint == fingerprint
        && existing.requester_user_id == requester_user_id
        && extract_frozen_source_turn_id(&existing.frozen_config_json).as_deref()
            == normalized_source
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcceptOperationRequest {
    pub workspace_id: WorkspaceId,
    pub owner_machine_id: String,
    pub requester_session_id: SessionId,
    pub requester_user_id: UserId,
    pub operation_id: String,
    pub kind: OperationKind,
    pub fingerprint: String,
    pub canonical_command_json: String,
    pub frozen_config_json: String,
    pub initiator_chain_depth: u32,
    pub created_at_ms: i64,
    pub deadline_at_ms: i64,
    pub initial_items: Vec<OperationItemRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcceptOperationOutcome {
    Created(StoredOperationRecord),
    MatchedExisting(StoredOperationRecord),
    ReusedConflict,
    Retired,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettledOperationNotice {
    pub workspace_id: String,
    pub requester_session_id: String,
    pub requester_user_id: String,
    pub operation_id: String,
    pub initiator_chain_depth: u32,
    pub standalone: bool,
    pub status: OperationItemStatus,
}
