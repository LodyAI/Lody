use crate::mcp_session_read::McpStructuredError;
use lody_ports::{SessionId, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use url::Url;

pub const MAX_MCP_COMMAND_BATCH_SIZE: usize = 20;
pub const MAX_MCP_SESSION_TITLE_CHARS: usize = 200;
pub const MAX_MCP_CONFIG_BYTES: usize = 64 * 1024;
pub const MAX_MCP_NAME_LENGTH: usize = 128;
pub const MAX_MCP_DESCRIPTION_LENGTH: usize = 1024;
pub const MAX_MCP_STRING_LENGTH: usize = 4096;
pub const MAX_MCP_COLLECTION_ENTRIES: usize = 64;
pub const MAX_MCP_CATALOG_ENTRIES: usize = 100;
pub const MAX_ROLE_NAME_CHARS: usize = 60;
pub const MAX_ROLE_MENTION_SLUG_CHARS: usize = 40;
pub const MAX_ROLE_DESCRIPTION_CHARS: usize = 140;
pub const MAX_ROLE_PROMPT_PREFIX_CHARS: usize = 32_768;
pub const MAX_PR_URL_LEN: usize = 2048;

fn invalid_input(message: impl Into<String>) -> McpStructuredError {
    McpStructuredError::new("INVALID_INPUT", message, false)
}

fn require_object<'a>(
    value: &'a Value,
    label: &str,
) -> Result<&'a serde_json::Map<String, Value>, McpStructuredError> {
    value
        .as_object()
        .ok_or_else(|| invalid_input(format!("{label} must be an object")))
}

fn reject_unknown_keys(
    obj: &serde_json::Map<String, Value>,
    allowed: &[&str],
    context: &str,
) -> Result<(), McpStructuredError> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(invalid_input(format!(
                "unknown {context} parameter '{key}'"
            )));
        }
    }
    Ok(())
}

fn opt_trimmed_nonempty_str(
    obj: &serde_json::Map<String, Value>,
    key: &str,
    max_chars: Option<usize>,
) -> Result<Option<String>, McpStructuredError> {
    let Some(val) = obj.get(key).filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let raw = val
        .as_str()
        .ok_or_else(|| invalid_input(format!("{key} must be a string")))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(invalid_input(format!("{key} must not be empty")));
    }
    if let Some(limit) = max_chars
        && trimmed.chars().count() > limit
    {
        return Err(invalid_input(format!(
            "{key} must be at most {limit} characters"
        )));
    }
    Ok(Some(trimmed.to_string()))
}

fn req_trimmed_nonempty_str(
    obj: &serde_json::Map<String, Value>,
    key: &str,
    max_chars: Option<usize>,
) -> Result<String, McpStructuredError> {
    if obj.get(key).is_some_and(Value::is_null) {
        return Err(invalid_input(format!("{key} must be a string")));
    }
    opt_trimmed_nonempty_str(obj, key, max_chars)?
        .ok_or_else(|| invalid_input(format!("{key} is required")))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOperationCancelRequest {
    pub workspace_id: WorkspaceId,
    pub invoking_session_id: SessionId,
    pub operation_id: String,
}

pub fn parse_lody_operation_cancel_call(
    workspace_id: WorkspaceId,
    invoking_session_id: SessionId,
    args: &Value,
) -> Result<McpOperationCancelRequest, McpStructuredError> {
    let obj = require_object(args, "lody_operation_cancel arguments")?;
    reject_unknown_keys(obj, &["operationId"], "lody_operation_cancel")?;
    let operation_id = req_trimmed_nonempty_str(obj, "operationId", Some(128))?;
    Ok(McpOperationCancelRequest {
        workspace_id,
        invoking_session_id,
        operation_id,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSessionCreateOptionsRequest {
    pub workspace_id: WorkspaceId,
    pub invoking_session_id: SessionId,
    pub machine_id: Option<String>,
    pub repo_query: Option<String>,
    pub agent_config_query: Option<String>,
    pub local_project_query: Option<String>,
}

pub fn parse_lody_session_create_options_call(
    workspace_id: WorkspaceId,
    invoking_session_id: SessionId,
    args: &Value,
) -> Result<McpSessionCreateOptionsRequest, McpStructuredError> {
    let obj = require_object(args, "lody_session_create_options arguments")?;
    reject_unknown_keys(
        obj,
        &[
            "machineId",
            "repoQuery",
            "agentConfigQuery",
            "localProjectQuery",
        ],
        "lody_session_create_options",
    )?;
    Ok(McpSessionCreateOptionsRequest {
        workspace_id,
        invoking_session_id,
        machine_id: opt_trimmed_nonempty_str(obj, "machineId", None)?,
        repo_query: opt_trimmed_nonempty_str(obj, "repoQuery", None)?,
        agent_config_query: opt_trimmed_nonempty_str(obj, "agentConfigQuery", None)?,
        local_project_query: opt_trimmed_nonempty_str(obj, "localProjectQuery", None)?,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "transport", rename_all = "snake_case")]
pub enum McpConfigureConnection {
    Stdio {
        command: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        env: BTreeMap<String, String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        env_passthrough: Vec<String>,
    },
    Http {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bearer_token: Option<String>,
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        headers: BTreeMap<String, String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigureServerRequest {
    pub workspace_id: WorkspaceId,
    pub invoking_session_id: SessionId,
    pub name: String,
    pub description: Option<String>,
    pub connection: McpConfigureConnection,
}

pub fn is_valid_env_var_name(name: &str) -> bool {
    let mut chars = name.bytes();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && chars.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn parse_secret_reference(raw: &Value, field: &str) -> Result<String, McpStructuredError> {
    let s = raw
        .as_str()
        .ok_or_else(|| invalid_input(format!("{field} must be a string")))?
        .trim();
    if s.chars().count() > MAX_MCP_STRING_LENGTH {
        return Err(invalid_input(format!(
            "{field} exceeds {MAX_MCP_STRING_LENGTH} characters"
        )));
    }
    let Some(inner) = s.strip_prefix("${").and_then(|rest| rest.strip_suffix('}')) else {
        return Err(invalid_input(
            "Use a ${VAR} reference instead of a literal credential.",
        ));
    };
    if !is_valid_env_var_name(inner) {
        return Err(invalid_input(
            "Use a ${VAR} reference instead of a literal credential.",
        ));
    }
    Ok(s.to_string())
}

fn is_valid_http_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 256
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

fn replace_secret_refs_with_placeholder(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after_prefix = &rest[start + 2..];
        if let Some(end) = after_prefix.find('}') {
            let var_name = &after_prefix[..end];
            if is_valid_env_var_name(var_name) {
                out.push_str("placeholder");
                rest = &after_prefix[end + 1..];
                continue;
            }
        }
        out.push_str("${");
        rest = after_prefix;
    }
    out.push_str(rest);
    out
}

fn validate_http_mcp_endpoint(raw: &str) -> Result<String, McpStructuredError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_MCP_STRING_LENGTH {
        return Err(invalid_input("Enter a valid HTTP or HTTPS MCP endpoint."));
    }
    let substituted = replace_secret_refs_with_placeholder(trimmed);
    let parsed = Url::parse(&substituted)
        .map_err(|_| invalid_input("Enter a valid HTTP or HTTPS MCP endpoint."))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(invalid_input("Enter a valid HTTP or HTTPS MCP endpoint."));
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(invalid_input(
            "HTTP MCP endpoints must not include credentials, query parameters, or fragments.",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn parse_lody_mcp_configure_call(
    workspace_id: WorkspaceId,
    invoking_session_id: SessionId,
    args: &Value,
) -> Result<McpConfigureServerRequest, McpStructuredError> {
    let serialized_bytes = serde_json::to_vec(args)
        .map_err(|e| invalid_input(e.to_string()))?
        .len();
    if serialized_bytes > MAX_MCP_CONFIG_BYTES {
        return Err(invalid_input(format!(
            "The serialized MCP configuration must not exceed {MAX_MCP_CONFIG_BYTES} bytes."
        )));
    }
    let obj = require_object(args, "lody_mcp_configure arguments")?;
    reject_unknown_keys(
        obj,
        &["name", "description", "connection"],
        "lody_mcp_configure",
    )?;
    let name = req_trimmed_nonempty_str(obj, "name", Some(MAX_MCP_NAME_LENGTH))?;
    if name.eq_ignore_ascii_case("lody") {
        return Err(invalid_input(
            "The name \"lody\" is reserved for the built-in Lody MCP server.",
        ));
    }
    let description =
        opt_trimmed_nonempty_str(obj, "description", Some(MAX_MCP_DESCRIPTION_LENGTH))?;
    let conn_val = obj
        .get("connection")
        .ok_or_else(|| invalid_input("connection is required"))?;
    let conn_obj = require_object(conn_val, "connection")?;
    let transport = req_trimmed_nonempty_str(conn_obj, "transport", None)?;
    let connection = match transport.as_str() {
        "stdio" => {
            reject_unknown_keys(
                conn_obj,
                &["transport", "command", "args", "env", "envPassthrough"],
                "lody_mcp_configure.connection",
            )?;
            let command =
                req_trimmed_nonempty_str(conn_obj, "command", Some(MAX_MCP_STRING_LENGTH))?;
            let mut parsed_args = Vec::new();
            if let Some(arr_val) = conn_obj.get("args") {
                let arr = arr_val
                    .as_array()
                    .ok_or_else(|| invalid_input("connection.args must be an array"))?;
                if arr.len() > MAX_MCP_COLLECTION_ENTRIES {
                    return Err(invalid_input(format!(
                        "At most {MAX_MCP_COLLECTION_ENTRIES} arguments are allowed."
                    )));
                }
                for item in arr {
                    let s = item
                        .as_str()
                        .ok_or_else(|| invalid_input("connection.args entries must be strings"))?;
                    if s.chars().count() > MAX_MCP_STRING_LENGTH {
                        return Err(invalid_input(format!(
                            "connection.args entry exceeds {MAX_MCP_STRING_LENGTH} characters"
                        )));
                    }
                    parsed_args.push(s.to_string());
                }
            }
            let mut parsed_env = BTreeMap::new();
            if let Some(env_val) = conn_obj.get("env") {
                let env_obj = require_object(env_val, "connection.env")?;
                if env_obj.len() > MAX_MCP_COLLECTION_ENTRIES {
                    return Err(invalid_input(format!(
                        "At most {MAX_MCP_COLLECTION_ENTRIES} environment entries are allowed."
                    )));
                }
                for (k, v) in env_obj {
                    if k.len() > 256 || !is_valid_env_var_name(k) {
                        return Err(invalid_input(format!(
                            "Invalid environment variable name '{k}'."
                        )));
                    }
                    let val_str = parse_secret_reference(v, &format!("connection.env.{k}"))?;
                    parsed_env.insert(k.clone(), val_str);
                }
            }
            let mut parsed_passthrough = Vec::new();
            let mut seen_passthrough = BTreeSet::new();
            if let Some(pt_val) = conn_obj.get("envPassthrough") {
                let arr = pt_val
                    .as_array()
                    .ok_or_else(|| invalid_input("connection.envPassthrough must be an array"))?;
                if arr.len() > MAX_MCP_COLLECTION_ENTRIES {
                    return Err(invalid_input(format!(
                        "At most {MAX_MCP_COLLECTION_ENTRIES} envPassthrough entries are allowed."
                    )));
                }
                for item in arr {
                    let s = item
                        .as_str()
                        .ok_or_else(|| {
                            invalid_input("connection.envPassthrough entries must be strings")
                        })?
                        .trim();
                    if !is_valid_env_var_name(s) {
                        return Err(invalid_input(format!(
                            "Invalid environment variable name '{s}'."
                        )));
                    }
                    if seen_passthrough.insert(s.to_string()) {
                        parsed_passthrough.push(s.to_string());
                    }
                }
            }
            McpConfigureConnection::Stdio {
                command,
                args: parsed_args,
                env: parsed_env,
                env_passthrough: parsed_passthrough,
            }
        }
        "http" => {
            reject_unknown_keys(
                conn_obj,
                &["transport", "url", "bearerToken", "headers"],
                "lody_mcp_configure.connection",
            )?;
            let raw_url = req_trimmed_nonempty_str(conn_obj, "url", Some(MAX_MCP_STRING_LENGTH))?;
            let url = validate_http_mcp_endpoint(&raw_url)?;
            let bearer_token = match conn_obj.get("bearerToken") {
                Some(v) => Some(parse_secret_reference(v, "connection.bearerToken")?),
                None => None,
            };
            let mut parsed_headers = BTreeMap::new();
            let mut seen_lower = BTreeSet::new();
            if let Some(hdr_val) = conn_obj.get("headers") {
                let hdr_obj = require_object(hdr_val, "connection.headers")?;
                if hdr_obj.len() > MAX_MCP_COLLECTION_ENTRIES {
                    return Err(invalid_input(format!(
                        "At most {MAX_MCP_COLLECTION_ENTRIES} entries are allowed."
                    )));
                }
                for (k, v) in hdr_obj {
                    if !is_valid_http_header_name(k) {
                        return Err(invalid_input(format!("Invalid HTTP header name '{k}'.")));
                    }
                    let lower = k.to_ascii_lowercase();
                    if !seen_lower.insert(lower.clone()) {
                        return Err(invalid_input(
                            "HTTP header names must be unique case-insensitively.",
                        ));
                    }
                    if bearer_token.is_some() && lower == "authorization" {
                        return Err(invalid_input(
                            "Do not combine bearerToken with an Authorization header.",
                        ));
                    }
                    let val_str = parse_secret_reference(v, &format!("connection.headers.{k}"))?;
                    parsed_headers.insert(k.clone(), val_str);
                }
            }
            McpConfigureConnection::Http {
                url,
                bearer_token,
                headers: parsed_headers,
            }
        }
        other => {
            return Err(invalid_input(format!(
                "Unsupported transport '{other}'. Expected 'stdio' or 'http'."
            )));
        }
    };
    Ok(McpConfigureServerRequest {
        workspace_id,
        invoking_session_id,
        name,
        description,
        connection,
    })
}

pub fn normalize_agent_role_mention_slug(value: &str) -> String {
    let trimmed = value.trim().trim_start_matches('@');
    let mut collapsed = String::with_capacity(trimmed.len());
    let mut prev_hyphen = false;
    for ch in trimmed.chars() {
        if ch.is_control() {
            continue;
        }
        if ch.is_whitespace() || ch == '-' {
            if !collapsed.is_empty() && !prev_hyphen {
                collapsed.push('-');
                prev_hyphen = true;
            }
        } else {
            collapsed.push(ch);
            prev_hyphen = false;
        }
    }
    let clean = collapsed.trim_matches('-');
    clean.chars().take(MAX_ROLE_MENTION_SLUG_CHARS).collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAgentRolePatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_prefix: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum McpAgentRoleProposalCommand {
    Create {
        #[serde(rename = "requestId")]
        request_id: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "promptPrefix"
        )]
        prompt_prefix: Option<String>,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "agentConfigId")]
        agent_config_id: String,
    },
    Update {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "roleId")]
        role_id: String,
        patch: McpAgentRolePatch,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAgentRoleProposalRequest {
    pub workspace_id: WorkspaceId,
    pub invoking_session_id: SessionId,
    pub command: McpAgentRoleProposalCommand,
}

fn parse_role_name(obj: &serde_json::Map<String, Value>) -> Result<String, McpStructuredError> {
    let name = req_trimmed_nonempty_str(obj, "name", Some(MAX_ROLE_NAME_CHARS))?;
    if normalize_agent_role_mention_slug(&name).is_empty() {
        return Err(invalid_input("name must produce a valid mention slug"));
    }
    Ok(name)
}

fn opt_role_description(
    obj: &serde_json::Map<String, Value>,
) -> Result<Option<String>, McpStructuredError> {
    let Some(val) = obj.get("description") else {
        return Ok(None);
    };
    let s = val
        .as_str()
        .ok_or_else(|| invalid_input("description must be a string"))?;
    if s.chars().count() > MAX_ROLE_DESCRIPTION_CHARS {
        return Err(invalid_input(format!(
            "description must be at most {MAX_ROLE_DESCRIPTION_CHARS} characters"
        )));
    }
    Ok(Some(s.to_string()))
}

fn opt_role_prompt_prefix(
    obj: &serde_json::Map<String, Value>,
) -> Result<Option<String>, McpStructuredError> {
    let Some(val) = obj.get("promptPrefix") else {
        return Ok(None);
    };
    let s = val
        .as_str()
        .ok_or_else(|| invalid_input("promptPrefix must be a string"))?;
    if s.chars().count() > MAX_ROLE_PROMPT_PREFIX_CHARS {
        return Err(invalid_input(format!(
            "promptPrefix must be at most {MAX_ROLE_PROMPT_PREFIX_CHARS} characters"
        )));
    }
    Ok(Some(s.trim().to_string()))
}

pub fn parse_lody_agent_role_call(
    workspace_id: WorkspaceId,
    invoking_session_id: SessionId,
    args: &Value,
) -> Result<McpAgentRoleProposalRequest, McpStructuredError> {
    let top = require_object(args, "lody_agent_role arguments")?;
    reject_unknown_keys(top, &["action", "arguments"], "lody_agent_role")?;
    let action = req_trimmed_nonempty_str(top, "action", None)?;
    let sub_val = top.get("arguments").ok_or_else(|| {
        invalid_input(format!(
            "arguments is required for lody_agent_role action '{action}'"
        ))
    })?;
    let sub = require_object(sub_val, "lody_agent_role.arguments")?;

    let command = match action.as_str() {
        "create" => {
            reject_unknown_keys(
                sub,
                &[
                    "requestId",
                    "name",
                    "description",
                    "promptPrefix",
                    "machineId",
                    "agentConfigId",
                ],
                "lody_agent_role.create",
            )?;
            McpAgentRoleProposalCommand::Create {
                request_id: req_trimmed_nonempty_str(sub, "requestId", Some(128))?,
                name: parse_role_name(sub)?,
                description: opt_role_description(sub)?,
                prompt_prefix: opt_role_prompt_prefix(sub)?,
                machine_id: req_trimmed_nonempty_str(sub, "machineId", Some(128))?,
                agent_config_id: req_trimmed_nonempty_str(sub, "agentConfigId", Some(128))?,
            }
        }
        "update" => {
            reject_unknown_keys(
                sub,
                &["requestId", "roleId", "patch"],
                "lody_agent_role.update",
            )?;
            let request_id = req_trimmed_nonempty_str(sub, "requestId", Some(128))?;
            let role_id = req_trimmed_nonempty_str(sub, "roleId", Some(128))?;
            let patch_val = sub
                .get("patch")
                .ok_or_else(|| invalid_input("patch is required"))?;
            let patch_obj = require_object(patch_val, "patch")?;
            reject_unknown_keys(
                patch_obj,
                &["name", "description", "promptPrefix"],
                "lody_agent_role.update.patch",
            )?;
            let name = if patch_obj.contains_key("name") {
                Some(parse_role_name(patch_obj)?)
            } else {
                None
            };
            let description = opt_role_description(patch_obj)?;
            let prompt_prefix = opt_role_prompt_prefix(patch_obj)?;
            if name.is_none() && description.is_none() && prompt_prefix.is_none() {
                return Err(invalid_input("Empty patch"));
            }
            McpAgentRoleProposalCommand::Update {
                request_id,
                role_id,
                patch: McpAgentRolePatch {
                    name,
                    description,
                    prompt_prefix,
                },
            }
        }
        other => {
            return Err(invalid_input(format!(
                "Unknown action '{other}'. lody_agent_role actions: create, update."
            )));
        }
    };

    Ok(McpAgentRoleProposalRequest {
        workspace_id,
        invoking_session_id,
        command,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSessionRenameItem {
    pub session_id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum McpSessionManageAction {
    RenameSingle {
        session_id: Option<String>,
        title: String,
    },
    RenameMany {
        items: Vec<McpSessionRenameItem>,
    },
    ArchiveSingle {
        session_id: String,
    },
    ArchiveMany {
        session_ids: Vec<String>,
    },
    SetParent {
        session_id: Option<String>,
        parent_conversation_id: Option<String>,
    },
    SettleSingle {
        session_id: Option<String>,
    },
    SettleMany {
        session_ids: Vec<String>,
    },
    Share {
        request_id: String,
        purpose: String,
        session_ids: Vec<String>,
    },
    /// Internal queue control. Only session_queue may construct this request.
    WithdrawInput {
        session_id: String,
        user_turn_id: String,
    },
    PrLink {
        url: String,
    },
    PrUnlink {
        url: String,
    },
    PrList,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSessionManageRequest {
    pub workspace_id: WorkspaceId,
    pub invoking_session_id: SessionId,
    pub action: McpSessionManageAction,
}

fn parse_unique_nonempty_session_ids(
    val: &Value,
    field: &str,
) -> Result<Vec<String>, McpStructuredError> {
    let arr = val
        .as_array()
        .ok_or_else(|| invalid_input(format!("{field} must be an array")))?;
    if arr.is_empty() || arr.len() > MAX_MCP_COMMAND_BATCH_SIZE {
        return Err(invalid_input(format!(
            "{field} must contain 1..={MAX_MCP_COMMAND_BATCH_SIZE} items"
        )));
    }
    let mut out = Vec::with_capacity(arr.len());
    let mut seen = BTreeSet::new();
    for item in arr {
        let s = item
            .as_str()
            .ok_or_else(|| invalid_input(format!("{field} items must be strings")))?
            .trim();
        if s.is_empty() {
            return Err(invalid_input(format!("{field} items must not be empty")));
        }
        if !seen.insert(s.to_string()) {
            return Err(invalid_input(format!("{field} must be unique")));
        }
        out.push(s.to_string());
    }
    Ok(out)
}

pub fn parse_lody_session_manage_call(
    workspace_id: WorkspaceId,
    invoking_session_id: SessionId,
    args: &Value,
) -> Result<McpSessionManageRequest, McpStructuredError> {
    let top = require_object(args, "lody_session_manage arguments")?;
    reject_unknown_keys(top, &["action", "arguments"], "lody_session_manage")?;
    let action_name = req_trimmed_nonempty_str(top, "action", None)?;
    let empty_obj = serde_json::Map::new();
    let sub = match top.get("arguments").filter(|v| !v.is_null()) {
        Some(v) => require_object(v, "lody_session_manage.arguments")?,
        None => &empty_obj,
    };

    let action = match action_name.as_str() {
        "rename" => {
            reject_unknown_keys(
                sub,
                &["sessionId", "title", "items"],
                "lody_session_manage.rename",
            )?;
            if sub.get("items").is_some_and(|v| !v.is_null()) {
                for key in ["sessionId", "title"] {
                    if sub.get(key).is_some_and(|v| !v.is_null()) {
                        return Err(invalid_input(format!(
                            "unknown lody_session_manage.rename parameter '{key}'"
                        )));
                    }
                }
                let items_val = sub
                    .get("items")
                    .ok_or_else(|| invalid_input("items is required"))?;
                let arr = items_val
                    .as_array()
                    .ok_or_else(|| invalid_input("items must be an array"))?;
                if arr.is_empty() || arr.len() > MAX_MCP_COMMAND_BATCH_SIZE {
                    return Err(invalid_input(format!(
                        "items must contain 1..={MAX_MCP_COMMAND_BATCH_SIZE} entries"
                    )));
                }
                let mut items = Vec::with_capacity(arr.len());
                let mut seen = BTreeSet::new();
                for entry in arr {
                    let entry_obj = require_object(entry, "rename item")?;
                    reject_unknown_keys(
                        entry_obj,
                        &["sessionId", "title"],
                        "lody_session_manage.rename.item",
                    )?;
                    let session_id = req_trimmed_nonempty_str(entry_obj, "sessionId", None)?;
                    if !seen.insert(session_id.clone()) {
                        return Err(invalid_input("sessionId values must be unique"));
                    }
                    let title = req_trimmed_nonempty_str(
                        entry_obj,
                        "title",
                        Some(MAX_MCP_SESSION_TITLE_CHARS),
                    )?;
                    items.push(McpSessionRenameItem { session_id, title });
                }
                McpSessionManageAction::RenameMany { items }
            } else {
                let session_id = opt_trimmed_nonempty_str(sub, "sessionId", None)?;
                let title =
                    req_trimmed_nonempty_str(sub, "title", Some(MAX_MCP_SESSION_TITLE_CHARS))?;
                McpSessionManageAction::RenameSingle { session_id, title }
            }
        }
        "archive" => {
            reject_unknown_keys(
                sub,
                &["sessionId", "sessionIds"],
                "lody_session_manage.archive",
            )?;
            let has_single = sub.get("sessionId").is_some_and(|v| !v.is_null());
            let has_many = sub.get("sessionIds").is_some_and(|v| !v.is_null());
            if has_single == has_many {
                return Err(invalid_input(
                    "Provide exactly one of sessionId or sessionIds",
                ));
            }
            if has_single {
                McpSessionManageAction::ArchiveSingle {
                    session_id: req_trimmed_nonempty_str(sub, "sessionId", None)?,
                }
            } else {
                let val = sub
                    .get("sessionIds")
                    .ok_or_else(|| invalid_input("sessionIds is required"))?;
                McpSessionManageAction::ArchiveMany {
                    session_ids: parse_unique_nonempty_session_ids(val, "sessionIds")?,
                }
            }
        }
        "set_parent" => {
            reject_unknown_keys(
                sub,
                &["sessionId", "parentConversationId"],
                "lody_session_manage.set_parent",
            )?;
            let session_id = opt_trimmed_nonempty_str(sub, "sessionId", None)?;
            let parent_val = sub
                .get("parentConversationId")
                .ok_or_else(|| invalid_input("parentConversationId is required"))?;
            let parent_conversation_id = match parent_val {
                Value::Null => None,
                Value::String(raw) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        return Err(invalid_input("parentConversationId must not be empty"));
                    }
                    Some(trimmed.to_string())
                }
                _ => {
                    return Err(invalid_input(
                        "parentConversationId must be a string or null",
                    ));
                }
            };
            McpSessionManageAction::SetParent {
                session_id,
                parent_conversation_id,
            }
        }
        "settle" => {
            reject_unknown_keys(
                sub,
                &["sessionId", "sessionIds"],
                "lody_session_manage.settle",
            )?;
            let has_single = sub.get("sessionId").is_some_and(|v| !v.is_null());
            let has_many = sub.get("sessionIds").is_some_and(|v| !v.is_null());
            if has_single && has_many {
                return Err(invalid_input(
                    "Provide at most one of sessionId or sessionIds",
                ));
            }
            if has_many {
                let val = sub
                    .get("sessionIds")
                    .ok_or_else(|| invalid_input("sessionIds is required"))?;
                McpSessionManageAction::SettleMany {
                    session_ids: parse_unique_nonempty_session_ids(val, "sessionIds")?,
                }
            } else {
                McpSessionManageAction::SettleSingle {
                    session_id: opt_trimmed_nonempty_str(sub, "sessionId", None)?,
                }
            }
        }
        "share" => {
            reject_unknown_keys(
                sub,
                &["requestId", "purpose", "sessionIds"],
                "lody_session_manage.share",
            )?;
            let identifier = |value: &Value| {
                value.as_str().filter(|id| (1..=128).contains(&id.len()) &&
                    id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')))
                    .map(str::to_owned)
                    .ok_or_else(|| invalid_input("share requires requestId and session IDs matching [a-zA-Z0-9_-]{1,128}"))
            };
            let request_id = identifier(sub.get("requestId").unwrap_or(&Value::Null))?;
            let purpose = req_trimmed_nonempty_str(sub, "purpose", None)?;
            if purpose.encode_utf16().count() > 280 {
                return Err(invalid_input("purpose must be at most 280 characters"));
            }
            let mut session_ids = vec![invoking_session_id.0.clone()];
            if let Some(raw) = sub.get("sessionIds").filter(|v| !v.is_null()) {
                let others = raw
                    .as_array()
                    .filter(|ids| ids.len() <= 31)
                    .ok_or_else(|| {
                        invalid_input("sessionIds must be an array of at most 31 IDs")
                    })?;
                for value in others {
                    let id = identifier(value)?;
                    if !session_ids.contains(&id) {
                        session_ids.push(id);
                    }
                }
            }
            McpSessionManageAction::Share {
                request_id,
                purpose,
                session_ids,
            }
        }
        "pr_link" => {
            reject_unknown_keys(sub, &["url"], "lody_session_manage.pr_link")?;
            McpSessionManageAction::PrLink {
                url: req_trimmed_nonempty_str(sub, "url", Some(MAX_PR_URL_LEN))?,
            }
        }
        "pr_unlink" => {
            reject_unknown_keys(sub, &["url"], "lody_session_manage.pr_unlink")?;
            McpSessionManageAction::PrUnlink {
                url: req_trimmed_nonempty_str(sub, "url", Some(MAX_PR_URL_LEN))?,
            }
        }
        "pr_list" => {
            reject_unknown_keys(sub, &[], "lody_session_manage.pr_list")?;
            McpSessionManageAction::PrList
        }
        other => {
            return Err(invalid_input(format!(
                "Unknown action '{other}'. lody_session_manage actions: rename, archive, set_parent, settle, share, pr_link, pr_unlink, pr_list."
            )));
        }
    };

    Ok(McpSessionManageRequest {
        workspace_id,
        invoking_session_id,
        action,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn session_manage_ignores_null_optional_fields_while_keeping_mutual_exclusion_and_nullable_detach()
     {
        let ws = WorkspaceId("ws-1".into());
        let sid = SessionId("sess-caller".into());

        // Single rename with items: null does not switch to batch mode.
        let renamed = parse_lody_session_manage_call(
            ws.clone(),
            sid.clone(),
            &json!({
                "action": "rename",
                "arguments": { "sessionId": null, "title": "New Title", "items": null }
            }),
        )
        .expect("single rename with null optionals");
        assert!(matches!(
            renamed.action,
            McpSessionManageAction::RenameSingle {
                session_id: None,
                title,
            } if title == "New Title"
        ));

        // Batch rename with null single-mode fields succeeds, while non-null conflict fails.
        let batch_renamed = parse_lody_session_manage_call(
            ws.clone(),
            sid.clone(),
            &json!({
                "action": "rename",
                "arguments": {
                    "sessionId": null,
                    "title": null,
                    "items": [{ "sessionId": "sess-2", "title": "Batch Title" }]
                }
            }),
        )
        .expect("batch rename with null single fields");
        assert!(matches!(
            batch_renamed.action,
            McpSessionManageAction::RenameMany { items } if items.len() == 1
        ));
        assert!(
            parse_lody_session_manage_call(
                ws.clone(),
                sid.clone(),
                &json!({
                    "action": "rename",
                    "arguments": {
                        "title": "Conflict",
                        "items": [{ "sessionId": "sess-2", "title": "Batch Title" }]
                    }
                }),
            )
            .is_err()
        );

        // Archive/settle with null sibling selector succeeds; real conflict fails.
        let archived = parse_lody_session_manage_call(
            ws.clone(),
            sid.clone(),
            &json!({
                "action": "archive",
                "arguments": { "sessionId": "sess-2", "sessionIds": null }
            }),
        )
        .expect("archive single with null sessionIds");
        assert!(matches!(
            archived.action,
            McpSessionManageAction::ArchiveSingle { session_id } if session_id == "sess-2"
        ));
        assert!(
            parse_lody_session_manage_call(
                ws.clone(),
                sid.clone(),
                &json!({
                    "action": "archive",
                    "arguments": { "sessionId": "sess-2", "sessionIds": ["sess-3"] }
                }),
            )
            .is_err()
        );

        // set_parent strips optional sessionId: null while preserving nullable parentConversationId: null.
        let detached = parse_lody_session_manage_call(
            ws.clone(),
            sid.clone(),
            &json!({
                "action": "set_parent",
                "arguments": { "sessionId": null, "parentConversationId": null }
            }),
        )
        .expect("set_parent detach with null parentConversationId");
        assert!(matches!(
            detached.action,
            McpSessionManageAction::SetParent {
                session_id: None,
                parent_conversation_id: None,
            }
        ));

        // Null on required string field still fails closed.
        assert!(
            parse_lody_session_manage_call(
                ws,
                sid,
                &json!({
                    "action": "pr_link",
                    "arguments": { "url": null }
                }),
            )
            .is_err()
        );
    }
}
