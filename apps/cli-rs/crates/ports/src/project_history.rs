//! `local-project/sync-history`, `import-history` and `resolve-history-conflict`.

use crate::{LocalProjectId, PortResult, UserId, WorkspaceId};
use serde::Deserialize;
use serde_json::Value;

/// The agent, and optionally the exact configured Provider, whose conversations are imported.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectHistoryProvider {
    pub cli_type: String,
    pub agent_type: String,
    pub agent_config_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum ProjectHistoryAction {
    #[serde(rename = "local-project/sync-history")]
    List,
    #[serde(rename = "local-project/import-history")]
    Import { acp_session_ids: Vec<String> },
    #[serde(rename = "local-project/resolve-history-conflict")]
    ResolveConflict {
        session_id: String,
        acp_session_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectHistoryRequest {
    pub local_project_id: LocalProjectId,
    pub provider: ProjectHistoryProvider,
    #[serde(flatten)]
    pub action: ProjectHistoryAction,
}

/// Lists and imports the conversations an agent holds for a local project.
pub trait ProjectHistoryPort: Send + Sync {
    /// Blocks while the agent runs. Imported sessions belong to `user_id`.
    fn run(
        &self,
        workspace_id: &WorkspaceId,
        user_id: &UserId,
        request: &ProjectHistoryRequest,
    ) -> PortResult<Value>;
}
