use crate::DaemonRuntime;
use crate::mcp_catalog_helpers::{ParsedAgentRole, ParsedRoleTarget, resolve_agent_role_selector};
use crate::text::non_empty_trimmed_owned;
use lody_app::{McpCreateRequest, McpStructuredError};
use lody_ports::{DataPlaneSyncPort, PortError, PortResult, UserId, WorkspaceId};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

use super::{canonicalize_json, err_struct};

#[derive(Debug, Clone)]
pub(super) struct ResolvedMcpRole {
    pub(super) role_id: String,
    pub(super) revision: u64,
    pub(super) snapshot: Value,
    pub(super) prompt_prefix: Option<String>,
    pub(super) target: ParsedRoleTarget,
}

pub(super) struct McpCreateCanonicalInput<'a> {
    pub(super) workspace_id: &'a str,
    pub(super) invoking_session_id: &'a str,
    pub(super) machine_id: &'a str,
    pub(super) prompt: &'a str,
    pub(super) work_context: &'a Value,
    pub(super) agent_config_id: &'a str,
    pub(super) resolved_role: Option<&'a ResolvedMcpRole>,
    pub(super) title: Option<String>,
    pub(super) standalone: bool,
    pub(super) parent_conversation_id: &'a Option<Value>,
    pub(super) use_current_session_as_parent: Option<bool>,
    pub(super) delivery_mode: Option<String>,
    pub(super) mode_id: Option<&'a str>,
    pub(super) model_id: Option<&'a str>,
    pub(super) config_option_values: &'a Option<Value>,
    pub(super) mcp_server_ids: &'a Option<Vec<String>>,
    pub(super) deadline_seconds: &'a Option<Value>,
}

pub(super) fn compose_agent_turn_prompt(
    agent_prompt: Option<&str>,
    role_prefix: Option<&str>,
    authored_prompt: &str,
) -> String {
    [agent_prompt, role_prefix, Some(authored_prompt)]
        .into_iter()
        .flatten()
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub(super) fn build_mcp_session_create_canonical_command(
    input: &McpCreateCanonicalInput<'_>,
) -> Value {
    let mut obj = serde_json::Map::from_iter([
        ("kind".to_string(), json!("session_create")),
        ("workspaceId".to_string(), json!(input.workspace_id)),
        (
            "requesterSessionId".to_string(),
            json!(input.invoking_session_id),
        ),
        ("machineId".to_string(), json!(input.machine_id)),
        ("prompt".to_string(), json!(input.prompt)),
        ("workContext".to_string(), input.work_context.clone()),
        ("agentConfigId".to_string(), json!(input.agent_config_id)),
        ("title".to_string(), json!(input.title)),
        ("standalone".to_string(), json!(input.standalone)),
        (
            "parentConversationId".to_string(),
            json!(input.parent_conversation_id),
        ),
        (
            "useCurrentSessionAsParent".to_string(),
            json!(input.use_current_session_as_parent),
        ),
        ("deliveryMode".to_string(), json!(input.delivery_mode)),
        ("modeId".to_string(), json!(input.mode_id)),
        ("modelId".to_string(), json!(input.model_id)),
        (
            "configOptionValues".to_string(),
            json!(input.config_option_values),
        ),
        ("mcpServerIds".to_string(), json!(input.mcp_server_ids)),
        ("deadlineSeconds".to_string(), json!(input.deadline_seconds)),
    ]);
    if let Some(role) = input.resolved_role {
        obj.insert("agentRoleId".to_string(), json!(role.role_id));
        obj.insert("agentRoleRevision".to_string(), json!(role.revision));
        obj.insert("agentRoleSnapshot".to_string(), role.snapshot.clone());
        if let Some(ref prefix) = role.prompt_prefix
            && !prefix.trim().is_empty()
        {
            obj.insert("agentRolePromptPrefix".to_string(), json!(prefix));
        }
    }
    canonicalize_json(&Value::Object(obj))
}

pub(super) fn resolve_mcp_session_create_role(
    runtime: &DaemonRuntime,
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    requester_uid: &UserId,
    local_machine_id: &str,
    req: &McpCreateRequest,
) -> PortResult<Result<Option<ResolvedMcpRole>, McpStructuredError>> {
    let Some(role_selector) = non_empty_trimmed_owned(req.agent_role_id.as_deref()) else {
        return Ok(Ok(None));
    };

    let readable_roles: Vec<ParsedAgentRole> = runtime
        .load_readable_agent_roles(data_plane, workspace_id, requester_uid)
        .map_err(|e| PortError::new(e.kind(), e.message().to_string()))?;
    let all_machines = runtime
        .load_workspace_machines(data_plane, workspace_id)
        .map_err(|e| PortError::new(e.kind(), e.message().to_string()))?;

    let mut machine_names = BTreeMap::new();
    let mut authorized_ids = BTreeSet::new();
    let mut local_machine_listed = false;
    for m in all_machines {
        if m.id == local_machine_id {
            local_machine_listed = true;
        }
        machine_names.insert(m.id.clone(), m.name.clone());
        if runtime.can_access_machine(workspace_id, requester_uid, &m, None)? {
            authorized_ids.insert(m.id);
        }
    }
    if !local_machine_listed {
        authorized_ids.insert(local_machine_id.to_string());
    }

    let (resolved_role_id, implied_machine) = match resolve_agent_role_selector(
        &role_selector,
        &readable_roles,
        &machine_names,
        &authorized_ids,
    ) {
        Ok(res) => res,
        Err(e) => return Ok(Err(e)),
    };
    let Some(role) = readable_roles
        .into_iter()
        .find(|r| r.id == resolved_role_id)
    else {
        return Ok(Err(err_struct(
            "AGENT_ROLE_NOT_FOUND",
            format!("Agent Role '{role_selector}' does not exist in workspace catalog"),
            false,
        )));
    };

    let explicit_machine =
        non_empty_trimmed_owned(req.agent_role_machine_id.as_deref()).map(|raw| {
            if role.targets.iter().any(|t| t.machine_id == raw) {
                raw
            } else {
                let lower = raw.to_ascii_lowercase();
                let name_matches: Vec<String> = role
                    .targets
                    .iter()
                    .filter(|t| {
                        machine_names
                            .get(&t.machine_id)
                            .is_some_and(|n| n.trim().to_ascii_lowercase() == lower)
                    })
                    .map(|t| t.machine_id.clone())
                    .collect();
                if name_matches.len() == 1 {
                    name_matches.into_iter().next().unwrap_or(raw)
                } else {
                    raw
                }
            }
        });
    if let (Some(explicit), Some(implied)) = (&explicit_machine, &implied_machine)
        && explicit != implied
    {
        return Ok(Err(err_struct(
            "INVALID_INPUT",
            format!(
                "agentRoleId target machine '{implied}' conflicts with agentRoleMachineId '{explicit}'"
            ),
            false,
        )));
    }
    let chosen_machine = explicit_machine.or(implied_machine);
    let target_machines = role
        .targets
        .iter()
        .map(|t| t.machine_id.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    if chosen_machine.is_none() && role.targets.len() > 1 {
        return Ok(Err(err_struct(
            "AGENT_ROLE_MACHINE_REQUIRED",
            format!(
                "Agent Role {} runs on several machines; pass agentRoleMachineId (one of: {target_machines}).",
                role.id
            ),
            false,
        )));
    }
    let target = match chosen_machine {
        Some(ref mid) => match role.targets.iter().find(|t| t.machine_id == *mid) {
            Some(t) => t.clone(),
            None => {
                return Ok(Err(err_struct(
                    "AGENT_ROLE_MACHINE_NOT_FOUND",
                    format!(
                        "Agent Role {} does not run on machine {mid} (machines: {target_machines}).",
                        role.id
                    ),
                    false,
                )));
            }
        },
        None => match role.targets.first() {
            Some(t) => t.clone(),
            None => {
                return Ok(Err(err_struct(
                    "AGENT_ROLE_MACHINE_NOT_FOUND",
                    format!("Agent Role {} has no configured target machine.", role.id),
                    false,
                )));
            }
        },
    };
    if !authorized_ids.contains(&target.machine_id) {
        return Ok(Err(err_struct(
            "SESSION_PERMISSION_DENIED",
            format!(
                "Caller does not have access to target machine '{}'",
                target.machine_id
            ),
            false,
        )));
    }
    let snapshot = json!({
        "id": role.id,
        "revision": role.revision,
        "name": role.name,
        "emoji": role.emoji,
    });
    Ok(Ok(Some(ResolvedMcpRole {
        role_id: role.id,
        revision: role.revision,
        snapshot,
        prompt_prefix: role.prompt_prefix,
        target,
    })))
}
