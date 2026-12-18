use super::{TsScheduleRegistryRow, json_as_u64, non_empty_str, trimmed_non_empty_str};
use lody_ports::backend::GithubRepository;
use serde_json::{Map, Value};

const ALLOWED_AGENT_KEYS: &[&str] = &[
    "agentConfigId",
    "modeId",
    "modelId",
    "configOptionValues",
    "agentRoleId",
    "agentRoleRevision",
    "agentRoleSnapshot",
    "rolePromptPrefix",
];

pub(crate) fn schedule_agent_has_role(agent: &Map<String, Value>) -> bool {
    agent.contains_key("agentRoleId")
        || agent.contains_key("agentRoleRevision")
        || agent.contains_key("agentRoleSnapshot")
        || agent.contains_key("rolePromptPrefix")
}

pub(crate) fn is_valid_agent_role_snapshot(val: &Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    trimmed_non_empty_str(obj.get("id")).is_some_and(|s| s.len() <= 256)
        && obj.get("revision").and_then(json_as_u64).is_some()
        && trimmed_non_empty_str(obj.get("name")).is_some_and(|s| s.len() <= 256)
        && obj
            .get("emoji")
            .and_then(Value::as_str)
            .is_some_and(|s| s.len() <= 64)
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
    if let Some(role_id_val) = obj.get("agentRoleId") {
        if trimmed_non_empty_str(Some(role_id_val)).is_none_or(|s| s.len() > 128) {
            return false;
        }
    } else if obj.contains_key("agentRoleRevision")
        || obj.contains_key("agentRoleSnapshot")
        || obj.contains_key("rolePromptPrefix")
    {
        return false;
    }
    if let Some(rev_val) = obj.get("agentRoleRevision")
        && json_as_u64(rev_val).is_none()
    {
        return false;
    }
    if let Some(snap_val) = obj.get("agentRoleSnapshot")
        && !is_valid_agent_role_snapshot(snap_val)
    {
        return false;
    }
    if let Some(prefix_val) = obj.get("rolePromptPrefix")
        && prefix_val.as_str().is_none_or(|s| s.len() > 32_768)
    {
        return false;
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
