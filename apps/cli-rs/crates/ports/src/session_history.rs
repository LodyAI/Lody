#![forbid(unsafe_code)]

use crate::error::PortResult;
use crate::identity::{SessionId, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLiveActivity {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_output_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_action: Option<String>,
    pub queued_inputs: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLiveStatus {
    pub state: String,
    pub observed_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<SessionLiveActivity>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryReadResult {
    pub result: Value,
    pub history_revision: u64,
    pub history_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_change: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_turns: Option<Vec<Value>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryWriteResult {
    pub operation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    pub history_revision: u64,
    pub history_count: usize,
    pub history_change: Value,
}

pub type SessionHistorySubscriptionSink = Arc<dyn Fn(Value) + Send + Sync>;

pub trait SessionHistoryRpcPort: Send + Sync {
    fn read_history(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        query: &Value,
    ) -> PortResult<SessionHistoryReadResult>;

    fn write_history(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        operation: &str,
        payload: &Value,
    ) -> PortResult<SessionHistoryWriteResult>;

    fn open_subscription(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        subscription_id: &str,
        sink: SessionHistorySubscriptionSink,
    ) -> PortResult<()>;

    fn close_subscription(&self, session_id: &SessionId, subscription_id: &str)
    -> PortResult<bool>;

    /// Unregister `subscription_id` only if its registered sink matches `sink`.
    /// Prevents a dropped older stream from evicting a newer re-opened subscription
    /// with the same ID, and skips emitting a `closed` frame when the receiver is gone.
    fn unregister_subscription_if_sink_matches(
        &self,
        session_id: &SessionId,
        subscription_id: &str,
        _sink: &SessionHistorySubscriptionSink,
    ) -> PortResult<bool> {
        self.close_subscription(session_id, subscription_id)
    }

    /// Number of currently active subscriptions registered on this port.
    fn active_subscription_count(&self) -> usize {
        0
    }

    /// Opaque instance generation scoped to checkpoint strings (`gen:<id>:rev:<n>`).
    fn checkpoint_generation(&self) -> Option<&str> {
        None
    }
}
