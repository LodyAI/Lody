use crate::DaemonRuntime;
use crate::app_service::git_hosts::protocol::normalize_repo_path_segments;
use crate::app_service::git_hosts::types::{DEFAULT_GITLAB_BASE_URL, normalize_git_host_base_url};
use crate::mcp_catalog_helpers::{ParsedAgentRole, ParsedRoleTarget, resolve_agent_role_selector};
use crate::text::non_empty_trimmed_owned;
use lody_app::{McpCreateRequest, McpStructuredError};
use lody_ports::backend::GithubRepository;
use lody_ports::{DataPlaneSyncPort, PortError, PortResult, UserId, WorkspaceId};
use serde_json::{Map, Value, json};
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

const GIT_HOST_CONTROL_MR_PROTOCOL_VERSION: u64 = 2;

pub(crate) fn check_remote_gitlab_capability(
    caps: Option<&Map<String, Value>>,
    target_machine_id: &str,
) -> Result<(), McpStructuredError> {
    let version = caps
        .and_then(|c| c.get("gitHostControl"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if version < GIT_HOST_CONTROL_MR_PROTOCOL_VERSION {
        return Err(err_struct(
            "UNSUPPORTED",
            format!(
                "Target machine {target_machine_id} does not support managed GitLab worktrees (update Lody on that machine)."
            ),
            false,
        ));
    }
    Ok(())
}

pub(crate) fn resolve_gitlab_project(
    context: &Map<String, Value>,
) -> Result<Value, McpStructuredError> {
    let invalid = || {
        err_struct(
            "INVALID_INPUT",
            "Invalid GitLab repository reference: expected a valid repo path (e.g. group/repo), optional http(s) baseUrl, and optional base branch.",
            false,
        )
    };
    if context.get("kind").and_then(Value::as_str) != Some("gitlab")
        || context
            .keys()
            .any(|k| !matches!(k.as_str(), "kind" | "repo" | "baseUrl" | "branch"))
    {
        return Err(invalid());
    }
    let repo_segments = context
        .get("repo")
        .and_then(Value::as_str)
        .and_then(normalize_repo_path_segments)
        .ok_or_else(invalid)?;
    let base_url = match context.get("baseUrl") {
        None | Some(Value::Null) => DEFAULT_GITLAB_BASE_URL.to_string(),
        Some(Value::String(s)) => normalize_git_host_base_url(s).ok_or_else(invalid)?,
        Some(_) => return Err(invalid()),
    };
    let branch = match context.get("branch") {
        None | Some(Value::Null) => "main",
        Some(Value::String(s))
            if !s.trim().is_empty()
                && !s.trim().starts_with('-')
                && !s.contains(['\0', '\r', '\n']) =>
        {
            s.trim()
        }
        Some(_) => return Err(invalid()),
    };
    Ok(json!({
        "kind": "gitlab",
        "remoteRepo": {
            "provider": "gitlab",
            "baseUrl": base_url,
            "repoPath": repo_segments.join("/"),
        },
        "branch": branch,
    }))
}

fn summarize_managed_remote_project(project: &Value) -> Option<Value> {
    let obj = project.as_object()?;
    let branch = non_empty_trimmed_owned(obj.get("branch").and_then(Value::as_str));
    match obj.get("kind").and_then(Value::as_str)? {
        "github" => {
            let repo = non_empty_trimmed_owned(obj.get("repoFullName").and_then(Value::as_str))?;
            let mut out = Map::from_iter([
                ("kind".to_string(), json!("github")),
                ("repo".to_string(), json!(repo)),
            ]);
            if let Some(b) = branch {
                out.insert("branch".to_string(), json!(b));
            }
            Some(Value::Object(out))
        }
        "gitlab" => {
            let remote = obj.get("remoteRepo")?.as_object()?;
            let repo = non_empty_trimmed_owned(remote.get("repoPath").and_then(Value::as_str))?;
            let base_url = non_empty_trimmed_owned(remote.get("baseUrl").and_then(Value::as_str))?;
            let mut out = Map::from_iter([
                ("kind".to_string(), json!("gitlab")),
                ("repo".to_string(), json!(repo)),
                ("baseUrl".to_string(), json!(base_url)),
            ]);
            if let Some(b) = branch {
                out.insert("branch".to_string(), json!(b));
            }
            Some(Value::Object(out))
        }
        _ => None,
    }
}

fn linked_github_repo_from_local_project(project: &Value) -> Option<String> {
    let obj = project.as_object()?;
    if obj.get("kind").and_then(Value::as_str) != Some("local") {
        return None;
    }
    if let Some(repo) = obj
        .get("githubRepoFullName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| GithubRepository::valid_full_name(s))
    {
        return Some(repo.to_string());
    }
    let remote = obj.get("remoteRepo")?.as_object()?;
    if remote.get("provider").and_then(Value::as_str) != Some("github") {
        return None;
    }
    remote
        .get("repoPath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| GithubRepository::valid_full_name(s))
        .map(ToOwned::to_owned)
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn apply_role_work_context_inheritance(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    requester_uid: &UserId,
    invoking_machine_id: &str,
    invoking_raw_project: Option<&Value>,
    target_machine_id: &str,
    explicit_use_current_session_as_parent: Option<bool>,
    explicit_work_context: Option<&Value>,
    standalone: bool,
    has_parent_conversation_id: bool,
) -> (Option<Value>, Option<bool>) {
    if explicit_work_context.is_some() || explicit_use_current_session_as_parent == Some(true) {
        return (None, explicit_use_current_session_as_parent);
    }
    let Some(project) = invoking_raw_project else {
        return (None, explicit_use_current_session_as_parent);
    };
    if let Some(remote_wc) = summarize_managed_remote_project(project) {
        return (Some(remote_wc), explicit_use_current_session_as_parent);
    }
    if project.get("kind").and_then(Value::as_str) == Some("local") {
        if target_machine_id == invoking_machine_id
            && explicit_use_current_session_as_parent.is_none()
            && !standalone
            && !has_parent_conversation_id
        {
            return (None, Some(true));
        }
        if target_machine_id != invoking_machine_id
            && let Some(linked) = linked_github_repo_from_local_project(project)
            && let Ok(repos) = runtime
                .github_repositories(workspace_id, requester_uid, Some(&linked), None)
                .await
            && let Some(matched) = repos
                .into_iter()
                .find(|r| r.full_name.eq_ignore_ascii_case(&linked))
        {
            return (
                Some(json!({ "kind": "github", "repo": matched.full_name })),
                explicit_use_current_session_as_parent,
            );
        }
    }
    (None, explicit_use_current_session_as_parent)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_gitlab_project_normalizes_defaults_and_rejects_invalid_inputs() {
        let def = resolve_gitlab_project(
            json!({ "kind": "gitlab", "repo": "group/sub/app.git" })
                .as_object()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            def,
            json!({
                "kind": "gitlab",
                "remoteRepo": {
                    "provider": "gitlab",
                    "baseUrl": "https://gitlab.com",
                    "repoPath": "group/sub/app",
                },
                "branch": "main",
            })
        );

        let custom = resolve_gitlab_project(
            json!({
                "kind": "gitlab",
                "repo": "/team/api.git/",
                "baseUrl": "https://git.corp.example:8443/gitlab/",
                "branch": "release/2.0",
            })
            .as_object()
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            custom,
            json!({
                "kind": "gitlab",
                "remoteRepo": {
                    "provider": "gitlab",
                    "baseUrl": "https://git.corp.example:8443/gitlab",
                    "repoPath": "team/api",
                },
                "branch": "release/2.0",
            })
        );

        for bad in [
            json!({ "kind": "gitlab", "repo": "single" }),
            json!({ "kind": "gitlab", "repo": "org/repo", "baseUrl": "ftp://git.example" }),
            json!({ "kind": "gitlab", "repo": "org/repo", "branch": "-bad" }),
            json!({ "kind": "gitlab", "repo": "org/repo", "extra": true }),
        ] {
            let err = resolve_gitlab_project(bad.as_object().unwrap()).unwrap_err();
            assert_eq!(err.code, "INVALID_INPUT", "expected rejection for {bad}");
        }
    }

    #[test]
    fn check_remote_gitlab_capability_requires_v2() {
        assert!(check_remote_gitlab_capability(None, "m-2").is_err());
        let v1 = json!({ "gitHostControl": 1 });
        assert!(check_remote_gitlab_capability(v1.as_object(), "m-2").is_err());
        let v2 = json!({ "gitHostControl": 2 });
        assert!(check_remote_gitlab_capability(v2.as_object(), "m-2").is_ok());
    }

    #[test]
    fn role_project_helpers_match_ts_rules() {
        let gh = json!({ "kind": "github", "repoFullName": "Org/Repo", "branch": "dev" });
        assert_eq!(
            summarize_managed_remote_project(&gh),
            Some(json!({ "kind": "github", "repo": "Org/Repo", "branch": "dev" }))
        );
        let gl = json!({
            "kind": "gitlab",
            "remoteRepo": {
                "provider": "gitlab",
                "baseUrl": "https://git.example.com",
                "repoPath": "team/sub/svc",
            },
            "branch": "main",
        });
        assert_eq!(
            summarize_managed_remote_project(&gl),
            Some(json!({
                "kind": "gitlab",
                "repo": "team/sub/svc",
                "baseUrl": "https://git.example.com",
                "branch": "main",
            }))
        );
        let local_linked = json!({
            "kind": "local",
            "localProjectId": "p1",
            "githubRepoFullName": "Org/Linked",
        });
        assert_eq!(summarize_managed_remote_project(&local_linked), None);
        assert_eq!(
            linked_github_repo_from_local_project(&local_linked).as_deref(),
            Some("Org/Linked")
        );
        let local_remote_gh = json!({
            "kind": "local",
            "localProjectId": "p1",
            "remoteRepo": {
                "provider": "github",
                "baseUrl": "https://github.com",
                "repoPath": "Org/ViaRemote",
            },
        });
        assert_eq!(
            linked_github_repo_from_local_project(&local_remote_gh).as_deref(),
            Some("Org/ViaRemote")
        );
        let local_remote_gl = json!({
            "kind": "local",
            "localProjectId": "p1",
            "remoteRepo": {
                "provider": "gitlab",
                "baseUrl": "https://gitlab.com",
                "repoPath": "team/app",
            },
        });
        assert_eq!(
            linked_github_repo_from_local_project(&local_remote_gl),
            None
        );
    }
}
