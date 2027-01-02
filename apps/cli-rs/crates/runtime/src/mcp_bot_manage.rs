#![forbid(unsafe_code)]

//! Owner-only `lody_bot_manage` Specialist Bot lifecycle handler (`create`, `update`,
//! `archive`, `reset`).
//!
//! Mirrors `apps/cli/src/mcp/bot-manage.ts` and `apps/cli/src/bot/bot-lifecycle.ts`.

use crate::DaemonRuntime;
use crate::bot_catalog::{
    is_bot_runtime_agent_allowed, read_owned_workspace_bot_strict, read_verified_workspace_bots,
    workspace_flock_room, write_verified_workspace_bot,
};
use crate::mcp_bot::{
    format_iso_utc_millis_u64, format_workspace_bot_for_mcp, reject_unknown_keys,
    validate_bot_run_config_input,
};
use lody_app::{
    PortError, PortErrorKind, PortResult, SessionId, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_ports::{
    BOT_DESCRIPTION_MAX_CHARS, BOT_LIST_MAX_ITEMS, BOT_MANAGE_TOOL_NAME, BOT_NAME_MAX_CHARS,
    BotKind, BotRunConfig, BotVisibility, DataPlaneRoom, DataPlaneSyncPort,
    LODY_MEMORY_PROVIDER_ID, WORKSPACE_BOT_VERSION, WorkspaceBot, create_session_bot_marker,
    create_specialist_bot_id, is_valid_memory_repo_id,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};

const MAX_BOT_SOUL_CHARS: usize = 64 * 1024;
const MAX_BOT_INSTRUCTIONS_CHARS: usize = 16 * 1024;
const MAX_BOT_SKILL_NAME_CHARS: usize = 128;

const MUTABLE_UPDATE_FIELDS: &[&str] = &[
    "name",
    "description",
    "soul",
    "visibility",
    "agentConfigId",
    "memoryId",
    "mcpServerIds",
    "skillNames",
    "runConfig",
];

const ALL_PAYLOAD_FIELDS: &[&str] = &[
    "name",
    "description",
    "soul",
    "visibility",
    "agentConfigId",
    "memoryId",
    "mcpServerIds",
    "skillNames",
    "runConfig",
    "instructions",
    "machineId",
    "storageKind",
];

fn invalid_input(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg.into())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BotManageAction {
    Create,
    Update,
    Archive,
    Reset,
}

#[derive(Debug, Clone)]
pub(crate) struct ValidatedBotManageInput {
    pub action: BotManageAction,
    pub bot_id: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
    pub soul: Option<String>,
    pub instructions: Option<String>,
    pub visibility: Option<BotVisibility>,
    pub machine_id: Option<String>,
    pub agent_config_id: Option<String>,
    /// `None` = omitted, `Some(None)` = explicit null clear, `Some(Some(id))` = bind.
    pub memory_id: Option<Option<String>>,
    pub storage_kind: Option<String>,
    pub mcp_server_ids: Option<Option<Vec<String>>>,
    pub skill_names: Option<Option<Vec<String>>>,
    pub run_config: Option<Option<BotRunConfig>>,
}

fn check_str_field(
    obj: &Map<String, Value>,
    key: &str,
    min_chars: usize,
    max_chars: usize,
    trim_value: bool,
) -> PortResult<Option<String>> {
    let Some(val) = obj.get(key) else {
        return Ok(None);
    };
    let Some(raw) = val.as_str() else {
        return Err(invalid_input(format!("{key} must be a string")));
    };
    let out = if trim_value { raw.trim() } else { raw };
    let count = out.chars().count();
    if count < min_chars {
        return Err(invalid_input(format!(
            "{key} must be at least {min_chars} character(s)"
        )));
    }
    if count > max_chars {
        return Err(invalid_input(format!(
            "{key} must be at most {max_chars} characters"
        )));
    }
    Ok(Some(out.to_string()))
}

fn check_nullable_string_list(
    obj: &Map<String, Value>,
    key: &str,
    max_item_chars: usize,
) -> PortResult<Option<Option<Vec<String>>>> {
    let Some(val) = obj.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(Some(None));
    }
    let arr = val
        .as_array()
        .ok_or_else(|| invalid_input(format!("{key} must be an array of strings or null")))?;
    if arr.len() > BOT_LIST_MAX_ITEMS {
        return Err(invalid_input(format!(
            "{key} must contain at most {BOT_LIST_MAX_ITEMS} items"
        )));
    }
    let mut out = Vec::with_capacity(arr.len());
    let mut seen = HashSet::new();
    for item in arr {
        let Some(raw) = item.as_str() else {
            return Err(invalid_input(format!(
                "Each entry in {key} must be a string"
            )));
        };
        let trimmed = raw.trim();
        let count = trimmed.chars().count();
        if count == 0 || count > max_item_chars {
            return Err(invalid_input(format!(
                "Each entry in {key} must be 1..={max_item_chars} characters"
            )));
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    Ok(Some(Some(out)))
}

pub(crate) fn validate_bot_manage_input(args: &Value) -> PortResult<ValidatedBotManageInput> {
    let obj = args
        .as_object()
        .ok_or_else(|| invalid_input("tool arguments must be a JSON object"))?;
    reject_unknown_keys(
        obj,
        &[
            "action",
            "botId",
            "name",
            "description",
            "soul",
            "instructions",
            "visibility",
            "machineId",
            "agentConfigId",
            "memoryId",
            "storageKind",
            "mcpServerIds",
            "skillNames",
            "runConfig",
        ],
    )?;
    let action = match obj.get("action").and_then(Value::as_str) {
        Some("create") => BotManageAction::Create,
        Some("update") => BotManageAction::Update,
        Some("archive") => BotManageAction::Archive,
        Some("reset") => BotManageAction::Reset,
        _ => {
            return Err(invalid_input(
                "action must be one of create, update, archive, reset",
            ));
        }
    };

    let bot_id = check_str_field(obj, "botId", 1, 200, true)?;
    let name = check_str_field(obj, "name", 1, BOT_NAME_MAX_CHARS, true)?;
    let description = check_str_field(obj, "description", 0, BOT_DESCRIPTION_MAX_CHARS, true)?;
    let soul = check_str_field(obj, "soul", 0, MAX_BOT_SOUL_CHARS, false)?;
    let instructions = check_str_field(obj, "instructions", 1, MAX_BOT_INSTRUCTIONS_CHARS, true)?;
    let visibility = match obj.get("visibility") {
        None => None,
        Some(v) => match v.as_str() {
            Some("private") => Some(BotVisibility::Private),
            Some("workspace") => Some(BotVisibility::Workspace),
            _ => return Err(invalid_input("visibility must be 'private' or 'workspace'")),
        },
    };
    let machine_id = check_str_field(obj, "machineId", 1, 128, true)?;
    let agent_config_id = check_str_field(obj, "agentConfigId", 1, 128, true)?;
    let memory_id = match obj.get("memoryId") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.chars().count() > 128 {
                return Err(invalid_input("memoryId must be 1..=128 characters"));
            }
            Some(Some(trimmed.to_string()))
        }
        Some(_) => return Err(invalid_input("memoryId must be a string or null")),
    };
    let storage_kind = match obj.get("storageKind") {
        None => None,
        Some(v) => match v.as_str() {
            Some(k @ ("local" | "cloud")) => Some(k.to_string()),
            _ => return Err(invalid_input("storageKind must be 'local' or 'cloud'")),
        },
    };
    let mcp_server_ids = check_nullable_string_list(obj, "mcpServerIds", 256)?;
    let skill_names = check_nullable_string_list(obj, "skillNames", MAX_BOT_SKILL_NAME_CHARS)?;
    let run_config = match obj.get("runConfig") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(v) => Some(Some(validate_bot_run_config_input(v)?)),
    };

    match action {
        BotManageAction::Create => {
            if name.is_none() {
                return Err(invalid_input("name is required for action=\"create\""));
            }
            if bot_id.is_some() {
                return Err(invalid_input("botId is not allowed for action=\"create\""));
            }
            if soul.is_some() && instructions.is_some() {
                return Err(invalid_input(
                    "Provide either soul or instructions on create, not both",
                ));
            }
            if storage_kind.is_some() && memory_id.is_some() {
                return Err(invalid_input(
                    "storageKind cannot be combined with memoryId",
                ));
            }
            for (field, is_null) in [
                ("memoryId", matches!(memory_id, Some(None))),
                ("mcpServerIds", matches!(mcp_server_ids, Some(None))),
                ("skillNames", matches!(skill_names, Some(None))),
                ("runConfig", matches!(run_config, Some(None))),
            ] {
                if is_null {
                    return Err(invalid_input(format!("{field} cannot be null on create")));
                }
            }
        }
        BotManageAction::Update => {
            if bot_id.is_none() {
                return Err(invalid_input("botId is required for action=\"update\""));
            }
            for forbidden in ["machineId", "instructions", "storageKind"] {
                if obj.contains_key(forbidden) {
                    return Err(invalid_input(format!(
                        "{forbidden} is not allowed for action=\"update\""
                    )));
                }
            }
            if soul.is_some() && matches!(memory_id, Some(None)) {
                return Err(invalid_input("Cannot update soul while unbinding memoryId"));
            }
            if !MUTABLE_UPDATE_FIELDS.iter().any(|f| obj.contains_key(*f)) {
                return Err(invalid_input(format!(
                    "Provide at least one field to update ({})",
                    MUTABLE_UPDATE_FIELDS.join(", ")
                )));
            }
        }
        BotManageAction::Archive | BotManageAction::Reset => {
            let label = if action == BotManageAction::Archive {
                "archive"
            } else {
                "reset"
            };
            if bot_id.is_none() {
                return Err(invalid_input(format!(
                    "botId is required for action=\"{label}\""
                )));
            }
            for forbidden in ALL_PAYLOAD_FIELDS {
                if obj.contains_key(*forbidden) {
                    return Err(invalid_input(format!(
                        "{forbidden} is not allowed for action=\"{label}\""
                    )));
                }
            }
        }
    }

    Ok(ValidatedBotManageInput {
        action,
        bot_id,
        name,
        description,
        soul,
        instructions,
        visibility,
        machine_id,
        agent_config_id,
        memory_id,
        storage_kind,
        mcp_server_ids,
        skill_names,
        run_config,
    })
}

fn validate_memory_repo_binding(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    memory_id: &str,
    requester_user_id: &str,
) -> PortResult<Value> {
    if !is_valid_memory_repo_id(memory_id) {
        return Err(invalid_input(format!(
            "Invalid Lody Memory repository ID: {memory_id}"
        )));
    }
    let room = workspace_flock_room(workspace_id);
    let Some(doc) = dp.flock_get_value(workspace_id, &room, &["memoryRepo", memory_id])? else {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("Lody Memory repository not found or not accessible: {memory_id}"),
        ));
    };
    let is_archived = doc.get("isArchived").and_then(Value::as_bool) == Some(true);
    let owner = doc.get("ownerUserId").and_then(Value::as_str).unwrap_or("");
    let visibility = doc.get("visibility").and_then(Value::as_str).unwrap_or("");
    let accessible = !is_archived && (visibility == "workspace" || owner == requester_user_id);
    if !accessible {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("Lody Memory repository not found or not accessible: {memory_id}"),
        ));
    }
    Ok(json!({
        "providerId": LODY_MEMORY_PROVIDER_ID,
        "memoryId": memory_id,
    }))
}

fn resolve_validated_mcp_server_ids(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    raw_ids: &[String],
) -> PortResult<Vec<String>> {
    if raw_ids.is_empty() {
        return Ok(Vec::new());
    }
    let room = workspace_flock_room(workspace_id);
    let rows = dp.flock_scan_prefix(workspace_id, &room, &["mcpServer"])?;
    let mut catalog: Vec<(String, String)> = Vec::new();
    for (key, val) in rows {
        if key.len() != 2 || key[0] != "mcpServer" {
            continue;
        }
        let id = val
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or(&key[1])
            .trim()
            .to_string();
        let name = val
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(&id)
            .trim()
            .to_string();
        if !id.is_empty() {
            catalog.push((id, name));
        }
    }

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for raw in raw_ids {
        let sel = raw.trim();
        let matched_id = catalog
            .iter()
            .find(|(id, _)| id == sel)
            .map(|(id, _)| id.clone())
            .or_else(|| {
                let by_name: Vec<_> = catalog
                    .iter()
                    .filter(|(_, name)| name.eq_ignore_ascii_case(sel))
                    .collect();
                (by_name.len() == 1).then(|| by_name[0].0.clone())
            })
            .ok_or_else(|| invalid_input(format!("Workspace MCP server not found: {sel}")))?;
        if seen.insert(matched_id.clone()) {
            out.push(matched_id);
        }
    }
    Ok(out)
}

#[derive(Debug, Clone)]
struct BotAgentSelection {
    id: String,
    cli_type: String,
    agent_type: String,
}

fn resolve_bot_agent_config_on_machine(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    requested_id: Option<&str>,
) -> PortResult<BotAgentSelection> {
    let raw_configs = dp.list_machine_agent_configs(workspace_id, machine_id)?;
    let mut all = Vec::new();
    for cfg in raw_configs {
        let Some(id) = cfg
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let name = cfg
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id);
        let cli_type = cfg
            .get("cliType")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let agent_type = cfg
            .get("agentType")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        all.push((
            id.to_string(),
            name.to_string(),
            cli_type.to_string(),
            agent_type.to_string(),
        ));
    }

    let mut supported: Vec<_> = all
        .iter()
        .filter(|(_, _, cli, agent)| is_bot_runtime_agent_allowed(Some(cli), Some(agent)))
        .cloned()
        .collect();
    supported.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

    if let Some(sel) = requested_id {
        let exact = all
            .iter()
            .find(|(id, _, _, _)| id == sel)
            .cloned()
            .or_else(|| {
                let by_name: Vec<_> = all
                    .iter()
                    .filter(|(_, name, _, _)| name.eq_ignore_ascii_case(sel))
                    .cloned()
                    .collect();
                if by_name.len() == 1 {
                    return Some(by_name[0].clone());
                }
                let by_prefix: Vec<_> = all
                    .iter()
                    .filter(|(id, _, _, _)| id.starts_with(sel))
                    .cloned()
                    .collect();
                (by_prefix.len() == 1).then(|| by_prefix[0].clone())
            });
        let Some((id, _, cli_type, agent_type)) = exact else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("Agent configuration not found on machine {machine_id}: {sel}."),
            ));
        };
        if !is_bot_runtime_agent_allowed(Some(&cli_type), Some(&agent_type)) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "[BOT_AGENT_UNSUPPORTED] Bots only run on Lody Agent. Choose a Lody Agent configuration.",
            ));
        }
        return Ok(BotAgentSelection {
            id,
            cli_type,
            agent_type,
        });
    }

    let Some((id, _, cli_type, agent_type)) = supported.into_iter().next() else {
        return Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            format!(
                "[BOT_AGENT_UNSUPPORTED] No Lody Agent configuration is available on machine {machine_id}. Configure Lody Agent in Settings first."
            ),
        ));
    };
    Ok(BotAgentSelection {
        id,
        cli_type,
        agent_type,
    })
}

#[allow(clippy::too_many_arguments)]
fn create_bot_session_meta_fields(
    session_id: &str,
    machine_id: &str,
    owner_user_id: &str,
    bot_id: Option<&str>,
    title: &str,
    agent: Option<&BotAgentSelection>,
    fallback_agent_config_id: Option<&str>,
    now_ms: u64,
    last_read_at: Option<u64>,
) -> BTreeMap<String, Value> {
    let mut fields = BTreeMap::new();
    fields.insert("id".to_string(), json!(session_id));
    fields.insert("machineId".to_string(), json!(machine_id));
    fields.insert(
        "createdAt".to_string(),
        json!(format_iso_utc_millis_u64(now_ms)),
    );
    fields.insert("userId".to_string(), json!(owner_user_id));
    fields.insert("status".to_string(), json!({ "type": "idle" }));
    fields.insert("isArchived".to_string(), json!(false));
    let bounded_title: String = title.chars().take(140).collect();
    fields.insert("title".to_string(), json!(bounded_title));
    fields.insert("titleSource".to_string(), json!("user"));
    let resolved_agent_id = agent
        .map(|a| a.id.as_str())
        .or(fallback_agent_config_id)
        .filter(|s| !s.is_empty());
    if let Some(aid) = resolved_agent_id {
        fields.insert("agentConfigId".to_string(), json!(aid));
    }
    fields.insert(
        "cliType".to_string(),
        json!(agent.map(|a| a.cli_type.as_str()).unwrap_or("builtin")),
    );
    fields.insert(
        "agentType".to_string(),
        json!(agent.map(|a| a.agent_type.as_str()).unwrap_or("sorbet")),
    );
    fields.insert("unreadMessageAt".to_string(), Value::Null);
    if let Some(read_at) = last_read_at {
        fields.insert("lastReadAt".to_string(), json!(read_at));
    }
    fields.insert(
        "bot".to_string(),
        create_session_bot_marker(bot_id, None, None, None, None),
    );
    fields
}

fn archive_session_best_effort(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
) {
    if let Ok(Some(_)) = dp.read_session_meta_fields_map(workspace_id, session_id) {
        let mut patch = BTreeMap::new();
        patch.insert("isArchived".to_string(), json!(true));
        if let Err(err) = dp.update_loro_session_meta_fields(workspace_id, session_id, &patch) {
            lody_telemetry::tracing::debug!(
                session_id = %session_id,
                error = %err.message,
                "mcp_bot_manage.archive_session_failed"
            );
        }
    }
}

impl DaemonRuntime {
    fn resolve_machine_for_bot_create(
        &self,
        dp: &dyn DataPlaneSyncPort,
        workspace_id: &WorkspaceId,
        requester_user_id: &str,
        requested_machine_id: Option<&str>,
    ) -> PortResult<String> {
        let machines = self.load_workspace_machines(dp, workspace_id)?;
        let selected = match requested_machine_id {
            None => machines
                .iter()
                .find(|m| m.id == self.deps.machine_id.0)
                .cloned()
                .unwrap_or(crate::mcp_catalog::MachineEntry {
                    id: self.deps.machine_id.0.clone(),
                    name: self.deps.machine_id.0.clone(),
                    owner_user_id: None,
                    host_type: None,
                    protocol_capabilities: json!({ "botSessions": 1 }),
                }),
            Some(sel) => {
                let exact = machines.iter().find(|m| m.id == sel).cloned().or_else(|| {
                    let by_name: Vec<_> = machines
                        .iter()
                        .filter(|m| m.name.eq_ignore_ascii_case(sel))
                        .cloned()
                        .collect();
                    if by_name.len() == 1 {
                        return Some(by_name[0].clone());
                    }
                    let by_prefix: Vec<_> = machines
                        .iter()
                        .filter(|m| m.id.starts_with(sel))
                        .cloned()
                        .collect();
                    (by_prefix.len() == 1).then(|| by_prefix[0].clone())
                });
                let Some(found) = exact else {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("Machine not found: {sel}."),
                    ));
                };
                found
            }
        };

        let allowed = self.can_access_machine(
            workspace_id,
            &UserId(requester_user_id.to_string()),
            &selected,
            None,
        )?;
        if !allowed {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("Access denied for target machine: {}", selected.id),
            ));
        }
        if let Some(caps) = selected.protocol_capabilities.as_object()
            && !caps.is_empty()
            && caps
                .get("botSessions")
                .and_then(Value::as_u64)
                .is_none_or(|v| v < 1)
        {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!(
                    "Machine \"{}\" does not advertise Bot session support. Update its Lody daemon first.",
                    selected.name
                ),
            ));
        }
        Ok(selected.id)
    }

    fn notify_workspace_and_meta(&self, workspace_id: &WorkspaceId) {
        if let Some(sink) = self.push_sink_slot.read().clone() {
            sink.notify_room_updated(&workspace_id.0, workspace_flock_room(workspace_id));
            sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
        }
    }

    pub(crate) async fn handle_bot_manage(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        args: &Value,
    ) -> PortResult<Value> {
        let validated = validate_bot_manage_input(args)?;
        let ctx = self.resolve_bot_tool_context(
            caller,
            workspace_id,
            session_id,
            BOT_MANAGE_TOOL_NAME,
            true,
            true,
        )?;
        let dp = self.require_data_plane()?;
        let req_uid = ctx.requester_user_id.as_str();

        match validated.action {
            BotManageAction::Create => {
                let existing = read_verified_workspace_bots(dp.as_ref(), &ctx.workspace_id)?;
                let active_specialists = existing
                    .iter()
                    .filter(|b| {
                        !b.is_archived()
                            && b.kind == BotKind::Specialist
                            && b.owner_user_id == req_uid
                    })
                    .count();
                if active_specialists >= BOT_LIST_MAX_ITEMS {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!(
                            "Active Specialist Bot limit ({BOT_LIST_MAX_ITEMS}) reached for this workspace. Archive an unused Specialist Bot first."
                        ),
                    ));
                }

                let target_machine_id = self.resolve_machine_for_bot_create(
                    dp.as_ref(),
                    &ctx.workspace_id,
                    req_uid,
                    validated.machine_id.as_deref(),
                )?;
                let agent = resolve_bot_agent_config_on_machine(
                    dp.as_ref(),
                    &ctx.workspace_id,
                    &target_machine_id,
                    validated.agent_config_id.as_deref(),
                )?;
                let mcp_server_ids = match validated.mcp_server_ids {
                    Some(Some(ref ids)) => Some(resolve_validated_mcp_server_ids(
                        dp.as_ref(),
                        &ctx.workspace_id,
                        ids,
                    )?),
                    _ => None,
                };

                let memory = if let Some(Some(ref mid)) = validated.memory_id {
                    let binding =
                        validate_memory_repo_binding(dp.as_ref(), &ctx.workspace_id, mid, req_uid)?;
                    if validated.soul.is_some() {
                        return Err(PortError::new(
                            PortErrorKind::CapabilityUnavailable,
                            "Lody Memory repository service is unavailable on this machine",
                        ));
                    }
                    Some(binding)
                } else if validated.soul.is_some()
                    || validated.instructions.is_some()
                    || validated.storage_kind.is_some()
                {
                    return Err(PortError::new(
                        PortErrorKind::CapabilityUnavailable,
                        "Lody Memory repository service is unavailable on this machine",
                    ));
                } else {
                    None
                };

                let now = self.deps.clock.now_server_epoch_ms().as_u64();
                let clean_name = validated.name.unwrap_or_default();
                let clean_description = validated.description.filter(|s| !s.is_empty());
                let skill_names = validated
                    .skill_names
                    .flatten()
                    .filter(|list| !list.is_empty());
                let bot_id = create_specialist_bot_id(req_uid, &self.deps.ids.next_uuid());
                let new_session_id = self.deps.ids.next_uuid();
                let meta_fields = create_bot_session_meta_fields(
                    &new_session_id,
                    &target_machine_id,
                    req_uid,
                    Some(&bot_id),
                    &clean_name,
                    Some(&agent),
                    None,
                    now,
                    None,
                );
                dp.create_loro_session_meta_if_absent(
                    &ctx.workspace_id,
                    &new_session_id,
                    &meta_fields,
                )?;

                let new_bot = WorkspaceBot {
                    v: WORKSPACE_BOT_VERSION,
                    id: bot_id,
                    kind: BotKind::Specialist,
                    owner_user_id: req_uid.to_string(),
                    visibility: validated.visibility.unwrap_or(BotVisibility::Private),
                    name: clean_name,
                    description: clean_description,
                    avatar_rev: None,
                    active_session_id: new_session_id.clone(),
                    machine_id: target_machine_id,
                    agent_config_id: Some(agent.id),
                    run_config: validated.run_config.flatten(),
                    memory,
                    mcp_server_ids,
                    skill_names,
                    is_archived: None,
                    created_at: now,
                    updated_at: now,
                    revision: 1,
                };

                if let Err(err) =
                    write_verified_workspace_bot(dp.as_ref(), &ctx.workspace_id, &new_bot)
                {
                    archive_session_best_effort(dp.as_ref(), &ctx.workspace_id, &new_session_id);
                    return Err(err);
                }
                self.notify_workspace_and_meta(&ctx.workspace_id);

                Ok(json!({
                    "ok": true,
                    "action": "create",
                    "bot": format_workspace_bot_for_mcp(&new_bot, req_uid, None, false),
                    "synced": true,
                }))
            }

            BotManageAction::Archive => {
                let bot_id = validated.bot_id.unwrap_or_default();
                let existing = read_owned_workspace_bot_strict(
                    dp.as_ref(),
                    &ctx.workspace_id,
                    &bot_id,
                    req_uid,
                    true,
                    true,
                )?;
                if existing.is_archived() {
                    return Ok(json!({
                        "ok": true,
                        "action": "archive",
                        "alreadyArchived": true,
                        "botId": existing.id,
                    }));
                }
                if existing.active_session_id == ctx.session_id.0 {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Cannot archive the currently active Bot conversation from inside itself. Archive it from your Primary Bot or another Bot instead.",
                    ));
                }
                let now = self.deps.clock.now_server_epoch_ms().as_u64();
                let archived_session_id = existing.active_session_id.clone();
                let archived_bot = WorkspaceBot {
                    avatar_rev: None,
                    is_archived: Some(true),
                    updated_at: now,
                    revision: existing.revision + 1,
                    ..existing
                };
                write_verified_workspace_bot(dp.as_ref(), &ctx.workspace_id, &archived_bot)?;
                archive_session_best_effort(dp.as_ref(), &ctx.workspace_id, &archived_session_id);
                self.notify_workspace_and_meta(&ctx.workspace_id);

                Ok(json!({
                    "ok": true,
                    "action": "archive",
                    "botId": archived_bot.id,
                    "archivedSessionId": archived_session_id,
                    "synced": true,
                }))
            }

            BotManageAction::Reset => {
                let bot_id = validated.bot_id.unwrap_or_default();
                let existing = read_owned_workspace_bot_strict(
                    dp.as_ref(),
                    &ctx.workspace_id,
                    &bot_id,
                    req_uid,
                    true,
                    false,
                )?;
                if existing.active_session_id == ctx.session_id.0 {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Cannot reset the currently active Bot conversation from inside itself. Reset it from your Primary Bot or another Bot instead.",
                    ));
                }
                let previous_session_id = existing.active_session_id.clone();
                let prev_last_read = dp
                    .read_session_meta_fields_map(&ctx.workspace_id, &previous_session_id)
                    .ok()
                    .flatten()
                    .and_then(|m| m.get("lastReadAt").and_then(Value::as_u64))
                    .unwrap_or(0);
                let matched_agent = resolve_bot_agent_config_on_machine(
                    dp.as_ref(),
                    &ctx.workspace_id,
                    &existing.machine_id,
                    existing.agent_config_id.as_deref(),
                )
                .ok()
                .or_else(|| {
                    resolve_bot_agent_config_on_machine(
                        dp.as_ref(),
                        &ctx.workspace_id,
                        &existing.machine_id,
                        None,
                    )
                    .ok()
                });
                let now = self.deps.clock.now_server_epoch_ms().as_u64();
                let new_session_id = self.deps.ids.next_uuid();
                let meta_fields = create_bot_session_meta_fields(
                    &new_session_id,
                    &existing.machine_id,
                    req_uid,
                    Some(&existing.id),
                    &existing.name,
                    matched_agent.as_ref(),
                    existing.agent_config_id.as_deref(),
                    now,
                    Some(prev_last_read.max(now)),
                );
                dp.create_loro_session_meta_if_absent(
                    &ctx.workspace_id,
                    &new_session_id,
                    &meta_fields,
                )?;
                let next_bot = WorkspaceBot {
                    active_session_id: new_session_id.clone(),
                    agent_config_id: matched_agent
                        .as_ref()
                        .map(|a| a.id.clone())
                        .or_else(|| existing.agent_config_id.clone()),
                    updated_at: now,
                    revision: existing.revision + 1,
                    ..existing
                };
                if let Err(err) =
                    write_verified_workspace_bot(dp.as_ref(), &ctx.workspace_id, &next_bot)
                {
                    archive_session_best_effort(dp.as_ref(), &ctx.workspace_id, &new_session_id);
                    return Err(err);
                }
                archive_session_best_effort(dp.as_ref(), &ctx.workspace_id, &previous_session_id);
                self.notify_workspace_and_meta(&ctx.workspace_id);

                Ok(json!({
                    "ok": true,
                    "action": "reset",
                    "bot": format_workspace_bot_for_mcp(&next_bot, req_uid, None, false),
                    "previousSessionId": previous_session_id,
                    "sessionId": new_session_id,
                    "synced": true,
                }))
            }

            BotManageAction::Update => {
                let bot_id = validated.bot_id.unwrap_or_default();
                let existing = read_owned_workspace_bot_strict(
                    dp.as_ref(),
                    &ctx.workspace_id,
                    &bot_id,
                    req_uid,
                    true,
                    false,
                )?;
                let next_agent_config_id = match validated.agent_config_id.as_deref() {
                    Some(sel) => Some(
                        resolve_bot_agent_config_on_machine(
                            dp.as_ref(),
                            &ctx.workspace_id,
                            &existing.machine_id,
                            Some(sel),
                        )?
                        .id,
                    ),
                    None => existing.agent_config_id.clone(),
                };
                let next_mcp_server_ids = match validated.mcp_server_ids {
                    Some(None) => None,
                    Some(Some(ref ids)) => Some(resolve_validated_mcp_server_ids(
                        dp.as_ref(),
                        &ctx.workspace_id,
                        ids,
                    )?),
                    None => existing.mcp_server_ids.clone(),
                };
                let next_skill_names = match validated.skill_names {
                    Some(None) => None,
                    Some(Some(list)) => (!list.is_empty()).then_some(list),
                    None => existing.skill_names.clone(),
                };
                let next_run_config = match validated.run_config {
                    Some(None) => None,
                    Some(Some(rc)) => Some(rc),
                    None => existing.run_config.clone(),
                };
                let next_memory = match validated.memory_id {
                    Some(None) => None,
                    Some(Some(ref mid)) => Some(validate_memory_repo_binding(
                        dp.as_ref(),
                        &ctx.workspace_id,
                        mid,
                        req_uid,
                    )?),
                    None => existing.memory.clone(),
                };
                if validated.soul.is_some() {
                    return Err(PortError::new(
                        PortErrorKind::CapabilityUnavailable,
                        "Lody Memory repository service is unavailable on this machine",
                    ));
                }

                let next_name = validated.name.unwrap_or_else(|| existing.name.clone());
                let renamed = next_name != existing.name;
                let next_description = match validated.description {
                    Some(d) => (!d.is_empty()).then_some(d),
                    None => existing.description.clone(),
                };
                let now = self.deps.clock.now_server_epoch_ms().as_u64();
                let updated_bot = WorkspaceBot {
                    visibility: validated.visibility.unwrap_or(existing.visibility),
                    name: next_name.clone(),
                    description: next_description,
                    agent_config_id: next_agent_config_id,
                    run_config: next_run_config,
                    memory: next_memory,
                    mcp_server_ids: next_mcp_server_ids,
                    skill_names: next_skill_names,
                    updated_at: now,
                    revision: existing.revision + 1,
                    ..existing
                };
                write_verified_workspace_bot(dp.as_ref(), &ctx.workspace_id, &updated_bot)?;
                if renamed {
                    let mut patch = BTreeMap::new();
                    patch.insert("title".to_string(), json!(next_name));
                    if let Err(err) = dp.update_loro_session_meta_fields(
                        &ctx.workspace_id,
                        &updated_bot.active_session_id,
                        &patch,
                    ) {
                        lody_telemetry::tracing::debug!(
                            error = %err.message,
                            "mcp_bot_manage.rename_session_failed"
                        );
                    }
                }
                self.notify_workspace_and_meta(&ctx.workspace_id);

                Ok(json!({
                    "ok": true,
                    "action": "update",
                    "bot": format_workspace_bot_for_mcp(&updated_bot, req_uid, None, false),
                    "synced": true,
                }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bot_catalog::write_verified_workspace_bot;
    use crate::test_support::noop_deps;
    use lody_engine::LoroEngineHub;
    use lody_ports::{MachineId, create_session_bot_marker, derive_primary_bot_id};
    use std::sync::Arc;

    struct BotManageTestHarness {
        hub: Arc<LoroEngineHub>,
        runtime: DaemonRuntime,
    }

    impl BotManageTestHarness {
        fn new(machine_id: MachineId) -> Self {
            let hub = LoroEngineHub::in_memory(machine_id.clone());
            let deps = noop_deps(machine_id);
            let runtime = DaemonRuntime::new(deps)
                .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
            Self { hub, runtime }
        }
    }

    fn seed_primary_and_sorbet(
        harness: &BotManageTestHarness,
        ws: &WorkspaceId,
        machine_id: &str,
        owner: &str,
        primary_sid: &str,
    ) -> String {
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{machine_id}", ws.0),
        };
        let sorbet_cfg = json!({
            "id": "agent-sorbet",
            "machineId": machine_id,
            "name": "Lody Agent",
            "cliType": "builtin",
            "agentType": "sorbet",
            "env": {}
        });
        harness
            .hub
            .flock_put_batch(
                ws,
                &mf_room,
                &[(&["agentConfig", "agent-sorbet"], &sorbet_cfg)],
            )
            .expect("seed sorbet config");

        let primary_id = derive_primary_bot_id(&ws.0, owner);
        let primary = WorkspaceBot {
            v: 1,
            id: primary_id.clone(),
            kind: BotKind::Primary,
            owner_user_id: owner.to_string(),
            visibility: BotVisibility::Workspace,
            name: "Zelda".to_string(),
            description: None,
            avatar_rev: None,
            active_session_id: primary_sid.to_string(),
            machine_id: machine_id.to_string(),
            agent_config_id: Some("agent-sorbet".to_string()),
            run_config: None,
            memory: None,
            mcp_server_ids: None,
            skill_names: None,
            is_archived: None,
            created_at: 1000,
            updated_at: 1000,
            revision: 1,
        };
        write_verified_workspace_bot(harness.hub.as_ref(), ws, &primary).expect("write primary");

        let mut meta = BTreeMap::new();
        meta.insert("id".to_string(), json!(primary_sid));
        meta.insert("machineId".to_string(), json!(machine_id));
        meta.insert("userId".to_string(), json!(owner));
        meta.insert("cliType".to_string(), json!("builtin"));
        meta.insert("agentType".to_string(), json!("sorbet"));
        meta.insert(
            "bot".to_string(),
            create_session_bot_marker(Some(&primary_id), None, None, None, None),
        );
        harness
            .hub
            .create_loro_session_meta_if_absent(ws, primary_sid, &meta)
            .expect("create primary meta");
        primary_id
    }

    #[tokio::test]
    async fn bot_manage_full_lifecycle_and_security_guards() {
        let mid = "m-manage";
        let harness = BotManageTestHarness::new(MachineId(mid.to_string()));
        let ws = WorkspaceId("ws-manage".to_string());
        let primary_sid = SessionId("s-primary".to_string());
        let primary_id = seed_primary_and_sorbet(&harness, &ws, mid, "user-alice", &primary_sid.0);

        let owner_caller = VerifiedPrincipal::AgentSession {
            workspace_id: ws.clone(),
            session_id: primary_sid.clone(),
            machine_id: MachineId(mid.to_string()),
            account_id: Some(UserId("user-alice".to_string())),
        };

        // 1. Create specialist bot
        let created = harness
            .runtime
            .handle_bot_manage(
                &owner_caller,
                &ws,
                &primary_sid,
                &json!({
                    "action": "create",
                    "name": "PR Bot",
                    "description": "Monitors PRs",
                    "visibility": "workspace",
                    "runConfig": { "modelId": "gpt-5", "configOptionValues": { "thought_level": "high" } }
                }),
            )
            .await
            .expect("create specialist");
        assert_eq!(created["ok"], json!(true));
        assert_eq!(created["action"], json!("create"));
        let spec_id = created["bot"]["botId"].as_str().expect("botId").to_string();
        let spec_sid = created["bot"]["sessionId"]
            .as_str()
            .expect("sessionId")
            .to_string();
        assert!(spec_id.starts_with("bot:specialist:user-alice:"));
        assert_eq!(created["bot"]["revision"], json!(1));

        // 2. Teammate calling lody_bot_manage inside workspace-shared specialist is rejected
        let teammate_caller = VerifiedPrincipal::AgentSession {
            workspace_id: ws.clone(),
            session_id: SessionId(spec_sid.clone()),
            machine_id: MachineId(mid.to_string()),
            account_id: Some(UserId("user-bob".to_string())),
        };
        let err_member = harness
            .runtime
            .handle_bot_manage(
                &teammate_caller,
                &ws,
                &SessionId(spec_sid.clone()),
                &json!({ "action": "update", "botId": spec_id, "name": "Hijacked" }),
            )
            .await
            .expect_err("teammate must be denied lody_bot_manage");
        assert_eq!(err_member.kind, PortErrorKind::Forbidden);

        // 3. Primary bot cannot be modified/archived via lody_bot_manage
        let err_primary = harness
            .runtime
            .handle_bot_manage(
                &owner_caller,
                &ws,
                &primary_sid,
                &json!({ "action": "archive", "botId": primary_id }),
            )
            .await
            .expect_err("primary bot cannot be archived");
        assert!(err_primary.message().contains("Only Specialist Bots"));

        // 4. Self-reset and self-archive denied
        let spec_owner_caller = VerifiedPrincipal::AgentSession {
            workspace_id: ws.clone(),
            session_id: SessionId(spec_sid.clone()),
            machine_id: MachineId(mid.to_string()),
            account_id: Some(UserId("user-alice".to_string())),
        };
        let err_self_reset = harness
            .runtime
            .handle_bot_manage(
                &spec_owner_caller,
                &ws,
                &SessionId(spec_sid.clone()),
                &json!({ "action": "reset", "botId": spec_id }),
            )
            .await
            .expect_err("self-reset must be denied");
        assert!(err_self_reset.message().contains("from inside itself"));

        // 5. Update name & clear runConfig
        let updated = harness
            .runtime
            .handle_bot_manage(
                &owner_caller,
                &ws,
                &primary_sid,
                &json!({ "action": "update", "botId": spec_id, "name": "Release Bot", "runConfig": null }),
            )
            .await
            .expect("update specialist");
        assert_eq!(updated["bot"]["name"], json!("Release Bot"));
        assert_eq!(updated["bot"]["revision"], json!(2));
        assert!(updated["bot"].get("runConfig").is_none());

        // 6. Reset creates fresh session and archives previous session
        let reset = harness
            .runtime
            .handle_bot_manage(
                &owner_caller,
                &ws,
                &primary_sid,
                &json!({ "action": "reset", "botId": spec_id }),
            )
            .await
            .expect("reset specialist");
        assert_eq!(reset["previousSessionId"], json!(spec_sid));
        let new_sid = reset["sessionId"].as_str().expect("new sessionId");
        assert_ne!(new_sid, spec_sid);
        let old_meta = harness
            .hub
            .read_session_meta_fields_map(&ws, &spec_sid)
            .expect("read old meta")
            .expect("old meta");
        assert_eq!(old_meta["isArchived"], json!(true));

        // 7. Archive and idempotent re-archive
        let archived = harness
            .runtime
            .handle_bot_manage(
                &owner_caller,
                &ws,
                &primary_sid,
                &json!({ "action": "archive", "botId": spec_id }),
            )
            .await
            .expect("archive specialist");
        assert_eq!(archived["archivedSessionId"], json!(new_sid));
        let archived_again = harness
            .runtime
            .handle_bot_manage(
                &owner_caller,
                &ws,
                &primary_sid,
                &json!({ "action": "archive", "botId": spec_id }),
            )
            .await
            .expect("re-archive idempotent");
        assert_eq!(archived_again["alreadyArchived"], json!(true));
    }
}
