//! Versioned JSON command/reply passthrough for long-tail management operations
//! (iOS `runtimeCalls` / Android `CloudRuntime` outside the high-frequency typed stream).

use crate::types::MobileClientError;
use lody_client::{ClientCommand, ClientReply};
use lody_ports::WorkspaceId;
use serde::{Deserialize, Serialize};

/// Current version of the `execute_json` command/reply envelope.
pub const MOBILE_JSON_SCHEMA_VERSION: u32 = 1;

/// Versioned request envelope passed into [`crate::MobileLodyClient::execute_json`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileJsonCommandEnvelope {
    #[serde(alias = "schema_version")]
    pub schema_version: u32,
    pub command: ClientCommand,
}

/// Versioned reply envelope returned from [`crate::MobileLodyClient::execute_json`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileJsonReplyEnvelope {
    pub schema_version: u32,
    pub reply: ClientReply,
}

/// Parses and validates a versioned command JSON string into a [`ClientCommand`].
pub(crate) fn parse_command_envelope(
    command_json: &str,
) -> Result<ClientCommand, MobileClientError> {
    if command_json.trim().is_empty() {
        return Err(MobileClientError::invalid_input(
            "command_json must not be empty",
        ));
    }
    let envelope: MobileJsonCommandEnvelope = serde_json::from_str(command_json)?;
    if envelope.schema_version != MOBILE_JSON_SCHEMA_VERSION {
        return Err(MobileClientError::invalid_input(format!(
            "unsupported command schemaVersion {}, expected {MOBILE_JSON_SCHEMA_VERSION}",
            envelope.schema_version
        )));
    }
    Ok(envelope.command)
}

/// Serializes a [`ClientReply`] inside a versioned [`MobileJsonReplyEnvelope`].
pub(crate) fn encode_reply_envelope(reply: ClientReply) -> Result<String, MobileClientError> {
    let envelope = MobileJsonReplyEnvelope {
        schema_version: MOBILE_JSON_SCHEMA_VERSION,
        reply,
    };
    serde_json::to_string(&envelope).map_err(Into::into)
}

/// Extracts the target [`WorkspaceId`] when a [`ClientCommand`] is workspace-scoped.
pub(crate) fn command_workspace_id(command: &ClientCommand) -> Option<&WorkspaceId> {
    match command {
        ClientCommand::Workspace { workspace_id, .. }
        | ClientCommand::Machine { workspace_id, .. } => workspace_id.as_ref(),
        ClientCommand::Session { workspace_id, .. }
        | ClientCommand::History { workspace_id, .. }
        | ClientCommand::Project { workspace_id, .. }
        | ClientCommand::Schedule { workspace_id, .. }
        | ClientCommand::Automation { workspace_id, .. }
        | ClientCommand::E2ee { workspace_id, .. } => Some(workspace_id),
        ClientCommand::Auth { .. } | ClientCommand::Extended { .. } => None,
    }
}
