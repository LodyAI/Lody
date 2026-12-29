use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_MCP_SESSION_LIST_LIMIT: usize = 20;
pub const MAX_MCP_SESSION_LIST_LIMIT: usize = 100;
pub const MAX_MCP_STATUS_BATCH_SIZE: usize = 50;
pub const DEFAULT_MCP_SESSION_HISTORY_LIMIT: usize = 10;
pub const MAX_MCP_SESSION_HISTORY_LIMIT: usize = 50;
pub const DEFAULT_MCP_SESSION_HISTORY_TOKENS: usize = 8_000;
pub const MAX_MCP_SESSION_HISTORY_TOKENS: usize = 32_000;
pub const MAX_MCP_SESSION_HISTORY_BYTES: usize = 128 * 1024;
pub const MAX_MCP_SESSION_HISTORY_CHARS: usize = 100_000;

/// Structured MCP error payload aligned with the TypeScript `LodyError` contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStructuredError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

impl McpStructuredError {
    pub fn new(code: impl Into<String>, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retryable,
        }
    }
}

/// Envelope returned by MCP tools when a domain or validation error occurs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpErrorEnvelope {
    pub ok: bool,
    pub error: McpStructuredError,
}

impl McpErrorEnvelope {
    pub fn from_error(error: McpStructuredError) -> Self {
        Self { ok: false, error }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpSessionArchiveScope {
    Active,
    Archived,
    Any,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum McpExecutionContextFilter {
    Chat,
    Github {
        repo: String,
    },
    Local {
        #[serde(rename = "projectId")]
        project_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpPullRequestFilter {
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub number: Option<u64>,
    #[serde(default)]
    pub exists: Option<bool>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub draft: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpSessionListQuery {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    #[serde(default)]
    pub agent_config_id: Option<String>,
    #[serde(default)]
    pub agent_role_id: Option<String>,
    #[serde(default)]
    pub archive: Option<McpSessionArchiveScope>,
    #[serde(default)]
    pub created_by: Option<String>,
    #[serde(default)]
    pub opened_by: Option<String>,
    #[serde(default)]
    pub parent_conversation: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub execution_state: Option<String>,
    #[serde(default)]
    pub execution_context: Option<McpExecutionContextFilter>,
    #[serde(default)]
    pub pull_request: Option<McpPullRequestFilter>,
    #[serde(default)]
    pub updated_after: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpSessionHistoryQuery {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub direction: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub since: Option<String>,
    #[serde(default)]
    pub max_chars: Option<usize>,
    #[serde(default)]
    pub max_tokens: Option<usize>,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub offset: Option<usize>,
    #[serde(default)]
    pub verbose: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSessionStatusItem {
    pub session_id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<McpStructuredError>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSessionStatusesPayload {
    pub items: Vec<McpSessionStatusItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum McpSessionReadOutcome {
    Json { payload: Value },
    Text { text: String },
    Error { error: McpStructuredError },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum McpSessionCancelOutcome {
    Json { payload: Value },
    Error { error: McpStructuredError },
}
