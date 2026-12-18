use super::{
    TsScheduleRegistryRow, json_as_u64, json_values_canonically_equal, non_empty_str,
    trimmed_non_empty_str,
};
use lody_ports::backend::GithubRepository;
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::{Map, Value, json};

const ALLOWED_AGENT_KEYS: &[&str] = &[
    "agentConfigId",
    "agentRole",
    "modeId",
    "modelId",
    "configOptionValues",
];

const ALLOWED_AGENT_ROLE_KEYS: &[&str] = &["id", "revision", "snapshot", "promptPrefix"];
const ALLOWED_AGENT_ROLE_SNAPSHOT_KEYS: &[&str] = &["id", "revision", "name", "emoji"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedAgentRoleSnapshot {
    pub id: String,
    pub revision: u64,
    pub name: String,
    pub emoji: String,
}

impl ParsedAgentRoleSnapshot {
    pub(crate) fn to_json_value(&self) -> Value {
        json!({
            "id": self.id,
            "revision": self.revision,
            "name": self.name,
            "emoji": self.emoji,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedScheduleAgentRole {
    pub id: String,
    pub revision: Option<u64>,
    pub snapshot: Option<ParsedAgentRoleSnapshot>,
    pub prompt_prefix: Option<String>,
}

impl ParsedScheduleAgentRole {
    pub(crate) fn to_json_value(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("id".to_string(), Value::String(self.id.clone()));
        if let Some(rev) = self.revision {
            obj.insert("revision".to_string(), json!(rev));
        }
        if let Some(ref snap) = self.snapshot {
            obj.insert("snapshot".to_string(), snap.to_json_value());
        }
        if let Some(ref prefix) = self.prompt_prefix {
            obj.insert("promptPrefix".to_string(), Value::String(prefix.clone()));
        }
        Value::Object(obj)
    }
}

pub(crate) fn schedule_agent_has_role(agent: &Map<String, Value>) -> bool {
    agent.get("agentRole").is_some_and(|v| !v.is_null())
}

/// Parses and normalizes an `AgentRoleSnapshot` (`id` and `name` trimmed to match
/// Zod's `AgentRoleSnapshotSchema`, ensuring identical SHA-256 fingerprints across TS and Rust).
pub(crate) fn parse_agent_role_snapshot(val: &Value) -> PortResult<ParsedAgentRoleSnapshot> {
    let obj = val.as_object().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "agentRole.snapshot must be object",
        )
    })?;
    if !obj
        .keys()
        .all(|k| ALLOWED_AGENT_ROLE_SNAPSHOT_KEYS.contains(&k.as_str()))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "agentRole.snapshot has unknown field",
        ));
    }
    let id = trimmed_non_empty_str(obj.get("id"))
        .filter(|s| s.len() <= 256)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "agentRole.snapshot.id is invalid",
            )
        })?
        .to_string();
    let revision = obj.get("revision").and_then(json_as_u64).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "agentRole.snapshot.revision must be a non-negative integer",
        )
    })?;
    let name = trimmed_non_empty_str(obj.get("name"))
        .filter(|s| s.len() <= 256)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "agentRole.snapshot.name is invalid",
            )
        })?
        .to_string();
    let emoji = obj
        .get("emoji")
        .and_then(Value::as_str)
        .filter(|s| s.len() <= 64)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "agentRole.snapshot.emoji is invalid",
            )
        })?
        .to_string();
    Ok(ParsedAgentRoleSnapshot {
        id,
        revision,
        name,
        emoji,
    })
}

/// Parses and normalizes `definition.agent.agentRole` (`ScheduleAgentRoleSchema`).
pub(crate) fn parse_schedule_agent_role(val: &Value) -> PortResult<ParsedScheduleAgentRole> {
    let obj = val.as_object().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "agent.agentRole must be object",
        )
    })?;
    if !obj
        .keys()
        .all(|k| ALLOWED_AGENT_ROLE_KEYS.contains(&k.as_str()))
        || obj.values().any(Value::is_null)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "agent.agentRole has invalid or null field",
        ));
    }
    let id = trimmed_non_empty_str(obj.get("id"))
        .filter(|s| s.len() <= 128)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "agent.agentRole.id must be a non-empty string <= 128 chars",
            )
        })?
        .to_string();
    let revision = match obj.get("revision") {
        None => None,
        Some(v) => Some(json_as_u64(v).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "agent.agentRole.revision must be a non-negative integer",
            )
        })?),
    };
    let snapshot = match obj.get("snapshot") {
        None => None,
        Some(v) => {
            let parsed = parse_agent_role_snapshot(v)?;
            if parsed.id != id {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Agent Role snapshot id must match agentRole.id",
                ));
            }
            if let Some(rev) = revision
                && parsed.revision != rev
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Agent Role snapshot revision must match agentRole.revision",
                ));
            }
            Some(parsed)
        }
    };
    let prompt_prefix = match obj.get("promptPrefix") {
        None => None,
        Some(v) => Some(
            v.as_str()
                .filter(|s| s.len() <= 32_768)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "agent.agentRole.promptPrefix must be a string <= 32768 chars",
                    )
                })?
                .to_string(),
        ),
    };
    Ok(ParsedScheduleAgentRole {
        id,
        revision,
        snapshot,
        prompt_prefix,
    })
}
const ALLOWED_LOCAL_PROJECT_KEYS: &[&str] = &[
    "kind",
    "localProjectId",
    "branch",
    "githubRepoFullName",
    "useWorktree",
];
const ALLOWED_GITHUB_PROJECT_KEYS: &[&str] = &["kind", "repoFullName", "branch"];

pub(crate) fn is_sensitive_acp_config_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("apikey")
        || lower.contains("auth")
        || lower.contains("bearer")
        || lower.contains("credential")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("secret")
        || lower.contains("token")
}

pub(crate) fn is_warning_permission_value(val: &str) -> bool {
    matches!(
        val,
        "agent-full-access"
            | "danger-full-access"
            | "dontAsk"
            | "bypassPermissions"
            | "yolo"
            | "always-approve"
    )
}

pub(crate) fn schedule_uses_elevated_permissions(agent: &Map<String, Value>) -> bool {
    if agent
        .get("modeId")
        .and_then(Value::as_str)
        .is_some_and(is_warning_permission_value)
    {
        return true;
    }
    agent
        .get("configOptionValues")
        .and_then(Value::as_object)
        .is_some_and(|opts| {
            opts.values()
                .filter_map(Value::as_str)
                .any(is_warning_permission_value)
        })
}

/// Validates `definition.agent` overrides (`modeId`, `modelId`, `configOptionValues`)
/// and ensures the Registry row's `elevatedPermissions` flag matches the definition.
pub(super) fn is_safe_schedule_agent_spec(
    row: &TsScheduleRegistryRow,
    val: Option<&Value>,
) -> bool {
    let Some(obj) = val.and_then(Value::as_object) else {
        return false;
    };
    if !obj.keys().all(|k| ALLOWED_AGENT_KEYS.contains(&k.as_str()))
        || obj.values().any(Value::is_null)
    {
        return false;
    }
    if non_empty_str(obj.get("agentConfigId")).is_none() {
        return false;
    }
    let parsed_role = match obj.get("agentRole") {
        None => None,
        Some(role_val) => match parse_schedule_agent_role(role_val) {
            Ok(parsed) => Some(parsed),
            Err(_) => return false,
        },
    };
    if row.scheduled_message != Some(true) {
        let expected_id = parsed_role.as_ref().map(|r| r.id.as_str());
        if row.agent_role_id.as_deref() != expected_id {
            return false;
        }
        let expected_snap = parsed_role
            .as_ref()
            .and_then(|r| r.snapshot.as_ref())
            .map(ParsedAgentRoleSnapshot::to_json_value);
        let snap_matches = match (&row.agent_role_snapshot, &expected_snap) {
            (None, None) => true,
            (Some(a), Some(b)) => json_values_canonically_equal(a, b),
            _ => false,
        };
        if !snap_matches {
            return false;
        }
    }
    for key in ["modeId", "modelId"] {
        if let Some(v) = obj.get(key)
            && non_empty_str(Some(v)).is_none()
        {
            return false;
        }
    }
    if let Some(opts_val) = obj.get("configOptionValues") {
        let Some(opts) = opts_val.as_object() else {
            return false;
        };
        if opts.len() > 50 {
            return false;
        }
        for (k, v) in opts {
            if k.is_empty() || k.len() > 100 || is_sensitive_acp_config_id(k) {
                return false;
            }
            let valid_val = match v {
                Value::Bool(_) => true,
                Value::String(s) => s.len() <= 1024,
                _ => false,
            };
            if !valid_val {
                return false;
            }
        }
    }
    row.elevated_permissions == schedule_uses_elevated_permissions(obj)
}

/// Validates `definition.project` for omitted (chat-only), `local`, and `github` refs
/// and ensures consistency with the Registry row's `projectKind` / `projectKey`.
pub(super) fn is_safe_schedule_project_ref(
    row: &TsScheduleRegistryRow,
    val: Option<&Value>,
) -> bool {
    let Some(project_val) = val else {
        return row.project_kind.is_none() && row.project_key.is_none();
    };
    let Some(obj) = project_val.as_object() else {
        return false;
    };
    match obj.get("kind").and_then(Value::as_str) {
        Some("local") => {
            if !obj
                .keys()
                .all(|k| ALLOWED_LOCAL_PROJECT_KEYS.contains(&k.as_str()))
            {
                return false;
            }
            let Some(lpid) = non_empty_str(obj.get("localProjectId")) else {
                return false;
            };
            for opt_str in ["branch", "githubRepoFullName"] {
                if let Some(v) = obj.get(opt_str)
                    && trimmed_non_empty_str(Some(v)).is_none()
                {
                    return false;
                }
            }
            if let Some(v) = obj.get("useWorktree")
                && !v.is_boolean()
            {
                return false;
            }
            row.project_kind.as_deref() == Some("local") && row.project_key.as_deref() == Some(lpid)
        }
        Some("github") => {
            if obj.len() != ALLOWED_GITHUB_PROJECT_KEYS.len()
                || !obj
                    .keys()
                    .all(|k| ALLOWED_GITHUB_PROJECT_KEYS.contains(&k.as_str()))
            {
                return false;
            }
            let Some(repo) = non_empty_str(obj.get("repoFullName"))
                .filter(|name| GithubRepository::valid_full_name(name))
            else {
                return false;
            };
            let Some(branch) = trimmed_non_empty_str(obj.get("branch")) else {
                return false;
            };
            if branch.starts_with('-') || branch.contains(['\0', '\r', '\n']) {
                return false;
            }
            row.project_kind.as_deref() == Some("github")
                && row.project_key.as_deref() == Some(repo)
        }
        _ => false,
    }
}

/// Validates `definition.mcpServerIds`: omitted (inherit defaults), `[]` (disable all),
/// or an explicit non-empty list of up to 100 trimmed IDs (1..=128 chars each).
pub(super) fn is_safe_schedule_mcp_server_ids(val: Option<&Value>) -> bool {
    match val {
        None => true,
        Some(Value::Array(ids)) => {
            ids.len() <= 100
                && ids.iter().all(|entry| {
                    entry
                        .as_str()
                        .map(str::trim)
                        .is_some_and(|s| !s.is_empty() && s.len() <= 128)
                })
        }
        _ => false,
    }
}
