//! Preparation of a new session, shared by single and batch `lody_session_create`.
//!
//! The steps run in this order, and none of them writes the session:
//! 1. [`DaemonRuntime::select_create_target`] reads the request: role, machine, placement and
//!    agent selector.
//! 2. [`DaemonRuntime::resolve_create`] looks that selection up on the target machine.
//! 3. [`DaemonRuntime::build_new_session`] builds the session meta and the first turn's input.
//!
//! Single create compares a retry with its stored operation between 1 and 2, and takes the session
//! and turn ids from the stored operation before 3.

use super::mcp_session_orchestration_media::{McpExtraCallMeta, resolve_run_config_for_agent};
use super::mcp_session_role::{
    ResolvedMcpRole, apply_role_work_context_inheritance, compose_agent_turn_prompt,
    parse_gitlab_work_context, resolve_mcp_session_create_role,
};
use super::{
    canonicalize_json, derive_session_title, err_struct, normalize_mcp_server_ids,
    resolve_agent_config,
};
use crate::DaemonRuntime;
use crate::mcp_cloud_wake::BatchCloudWakeCache;
use crate::mcp_session_read_helpers::{
    NormalizedSessionMeta, format_iso_millis, resolve_root_conversation_id,
};
use crate::text::non_empty_trimmed_owned;
use lody_app::{McpCreateRequest, McpStructuredError};
use lody_ports::{DataPlaneSyncPort, PortResult, UserId};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// One session to create, and the state of the session that asked for it.
pub(super) struct CreateInput<'a> {
    pub(super) req: &'a McpCreateRequest,
    pub(super) prompt: &'a str,
    pub(super) extra_meta: &'a McpExtraCallMeta,
    /// Resolved attachment paths. Batch items have none.
    pub(super) attachments: &'a [String],
    pub(super) requester_uid: &'a UserId,
    pub(super) data_plane: &'a Arc<dyn DataPlaneSyncPort>,
    pub(super) metas: &'a BTreeMap<String, NormalizedSessionMeta>,
    pub(super) raw_fields: &'a BTreeMap<String, Map<String, Value>>,
    pub(super) chain_depth: u32,
}

impl CreateInput<'_> {
    fn invoking_meta(&self) -> Option<&NormalizedSessionMeta> {
        self.metas.get(&self.req.invoking_session_id.0)
    }
}

enum Placement {
    /// No parent field is written.
    Default,
    TopLevel,
    Under(String),
    TabOfInvokingSession,
}

struct CreateRunConfig {
    mode_id: Option<String>,
    model_id: Option<String>,
    config_option_values: Option<Value>,
    memory: Option<Value>,
}

impl CreateRunConfig {
    fn from_role(role: &ResolvedMcpRole) -> Self {
        let config = &role.target.run_config;
        Self {
            mode_id: non_empty_trimmed_owned(config.get("modeId").and_then(Value::as_str)),
            model_id: non_empty_trimmed_owned(config.get("modelId").and_then(Value::as_str)),
            config_option_values: config
                .get("configOptionValues")
                .and_then(Value::as_object)
                .filter(|m| !m.is_empty())
                .map(|m| Value::Object(m.clone())),
            memory: config.get("memory").filter(|v| v.is_object()).cloned(),
        }
    }
}

/// What the request asks for, before anything is looked up on the target machine.
pub(super) struct CreateSelection {
    pub(super) role: Option<ResolvedMcpRole>,
    pub(super) machine_id: String,
    pub(super) is_remote: bool,
    pub(super) standalone: bool,
    work_context: Map<String, Value>,
    use_current_session_as_parent: Option<bool>,
    placement: Placement,
    pub(super) agent_config_selector: String,
}

impl CreateSelection {
    pub(super) fn work_context_kind(&self) -> Option<&str> {
        work_context_kind(&self.work_context)
    }

    /// The canonical command built from the raw selectors, for matching a retry before the target
    /// is looked up.
    pub(super) fn unresolved_command(&self, input: &CreateInput<'_>) -> Value {
        let run_config = match &self.role {
            Some(role) => CreateRunConfig::from_role(role),
            None => CreateRunConfig {
                mode_id: non_empty_trimmed_owned(input.req.mode_id.as_deref()),
                model_id: non_empty_trimmed_owned(input.req.model_id.as_deref()),
                config_option_values: input
                    .req
                    .config_option_values
                    .as_ref()
                    .filter(|values| !values.is_empty())
                    .map(|values| json!(values)),
                memory: None,
            },
        };
        self.command(
            input,
            &self.agent_config_selector,
            &run_config,
            input.req.mcp_server_ids.as_deref(),
        )
    }

    fn command(
        &self,
        input: &CreateInput<'_>,
        agent_config_id: &str,
        run_config: &CreateRunConfig,
        mcp_server_ids: Option<&[String]>,
    ) -> Value {
        let req = input.req;
        let mut command = json!({
            "kind": "session_create",
            "workspaceId": req.workspace_id.0,
            "requesterSessionId": req.invoking_session_id.0,
            "machineId": self.machine_id,
            "prompt": input.prompt,
            "workContext": self.work_context,
            "agentConfigId": agent_config_id,
            "title": non_empty_trimmed_owned(req.title.as_deref()),
            "standalone": self.standalone,
            "parentConversationId": req.parent_conversation_id,
            "useCurrentSessionAsParent": self.use_current_session_as_parent,
            "deliveryMode": non_empty_trimmed_owned(req.delivery_mode.as_deref()),
            "modeId": run_config.mode_id,
            "modelId": run_config.model_id,
            "configOptionValues": run_config.config_option_values,
            "mcpServerIds": mcp_server_ids,
            "deadlineSeconds": req.deadline_seconds,
        });
        if !input.attachments.is_empty() {
            command["attachments"] = json!(input.attachments);
        }
        if let Some(role) = &self.role {
            command["agentRoleId"] = json!(role.role_id);
            command["agentRoleRevision"] = json!(role.revision);
            command["agentRoleSnapshot"] = role.snapshot.clone();
            if let Some(prefix) = &role.prompt_prefix
                && !prefix.trim().is_empty()
            {
                command["agentRolePromptPrefix"] = json!(prefix);
            }
        }
        canonicalize_json(&command)
    }
}

/// A selection whose project, agent config, MCP servers and run config exist on the target machine.
pub(super) struct ResolvedCreate {
    pub(super) selection: CreateSelection,
    project: Option<Value>,
    pub(super) agent_config_id: String,
    pub(super) cli_type: String,
    pub(super) agent_type: String,
    agent_prompt: Option<String>,
    mcp_server_ids: Option<Vec<String>>,
    run_config: CreateRunConfig,
}

impl ResolvedCreate {
    pub(super) fn canonical_command(&self, input: &CreateInput<'_>) -> Value {
        self.selection.command(
            input,
            &self.agent_config_id,
            &self.run_config,
            self.mcp_server_ids.as_deref(),
        )
    }
}

/// Single create reports a failed lookup in a changed retry as a reused operation id, but always
/// reports a malformed work context on this machine as such.
pub(super) enum ResolveCreateError {
    MalformedWorkContext(McpStructuredError),
    Lookup(McpStructuredError),
}

impl From<McpStructuredError> for ResolveCreateError {
    fn from(error: McpStructuredError) -> Self {
        Self::Lookup(error)
    }
}

impl ResolveCreateError {
    pub(super) fn into_inner(self) -> McpStructuredError {
        match self {
            Self::MalformedWorkContext(error) | Self::Lookup(error) => error,
        }
    }
}

pub(super) struct NewSession {
    pub(super) meta_fields: BTreeMap<String, Value>,
    pub(super) input_config: Map<String, Value>,
    /// The authored prompt behind the agent's and the role's own instructions.
    pub(super) effective_prompt: String,
    pub(super) is_roost: bool,
}

fn invalid_input(message: &str) -> McpStructuredError {
    err_struct("INVALID_INPUT", message, false)
}

fn work_context_kind(work_context: &Map<String, Value>) -> Option<&str> {
    work_context
        .get("kind")
        .and_then(Value::as_str)
        .map(str::trim)
}

fn names_project_worktree_or_branch(work_context: &Map<String, Value>) -> bool {
    [
        "projectId",
        "localProjectId",
        "worktree",
        "branch",
        "newBranch",
    ]
    .iter()
    .any(|key| work_context.get(*key).is_some_and(|v| !v.is_null()))
}

/// The `project` meta of a `local` work context, still without the project's name and path.
pub(crate) struct LocalProjectRequest<'a> {
    pub(crate) project_id: &'a str,
    pub(crate) use_worktree: bool,
    pub(crate) branch: Option<String>,
    pub(crate) new_branch: Option<lody_ports::GitBranchName>,
}

impl<'a> LocalProjectRequest<'a> {
    pub(crate) fn parse(work_context: &'a Map<String, Value>) -> Result<Self, McpStructuredError> {
        let project_id = work_context
            .get("projectId")
            .or_else(|| work_context.get("localProjectId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| invalid_input("workContext.projectId is required when kind='local'"))?;
        let use_worktree = match work_context.get("worktree") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(use_worktree)) => *use_worktree,
            Some(_) => return Err(invalid_input("workContext.worktree must be a boolean")),
        };
        let branch = match work_context.get("branch") {
            None | Some(Value::Null) => None,
            Some(Value::String(branch)) => Some(
                non_empty_trimmed_owned(Some(branch))
                    .ok_or_else(|| invalid_input("workContext.branch cannot be empty"))?,
            ),
            Some(_) => return Err(invalid_input("workContext.branch must be a string")),
        };
        let new_branch = match work_context.get("newBranch") {
            None | Some(Value::Null) => None,
            Some(Value::String(nb)) => {
                let trimmed = non_empty_trimmed_owned(Some(nb))
                    .ok_or_else(|| invalid_input("workContext.newBranch cannot be empty"))?;
                let parsed = lody_ports::GitBranchName::parse(&trimmed).map_err(|_| {
                    invalid_input(&format!(
                        "Invalid workContext.newBranch \"{trimmed}\": must be a valid git branch name."
                    ))
                })?;
                Some(parsed)
            }
            Some(_) => return Err(invalid_input("workContext.newBranch must be a string")),
        };
        Ok(Self {
            project_id,
            use_worktree,
            branch,
            new_branch,
        })
    }
}

impl DaemonRuntime {
    /// The outer error is a failure to read the role catalog. Single create fails the whole call
    /// with it; batch create reports it on the item.
    pub(super) async fn select_create_target(
        &self,
        input: &CreateInput<'_>,
    ) -> PortResult<Result<CreateSelection, McpStructuredError>> {
        let role = resolve_mcp_session_create_role(
            self,
            input.data_plane.as_ref(),
            &input.req.workspace_id,
            input.requester_uid,
            &self.deps.machine_id.0,
            input.req,
        )?;
        Ok(match role {
            Ok(role) => self.select_with_role(input, role).await,
            Err(error) => Err(error),
        })
    }

    async fn select_with_role(
        &self,
        input: &CreateInput<'_>,
        role: Option<ResolvedMcpRole>,
    ) -> Result<CreateSelection, McpStructuredError> {
        let req = input.req;
        let local_machine_id = &self.deps.machine_id.0;
        let machine_id = match &role {
            Some(role) => role.target.machine_id.clone(),
            None => self.resolve_machine_selector(
                input.data_plane.as_ref(),
                &req.workspace_id,
                input.requester_uid,
                req.machine_id.as_deref(),
            )?,
        };
        let is_remote = machine_id != *local_machine_id;
        let standalone = req.standalone == Some(true);

        let (inherited_work_context, use_current_session_as_parent) = if role.is_some() {
            let invoking_raw_project = input
                .raw_fields
                .get(&req.invoking_session_id.0)
                .and_then(|m| m.get("project"));
            apply_role_work_context_inheritance(
                self,
                &req.workspace_id,
                input.requester_uid,
                local_machine_id,
                invoking_raw_project,
                &machine_id,
                req.use_current_session_as_parent,
                req.work_context.as_ref(),
                standalone,
                req.parent_conversation_id.is_some(),
            )
            .await
        } else {
            (None, req.use_current_session_as_parent)
        };
        let work_context = match req
            .work_context
            .as_ref()
            .or(inherited_work_context.as_ref())
        {
            Some(Value::Object(work_context)) => work_context.clone(),
            Some(_) => return Err(invalid_input("workContext must be an object")),
            None => Map::from_iter([("kind".to_string(), json!("chat"))]),
        };

        let as_tab = use_current_session_as_parent == Some(true);
        if standalone
            && (as_tab
                || req
                    .parent_conversation_id
                    .as_ref()
                    .is_some_and(|v| !v.is_null()))
        {
            return Err(invalid_input(
                "standalone=true cannot be combined with parentConversationId or useCurrentSessionAsParent",
            ));
        }
        if as_tab {
            if is_remote {
                return Err(invalid_input(
                    "useCurrentSessionAsParent=true requires the target session to run on the invoking machine",
                ));
            }
            if input
                .invoking_meta()
                .is_some_and(|m| m.parent_session_id.is_some())
            {
                return Err(invalid_input(
                    "Cannot set useCurrentSessionAsParent=true from a child session that already has parentSessionId",
                ));
            }
            if matches!(
                work_context_kind(&work_context),
                Some("local" | "github" | "gitlab")
            ) || names_project_worktree_or_branch(&work_context)
            {
                return Err(invalid_input(
                    "useCurrentSessionAsParent=true cannot be combined with a project, worktree, or branch",
                ));
            }
        }

        let placement = match &req.parent_conversation_id {
            Some(Value::Null) => Placement::TopLevel,
            Some(Value::String(selector)) => {
                let selector = selector.trim();
                if selector.is_empty() {
                    return Err(invalid_input("parentConversationId cannot be empty"));
                }
                if as_tab {
                    return Err(invalid_input(
                        "Cannot specify both parentConversationId and useCurrentSessionAsParent=true",
                    ));
                }
                Placement::Under(self.resolve_session_selector(
                    Some(selector),
                    &req.workspace_id,
                    &req.invoking_session_id,
                    input.requester_uid,
                    input.metas,
                )?)
            }
            Some(_) => {
                return Err(invalid_input(
                    "parentConversationId must be a string or null",
                ));
            }
            None if standalone => Placement::TopLevel,
            None if as_tab => Placement::TabOfInvokingSession,
            None => Placement::Default,
        };

        let agent_config_selector = match &role {
            Some(role) => role.target.agent_config_id.clone(),
            None => non_empty_trimmed_owned(req.agent_config_id.as_deref())
                .or_else(|| {
                    input
                        .invoking_meta()
                        .and_then(|m| m.agent_config_id.clone())
                })
                .ok_or_else(|| {
                    invalid_input(
                        "agentConfigId is required when invoking session has no agentConfigId",
                    )
                })?,
        };

        Ok(CreateSelection {
            role,
            machine_id,
            is_remote,
            standalone,
            work_context,
            use_current_session_as_parent,
            placement,
            agent_config_selector,
        })
    }

    /// Waking a remote cloud machine is the only side effect; `wake_cache` lets the items of one
    /// batch share it.
    pub(super) async fn resolve_create(
        &self,
        input: &CreateInput<'_>,
        selection: CreateSelection,
        wake_cache: Option<&mut BatchCloudWakeCache>,
    ) -> Result<ResolvedCreate, ResolveCreateError> {
        let req = input.req;
        let (project, agent_config, mcp_server_ids) = if selection.is_remote {
            let prepared = self
                .prepare_remote_create_target(
                    input.data_plane,
                    &req.workspace_id,
                    input.requester_uid,
                    &selection.machine_id,
                    &selection.work_context,
                    &selection.agent_config_selector,
                    req.mcp_server_ids.as_deref(),
                    wake_cache,
                )
                .await?;
            (
                prepared.project_value,
                prepared.agent_config,
                prepared.mcp_server_ids,
            )
        } else {
            let project = self
                .resolve_project_on_this_machine(input, &selection.work_context)
                .await?;
            let agent_config = resolve_agent_config(
                input.data_plane,
                &req.workspace_id,
                &selection.machine_id,
                &selection.agent_config_selector,
            )?;
            let mcp_server_ids = req
                .mcp_server_ids
                .as_deref()
                .map(|ids| {
                    normalize_mcp_server_ids(
                        input.data_plane,
                        &req.workspace_id,
                        &selection.machine_id,
                        ids,
                    )
                })
                .transpose()?;
            (project, agent_config, mcp_server_ids)
        };

        // A role's frozen run config wins over manual overrides.
        let run_config = match &selection.role {
            Some(role) => CreateRunConfig::from_role(role),
            None => {
                let resolved = resolve_run_config_for_agent(
                    input.data_plane.as_ref(),
                    &req.workspace_id,
                    &selection.machine_id,
                    &agent_config,
                    req.mode_id.as_deref(),
                    req.model_id.as_deref(),
                    req.config_option_values.as_ref(),
                    input.extra_meta,
                )?;
                CreateRunConfig {
                    mode_id: resolved.mode_id,
                    model_id: resolved.model_id,
                    config_option_values: resolved.config_option_values,
                    memory: None,
                }
            }
        };
        let agent_field = |key: &str| agent_config.get(key).and_then(Value::as_str);
        Ok(ResolvedCreate {
            project,
            agent_config_id: agent_field("id")
                .unwrap_or(&selection.agent_config_selector)
                .to_string(),
            cli_type: agent_field("cliType").unwrap_or("").to_string(),
            agent_type: agent_field("agentType").unwrap_or("").to_string(),
            agent_prompt: agent_field("prompt").map(ToOwned::to_owned),
            mcp_server_ids,
            run_config,
            selection,
        })
    }

    async fn resolve_project_on_this_machine(
        &self,
        input: &CreateInput<'_>,
        work_context: &Map<String, Value>,
    ) -> Result<Option<Value>, ResolveCreateError> {
        let malformed = ResolveCreateError::MalformedWorkContext;
        match work_context_kind(work_context) {
            Some("chat") => {
                if names_project_worktree_or_branch(work_context) {
                    return Err(malformed(invalid_input(
                        "workContext.kind='chat' cannot specify projectId, worktree, or branch",
                    )));
                }
                Ok(None)
            }
            Some("local") => {
                let request = LocalProjectRequest::parse(work_context).map_err(malformed)?;
                Ok(Some(self.find_local_project(input, &request)?))
            }
            Some("github") => Ok(Some(
                self.resolve_github_project(
                    &input.req.workspace_id,
                    input.requester_uid,
                    work_context,
                )
                .await?,
            )),
            Some("gitlab") => {
                let resolved = parse_gitlab_work_context(work_context).map_err(malformed)?;
                Box::pin(crate::session_branch_preflight::preflight_gitlab_branches(
                    self,
                    &resolved.base_url,
                    &resolved.repo_path,
                    resolved.explicit_branch.as_deref(),
                    resolved
                        .new_branch
                        .as_ref()
                        .map(lody_ports::GitBranchName::as_str),
                ))
                .await?;
                Ok(Some(resolved.project))
            }
            _ => Err(malformed(invalid_input(
                "workContext.kind must be 'chat', 'local', 'github' or 'gitlab'",
            ))),
        }
    }

    fn find_local_project(
        &self,
        input: &CreateInput<'_>,
        request: &LocalProjectRequest<'_>,
    ) -> Result<Value, McpStructuredError> {
        let workspace_id = &input.req.workspace_id;
        let project_id = request.project_id;
        let synced = input.data_plane.read_local_project_entry(
            workspace_id,
            &self.deps.machine_id.0,
            project_id,
        );
        let mut project = if let Ok(Some(entry)) = synced {
            json!({
                "kind": "local",
                "localProjectId": project_id,
                "name": entry.get("name").and_then(Value::as_str).unwrap_or(project_id),
                "rootPath": entry.get("rootPath").and_then(Value::as_str).unwrap_or(""),
            })
        } else {
            let stored = self
                .deps
                .projects
                .for_workspace(workspace_id)
                .and_then(|s| s.list_projects().ok())
                .and_then(|all| all.into_iter().find(|p| p.project_id.0 == project_id))
                .ok_or_else(|| {
                    err_struct(
                        "PROJECT_NOT_FOUND",
                        format!("Local project '{project_id}' not found on this machine"),
                        false,
                    )
                })?;
            json!({
                "kind": "local",
                "localProjectId": stored.project_id.0,
                "name": stored.name,
                "rootPath": stored.root_path,
            })
        };
        let root_path_str = project
            .get("rootPath")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(root_str) = root_path_str {
            self.deps
                .worktree
                .validate_local_branch_request(
                    std::path::Path::new(root_str),
                    request.branch.as_deref(),
                    request.new_branch.as_ref(),
                    request.use_worktree,
                )
                .map_err(|err| match err.kind {
                    lody_ports::PortErrorKind::NotFound => {
                        McpStructuredError::new("BRANCH_NOT_FOUND", err.message, false)
                    }
                    lody_ports::PortErrorKind::Conflict => {
                        McpStructuredError::new("BRANCH_ALREADY_EXISTS", err.message, false)
                    }
                    _ => crate::mcp_session_orchestration::map_port_err(err),
                })?;
        }
        if request.use_worktree {
            project["useWorktree"] = json!(true);
        }
        if let Some(branch) = &request.branch {
            project["branch"] = json!(branch);
        }
        if let Some(new_branch) = &request.new_branch {
            project["newBranch"] = json!(new_branch.as_str());
        }
        Ok(project)
    }

    pub(super) fn build_new_session(
        &self,
        input: &CreateInput<'_>,
        create: ResolvedCreate,
        target_sid: &str,
        user_turn_id: &str,
        now_ms: i64,
    ) -> NewSession {
        let req = input.req;
        let selection = create.selection;
        let run_config = create.run_config;
        let invoking_sid = &req.invoking_session_id.0;
        let invoking_backend = input
            .invoking_meta()
            .and_then(|m| m.history_backend.as_deref());
        let history_backend = if selection.is_remote {
            self.resolve_remote_create_history_backend(
                input.data_plane,
                &req.workspace_id,
                &selection.machine_id,
                invoking_backend,
            )
        } else {
            invoking_backend.map(ToOwned::to_owned)
        };
        let root_id = resolve_root_conversation_id(invoking_sid, input.metas)
            .unwrap_or_else(|| invoking_sid.clone());
        let title = non_empty_trimmed_owned(req.title.as_deref())
            .unwrap_or_else(|| derive_session_title(input.prompt));
        let effective_prompt = compose_agent_turn_prompt(
            create.agent_prompt.as_deref(),
            selection
                .role
                .as_ref()
                .and_then(|r| r.prompt_prefix.as_deref()),
            input.prompt,
        );

        // Fields the session meta and the turn input hold with the same value.
        let mut shared = Map::from_iter([
            ("cliType".to_string(), json!(create.cli_type)),
            ("agentType".to_string(), json!(create.agent_type)),
            ("agentConfigId".to_string(), json!(create.agent_config_id)),
        ]);
        if let Some(mode_id) = run_config.mode_id {
            shared.insert("modeId".to_string(), json!(mode_id));
        }
        if let Some(model_id) = run_config.model_id {
            shared.insert("modelId".to_string(), json!(model_id));
        }
        if let Some(role) = selection.role {
            shared.insert("agentRoleId".to_string(), json!(role.role_id));
            shared.insert("agentRoleRevision".to_string(), json!(role.revision));
            shared.insert("agentRoleSnapshot".to_string(), role.snapshot);
        }

        let mut meta_fields: BTreeMap<String, Value> = shared.clone().into_iter().collect();
        meta_fields.extend([
            ("id".to_string(), json!(target_sid)),
            ("machineId".to_string(), json!(selection.machine_id)),
            ("userId".to_string(), json!(input.requester_uid.0)),
            ("title".to_string(), json!(title)),
            ("createdAt".to_string(), json!(format_iso_millis(now_ms))),
            ("lastMessageAt".to_string(), json!(now_ms)),
            ("lastActivityAt".to_string(), json!(now_ms)),
            ("latestUserMsgId".to_string(), json!(user_turn_id)),
            ("status".to_string(), json!({ "type": "idle" })),
            ("isArchived".to_string(), json!(false)),
            ("openedBySessionId".to_string(), json!(invoking_sid)),
            ("openedByRootSessionId".to_string(), json!(root_id)),
        ]);
        if let Some(backend) = &history_backend {
            meta_fields.insert("historyBackend".to_string(), json!(backend));
        }
        if let Some(project) = create.project {
            meta_fields.insert("project".to_string(), project);
        }
        match selection.placement {
            Placement::Default => {}
            Placement::TopLevel => {
                meta_fields.insert("parentConversationId".to_string(), Value::Null);
            }
            Placement::Under(parent) => {
                meta_fields.insert("parentConversationId".to_string(), json!(parent));
            }
            Placement::TabOfInvokingSession => {
                meta_fields.insert("parentSessionId".to_string(), json!(invoking_sid));
            }
        }

        let mut input_config = shared;
        input_config.insert("prompt".to_string(), json!(effective_prompt));
        input_config.insert("chainDepth".to_string(), json!(input.chain_depth + 1));
        if selection.standalone {
            input_config.insert("_lodyStandaloneCreate".to_string(), json!(true));
        }
        if let Some(values) = run_config.config_option_values {
            input_config.insert("configOptionValues".to_string(), values);
        }
        if let Some(memory) = run_config.memory {
            input_config.insert("memory".to_string(), memory);
        }
        if let Some(ids) = create.mcp_server_ids {
            input_config.insert("mcpServerIds".to_string(), json!(ids));
        }

        NewSession {
            meta_fields,
            input_config,
            effective_prompt,
            is_roost: history_backend.as_deref() == Some("roost"),
        }
    }
}
