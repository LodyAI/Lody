#![forbid(unsafe_code)]

use crate::error::{PortError, PortResult};
use crate::identity::{SessionId, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Advertised ACP goal extension capability (`ai.lody/goal` / `_meta.lody.goal`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpGoalCapability {
    pub version: u32,
    #[serde(default)]
    pub actions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control_actions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_actions: Option<Vec<String>>,
}

/// Goal action carried through prompt `_meta.lody.goalControl` or `/goal` fallback.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpGoalPromptControl {
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub objective: Option<String>,
}

/// Goal snapshot reported by ACP via `session_info_update._meta.lody.goal` or `_lody/session/goal`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpGoalSnapshot {
    pub objective: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_budget: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_used: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_used_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at_epoch_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at_epoch_seconds: Option<u64>,
}

/// Decoded goal update from an inbound ACP `session_info_update`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AcpGoalUpdate {
    Updated {
        thread_id: String,
        snapshot: AcpGoalSnapshot,
    },
    Cleared {
        thread_id: String,
    },
}

/// Response from out-of-band `_lody/session/goal` control request.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpGoalControlResult {
    #[serde(default)]
    pub goal: Option<AcpGoalSnapshot>,
}

/// Request payload for `session/generate-title` Machine RPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionGenerateTitleRequest {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub requested_by_user_id: String,
}

/// Error codes matching `SessionGenerateTitleErrorCodeSchema`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SessionGenerateTitleErrorCode {
    MachineAccessDenied,
    SessionNotFound,
    SessionArchived,
    EmptyHistory,
    ProviderUnavailable,
    GenerationFailed,
    Timeout,
    Cancelled,
    Unsupported,
    InternalError,
}

impl SessionGenerateTitleErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MachineAccessDenied => "MACHINE_ACCESS_DENIED",
            Self::SessionNotFound => "SESSION_NOT_FOUND",
            Self::SessionArchived => "SESSION_ARCHIVED",
            Self::EmptyHistory => "EMPTY_HISTORY",
            Self::ProviderUnavailable => "PROVIDER_UNAVAILABLE",
            Self::GenerationFailed => "GENERATION_FAILED",
            Self::Timeout => "TIMEOUT",
            Self::Cancelled => "CANCELLED",
            Self::Unsupported => "UNSUPPORTED",
            Self::InternalError => "INTERNAL_ERROR",
        }
    }
}

/// Outcome of `session/generate-title`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SessionGenerateTitleOutcome {
    Ok {
        session_id: String,
        title: String,
    },
    Err {
        session_id: String,
        code: SessionGenerateTitleErrorCode,
        message: String,
    },
}

impl SessionGenerateTitleOutcome {
    pub fn ok(session_id: impl Into<String>, title: impl Into<String>) -> Self {
        Self::Ok {
            session_id: session_id.into(),
            title: title.into(),
        }
    }

    pub fn err(
        session_id: impl Into<String>,
        code: SessionGenerateTitleErrorCode,
        message: impl Into<String>,
    ) -> Self {
        Self::Err {
            session_id: session_id.into(),
            code,
            message: message.into(),
        }
    }

    /// Serializes to the canonical `session/generate-title_response` wire envelope.
    pub fn to_wire_json(&self) -> Value {
        match self {
            Self::Ok { session_id, title } => json!({
                "type": "session/generate-title_response",
                "sessionId": session_id,
                "success": true,
                "title": title,
            }),
            Self::Err {
                session_id,
                code,
                message,
            } => json!({
                "type": "session/generate-title_response",
                "sessionId": session_id,
                "success": false,
                "error": {
                    "code": code.as_str(),
                    "message": message,
                },
            }),
        }
    }
}

/// Request payload for `session/goal` Machine RPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionGoalRequest {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub objective: Option<String>,
    pub user_id: String,
}

/// Disposition values matching `SessionGoalResponseSchema`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionGoalDisposition {
    Applied,
    TurnStarted,
    Queued,
    Unsupported,
    Error,
}

impl SessionGoalDisposition {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Applied => "applied",
            Self::TurnStarted => "turn_started",
            Self::Queued => "queued",
            Self::Unsupported => "unsupported",
            Self::Error => "error",
        }
    }
}

/// Outcome of `session/goal`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionGoalOutcome {
    pub session_id: String,
    pub action: String,
    pub accepted: bool,
    pub disposition: SessionGoalDisposition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl SessionGoalOutcome {
    pub fn with_disposition(
        session_id: impl Into<String>,
        action: impl Into<String>,
        disposition: SessionGoalDisposition,
        error: Option<String>,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            action: action.into(),
            accepted: matches!(
                disposition,
                SessionGoalDisposition::Applied
                    | SessionGoalDisposition::TurnStarted
                    | SessionGoalDisposition::Queued
            ),
            disposition,
            error,
        }
    }

    /// Serializes to the canonical `session/goal_response` wire envelope.
    pub fn to_wire_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert(
            "type".to_string(),
            Value::String("session/goal_response".to_string()),
        );
        obj.insert(
            "sessionId".to_string(),
            Value::String(self.session_id.clone()),
        );
        obj.insert("action".to_string(), Value::String(self.action.clone()));
        obj.insert("accepted".to_string(), Value::Bool(self.accepted));
        obj.insert(
            "disposition".to_string(),
            Value::String(self.disposition.as_str().to_string()),
        );
        if let Some(err) = &self.error {
            obj.insert("error".to_string(), Value::String(err.clone()));
        }
        Value::Object(obj)
    }
}

/// Port for on-demand session title regeneration and thread goal control RPCs.
pub trait SessionTitleGoalPort: Send + Sync {
    fn generate_session_title(
        &self,
        request: SessionGenerateTitleRequest,
    ) -> PortResult<SessionGenerateTitleOutcome> {
        Ok(SessionGenerateTitleOutcome::err(
            request.session_id.0,
            SessionGenerateTitleErrorCode::Unsupported,
            "Session title generation is unavailable.",
        ))
    }

    fn control_session_goal(&self, request: SessionGoalRequest) -> PortResult<SessionGoalOutcome> {
        drop(request.user_id);
        Ok(SessionGoalOutcome::with_disposition(
            request.session_id.0,
            request.action,
            SessionGoalDisposition::Unsupported,
            Some(PortError::capability_unavailable("sessionGoal").message),
        ))
    }
}
