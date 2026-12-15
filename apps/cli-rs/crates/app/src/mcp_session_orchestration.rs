use crate::mcp_session_read::McpStructuredError;
use lody_ports::{SessionId, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCreateRequest {
    pub workspace_id: WorkspaceId,
    pub invoking_session_id: SessionId,
    pub operation_id: Option<String>,
    pub prompt: Option<String>,
    pub resume: Option<bool>,
    pub standalone: Option<bool>,
    pub parent_conversation_id: Option<Value>,
    pub use_current_session_as_parent: Option<bool>,
    pub work_context: Option<Value>,
    pub agent_config_id: Option<String>,
    pub agent_role_id: Option<String>,
    pub agent_role_machine_id: Option<String>,
    pub title: Option<String>,
    pub machine_id: Option<String>,
    pub delivery_mode: Option<String>,
    pub mode_id: Option<String>,
    pub model_id: Option<String>,
    pub config_option_values: Option<BTreeMap<String, Value>>,
    pub mcp_server_ids: Option<Vec<String>>,
    pub deadline_seconds: Option<Value>,
    pub attachments: Option<Value>,
    pub items: Option<Value>,
    pub defaults: Option<Value>,
    pub wait: Option<bool>,
    pub session_id: Option<String>,
    pub adapter_id: Option<String>,
    #[serde(default, skip_deserializing)]
    pub source_turn_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpChatRequest {
    pub workspace_id: WorkspaceId,
    pub invoking_session_id: SessionId,
    pub session_id: String,
    pub operation_id: Option<String>,
    pub prompt: String,
    pub delivery_mode: Option<String>,
    pub steer_active_turn: Option<bool>,
    pub quotes: Option<Value>,
    pub mode_id: Option<String>,
    pub model_id: Option<String>,
    pub config_option_values: Option<BTreeMap<String, Value>>,
    pub mcp_server_ids: Option<Vec<String>>,
    pub deadline_seconds: Option<Value>,
    pub attachments: Option<Value>,
    pub items: Option<Value>,
    pub defaults: Option<Value>,
    pub wait: Option<bool>,
    #[serde(default, skip_deserializing)]
    pub source_turn_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOperationGetRequest {
    pub workspace_id: WorkspaceId,
    pub invoking_session_id: SessionId,
    pub operation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOperationListRequest {
    pub workspace_id: WorkspaceId,
    pub invoking_session_id: SessionId,
    pub state: Option<String>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
    #[serde(default)]
    pub batch_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum McpOrchestrationOutcome {
    Json { payload: Value },
    Error { error: McpStructuredError },
}
