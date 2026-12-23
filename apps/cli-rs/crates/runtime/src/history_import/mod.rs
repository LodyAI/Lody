//! Imports conversations a user already had with Claude Code, Codex or another agent.
//!
//! The agent lists and replays its own conversations; nothing here reads its files. Turns, ids
//! and hashes equal those of the TypeScript importer (`local-project-history-sync-service.ts`),
//! so a project imported by one engine is recognised by the other. Both are tested against the
//! recordings in `tests/fixtures/history_import`.

mod convert;
mod hash;
mod js_text;
mod plan;
pub(crate) mod service;
mod tasks;
mod tools;
mod wire;
mod wire_v2;

use crate::mcp_catalog_helpers::is_sensitive_acp_config_option_id;
use chrono::{DateTime, SecondsFormat, Utc};
use lody_ports::{
    AcpLauncherPort, AcpProtocolVersion, AcpSpawnSpec, AgentHistoryListQuery, AgentHistoryReplay,
    AgentHistorySession, PortError,
};
use serde_json::{Map, Value, json};
use std::path::Path;

pub use hash::HASH_VERSION;

/// Conversations read per project path from Codex, whose list is not limited to one project.
const MAX_CODEX_SESSIONS: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryProvider {
    pub cli_type: String,
    pub agent_type: String,
}

impl HistoryProvider {
    #[must_use]
    pub fn key(&self) -> String {
        format!("{}:{}", self.cli_type, self.agent_type)
    }
}

/// One conversation as Lody history turns.
#[derive(Debug, Clone, PartialEq)]
pub struct ImportedReplay {
    pub turns: Vec<Value>,
    /// One per turn; a later import compares them to find what changed.
    pub turn_hashes: Vec<String>,
    pub replay_digest: String,
    /// Some update left nothing in `turns`, such as an image in a prompt.
    pub incomplete: bool,
    /// Model, mode and options the conversation used, when the agent reopened it.
    pub runtime_config: Option<Value>,
}

#[must_use]
pub fn materialize_replay(
    replay: &AgentHistoryReplay,
    provider: &HistoryProvider,
    acp_session_id: &str,
    user_id: &str,
    now: DateTime<Utc>,
) -> ImportedReplay {
    let updates = match replay.protocol_version {
        AcpProtocolVersion::V1 => replay.updates.iter().filter_map(wire::read_v1).collect(),
        AcpProtocolVersion::V2 => {
            let mut reader = wire_v2::V2Reader::default();
            replay
                .updates
                .iter()
                .flat_map(|params| reader.read(params))
                .collect()
        }
    };
    let id_prefix = format!("{}:{acp_session_id}", provider.key());
    let (mut turns, incomplete) = convert::convert(
        updates,
        &convert::Conversion {
            cli_type: &provider.cli_type,
            agent_type: &provider.agent_type,
            user_id,
            now_iso: &now.to_rfc3339_opts(SecondsFormat::Millis, true),
            now_ms: now.timestamp_millis(),
            temporary_id: &format!("{id_prefix}:tmp:"),
        },
    );
    let turn_hashes: Vec<String> = turns.iter().map(hash::turn_hash).collect();
    for (index, (turn, hash)) in turns.iter_mut().zip(&turn_hashes).enumerate() {
        turn["id"] = json!(format!("{id_prefix}:turn:{index}:{}", &hash[..16]));
    }
    ImportedReplay {
        turns,
        replay_digest: hash::hash_text(&turn_hashes.join("\n")),
        turn_hashes,
        incomplete,
        runtime_config: replay
            .config_options
            .as_deref()
            .map(|options| runtime_config(acp_session_id, options)),
    }
}

fn runtime_config(acp_session_id: &str, options: &[Value]) -> Value {
    let mut values = Map::new();
    let mut config = json!({ "acpSessionId": acp_session_id });
    for option in options {
        // Protocol v2 renamed `id` to `configId`.
        let id = option.get("configId").unwrap_or(&option["id"]);
        let value = &option["currentValue"];
        let selected = match option["type"].as_str() {
            Some("select") => value.is_string(),
            Some("boolean") => value.is_boolean(),
            _ => false,
        };
        let Some(id) = id
            .as_str()
            .filter(|id| selected && *id != "agent" && !is_sensitive_acp_config_option_id(id))
        else {
            continue;
        };
        values.insert(id.to_owned(), value.clone());
        let field = match option["category"].as_str() {
            Some("mode") => "modeId",
            Some("model") => "modelId",
            _ => continue,
        };
        if value.is_string() && config.get(field).is_none() {
            config[field] = value.clone();
        }
    }
    config["configOptionValues"] = Value::Object(values);
    config
}

/// Lists the conversations an agent holds for a project directory.
///
/// Agents store the directory they were started in, so a project behind a symlink is looked up
/// under both paths. `spec.cwd` is replaced by each of them. Starts one process per path and
/// blocks until it answered.
///
/// # Errors
/// Fails when the agent cannot start, is signed out, or cannot list conversations.
pub fn list_project_history(
    launcher: &dyn AcpLauncherPort,
    spec: &AcpSpawnSpec,
    root: &Path,
    provider: &HistoryProvider,
    required_session_ids: &[String],
) -> Result<Vec<AgentHistorySession>, PortError> {
    let mut paths = vec![root.to_path_buf()];
    if let Ok(real) = root.canonicalize()
        && real != root
    {
        paths.push(real);
    }
    let query = AgentHistoryListQuery {
        max_sessions: (provider.key() == "builtin:codex").then_some(MAX_CODEX_SESSIONS),
        required_session_ids: required_session_ids.to_vec(),
    };
    let mut found: Vec<AgentHistorySession> = Vec::new();
    for path in paths {
        let mut spec = spec.clone();
        spec.cwd = path;
        for session in launcher.list_history_sessions(&spec, &query)? {
            match found
                .iter_mut()
                .find(|known| known.session_id == session.session_id)
            {
                Some(known) => *known = session,
                None => found.push(session),
            }
        }
    }
    Ok(found)
}
