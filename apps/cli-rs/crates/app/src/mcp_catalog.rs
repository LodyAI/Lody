use crate::mcp_session_read::McpStructuredError;
use lody_ports::validate_schedule_identifier;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_MCP_CATALOG_LIMIT: usize = 20;
pub const MAX_MCP_CATALOG_LIMIT: usize = 100;
pub const DEFAULT_MCP_SCHEDULE_LIMIT: usize = 30;
pub const MAX_MCP_SCHEDULE_OFFSET: usize = 100_000;
pub const MAX_MCP_CATALOG_QUERY_CHARS: usize = 200;
pub const MAX_MCP_CATALOG_CURSOR_CHARS: usize = 2048;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpMachineOnlineStatus {
    Online,
    Offline,
    Unknown,
}

impl McpMachineOnlineStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Online => "online",
            Self::Offline => "offline",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpProjectKind {
    Local,
    Github,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpCatalogSource {
    Workspace,
    Official,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpCatalogMachineQuery {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub online_status: Option<McpMachineOnlineStatus>,
    #[serde(default)]
    pub include_resources: Option<bool>,
    #[serde(default)]
    pub verbose: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpCatalogProjectQuery {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    #[serde(default)]
    pub kind: Option<McpProjectKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpCatalogMcpQuery {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub source: Option<McpCatalogSource>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpCatalogMachineScopedListQuery {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum McpCatalogResourceQuery {
    List(McpCatalogMachineScopedListQuery),
    Get { id: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpCatalogBotKind {
    All,
    Primary,
    Specialist,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpCatalogBotScope {
    Mine,
    Shared,
    All,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct McpCatalogBotsQuery {
    #[serde(default)]
    pub bot_id: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub kind: Option<McpCatalogBotKind>,
    #[serde(default)]
    pub scope: Option<McpCatalogBotScope>,
    #[serde(default)]
    pub include_archived: Option<bool>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum McpCatalogQuery {
    Machines(McpCatalogMachineQuery),
    Projects(McpCatalogProjectQuery),
    McpServers(McpCatalogMcpQuery),
    AgentConfigs(McpCatalogResourceQuery),
    AgentRoles(McpCatalogResourceQuery),
    Members,
    Bots(McpCatalogBotsQuery),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpCatalogScheduleAction {
    Get {
        schedule_id: String,
    },
    List {
        query: Option<String>,
        limit: usize,
        offset: usize,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedMcpCatalogCall {
    Catalog(McpCatalogQuery),
    Schedule(McpCatalogScheduleAction),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum McpCatalogOutcome {
    Json { payload: Value },
    Error { error: McpStructuredError },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawScheduleListArgs {
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    offset: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawScheduleGetArgs {
    schedule_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawResourceGetArgs {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawEmptyArgs {}

fn invalid_input(message: impl Into<String>) -> McpStructuredError {
    McpStructuredError::new("INVALID_INPUT", message, false)
}

fn reject_null_fields(obj: &serde_json::Map<String, Value>) -> Result<(), McpStructuredError> {
    for (key, value) in obj {
        if value.is_null() {
            return Err(invalid_input(format!("field '{key}' cannot be null")));
        }
    }
    Ok(())
}

fn validate_discovery_page_fields(
    query: &mut Option<String>,
    limit: Option<usize>,
    cursor: &Option<String>,
) -> Result<(), McpStructuredError> {
    if let Some(raw) = query.as_ref() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.chars().count() > MAX_MCP_CATALOG_QUERY_CHARS {
            return Err(invalid_input(format!(
                "query must be between 1 and {MAX_MCP_CATALOG_QUERY_CHARS} non-whitespace characters"
            )));
        }
        *query = Some(trimmed.to_string());
    }
    if let Some(limit_val) = limit
        && !(1..=MAX_MCP_CATALOG_LIMIT).contains(&limit_val)
    {
        return Err(invalid_input(format!(
            "limit must be between 1 and {MAX_MCP_CATALOG_LIMIT}"
        )));
    }
    if let Some(cursor_val) = cursor.as_ref()
        && cursor_val.len() > MAX_MCP_CATALOG_CURSOR_CHARS
    {
        return Err(invalid_input(format!(
            "cursor exceeds maximum length of {MAX_MCP_CATALOG_CURSOR_CHARS} characters"
        )));
    }
    Ok(())
}

fn normalize_optional_selector(
    field: &str,
    value: &mut Option<String>,
) -> Result<(), McpStructuredError> {
    if let Some(raw) = value.as_ref() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(invalid_input(format!("{field} cannot be blank")));
        }
        *value = Some(trimmed.to_string());
    }
    Ok(())
}

fn parse_resource_list_or_get(
    action: &str,
    args_obj: &serde_json::Map<String, Value>,
) -> Result<McpCatalogResourceQuery, McpStructuredError> {
    let args_val = Value::Object(args_obj.clone());
    if args_obj.contains_key("id") {
        let parsed: RawResourceGetArgs = serde_json::from_value(args_val)
            .map_err(|err| invalid_input(format!("invalid {action} arguments: {err}")))?;
        let trimmed = parsed.id.trim();
        if trimmed.is_empty() {
            return Err(invalid_input(format!("{action}.id cannot be blank")));
        }
        return Ok(McpCatalogResourceQuery::Get {
            id: trimmed.to_string(),
        });
    }
    let mut parsed: McpCatalogMachineScopedListQuery = serde_json::from_value(args_val)
        .map_err(|err| invalid_input(format!("invalid {action} arguments: {err}")))?;
    validate_discovery_page_fields(&mut parsed.query, parsed.limit, &parsed.cursor)?;
    normalize_optional_selector("machineId", &mut parsed.machine_id)?;
    Ok(McpCatalogResourceQuery::List(parsed))
}

fn parse_schedule_args(
    args_obj: &serde_json::Map<String, Value>,
) -> Result<McpCatalogScheduleAction, McpStructuredError> {
    let args_val = Value::Object(args_obj.clone());
    if args_obj.contains_key("scheduleId") {
        let parsed: RawScheduleGetArgs = serde_json::from_value(args_val)
            .map_err(|err| invalid_input(format!("invalid schedules arguments: {err}")))?;
        let valid_id = validate_schedule_identifier("scheduleId", &parsed.schedule_id)
            .map_err(|err| invalid_input(err.message))?;
        return Ok(McpCatalogScheduleAction::Get {
            schedule_id: valid_id,
        });
    }
    let parsed: RawScheduleListArgs = serde_json::from_value(args_val)
        .map_err(|err| invalid_input(format!("invalid schedules arguments: {err}")))?;
    if let Some(ref q) = parsed.query
        && q.chars().count() > MAX_MCP_CATALOG_QUERY_CHARS
    {
        return Err(invalid_input(format!(
            "query exceeds maximum length of {MAX_MCP_CATALOG_QUERY_CHARS} characters"
        )));
    }
    let limit = parsed.limit.unwrap_or(DEFAULT_MCP_SCHEDULE_LIMIT);
    if !(1..=MAX_MCP_CATALOG_LIMIT).contains(&limit) {
        return Err(invalid_input(format!(
            "limit must be between 1 and {MAX_MCP_CATALOG_LIMIT}"
        )));
    }
    let offset = parsed.offset.unwrap_or(0);
    if offset > MAX_MCP_SCHEDULE_OFFSET {
        return Err(invalid_input(format!(
            "offset must be between 0 and {MAX_MCP_SCHEDULE_OFFSET}"
        )));
    }
    Ok(McpCatalogScheduleAction::List {
        query: parsed.query,
        limit,
        offset,
    })
}

/// Parses and validates `lody_catalog` tool arguments strictly against the TypeScript contract.
pub fn parse_lody_catalog_call(args: &Value) -> Result<ParsedMcpCatalogCall, McpStructuredError> {
    let Some(top_obj) = args.as_object() else {
        return Err(invalid_input("tool arguments must be a JSON object"));
    };
    for key in top_obj.keys() {
        if key != "action" && key != "arguments" {
            return Err(invalid_input(format!(
                "unknown lody_catalog parameter '{key}'"
            )));
        }
    }
    let Some(action) = top_obj.get("action").and_then(Value::as_str) else {
        return Err(invalid_input("action is required and must be a string"));
    };
    let sub_obj = match top_obj.get("arguments") {
        None => serde_json::Map::new(),
        Some(Value::Object(map)) => map.clone(),
        Some(_) => return Err(invalid_input("arguments must be a JSON object")),
    };
    reject_null_fields(&sub_obj)?;
    let sub_val = Value::Object(sub_obj.clone());

    match action {
        "machines" => {
            let mut parsed: McpCatalogMachineQuery = serde_json::from_value(sub_val)
                .map_err(|err| invalid_input(format!("invalid machines arguments: {err}")))?;
            validate_discovery_page_fields(&mut parsed.query, parsed.limit, &parsed.cursor)?;
            Ok(ParsedMcpCatalogCall::Catalog(McpCatalogQuery::Machines(
                parsed,
            )))
        }
        "projects" => {
            let mut parsed: McpCatalogProjectQuery = serde_json::from_value(sub_val)
                .map_err(|err| invalid_input(format!("invalid projects arguments: {err}")))?;
            validate_discovery_page_fields(&mut parsed.query, parsed.limit, &parsed.cursor)?;
            normalize_optional_selector("machineId", &mut parsed.machine_id)?;
            if parsed.kind == Some(McpProjectKind::Github) && parsed.machine_id.is_some() {
                return Err(invalid_input(
                    "GitHub repository catalog entries are not bound to a machine.",
                ));
            }
            Ok(ParsedMcpCatalogCall::Catalog(McpCatalogQuery::Projects(
                parsed,
            )))
        }
        "mcp_servers" => {
            let mut parsed: McpCatalogMcpQuery = serde_json::from_value(sub_val)
                .map_err(|err| invalid_input(format!("invalid mcp_servers arguments: {err}")))?;
            validate_discovery_page_fields(&mut parsed.query, parsed.limit, &parsed.cursor)?;
            Ok(ParsedMcpCatalogCall::Catalog(McpCatalogQuery::McpServers(
                parsed,
            )))
        }
        "agent_configs" => Ok(ParsedMcpCatalogCall::Catalog(
            McpCatalogQuery::AgentConfigs(parse_resource_list_or_get("agent_configs", &sub_obj)?),
        )),
        "agent_roles" => Ok(ParsedMcpCatalogCall::Catalog(McpCatalogQuery::AgentRoles(
            parse_resource_list_or_get("agent_roles", &sub_obj)?,
        ))),
        "schedules" => Ok(ParsedMcpCatalogCall::Schedule(parse_schedule_args(
            &sub_obj,
        )?)),
        "members" => {
            let _: RawEmptyArgs = serde_json::from_value(sub_val)
                .map_err(|err| invalid_input(format!("invalid members arguments: {err}")))?;
            Ok(ParsedMcpCatalogCall::Catalog(McpCatalogQuery::Members))
        }
        "bots" => {
            let mut parsed: McpCatalogBotsQuery = serde_json::from_value(sub_val)
                .map_err(|err| invalid_input(format!("invalid bots arguments: {err}")))?;
            if let Some(ref bid) = parsed.bot_id {
                let trimmed = bid.trim();
                if trimmed.is_empty() || trimmed.chars().count() > 200 {
                    return Err(invalid_input("botId must be 1..=200 non-blank characters"));
                }
                parsed.bot_id = Some(trimmed.to_string());
            }
            validate_discovery_page_fields(&mut parsed.query, parsed.limit, &None)?;
            Ok(ParsedMcpCatalogCall::Catalog(McpCatalogQuery::Bots(parsed)))
        }
        other => Err(invalid_input(format!(
            "Unknown action '{other}'. lody_catalog actions: machines, projects, mcp_servers, agent_configs, agent_roles, schedules, members, bots."
        ))),
    }
}
