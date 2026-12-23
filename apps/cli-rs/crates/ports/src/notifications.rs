#![forbid(unsafe_code)]

use crate::error::PortResult;
use crate::identity::{SessionId, UserId, WorkspaceId};
use serde::{Deserialize, Serialize};

/// Terminal outcome submitted to `notifications:notifySessionCompleted`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationOutcome {
    Succeeded,
    Failed,
    Unknown,
}

impl NotificationOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Unknown => "unknown",
        }
    }
}

/// Bounded display context attached to cloud push notifications (matching TS
/// `NotificationPresentation` in `packages/shared/src/notifications/presentation.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPresentation {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_request_number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_preview: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnOutcomeNotificationRequest {
    pub workspace_id: WorkspaceId,
    pub workspace_slug: String,
    pub session_id: SessionId,
    pub user_id: UserId,
    pub occurrence_id: String,
    pub outcome: NotificationOutcome,
    pub presentation: Option<NotificationPresentation>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionNotificationRequest {
    pub workspace_id: WorkspaceId,
    pub workspace_slug: String,
    pub session_id: SessionId,
    pub user_id: UserId,
    pub request_id: String,
    pub tool_call_id: String,
    pub request_kind: Option<String>,
    pub session_title: Option<String>,
    pub tool_title: Option<String>,
    pub tool_kind: Option<String>,
    pub presentation: Option<NotificationPresentation>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionResolutionRequest {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub user_id: UserId,
    pub request_id: String,
    pub tool_call_id: String,
}

/// Cloud push notification and permission inbox delivery port.
///
/// Implementations are best-effort and invoked from background tasks so push
/// delivery never delays or fails a session turn.
pub trait CloudNotificationPort: Send + Sync {
    fn notify_session_completed(&self, request: &TurnOutcomeNotificationRequest) -> PortResult<()>;

    fn notify_permission_requested(
        &self,
        request: &PermissionNotificationRequest,
    ) -> PortResult<()>;

    fn record_permission_requested(
        &self,
        request: &PermissionNotificationRequest,
    ) -> PortResult<()>;

    fn resolve_permission_requested(&self, request: &PermissionResolutionRequest)
    -> PortResult<()>;
}
