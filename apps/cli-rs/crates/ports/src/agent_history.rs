//! Conversations an agent keeps in its own store, read through its ACP adapter.

use crate::execution::AcpProtocolVersion;
use serde_json::Value;

/// One entry of the agent's own conversation list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentHistorySession {
    pub session_id: String,
    pub title: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct AgentHistoryListQuery {
    /// Stop after this many conversations; `None` reads every page.
    pub max_sessions: Option<usize>,
    /// Kept even when they are past `max_sessions`.
    pub required_session_ids: Vec<String>,
}

/// The raw updates an agent sends when it replays one stored conversation.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentHistoryReplay {
    pub protocol_version: AcpProtocolVersion,
    /// `session/update` params in arrival order.
    pub updates: Vec<Value>,
    /// Options of the reopened conversation; `None` when the agent replays without opening it.
    pub config_options: Option<Vec<Value>>,
}
